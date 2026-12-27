import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPassphrase, completeSetup, issueSetupCode } from "../../src/server/auth/setup.ts";
import type { DatabaseHandle } from "../../src/server/db/connect.ts";
import { startupTransaction } from "../../src/server/db/util.ts";
import {
	adjustCardImage,
	createCard,
	getCard,
	setCardSide,
} from "../../src/server/domain/cards.ts";
import { getPerson, savePerson } from "../../src/server/domain/people.ts";
import { createCardWork } from "../../src/server/domain/pipeline.ts";
import { askReviewItem } from "../../src/server/domain/review.ts";
import { createEventBus } from "../../src/server/events.ts";
import { claimJob, enqueueJob, type Job } from "../../src/server/jobs/queue.ts";
import { signedInApp, TEST_COST } from "../helpers/http.ts";
import { renderTestCard } from "../helpers/images.ts";
import { wangDaming } from "../helpers/people.ts";
import {
	createTestRuntime,
	openSecondDatabase,
	TEST_DIALECT,
	type TestRuntime,
} from "../helpers/runtime.ts";
import { withSqliteWriter } from "../helpers/sqlite.ts";
import { Rendezvous, readsTable } from "../helpers/staging.ts";

/**
 * Two things at the same moment.
 *
 * SQLite runs one transaction at a time, and the code above it leans on that: it reads, decides
 * and writes inside a transaction and expects nothing to change in between. Postgres runs
 * transactions side by side unless it is told otherwise. Every test here sends real statements
 * down separate connections at once and has to come out the same on both databases.
 */

const at = "2026-12-26T00:00:00.000Z";
const later = (ms: number): string => new Date(Date.parse(at) + ms).toISOString();

let runtime: TestRuntime;
/** Further connections to the same records: what other processes of the installation hold. */
let others: DatabaseHandle[];

beforeEach(async () => {
	runtime = await createTestRuntime();
	others = [];
});
afterEach(async () => {
	await Promise.all(others.map((other) => other.close()));
	await runtime.dispose();
});

async function connect(count: number): Promise<DatabaseHandle[]> {
	for (let index = 0; index < count; index++) {
		others.push(await openSecondDatabase(runtime.dataDir));
	}
	return others;
}

