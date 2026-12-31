import {
	DeleteQueryNode,
	InsertQueryNode,
	type QueryId,
	SelectQueryNode,
	UpdateQueryNode,
} from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { withSqliteWriter } from "../../../test/helpers/sqlite.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { AppError } from "../../shared/errors.ts";
import * as queue from "./queue.ts";
import {
	claimJob,
	completeJob,
	countJobs,
	enqueueJob,
	extendLease,
	failJob,
	findActiveJob,
	getJob,
	pruneJobs,
	releaseJob,
	retryDelayMs,
} from "./queue.ts";
import { createJobWorker, isRetryable, type JobHandler, requestedDelayMs } from "./worker.ts";

let runtime: TestRuntime;
let clock: number;
const at = () => new Date(clock).toISOString();
const claim = (workerId = "w1", leaseMs = 60_000) =>
	claimJob(runtime.ctx, at(), { workerId, leaseMs });

beforeEach(async () => {
	clock = Date.parse("2026-12-26T00:00:00.000Z");
	runtime = await createTestRuntime({}, { now: () => new Date(clock) });
});
afterEach(async () => {
	await runtime.dispose();
});

it.skipIf(TEST_DIALECT !== "sqlite")(
	"checks an idle queue without waiting for the SQLite writer",
	async () => {
		const { db, databaseLocation } = runtime.ctx;
		const { id } = await enqueueJob(db, at(), {
			kind: "read",
			payload: null,
			runAfter: new Date(clock + 1_000).toISOString(),
		});
		// The writer keeps the lock until claim returns. A competing write would fail.
		await withSqliteWriter(databaseLocation, async () => {
			expect(await claim()).toBeNull();
		});
		clock += 1_000;
		expect((await claim())?.id).toBe(id);
	},
);

function traceClaims() {
	const statements: string[] = [];
	// Kysely transforms subqueries too. Count only statements sent to the database.
	const kinds = new WeakMap<QueryId, string>();
	const db = runtime.ctx.db.withPlugin({
		transformQuery({ node, queryId }) {
			kinds.set(queryId, node.kind);
			return node;
		},
		async transformResult({ result, queryId }) {
			statements.push(kinds.get(queryId) ?? "unknown");
			return result;
		},
	});
	return {
		statements,
		check: () =>
			claimJob({ ...runtime.ctx, db }, at(), { workerId: "w2", leaseMs: 1_000, kinds: ["read"] }),
	};
}

it("uses one read and no writes when this pool has no unblocked job due", async () => {
	const { db } = runtime.ctx;
	const { statements, check } = traceClaims();
	expect(await check()).toBeNull();
	expect(statements).toEqual(["SelectQueryNode"]);

	const prior = await enqueueJob(db, at(), { kind: "read", payload: null });
	expect((await claim("w1", 1_000))?.id).toBe(prior.id);
	const follow = await enqueueJob(db, at(), { kind: "read", payload: null, afterJobId: prior.id });
	await enqueueJob(db, at(), { kind: "prepare", payload: null });
	await enqueueJob(db, at(), {
		kind: "read",
		payload: null,
		runAfter: new Date(clock + 2_000).toISOString(),
	});
	clock += 1_000;
	statements.length = 0;
	expect(await check()).toBeNull();
	expect(statements).toEqual(["SelectQueryNode"]);

	await completeJob(db, at(), prior.id, "w1", null);
	statements.length = 0;
	expect((await check())?.id).toBe(follow.id);
	expect(statements).toEqual(["SelectQueryNode", "UpdateQueryNode"]);
});

it("gives up dead jobs across pools and claims a newly unblocked job in the same check", async () => {
	const { db } = runtime.ctx;
	const { statements, check } = traceClaims();
	const first = await enqueueJob(db, at(), { kind: "read", payload: null, maxAttempts: 1 });
	await claim("w1", 1_000);
	clock += 1_001;
	expect(await check()).toBeNull();
	expect((await getJob(db, first.id)).status).toBe("failed");
	expect(statements).toEqual(["SelectQueryNode", "UpdateQueryNode"]);

	const prior = await enqueueJob(db, at(), { kind: "prepare", payload: null, maxAttempts: 1 });
	await claim("w1", 1_000);
	const follow = await enqueueJob(db, at(), { kind: "read", payload: null, afterJobId: prior.id });
	clock += 1_001;
	statements.length = 0;
	expect((await check())?.id).toBe(follow.id);
	expect((await getJob(db, prior.id)).status).toBe("failed");
	expect(statements).toEqual(["SelectQueryNode", "UpdateQueryNode", "UpdateQueryNode"]);
});

