import { type ExpressionBuilder, sql } from "kysely";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import type { Database, JobTable, Queryable } from "../db/schema.ts";
import { requireNoRestore, restoreInProgress } from "./maintenance.ts";

/**
 * A small persistent job queue in the application's own database.
 *
 * Reading a card takes seconds and depends on an outside service, so it must survive a restart
 * and a failed call. A job is a row; a worker claims it with one atomic statement, keeps its
 * claim alive while it works, and either finishes it or hands it back with a delay. A worker that
 * dies simply stops renewing its claim, and the job becomes claimable again.
 */

export interface NewJob {
	kind: string;
	payload: unknown;
	/** While a job with this key is waiting or running, enqueueing it again returns that job. */
	dedupeKey?: string;
	/** Wait until this attempt is no longer running, including after a restart. */
	afterJobId?: string;
	/** How many times the job may be started before it is given up. Default 3. */
	maxAttempts?: number;
	/** Earliest start time (ISO). Default: now. */
	runAfter?: string;
}

export interface Job {
	id: string;
	kind: string;
	payload: unknown;
	status: JobTable["status"];
	attempts: number;
	maxAttempts: number;
	runAfter: string;
	lastError: string;
	result: unknown;
	dedupeKey: string | null;
	createdAt: string;
	updatedAt: string;
	finishedAt: string | null;
}

function parseJson(text: string | null): unknown {
	if (text === null) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
}

export function toJob(row: JobTable): Job {
	return {
		id: row.id,
		kind: row.kind,
		payload: parseJson(row.payload_json),
		status: row.status,
		attempts: row.attempts,
		maxAttempts: row.max_attempts,
		runAfter: row.run_after,
		lastError: row.last_error,
		result: parseJson(row.result_json),
		dedupeKey: row.dedupe_key,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		finishedAt: row.finished_at,
	};
}

function jobRow(at: string, job: NewJob): JobTable {
	return {
		id: newId(),
		kind: job.kind,
		payload_json: JSON.stringify(job.payload ?? null),
		status: "queued",
		attempts: 0,
		max_attempts: job.maxAttempts ?? 3,
		run_after: job.runAfter ?? at,
		locked_by: null,
		locked_until: null,
		last_error: "",
		result_json: null,
		dedupe_key: job.dedupeKey ?? null,
		after_job_id: job.afterJobId ?? null,
		created_at: at,
		updated_at: at,
		finished_at: null,
	};
}

/** Insert a bounded batch, reporting only keys that acquired a new active job. */
export async function enqueueNewJobs(
	db: Queryable,
	at: string,
	jobs: (NewJob & { dedupeKey: string })[],
) {
	await requireNoRestore(db);
	const inserted = await db
		.insertInto("job")
		.values(jobs.map((job) => jobRow(at, job)))
		.onConflict((conflict) =>
			conflict
				.column("dedupe_key")
				.where(sql<boolean>`status in ('queued', 'running')`)
				.doNothing(),
		)
		.returning("dedupe_key")
		.execute();
	return new Set(inserted.map((row) => row.dedupe_key));
}

/**
 * Adds a job. With a `dedupeKey`, a job of that key that is still waiting or running is returned
 * instead of adding a second one (`created: false`); the unique index makes this hold even when
 * two requests race.
 */
export async function enqueueJob(
	db: Queryable,
	at: string,
	job: NewJob,
): Promise<{ id: string; created: boolean }> {
	await requireNoRestore(db);
	const row = jobRow(at, job);
	const inserted = await db
		.insertInto("job")
		.values(row)
		// Match job_dedupe_active_idx. Return the winner in the same statement:
		// by a second SELECT it could already have finished and released the key.
		.onConflict((conflict) =>
			conflict
				.column("dedupe_key")
				.where(sql<boolean>`status in ('queued', 'running')`)
				.doUpdateSet((eb) => ({ dedupe_key: eb.ref("excluded.dedupe_key") })),
		)
		.returning("id")
		.executeTakeFirstOrThrow();
	return { id: inserted.id, created: inserted.id === row.id };
}

export interface ClaimOptions {
	workerId: string;
	/** How long the claim holds without being renewed. */
	leaseMs: number;
	/** Only jobs of these kinds. Default: any. */
	kinds?: readonly string[];
}

const plus = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

