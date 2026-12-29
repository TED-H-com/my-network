import { cpus } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, duringRead, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import type { ServerEvent } from "../../shared/api.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { chunk } from "../db/util.ts";
import { claimJob, getJob } from "../jobs/queue.ts";
import { findPersonCandidates, probeFromDetail } from "./dedupe.ts";
import {
	cancelDuplicateScan,
	getDuplicateScan,
	latestDuplicateScan,
	startDuplicateScan,
} from "./duplicate-scan.ts";
import { applyImport, previewImport } from "./import.ts";
import { savePerson } from "./people.ts";
import { loadPersonDetails } from "./people-read.ts";
import { cardJobHandlers, createCardWork } from "./pipeline.ts";
import { askReviewItem, closeReviewItems } from "./review.ts";
import { defaultRegion } from "./settings.ts";

let runtime: TestRuntime;
let clock: number;
const now = () => new Date(clock);
beforeEach(async () => {
	clock = Date.now();
	runtime = await createTestRuntime({}, { now });
});
afterEach(async () => {
	await runtime.dispose();
});

// The pre-batching scan, retained here to check both pair selection and scoring.
const PAIR_THRESHOLD = 0.5;
async function referenceScan(
	ctx: Pick<AppContext, "db" | "now">,
): Promise<{ scanned: number; opened: number }> {
	const at = ctx.now().toISOString();
	const region = await defaultRegion(ctx.db);
	const people = await ctx.db
		.selectFrom("person")
		.select("id")
		.where("status", "=", "active")
		.orderBy("id")
		.execute();
	let opened = 0;
	for (const part of chunk(
		people.map((row) => row.id),
		100,
	)) {
		for (const person of await loadPersonDetails(ctx.db, part)) {
			const candidates = await findPersonCandidates(ctx.db, probeFromDetail(person), {
				defaultRegion: region,
				limit: 10,
			});
			for (const candidate of candidates) {
				// Each pair is examined from both sides; open it once, from the lower id.
				if (candidate.score < PAIR_THRESHOLD || candidate.personId < person.id) continue;
				const other = await ctx.db
					.selectFrom("person")
					.select("status")
					.where("id", "=", candidate.personId)
					.executeTakeFirst();
				if (other?.status !== "active") continue;
				const { asked } = await askReviewItem(ctx.db, at, {
					kind: "duplicate_person",
					subjectKey: reviewSubject.duplicatePair(person.id, candidate.personId),
					personId: person.id,
					payload: {
						scope: "pair",
						personIds: [person.id, candidate.personId],
						reasons: candidate.reasons,
						faceSimilarity: candidate.faceSimilarity,
					},
				});
				if (asked) opened += 1;
			}
		}
	}
	return { scanned: people.length, opened };
}

function questions() {
	return runtime.ctx.db
		.selectFrom("review_item")
		.select(["subject_key", "payload_json", "status"])
		.where("kind", "=", "duplicate_person")
		.orderBy("subject_key")
		.execute();
}