it("hands out jobs oldest first, each to one worker only", async () => {
	const { db } = runtime.ctx;
	const first = await enqueueJob(db, at(), { kind: "a", payload: { n: 1 } });
	clock += 1;
	const second = await enqueueJob(db, at(), { kind: "a", payload: { n: 2 } });
	clock += 1;

	const [one, two, three] = await Promise.all([claim("w1"), claim("w2"), claim("w3")]);
	const claimed = [one, two, three].filter((job) => job !== null);
	expect(claimed.map((job) => job.id).sort()).toEqual([first.id, second.id].sort());
	expect(claimed.every((job) => job.attempts === 1 && job.status === "running")).toBe(true);
	expect(one?.payload).toEqual({ n: 1 });
	expect(await claim()).toBeNull();
});

it("does not start a job before its time, nor a job of a kind the worker does not handle", async () => {
	const { db } = runtime.ctx;
	await enqueueJob(db, at(), {
		kind: "later",
		payload: null,
		runAfter: new Date(clock + 10_000).toISOString(),
	});
	expect(await claim()).toBeNull();
	expect(
		await claimJob(runtime.ctx, at(), { workerId: "w1", leaseMs: 1000, kinds: ["other"] }),
	).toBeNull();
	clock += 10_000;
	expect((await claim())?.kind).toBe("later");
});

it("keeps one waiting or running job per key and allows a new one once it has finished", async () => {
	const { db } = runtime.ctx;
	const first = await enqueueJob(db, at(), { kind: "card", payload: 1, dedupeKey: "card:1" });
	const again = await enqueueJob(db, at(), { kind: "card", payload: 2, dedupeKey: "card:1" });
	expect(first.created).toBe(true);
	expect(again).toEqual({ id: first.id, created: false });
	expect((await findActiveJob(db, "card:1"))?.payload).toBe(1);

	const job = await claim();
	// Still one job while it runs.
	expect((await enqueueJob(db, at(), { kind: "card", payload: 3, dedupeKey: "card:1" })).id).toBe(
		first.id,
	);
	expect(await completeJob(db, at(), first.id, "w1", { ok: true })).toBe(true);
	expect(job?.id).toBe(first.id);
	expect(await findActiveJob(db, "card:1")).toBeNull();

	const next = await enqueueJob(db, at(), { kind: "card", payload: 4, dedupeKey: "card:1" });
	expect(next.created).toBe(true);
	expect(next.id).not.toBe(first.id);
	expect((await getJob(db, first.id)).result).toEqual({ ok: true });
});

it("returns the winning job even if it finishes before the duplicate insert returns", async () => {
	const { db } = runtime.ctx;
	const job = { kind: "scan", dedupeKey: "scan", payload: null };
	const { id } = await enqueueJob(db, at(), job);
	await claim();
	const inserted = new Hold(InsertQueryNode.is);
	const duplicate = enqueueJob(db.withPlugin(inserted), at(), job);
	await inserted.reached;
	try {
		await completeJob(db, at(), id, "w1", { scanned: 3 });
	} finally {
		inserted.release();
	}
	expect(await duplicate).toEqual({ id, created: false });
	expect(await getJob(db, id)).toMatchObject({ status: "done", result: { scanned: 3 } });
	expect(await countJobs(db)).toEqual({ queued: 0, running: 0, done: 1, failed: 0 });
});

it("discards a late failure when another worker took over after the lease check", async () => {
	const { db } = runtime.ctx;
	const { id } = await enqueueJob(db, at(), { kind: "read", payload: null });
	await claim("w1", 1000);
	const checked = new Hold(readsTable("job"));
	const failing = failJob(db.withPlugin(checked), at(), id, "w1", {
		message: "late",
		retry: false,
	});
	await checked.reached;
	try {
		clock += 1001;
		expect((await claim("w2"))?.id).toBe(id);
	} finally {
		checked.release();
	}
	expect(await failing).toBe("lost");
	expect(await getJob(db, id)).toMatchObject({ status: "running", attempts: 2, lastError: "" });
	expect(await completeJob(db, at(), id, "w2", "read")).toBe(true);
});