/** A follow-up waits for the entire running attempt, even after its last card write. */
export function unblockedJobs(db: Queryable, sweepAt?: string) {
	return db
		.selectFrom("job as next")
		.select("next.id")
		.where((eb) => {
			let prior = eb
				.selectFrom("job as prior")
				.select("prior.id")
				.whereRef("prior.id", "=", "next.after_job_id")
				.where("prior.status", "=", "running");
			// Only the preliminary read looks ahead to jobs the sweep will unblock.
			if (sweepAt !== undefined) {
				prior = prior.where((p) =>
					p.or([
						p("prior.locked_until", "is", null),
						p("prior.locked_until", ">=", sweepAt),
						p("prior.attempts", "<", p.ref("prior.max_attempts")),
					]),
				);
			}
			return eb.not(eb.exists(prior));
		});
}

function dueJobs(
	db: Queryable,
	at: string,
	kinds: ClaimOptions["kinds"],
	phase: "check" | "claim",
) {
	const due = unblockedJobs(db, phase === "check" ? at : undefined).where((eb) =>
		eb.or([
			eb.and([eb("next.status", "=", "queued"), eb("next.run_after", "<=", at)]),
			eb.and([
				eb("next.status", "=", "running"),
				eb("next.locked_until", "<", at),
				eb("next.attempts", "<", eb.ref("next.max_attempts")),
			]),
		]),
	);
	return kinds === undefined ? due : due.where("next.kind", "in", kinds);
}

function deadJob(at: string) {
	return (eb: ExpressionBuilder<Database, "job">) =>
		eb.and([
			eb("status", "=", "running"),
			eb("locked_until", "<", at),
			eb("attempts", ">=", eb.ref("max_attempts")),
		]);
}

/**
 * Claims the next job that is due: one that is waiting, or one whose worker stopped renewing its
 * claim. The read only decides which writes to attempt. The claim itself still selects and
 * takes the job in one statement, so two workers can never take the same job.
 */
export async function claimJob(
	ctx: Pick<AppContext, "db" | "dialect"> & Partial<Pick<AppContext, "lineWebhook">>,
	at: string,
	options: ClaimOptions,
): Promise<Job | null> {
	const { db } = ctx;
	// Even an UPDATE matching no rows takes SQLite's writer lock. Check both kinds of work
	// in one read, without sorting or locking any candidates.
	const work = await db
		.selectNoFrom((eb) => [
			eb.exists(restoreInProgress(db)).as("restoring"),
			eb.exists(db.selectFrom("job").select("id").where(deadJob(at))).as("sweep"),
			eb.exists(dueJobs(db, at, options.kinds, "check")).as("claim"),
		])
		.executeTakeFirstOrThrow();
	if (work.restoring) return null;
	if (work.sweep) {
		const expired = await db
			.updateTable("job")
			.set({
				status: "failed",
				finished_at: at,
				updated_at: at,
				locked_by: null,
				locked_until: null,
				last_error: "The worker stopped before finishing this job, on every attempt",
			})
			.where(deadJob(at))
			.returning(["id", "kind"])
			.execute();
		// Only the worker that actually transitioned the row reports its failure.
		for (const row of expired) ctx.lineWebhook?.jobFailed(row.kind);
	}
	if (!work.claim) return null;

	const row = await db
		.updateTable("job")
		.set((eb) => ({
			status: "running",
			locked_by: options.workerId,
			locked_until: plus(at, options.leaseMs),
			attempts: eb("attempts", "+", 1),
			updated_at: at,
		}))
		.where("id", "=", () => {
			let next = dueJobs(db, at, options.kinds, "claim")
				.orderBy("next.run_after")
				.orderBy("next.id")
				.limit(1);
			// On Postgres a second worker skips the row the first is taking instead of waiting for it.
			if (ctx.dialect === "postgres") next = next.forUpdate().skipLocked();
			return next;
		})
		// Checked again on the row itself: under Postgres the row may have been claimed in between.
		.where((eb) =>
			eb.or([
				eb.and([eb("status", "=", "queued"), eb("run_after", "<=", at)]),
				eb.and([
					eb("status", "=", "running"),
					eb("locked_until", "<", at),
					eb("attempts", "<", eb.ref("max_attempts")),
				]),
			]),
		)
		.returningAll()
		.executeTakeFirst();
	return row === undefined ? null : toJob(row);
}

/** Renews a claim. False means the claim was lost: the worker must stop working on the job. */
export async function extendLease(
	db: Queryable,
	at: string,
	jobId: string,
	workerId: string,
	leaseMs: number,
): Promise<boolean> {
	const result = await db
		.updateTable("job")
		.set({ locked_until: plus(at, leaseMs), updated_at: at })
		.where("id", "=", jobId)
		.where("status", "=", "running")
		.where("locked_by", "=", workerId)
		.executeTakeFirst();
	return Number(result.numUpdatedRows) > 0;
}