describe("transactions that meet", () => {
	/**
	 * The records of the runtime, for callers that are made to meet: each reads the given table,
	 * waits for the other to have read it too, and only then goes on to write.
	 */
	const meetingAt = (table: string) => runtime.ctx.db.withPlugin(new Rendezvous(readsTable(table)));

	it("lets one of two people who enter the setup code together set the passphrase", async () => {
		const code = await issueSetupCode(runtime.ctx.db, at);
		const db = meetingAt("auth_secret");
		const passphrases = ["the first of them to arrive", "the second of them to arrive"];
		const outcomes = await Promise.allSettled(
			passphrases.map((passphrase) => completeSetup(db, at, { code, passphrase }, TEST_COST)),
		);

		const won = outcomes.findIndex((outcome) => outcome.status === "fulfilled" && outcome.value);
		expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
		expect(won).toBeGreaterThanOrEqual(0);
		expect(outcomes[1 - won]).toMatchObject({
			status: "rejected",
			reason: { code: "conflict", details: { reason: "already_set_up" } },
		});
		// The installation belongs to the one who was told so, not to whoever wrote last.
		expect(await checkPassphrase(db, passphrases[won] ?? "")).toBe(true);
		expect(await checkPassphrase(db, passphrases[1 - won] ?? "")).toBe(false);
	});

	it("asks a question once when it is asked twice together", async () => {
		const db = meetingAt("review_item");
		const question = {
			kind: "tag_suggestion" as const,
			subjectKey: "tag_suggestion:someone",
			payload: { tags: [] },
		};
		const asked = await Promise.all(
			[1, 2].map(() => db.transaction().execute((tx) => askReviewItem(tx, at, question))),
		);

		expect(asked.map((answer) => answer.asked).sort()).toEqual([false, true]);
		expect(asked[0]?.id).toBe(asked[1]?.id);
		const stored = await db.selectFrom("review_item").select(["id", "status"]).execute();
		expect(stored).toEqual([{ id: asked[0]?.id, status: "open" }]);
	});

	it("counts both of two changes to a card's pictures that start from the same revision", async () => {
		const card = await createCard(runtime.ctx, { front: await renderTestCard() });
		const ctx = { ...runtime.ctx, db: meetingAt("card") };
		await Promise.all([
			adjustCardImage(ctx, card.id, "front", { quad: null, rotation: 90 }, "owner"),
			adjustCardImage(ctx, card.id, "front", { quad: null, rotation: 180 }, "owner"),
		]);

		// Two changes are two revisions, each with work queued for it. Had both started from
		// revision 0 and both written revision 1, the pictures would be worked on once for two
		// changes, by a job that may have seen either.
		const stored = await runtime.ctx.db
			.selectFrom("card")
			.select("image_rev")
			.where("id", "=", card.id)
			.executeTakeFirstOrThrow();
		expect(stored.image_rev).toBe(2);
		const queued = await runtime.ctx.db.selectFrom("job").select("dedupe_key").execute();
		expect(queued.map((job) => job.dedupe_key).sort()).toEqual(
			[0, 1, 2].map((rev) => `card.prepare:${card.id}:${rev}`),
		);
	});

	it("keeps one back when two are added to a card together", async () => {
		const card = await createCard(runtime.ctx, { front: await renderTestCard() });
		const backs = [
			await renderTestCard({ lines: ["One back"] }),
			await renderTestCard({ lines: ["Another back"] }),
		];
		const ctx = { ...runtime.ctx, db: meetingAt("card") };
		await Promise.all(backs.map((back) => setCardSide(ctx, card.id, "back", back, "owner")));

		const sides = await runtime.ctx.db
			.selectFrom("card_image")
			.select("side")
			.where("card_id", "=", card.id)
			.execute();
		expect(sides.map((row) => row.side).sort()).toEqual(["back", "front"]);
		const stored = await runtime.ctx.db
			.selectFrom("card")
			.select("image_rev")
			.where("id", "=", card.id)
			.executeTakeFirstOrThrow();
		expect(stored.image_rev).toBe(2);
	});

	it("makes one card of a capture that arrives twice together", async () => {
		const { ctx } = runtime;
		const front = await renderTestCard();
		const sent = await Promise.all([
			createCard(ctx, { front, clientKey: "capture-0001" }),
			createCard(ctx, { front, clientKey: "capture-0001" }),
		]);

		expect(sent[0].id).toBe(sent[1].id);
		expect(sent.map((card) => card.created).sort()).toEqual([false, true]);
		expect(await ctx.db.selectFrom("card").select("id").execute()).toEqual([{ id: sent[0].id }]);
		expect(await ctx.db.selectFrom("card_image").select("card_id").execute()).toHaveLength(1);
		expect(await ctx.db.selectFrom("job").select("id").execute()).toHaveLength(1);
	});

	it("queues one job for a key that is queued eight times together", async () => {
		const { db } = runtime.ctx;
		const job = { kind: "sample", payload: { n: 1 }, dedupeKey: "sample:1" };
		// Half of them in a transaction of their own, as a capture queues its work; half as single
		// statements, as the check at start does.
		const queued = await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				index % 2 === 0
					? enqueueJob(db, at, job)
					: db.transaction().execute((tx) => enqueueJob(tx, at, job)),
			),
		);

		expect(queued.filter((result) => result.created)).toHaveLength(1);
		expect(new Set(queued.map((result) => result.id)).size).toBe(1);
		expect(await db.selectFrom("job").select("id").execute()).toHaveLength(1);
	});
});