it("retries a failed attempt after a growing delay and gives up when attempts run out", async () => {
	const { db } = runtime.ctx;
	const { id } = await enqueueJob(db, at(), { kind: "a", payload: null, maxAttempts: 3 });
	expect([1, 2, 3, 9].map(retryDelayMs)).toEqual([5_000, 20_000, 80_000, 600_000]);

	await claim();
	expect(await failJob(db, at(), id, "w1", { message: "busy", retry: true })).toBe("retry");
	expect(await claim()).toBeNull();
	clock += 5_000;
	expect((await claim())?.attempts).toBe(2);
	expect(await failJob(db, at(), id, "w1", { message: "busy", retry: true })).toBe("retry");
	clock += 20_000;
	expect((await claim())?.attempts).toBe(3);
	expect(await failJob(db, at(), id, "w1", { message: "still busy", retry: true })).toBe("failed");

	const job = await getJob(db, id);
	expect(job).toMatchObject({ status: "failed", attempts: 3, lastError: "still busy" });
	expect(job.finishedAt).toBe(at());
	expect(await claim()).toBeNull();
});

it("fails at once when trying again cannot help", async () => {
	const { db } = runtime.ctx;
	const { id } = await enqueueJob(db, at(), { kind: "a", payload: null });
	await claim();
	expect(await failJob(db, at(), id, "w1", { message: "no such card", retry: false })).toBe(
		"failed",
	);
	expect((await getJob(db, id)).attempts).toBe(1);
});

it("lets another worker take over a job whose worker stopped renewing its claim", async () => {
	const { db } = runtime.ctx;
	const { id } = await enqueueJob(db, at(), { kind: "a", payload: null, maxAttempts: 2 });
	expect((await claim("w1", 1_000))?.id).toBe(id);
	clock += 600;
	expect(await extendLease(db, at(), id, "w1", 1_000)).toBe(true);
	clock += 600;
	// Renewed 600 ms ago: still held.
	expect(await claim("w2", 1_000)).toBeNull();
	clock += 500;
	const taken = await claim("w2", 1_000);
	expect(taken).toMatchObject({ id, attempts: 2 });

	// The first worker has lost the job: it can neither renew, finish nor fail it.
	expect(await extendLease(db, at(), id, "w1", 1_000)).toBe(false);
	expect(await completeJob(db, at(), id, "w1", null)).toBe(false);
	expect(await failJob(db, at(), id, "w1", { message: "late", retry: true })).toBe("lost");
	expect((await getJob(db, id)).status).toBe("running");

	// The second worker dies too. Out of attempts: the job is given up, not started a third time.
	clock += 1_001;
	expect(await claim("w3", 1_000)).toBeNull();
	expect(await getJob(db, id)).toMatchObject({ status: "failed", attempts: 2 });
});

it("hands a job back on shutdown without spending the attempt", async () => {
	const { db } = runtime.ctx;
	const { id } = await enqueueJob(db, at(), { kind: "a", payload: null });
	await claim();
	await releaseJob(db, at(), id, "w1");
	expect(await getJob(db, id)).toMatchObject({ status: "queued", attempts: 0 });
	expect((await claim("w2"))?.attempts).toBe(1);
});

it("survives a restart: waiting jobs are still there", async () => {
	const { id } = await enqueueJob(runtime.ctx.db, at(), { kind: "a", payload: { cardId: "c" } });
	runtime = await runtime.reopen();
	expect(await claimJob(runtime.ctx, at(), { workerId: "w", leaseMs: 1000 })).toMatchObject({
		id,
		payload: { cardId: "c" },
	});
});

it("counts jobs by state and prunes only finished ones that are old", async () => {
	const { db } = runtime.ctx;
	const done = await enqueueJob(db, at(), { kind: "a", payload: null });
	await claim();
	await completeJob(db, at(), done.id, "w1", null);
	clock += 1000;
	const waiting = await enqueueJob(db, at(), { kind: "a", payload: null });
	expect(await countJobs(db)).toEqual({ queued: 1, running: 0, done: 1, failed: 0 });
	expect(await pruneJobs(db, new Date(clock - 5000).toISOString())).toBe(0);
	expect(await pruneJobs(db, at())).toBe(1);
	expect((await getJob(db, waiting.id)).status).toBe("queued");
});