export async function completeJob(
	db: Queryable,
	at: string,
	jobId: string,
	workerId: string,
	result: unknown,
): Promise<boolean> {
	const encoded = JSON.stringify(result ?? null);
	const updated = await db
		.updateTable("job")
		.set({
			status: "done",
			// A Google import checkpoints its final report before releasing its
			// lease. Erasure may have rewritten it since. Other jobs store progress.
			result_json: (eb) =>
				eb
					.case()
					.when("kind", "=", "google_import")
					.then(eb.fn.coalesce("result_json", eb.val(encoded)))
					.else(eb.val(encoded))
					.end(),
			last_error: "",
			locked_by: null,
			locked_until: null,
			finished_at: at,
			updated_at: at,
		})
		.where("id", "=", jobId)
		.where("status", "=", "running")
		.where("locked_by", "=", workerId)
		.executeTakeFirst();
	return Number(updated.numUpdatedRows) > 0;
}

/** Wait before attempt n + 1: 5 s, 20 s, 80 s … capped at ten minutes. */
export function retryDelayMs(attempt: number): number {
	return Math.min(10 * 60_000, 5_000 * 4 ** Math.max(0, attempt - 1));
}

export type FailOutcome = "retry" | "failed" | "lost";

/**
 * Records a failed attempt. The job waits and runs again while attempts remain and the failure
 * may pass (`retry`); otherwise it ends as failed.
 */
export async function failJob(
	db: Queryable,
	at: string,
	jobId: string,
	workerId: string,
	failure: { message: string; retry: boolean; delayMs?: number },
): Promise<FailOutcome> {
	const row = await db
		.selectFrom("job")
		.select(["attempts", "max_attempts"])
		.where("id", "=", jobId)
		.where("status", "=", "running")
		.where("locked_by", "=", workerId)
		.executeTakeFirst();
	if (row === undefined) return "lost";
	const again = failure.retry && row.attempts < row.max_attempts;
	const updated = await db
		.updateTable("job")
		.set({
			status: again ? "queued" : "failed",
			run_after: again ? plus(at, failure.delayMs ?? retryDelayMs(row.attempts)) : at,
			last_error: failure.message.slice(0, 2000),
			locked_by: null,
			locked_until: null,
			finished_at: again ? null : at,
			updated_at: at,
		})
		.where("id", "=", jobId)
		.where("status", "=", "running")
		.where("locked_by", "=", workerId)
		.executeTakeFirst();
	if (Number(updated.numUpdatedRows) === 0) return "lost";
	return again ? "retry" : "failed";
}

/**
 * Hands a job back untouched, for a worker that is shutting down: the interrupted attempt does
 * not count, and the next worker may start it at once.
 */
export async function releaseJob(
	db: Queryable,
	at: string,
	jobId: string,
	workerId: string,
): Promise<void> {
	await db
		.updateTable("job")
		.set((eb) => ({
			status: "queued",
			run_after: at,
			attempts: eb("attempts", "-", 1),
			locked_by: null,
			locked_until: null,
			updated_at: at,
		}))
		.where("id", "=", jobId)
		.where("status", "=", "running")
		.where("locked_by", "=", workerId)
		.execute();
}

export async function getJob(db: Queryable, jobId: string): Promise<Job> {
	const row = await db.selectFrom("job").selectAll().where("id", "=", jobId).executeTakeFirst();
	if (row === undefined) throw new AppError("not_found", "Job not found");
	return toJob(row);
}

/** The waiting or running job that holds a key, if there is one. */
export async function findActiveJob(db: Queryable, dedupeKey: string): Promise<Job | null> {
	const row = await db
		.selectFrom("job")
		.selectAll()
		.where("dedupe_key", "=", dedupeKey)
		.where("status", "in", ["queued", "running"])
		.executeTakeFirst();
	return row === undefined ? null : toJob(row);
}

export async function countJobs(db: Queryable): Promise<Record<JobTable["status"], number>> {
	const rows = await db
		.selectFrom("job")
		.select(["status", (eb) => eb.fn.countAll<number>().as("count")])
		.groupBy("status")
		.execute();
	const counts = { queued: 0, running: 0, done: 0, failed: 0 };
	for (const row of rows) counts[row.status] = Number(row.count);
	return counts;
}

/** Removes finished jobs older than the given instant. The queue is a work list, not a history. */
export async function pruneJobs(db: Queryable, finishedBefore: string): Promise<number> {
	const result = await db
		.deleteFrom("job")
		.where("status", "in", ["done", "failed"])
		.where("finished_at", "<", finishedBefore)
		.executeTakeFirst();
	return Number(result.numDeletedRows);
}