describe("workers that claim at the same moment", () => {
	/** Ten claimers on each of three sets of connections: three processes, thirty workers. */
	async function claimers(): Promise<{ id: string; claim(at: string): Promise<Job | null> }[]> {
		const handles = await connect(3);
		// Every connection is opened before the race, so that the claims leave at the same moment.
		await Promise.all(
			handles.flatMap((handle) =>
				Array.from({ length: 10 }, () => handle.db.selectFrom("job").select("id").execute()),
			),
		);
		return handles.flatMap((handle, process) =>
			Array.from({ length: 10 }, (_, worker) => {
				const id = `process-${process}-worker-${worker}`;
				return {
					id,
					claim: (when: string) => claimJob(handle, when, { workerId: id, leaseMs: 60_000 }),
				};
			}),
		);
	}

	async function enqueue(count: number): Promise<string[]> {
		const ids: string[] = [];
		for (let n = 0; n < count; n++) {
			ids.push((await enqueueJob(runtime.ctx.db, at, { kind: "sample", payload: { n } })).id);
		}
		return ids;
	}

	const stored = () =>
		runtime.ctx.db
			.selectFrom("job")
			.select(["id", "status", "attempts", "locked_by"])
			.orderBy("id")
			.execute();

	it("gives each of thirty claimers a job of its own when thirty are due", async () => {
		const ids = await enqueue(30);
		const workers = await claimers();
		const claimed = await Promise.all(workers.map((worker) => worker.claim(later(1))));

		// Nobody comes back empty-handed because the job it reached for went to someone else, and
		// nobody is handed a job that someone else was handed.
		expect(claimed.filter((job) => job === null)).toEqual([]);
		expect(claimed.map((job) => job?.id).sort()).toEqual([...ids].sort());
		const holder = new Map(claimed.map((job, index) => [job?.id, workers[index]?.id]));
		expect(await stored()).toEqual(
			ids.map((id) => ({ id, status: "running", attempts: 1, locked_by: holder.get(id) })),
		);
	});

	it("hands out a long queue exactly once to claimers that keep asking", async () => {
		const ids = await enqueue(240);
		const workers = await claimers();
		const taken: string[] = [];
		await Promise.all(
			workers.map(async (worker) => {
				for (let job = await worker.claim(later(1)); job !== null; ) {
					taken.push(job.id);
					job = await worker.claim(later(1));
				}
			}),
		);

		expect(taken).toHaveLength(ids.length);
		expect([...new Set(taken)].sort()).toEqual([...ids].sort());
		const rows = await stored();
		expect(rows.filter((row) => row.status !== "running" || row.attempts !== 1)).toEqual([]);
	});

	it("takes over each abandoned job once", async () => {
		const ids = await enqueue(30);
		for (const _ of ids) {
			await claimJob(runtime.ctx, later(1), { workerId: "gone", leaseMs: 1_000 });
		}
		const workers = await claimers();
		// Two seconds on, every claim of the worker that went away has run out.
		const claimed = await Promise.all(workers.map((worker) => worker.claim(later(2_000))));

		expect(claimed.map((job) => job?.id).sort()).toEqual([...ids].sort());
		const holder = new Map(claimed.map((job, index) => [job?.id, workers[index]?.id]));
		expect(await stored()).toEqual(
			ids.map((id) => ({ id, status: "running", attempts: 2, locked_by: holder.get(id) })),
		);
	});
});