it("tells failures worth retrying from those that are not", () => {
	expect(isRetryable(new Error("socket hang up"))).toBe(true);
	expect(isRetryable(new AppError("busy", "Database busy"))).toBe(true);
	expect(isRetryable(new AppError("upstream_timeout", "slow"))).toBe(true);
	expect(isRetryable(new AppError("rate_limited", "busy"))).toBe(true);
	expect(isRetryable(new AppError("upstream_failed", "x", { details: { reason: "server" } }))).toBe(
		true,
	);
	expect(
		isRetryable(new AppError("upstream_failed", "x", { details: { reason: "truncated" } })),
	).toBe(true);
	expect(isRetryable(new AppError("upstream_failed", "x", { details: { reason: "auth" } }))).toBe(
		false,
	);
	expect(
		isRetryable(new AppError("upstream_failed", "x", { details: { reason: "refused" } })),
	).toBe(false);
	expect(isRetryable(new AppError("not_found", "gone"))).toBe(false);
	expect(isRetryable(new AppError("not_configured", "no key"))).toBe(false);
});

it("does not repeat a request the provider turned down as such", () => {
	const turnedDown = (status: number) =>
		new AppError("upstream_failed", "x", { details: { reason: "server", status } });
	// Unknown model, unsupported field, image too large: the same request fails the same way.
	for (const status of [400, 404, 413, 422]) expect(isRetryable(turnedDown(status))).toBe(false);
	// Turned down for now only.
	for (const status of [408, 409, 425, 429]) expect(isRetryable(turnedDown(status))).toBe(true);
	for (const status of [500, 502, 503, 529]) expect(isRetryable(turnedDown(status))).toBe(true);
	// An answer that arrived (HTTP 200) but was garbled or reported a failure of its own.
	expect(
		isRetryable(
			new AppError("upstream_failed", "x", { details: { reason: "malformed", status: 200 } }),
		),
	).toBe(true);
	expect(isRetryable(turnedDown(200))).toBe(true);
});

it("reads the wait a failure asks for", () => {
	const busy = (retryAfterSeconds: unknown) =>
		new AppError("rate_limited", "busy", { details: { retryAfterSeconds } });
	expect(requestedDelayMs(busy(30))).toBe(30_000);
	expect(requestedDelayMs(busy(0.25))).toBe(250);
	// A quota that resets tomorrow does not park the job for a day.
	expect(requestedDelayMs(busy(86_400))).toBe(3_600_000);
	for (const value of [0, -5, "30", null, undefined, Number.NaN]) {
		expect(requestedDelayMs(busy(value))).toBeNull();
	}
	expect(requestedDelayMs(new AppError("rate_limited", "busy"))).toBeNull();
	expect(requestedDelayMs(new Error("socket hang up"))).toBeNull();
});

it("waits at least as long as a rate-limited provider asked for", async () => {
	const { ctx } = runtime;
	const worker = createJobWorker(
		ctx,
		{
			read: async () => {
				throw new AppError("rate_limited", "busy", { details: { retryAfterSeconds: 90 } });
			},
		},
		{ retryDelayMs: () => 1000, pollMs: 60_000 },
	);
	const job = await enqueueJob(ctx.db, at(), { kind: "read", payload: null });
	await worker.idle();
	expect(await getJob(ctx.db, job.id)).toMatchObject({
		status: "queued",
		attempts: 1,
		runAfter: new Date(clock + 90_000).toISOString(),
	});
	await worker.stop();
});

it("runs queued jobs, follow-up jobs included, and retries a passing failure", async () => {
	const { ctx } = runtime;
	const seen: string[] = [];
	let failures = 1;
	const handlers: Record<string, JobHandler> = {
		first: async (payload, run) => {
			seen.push(`first:${JSON.stringify(payload)}:${run.attempt}`);
			await enqueueJob(ctx.db, ctx.now().toISOString(), { kind: "second", payload: "next" });
			return "one";
		},
		second: async (_payload, run) => {
			seen.push(`second:${run.attempt}`);
			if (failures-- > 0) throw new AppError("upstream_timeout", "slow provider");
			return "two";
		},
		broken: async () => {
			throw new AppError("not_found", "Card not found");
		},
	};
	const worker = createJobWorker(ctx, handlers, { retryDelayMs: () => 0, pollMs: 60_000 });
	const first = await enqueueJob(ctx.db, at(), { kind: "first", payload: { a: 1 } });
	const broken = await enqueueJob(ctx.db, at(), { kind: "broken", payload: null });
	const unknown = await enqueueJob(ctx.db, at(), { kind: "nobody-handles-this", payload: null });

	await worker.idle();
	expect(seen).toEqual(['first:{"a":1}:1', "second:1", "second:2"]);
	expect(await getJob(ctx.db, first.id)).toMatchObject({ status: "done", result: "one" });
	expect(await getJob(ctx.db, broken.id)).toMatchObject({
		status: "failed",
		attempts: 1,
		lastError: "Card not found",
	});
	// A kind without a handler is left for a worker that has one.
	expect((await getJob(ctx.db, unknown.id)).status).toBe("queued");
	expect(await countJobs(ctx.db)).toEqual({ queued: 1, running: 0, done: 2, failed: 1 });
	await worker.stop();
});

