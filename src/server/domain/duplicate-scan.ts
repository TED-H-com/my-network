import { setImmediate } from "node:timers/promises";
import { type DuplicateScan, duplicateScanProgressSchema } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { type PersonCandidate, reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { chunk, readTransaction, writeTransaction } from "../db/util.ts";
import { enqueueJob, getJob, type Job, toJob } from "../jobs/queue.ts";
import type { JobHandler, JobRun } from "../jobs/worker.ts";
import { CARD_JOBS } from "./card-queue.ts";
import { findCandidateBatch, PAIR_THRESHOLD, probeFromDetail } from "./dedupe.ts";
import { loadPersonDetails } from "./people-read.ts";
import { askReviewItem } from "./review.ts";
import { defaultRegion } from "./settings.ts";

const kind = CARD_JOBS.duplicates;

function status(job: Job): DuplicateScan {
	if (job.kind !== kind) throw new AppError("not_found", "Duplicate scan not found");
	return {
		id: job.id,
		state: job.result === "cancelled" ? "cancelled" : job.status,
		finishedAt: job.finishedAt,
		...duplicateScanProgressSchema.parse(job.payload),
	};
}

export async function getDuplicateScan(db: Queryable, id: string) {
	return status(await getJob(db, id));
}

/** Rejoin a scan after navigating away, even if it finished in the meantime. */
export async function latestDuplicateScan(db: Queryable) {
	const row = await db
		.selectFrom("job")
		.selectAll()
		.where("kind", "=", kind)
		.orderBy("id", "desc")
		.limit(1)
		.executeTakeFirst();
	return row ? status(toJob(row)) : null;
}

export async function startDuplicateScan(ctx: AppContext) {
	const { id, created } = await writeTransaction(ctx.db, (tx) =>
		enqueueJob(tx, ctx.now().toISOString(), {
			kind,
			dedupeKey: kind,
			payload: { scanned: 0, total: 0, opened: 0 },
		}),
	);
	const scan = await getDuplicateScan(ctx.db, id);
	if (created) {
		ctx.events.publish({ type: "duplicateScan", ...scan });
		ctx.events.publish({ type: "job" });
	}
	return scan;
}

export async function cancelDuplicateScan(ctx: AppContext, id: string) {
	const at = ctx.now().toISOString();
	// Finish the job and release the key atomically. A late worker cannot commit another batch
	// or overwrite the cancellation, and a delayed request cannot cancel a newer scan.
	const row = await ctx.db
		.updateTable("job")
		.set({
			status: "done",
			result_json: JSON.stringify("cancelled"),
			locked_by: null,
			locked_until: null,
			updated_at: at,
			finished_at: at,
			last_error: "",
		})
		.where("kind", "=", kind)
		.where("id", "=", id)
		.where("status", "in", ["queued", "running"])
		.returningAll()
		.executeTakeFirst();
	if (!row) return getDuplicateScan(ctx.db, id);
	const scan = status(toJob(row));
	ctx.events.publish({ type: "duplicateScan", ...scan });
	return scan;
}

async function askPairs(
	tx: Queryable,
	at: string,
	pairs: { personId: string; candidate: PersonCandidate }[],
	signal: AbortSignal,
) {
	if (pairs.length === 0) return 0;
	// Apply status after ranking and limiting, as an archived match still occupies a slot.
	const ids = new Set(pairs.flatMap(({ personId, candidate }) => [personId, candidate.personId]));
	const rows = await tx
		.selectFrom("person")
		.select("id")
		.where("id", "in", [...ids])
		.where("status", "=", "active")
		.execute();
	const active = new Set(rows.map((row) => row.id));
	let opened = 0;
	for (const { personId, candidate } of pairs) {
		signal.throwIfAborted();
		if (!active.has(personId) || !active.has(candidate.personId)) continue;
		const { asked } = await askReviewItem(
			tx,
			at,
			{
				kind: "duplicate_person",
				subjectKey: reviewSubject.duplicatePair(personId, candidate.personId),
				personId,
				payload: {
					scope: "pair",
					personIds: [personId, candidate.personId],
					reasons: candidate.reasons,
					faceSimilarity: candidate.faceSimilarity,
				},
			},
			{ activePair: true },
		);
		if (asked) opened++;
	}
	return opened;
}

async function scanDuplicatePeople(ctx: AppContext, payload: unknown, run: JobRun) {
	const at = ctx.now().toISOString();
	const people = await ctx.db
		.selectFrom("person")
		.select("id")
		.where("status", "=", "active")
		.orderBy("id")
		.execute();
	// Re-probe on recovery: people may have changed. Subject keys make replay safe. Count
	// questions from earlier attempts too, including ones answered while the worker was down.
	const progress = {
		scanned: 0,
		total: people.length,
		opened: duplicateScanProgressSchema.parse(payload).opened,
	};
	const publish = () =>
		ctx.events.publish({
			type: "duplicateScan",
			id: run.id,
			state: "running",
			finishedAt: null,
			...progress,
		});
	const checkpoint = (db: Queryable) =>
		db
			.updateTable("job")
			.set({ payload_json: JSON.stringify(progress), updated_at: ctx.now().toISOString() })
			.where("id", "=", run.id)
			.where("status", "=", "running")
			.where("attempts", "=", run.attempt)
			.executeTakeFirst();
	if (!(await checkpoint(ctx.db)).numUpdatedRows) return;
	publish();
	for (const part of chunk(
		people.map((row) => row.id),
		100,
	)) {
		// SQLite can otherwise run every batch as microtasks before a cancel request gets a turn.
		await setImmediate();
		run.signal.throwIfAborted();
		const { details, matches } = await readTransaction(ctx.db, async (db) => {
			const details = await loadPersonDetails(db, part);
			const matches = await findCandidateBatch(db, details.map(probeFromDetail), {
				defaultRegion: await defaultRegion(db),
				limit: 10,
			});
			return { details, matches };
		});
		const pairs = details.flatMap((person, i) =>
			(matches[i] ?? [])
				.filter((candidate) => candidate.score >= PAIR_THRESHOLD && person.id < candidate.personId)
				.map((candidate) => ({ personId: person.id, candidate })),
		);

		progress.scanned += part.length;
		const before = progress.opened;
		const held = await ctx.db.transaction().execute(async (tx) => {
			// Take the job row first, so cancellation and lease recovery serialize with the
			// questions and their checkpoint. Both commit, or neither does.
			if (!(await checkpoint(tx)).numUpdatedRows) return false;
			progress.opened += await askPairs(tx, at, pairs, run.signal);
			if (progress.opened !== before) await checkpoint(tx);
			return true;
		});
		if (!held) return;
		if (progress.opened !== before) ctx.events.publish({ type: "review" });
		publish();
	}
	return progress;
}

export function duplicateScanHandlers(ctx: AppContext): Record<string, JobHandler> {
	return { [kind]: (payload, run) => scanDuplicatePeople(ctx, payload, run) };
}