describe.skipIf(TEST_DIALECT !== "sqlite")("waiting for the SQLite writer", () => {
	const busyMs = 200;

	// The other process holds the lock for holdMs, which also ends a regression that retries
	// forever. A bounded wait gives up long before that; only startup should still be waiting.
	async function withWriter(run: () => Promise<void>, holdMs = 10 * busyMs) {
		const { db, databaseLocation } = runtime.ctx;
		await sql`pragma busy_timeout = ${sql.lit(busyMs)}`.execute(db);
		return withSqliteWriter(databaseLocation, run, holdMs);
	}

	it("returns 503 busy after one role merge timeout without changing the person", async () => {
		const { ctx } = runtime;
		const client = await signedInApp(runtime);
		const saved = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
		const [kept, merged] = saved.identities;
		if (!kept || !merged) throw new Error("Expected two roles");
		using log = vi.spyOn(ctx.log, "error");
		using warn = vi.spyOn(ctx.log, "warn");
		const elapsed = await withWriter(async () => {
			const response = await client.request(`/api/people/${saved.id}/identities/${kept.id}/merge`, {
				method: "POST",
				body: JSON.stringify({ mergedId: merged.id, baseUpdatedAt: saved.updatedAt }),
			});
			expect(response.status).toBe(503);
			expect(response.headers.get("Retry-After")).toBe("3");
			expect(await response.json()).toEqual({
				error: {
					code: "busy",
					message: "Another My Network process is writing to the database. Try again in a moment.",
					details: { retryAfterSeconds: 3 },
				},
			});
			expect(log).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith("database busy", { method: "POST" });
		});
		expect(elapsed).toBeGreaterThanOrEqual(busyMs - 10);
		expect(elapsed).toBeLessThan(10 * busyMs);
		expect(await getPerson(ctx.db, saved.id)).toEqual(saved);
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("id")
				.where("action", "=", "merge_identity")
				.execute(),
		).toEqual([]);
	});

	it("logs a busy periodic check after one timeout and settles the card next round", async () => {
		const { ctx } = runtime;
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const work = createCardWork(ctx, { reconcileMs: 1000, pollMs: 60_000 });
		try {
			await work.start();
			await work.idle();
			// Another process left a waiting card whose job has already ended.
			const card = await createCard(
				{ ...ctx, events: createEventBus() },
				{ front: await renderTestCard() },
			);
			await ctx.db.updateTable("job").set({ status: "failed" }).execute();
			using log = vi.spyOn(ctx.log, "error");
			const elapsed = await withWriter(async () => {
				await vi.advanceTimersByTimeAsync(1000);
				expect(log).toHaveBeenCalledWith("cards could not be checked against the queue", {
					error: expect.objectContaining({ code: "SQLITE_BUSY" }),
				});
			});
			expect(elapsed).toBeGreaterThanOrEqual(busyMs - 10);
			expect(elapsed).toBeLessThan(10 * busyMs);
			expect((await getCard(ctx.db, card.id)).processStatus).toBe("queued");
			await vi.advanceTimersByTimeAsync(1000);
			await work.idle();
			expect((await getCard(ctx.db, card.id)).processStatus).toBe("failed");
			expect(log).toHaveBeenCalledOnce();
		} finally {
			await work.stop();
			vi.useRealTimers();
		}
	});

	it("keeps waiting at startup and commits after the writer releases the lock", async () => {
		const { db } = runtime.ctx;
		const elapsed = await withWriter(async () => {
			await startupTransaction(db, (tx) =>
				tx
					.insertInto("setting")
					.values({ key: "counter", value_json: "1", updated_at: at })
					.execute(),
			);
		}, 2 * busyMs);
		expect(elapsed).toBeGreaterThanOrEqual(2 * busyMs);
		expect(
			await db.selectFrom("setting").select("value_json").where("key", "=", "counter").execute(),
		).toEqual([{ value_json: "1" }]);
	});
});

// SQLite's deferred transactions cannot both upgrade their snapshots to writers.
describe.skipIf(TEST_DIALECT !== "postgres")("processes that share a Postgres schema", () => {
	it("run their transactions one at a time", async () => {
		const [first, second] = await connect(2);
		if (first === undefined || second === undefined) throw new Error("no second connection");
		await runtime.ctx.db
			.insertInto("setting")
			.values({ key: "counter", value_json: "0", updated_at: at })
			.execute();

		// Each reads the number, gives the other every chance to read it too, and writes one more.
		const addOne = (handle: DatabaseHandle) =>
			handle.db.transaction().execute(async (tx) => {
				const row = await tx
					.selectFrom("setting")
					.select("value_json")
					.where("key", "=", "counter")
					.executeTakeFirstOrThrow();
				await new Promise((resolve) => setTimeout(resolve, 50));
				await tx
					.updateTable("setting")
					.set({ value_json: String(Number(row.value_json) + 1) })
					.where("key", "=", "counter")
					.execute();
			});
		await Promise.all([addOne(first), addOne(second), addOne(first), addOne(second)]);

		const counter = await runtime.ctx.db
			.selectFrom("setting")
			.select("value_json")
			.where("key", "=", "counter")
			.executeTakeFirstOrThrow();
		expect(counter.value_json).toBe("4");
	});

	it("leave a transaction that fails without a trace, and the next one free to run", async () => {
		const { db } = runtime.ctx;
		await expect(
			db.transaction().execute(async (tx) => {
				await tx
					.insertInto("setting")
					.values({ key: "half", value_json: "1", updated_at: at })
					.execute();
				await sql`select 1 / 0`.execute(tx);
			}),
		).rejects.toThrow(/division by zero/);

		expect(
			await db.selectFrom("setting").select("key").where("key", "=", "half").execute(),
		).toEqual([]);
		await db
			.transaction()
			.execute((tx) =>
				tx
					.insertInto("setting")
					.values({ key: "whole", value_json: "1", updated_at: at })
					.execute(),
			);
		expect(
			await db.selectFrom("setting").select("key").where("key", "in", ["half", "whole"]).execute(),
		).toEqual([{ key: "whole" }]);
	});
});