it("fails a claimed job once if its handler is withdrawn during the claim", async () => {
	const { ctx } = runtime;
	const { id } = await enqueueJob(ctx.db, at(), { kind: "read", payload: null });
	const handlers: Record<string, JobHandler> = { read: async () => "saved" };
	const claimed = new Hold((node) => UpdateQueryNode.is(node) && node.returning !== undefined);
	const worker = createJobWorker({ ...ctx, db: ctx.db.withPlugin(claimed) }, handlers);
	const done = worker.idle();
	await claimed.reached;
	delete handlers.read;
	claimed.release();
	await done;
	expect(await getJob(ctx.db, id)).toMatchObject({
		status: "failed",
		attempts: 1,
		lastError: 'No handler for job kind "read"',
	});
	await worker.stop();
});

it("records a text rejection and a safe fallback for an unknown failure", async () => {
	const { ctx } = runtime;
	const worker = createJobWorker(ctx, { read: (payload) => Promise.reject(payload) });
	for (const [payload, lastError] of [
		["photo unavailable", "photo unavailable"],
		[{ status: 503 }, "Unknown error"],
	] as const) {
		const { id } = await enqueueJob(ctx.db, at(), { kind: "read", payload, maxAttempts: 1 });
		await worker.idle();
		expect(await getJob(ctx.db, id)).toMatchObject({ status: "failed", attempts: 1, lastError });
	}
	await worker.stop();
});

it("renews after an outage and aborts the old attempt once another worker holds the lease", async () => {
	const { ctx } = runtime;
	const { id } = await enqueueJob(ctx.db, at(), { kind: "read", payload: null });
	const renewed = new Hold((node) => UpdateQueryNode.is(node) && !node.returning);
	let entered: () => void;
	const running = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const worker = createJobWorker(
		{ ...ctx, db: ctx.db.withPlugin(renewed) },
		{
			read: (_payload, run) =>
				new Promise((_resolve, reject) => {
					entered();
					run.signal.addEventListener("abort", () => reject(run.signal.reason));
				}),
		},
		{ leaseMs: 3000, concurrency: 1 },
	);
	using heartbeat = vi.spyOn(queue, "extendLease");
	heartbeat.mockRejectedValueOnce(new AppError("busy", "Writer unavailable"));
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const done = worker.idle();
		await running;
		clock += 1000;
		await vi.advanceTimersByTimeAsync(1000);
		clock += 1000;
		await vi.advanceTimersByTimeAsync(1000);
		await renewed.reached;
		renewed.release();
		clock += 1001;
		expect(await claim("spare")).toBeNull();
		// The worker stalls past even its renewed lease. Let the spare take over.
		clock += 2000;
		expect(await claim("spare")).toMatchObject({ id, attempts: 2 });
		await vi.advanceTimersByTimeAsync(1000);
		await done;
		expect(await completeJob(ctx.db, at(), id, "spare", "saved")).toBe(true);
		expect(await getJob(ctx.db, id)).toMatchObject({
			status: "done",
			lastError: "",
			result: "saved",
		});
	} finally {
		renewed.release();
		await worker.stop();
		vi.useRealTimers();
	}
});