it("matches the per-person scan for answered, archived, merged, weak face and two-sided matches", async () => {
	const { ctx } = runtime;
	const save = async (edit: PersonEdit) =>
		(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	const role = identity({ local: "青松" }, []);
	const first = await save(person({ latin: "Lin May" }, { identities: [role] }));
	const second = await save(person({ latin: "May Lin" }, { identities: [role] }));
	const byName = await save(person({ local: "周立" }));
	const sameName = await save(person({ local: "周立" }));
	const archived = await save(person({ local: "周立" }));
	const merged = await save(person({ local: "周立" }));
	await ctx.db
		.updateTable("person")
		.set({ status: "archived" })
		.where("id", "=", archived)
		.execute();
	await ctx.db
		.updateTable("person")
		.set({ status: "merged", merged_into: byName })
		.where("id", "=", merged)
		.execute();
	const contacts = [contact("email", "shared@example.test")];
	const a = await save(person({ local: "甲" }, { contacts }));
	const b = await save(person({ local: "乙" }, { contacts }));
	const answered = reviewSubject.duplicatePair(a, b);
	await askReviewItem(ctx.db, now().toISOString(), {
		kind: "duplicate_person",
		subjectKey: answered,
		personId: a,
		payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
	});
	await closeReviewItems(ctx.db, now().toISOString(), { subjectKey: answered }, "dismissed", {
		answer: "different",
	});
	await insertFace(ctx, embedding({ 0: 1 }), { personId: await save(person({ local: "丙" })) });
	await insertFace(ctx, embedding({ 0: 0.42, 1: 0.91 }), {
		personId: await save(person({ local: "丁" })),
	});
	expect(await referenceScan(ctx)).toEqual({ scanned: 8, opened: 2 });
	const expected = await questions();
	expect(expected.map((row) => row.subject_key)).toEqual(
		[
			reviewSubject.duplicatePair(first, second),
			reviewSubject.duplicatePair(byName, sameName),
			answered,
		].sort(),
	);
	await ctx.db.deleteFrom("review_item").where("status", "=", "open").execute();
	expect(await runDuplicateScan(ctx)).toMatchObject({ state: "done", scanned: 8, opened: 2 });
	expect(await questions()).toEqual(expected);
	expect(await runDuplicateScan(ctx)).toMatchObject({ state: "done", opened: 0 });
	expect(await questions()).toEqual(expected);
});

// One shared e-mail pair per 50 contacts, all names distinct.
async function seed(count = 150) {
	const { ctx } = runtime;
	const data = Buffer.from(
		Array.from(
			{ length: count },
			(_, i) =>
				`BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Contact ${i}\r\nORG:Company ${i % 31}\r\nEMAIL:person${i % 50 === 1 ? i - 1 : i}@example.test\r\nEND:VCARD\r\n`,
		).join(""),
	);
	const preview = await previewImport(ctx, data);
	const report = await applyImport(
		ctx,
		data,
		{
			encoding: preview.encoding,
			fileSha256: preview.fileSha256,
			decisions: preview.contacts.map(({ position }) => ({ position, action: "new" })),
		},
		"owner",
	);
	expect(report.created).toHaveLength(count);
}

it("keeps the latest scan's finish time after completion or cancellation", async () => {
	const { ctx } = runtime;
	const queued = await startDuplicateScan(ctx);
	expect(queued).toMatchObject({ state: "queued", finishedAt: null });
	expect(await latestDuplicateScan(ctx.db)).toEqual(queued);

	clock += 1000;
	const done = await runDuplicateScan(ctx);
	expect(done).toMatchObject({ id: queued.id, state: "done", finishedAt: now().toISOString() });
	clock += 1000;
	expect(await latestDuplicateScan(ctx.db)).toEqual(done);

	const next = await startDuplicateScan(ctx);
	clock += 1000;
	const cancelled = await cancelDuplicateScan(ctx, next.id);
	expect(cancelled).toMatchObject({ state: "cancelled", finishedAt: now().toISOString() });
	clock += 1000;
	expect(await latestDuplicateScan(ctx.db)).toEqual(cancelled);
});

it("joins concurrent starts, reports progress and keeps committed questions on cancellation", async () => {
	await seed();
	const { ctx } = runtime;
	const [job, same] = await Promise.all([startDuplicateScan(ctx), startDuplicateScan(ctx)]);
	expect(job).toEqual(same);
	const events: ServerEvent[] = [];
	let cancelled: ReturnType<typeof cancelDuplicateScan> | undefined;
	const unsubscribe = ctx.events.subscribe((event) => {
		events.push(event);
		if (event.type === "duplicateScan" && event.state === "running" && event.scanned === 100)
			cancelled = cancelDuplicateScan(ctx, job.id);
	});
	const work = createCardWork(ctx);
	await work.idle();
	await work.stop();
	const stopped = await cancelled;
	expect(stopped).toEqual({
		id: job.id,
		state: "cancelled",
		finishedAt: now().toISOString(),
		scanned: 100,
		total: 150,
		opened: 2,
	});
	unsubscribe();
	expect(events).toContainEqual({ type: "duplicateScan", ...stopped });
	expect(events).toContainEqual({
		type: "duplicateScan",
		id: job.id,
		state: "running",
		finishedAt: null,
		scanned: 0,
		total: 150,
		opened: 0,
	});
	expect(events).toContainEqual({
		type: "duplicateScan",
		id: job.id,
		state: "running",
		finishedAt: null,
		scanned: 100,
		total: 150,
		opened: 2,
	});
	expect(events).toContainEqual({ type: "review" });
	expect((await questions()).map((q) => q.status)).toEqual(["open", "open"]);
	const next = await startDuplicateScan(ctx);
	expect(next.id).not.toBe(job.id);
	await cancelDuplicateScan(ctx, job.id);
	expect(await runDuplicateScan(ctx)).toEqual({
		...next,
		state: "done",
		finishedAt: now().toISOString(),
		scanned: 150,
		total: 150,
		opened: 1,
	});
	expect(await questions()).toHaveLength(3);
});

it("recovers an expired claim after restart and counts each pair only once", async () => {
	await seed();
	const { ctx } = runtime;
	const { id } = await startDuplicateScan(ctx);
	const job = await claimJob(ctx, now().toISOString(), { workerId: "lost", leaseMs: 1000 });
	if (!job) throw new Error("Missing scan");
	expect(await startDuplicateScan(ctx)).toMatchObject({ id, state: "running", finishedAt: null });
	const handler = cardJobHandlers(ctx).maintenance[job.kind];
	if (!handler) throw new Error("Missing handler");
	const abort = new AbortController();
	const unsubscribe = ctx.events.subscribe((event) => {
		if (event.type === "duplicateScan" && event.scanned === 100) abort.abort();
	});
	await expect(
		handler(job.payload, { id, kind: job.kind, attempt: 1, maxAttempts: 3, signal: abort.signal }),
	).rejects.toMatchObject({ name: "AbortError" });
	unsubscribe();
	expect(await questions()).toHaveLength(2);
	runtime = await runtime.reopen();
	clock += 2000;
	const work = createCardWork(runtime.ctx);
	await work.idle();
	await work.stop();
	expect(await getDuplicateScan(runtime.ctx.db, id)).toEqual({
		id,
		state: "done",
		finishedAt: now().toISOString(),
		scanned: 150,
		total: 150,
		opened: 3,
	});
	expect((await getJob(runtime.ctx.db, id)).attempts).toBe(2);
	expect(await questions()).toHaveLength(3);
});

if (process.env.MYNETWORK_BENCH_DUPLICATES === "1") {
	it("measures warmed scans of 5000 people with 100 known pairs", async () => {
		await seed(5000);
		const { ctx } = runtime;
		const methods = { reference: referenceScan, job: runDuplicateScan };
		const times = { reference: [] as number[], job: [] as number[] };
		const order = ["reference", "job"] as const;
		for (let round = 0; round <= 5; round++) {
			for (const key of round % 2 ? [...order].reverse() : order) {
				await ctx.db.deleteFrom("review_item").where("kind", "=", "duplicate_person").execute();
				const start = performance.now();
				const result = await methods[key](ctx);
				const elapsed = performance.now() - start;
				expect(result).toMatchObject({ scanned: 5000, opened: 100 });
				expect(await questions()).toHaveLength(100);
				if (round) times[key].push(elapsed);
			}
		}
		for (const key of order) {
			const ms = times[key].sort((a, b) => a - b);
			process.stdout.write(
				`${ctx.dialect} ${cpus()[0]?.model} ${key} ms: ${ms.join(", ")} median ${ms[2]}\n`,
			);
		}
	}, 300_000);
}

it("compares each scan batch with the contact details it read before an email moved", async () => {
	const { ctx } = runtime;
	const edit = (latin: string, value: string) =>
		person({ latin }, { contacts: [contact("email", value)] });
	const a = await savePerson(
		ctx,
		null,
		{ edit: edit("Ana", "a@example.org"), baseUpdatedAt: null },
		"owner",
	);
	const b = await savePerson(
		ctx,
		null,
		{ edit: edit("Ben", "b@example.org"), baseUpdatedAt: null },
		"owner",
	);
	const scan = await duringRead(
		runtime,
		new Hold(readsTable("contact_point")),
		(reader) => runDuplicateScan(reader.ctx),
		async () => {
			await savePerson(
				ctx,
				a.id,
				{ edit: edit("Ana", "new@example.org"), baseUpdatedAt: a.updatedAt },
				"owner",
			);
			await savePerson(
				ctx,
				b.id,
				{ edit: edit("Ben", "a@example.org"), baseUpdatedAt: b.updatedAt },
				"owner",
			);
		},
	);
	expect(scan).toMatchObject({ state: "done", scanned: 2, opened: 0 });
	expect(await questions()).toEqual([]);
});