it("recovers after the database refused to record an attempt failure", async () => {
	const { ctx } = runtime;
	const { id } = await enqueueJob(ctx.db, at(), { kind: "read", payload: null });
	const worker = createJobWorker(
		ctx,
		{
			read: async (_payload, run) => {
				if (run.attempt === 1) throw new AppError("busy", "Picture unavailable");
				return "saved";
			},
		},
		{ leaseMs: 3000 },
	);
	using fail = vi.spyOn(queue, "failJob");
	fail.mockRejectedValueOnce(new AppError("busy", "Writer unavailable"));
	await worker.idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "running", attempts: 1 });
	clock += 3001;
	await worker.idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "done", attempts: 2, result: "saved" });
	await worker.stop();
});

it("waits for work that arrived after the first empty check", async () => {
	const { ctx } = runtime;
	const empty = new Hold((node) => SelectQueryNode.is(node) && !node.from);
	const reading = new Hold(readsTable("job"));
	const worker = createJobWorker(
		{ ...ctx, db: ctx.db.withPlugin(empty) },
		{
			read: async (_payload, run) => {
				await getJob(ctx.db.withPlugin(reading), run.id);
				return "saved";
			},
		},
		{ concurrency: 1 },
	);
	let idle = false;
	const done = worker.idle().then(() => {
		idle = true;
	});
	await empty.reached;
	const { id } = await enqueueJob(ctx.db, at(), { kind: "read", payload: null });
	empty.release();
	await reading.reached;
	try {
		expect((await getJob(ctx.db, id)).status).toBe("running");
		expect(idle).toBe(false);
	} finally {
		reading.release();
	}
	await done;
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "done", result: "saved" });
	await worker.stop();
});

it("starts work when told a job is waiting, and hands running work back on stop", async () => {
	const { ctx } = runtime;
	let entered: (() => void) | undefined;
	const running = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const worker = createJobWorker(
		ctx,
		{
			slow: (_payload, run) =>
				new Promise((_resolve, reject) => {
					entered?.();
					run.signal.addEventListener("abort", () => reject(run.signal.reason));
				}),
		},
		{ pollMs: 60_000 },
	);
	worker.start();
	worker.start();
	const { id } = await enqueueJob(ctx.db, at(), { kind: "slow", payload: null });
	ctx.events.publish({ type: "job" });
	await running;
	expect((await getJob(ctx.db, id)).status).toBe("running");

	await worker.stop();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "queued", attempts: 0, lastError: "" });
});

it("does not start a job it was still claiming when it was told to stop", async () => {
	const { ctx } = runtime;
	const { id } = await enqueueJob(ctx.db, at(), { kind: "work", payload: null });
	// The claim reaches the database, and its answer is kept from the worker for a while: where
	// the database is another machine, that is every claim.
	const claimed = new Hold((query) => UpdateQueryNode.is(query) && query.returning !== undefined);
	const started: string[] = [];
	const worker = createJobWorker(
		{ ...ctx, db: ctx.db.withPlugin(claimed) },
		{
			work: async (_payload, run) => {
				started.push(run.id);
			},
		},
		{ pollMs: 60_000 },
	);
	worker.start();
	await claimed.reached;
	expect((await getJob(ctx.db, id)).status).toBe("running");

	const stopped = worker.stop();
	claimed.release();
	await stopped;
	expect(started).toEqual([]);
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "queued", attempts: 0, lastError: "" });
});

it("never runs more jobs at once than its concurrency", async () => {
	const { ctx } = runtime;
	// A claim can still be verifying ownership when the first prune starts.
	// Keep both slots occupied until we have seen the claims and the handlers.
	const pruning = new Hold(DeleteQueryNode.is);
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let active = 0;
	let peak = 0;
	const worker = createJobWorker(
		{ ...ctx, db: ctx.db.withPlugin(pruning) },
		{
			work: async () => {
				active += 1;
				peak = Math.max(peak, active);
				await held;
				active -= 1;
			},
		},
		{ concurrency: 2, pollMs: 60_000 },
	);
	for (let index = 0; index < 7; index++) {
		await enqueueJob(ctx.db, at(), { kind: "work", payload: index });
		clock += 1;
	}
	const done = worker.idle();
	await pruning.reached;
	try {
		expect(await countJobs(ctx.db)).toEqual({ queued: 5, running: 2, done: 0, failed: 0 });
		await vi.waitFor(() => expect(active).toBe(2));
	} finally {
		release();
		pruning.release();
		await done;
		await worker.stop();
	}
	expect(peak).toBe(2);
	expect(await countJobs(ctx.db)).toEqual({ queued: 0, running: 0, done: 7, failed: 0 });
});
