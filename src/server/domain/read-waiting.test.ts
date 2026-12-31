import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { measureReads } from "../../../test/helpers/staging.ts";
import { waitingDrafts } from "../../../test/helpers/waiting.ts";
import { aiLimitsSchema } from "../../shared/api.ts";
import { emptyDraft } from "../../shared/extraction.ts";
import { newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import * as transactions from "../db/util.ts";
import { enqueueRead } from "./card-queue.ts";
import { countUnreadCards, readWaitingCards } from "./cards.ts";
import { writeSetting } from "./settings.ts";

let runtime: TestRuntime;
let ctx: AppContext;
const batch = 150;
beforeEach(async () => {
	runtime = await createTestRuntime();
	ctx = runtime.ctx;
});
afterEach(async () => {
	vi.restoreAllMocks();
	await runtime.dispose();
});
const read = (includeFailed = false) => readWaitingCards(ctx, { includeFailed });
async function queued() {
	const jobs = await ctx.db
		.selectFrom("job")
		.select("payload_json")
		.where("kind", "=", "card.read")
		.orderBy("id")
		.execute();
	return jobs.map((row) => JSON.parse(row.payload_json).cardId);
}

it.each([batch, batch + 1, 450])("commits %i drafts in ID order once per batch", async (count) => {
	const ids = await waitingDrafts(runtime, count);
	const events: string[] = [];
	ctx.events.subscribe((e) => {
		if (e.type === "card") events.push(e.cardId);
		if (e.type === "job") events.push("job");
	});
	// Count the writer connections only. The read snapshot has its own connection.
	const sizes: number[] = [];
	const monitor = measureReads("card", (size) => sizes.push(size));
	ctx = {
		...ctx,
		db: ctx.db.withPlugin(monitor),
		withSnapshot: (work) =>
			runtime.ctx.withSnapshot((snapshot) => work(snapshot.withPlugin(monitor))),
	};
	const writers = vi.spyOn(ctx.db, "transaction");
	const connections = vi.spyOn(ctx.db, "connection");
	const result = await read();
	const commits = writers.mock.calls.length + connections.mock.calls.length;
	expect(result).toBe(count);
	expect(await queued()).toEqual(ids);
	expect(commits).toBe(Math.ceil(count / batch));
	expect(Math.max(...sizes)).toBe(batch);
	expect(events).toEqual(transactions.chunk(ids, batch).flatMap((part) => [...part, "job"]));
});

it("freezes eligibility and rechecks each draft after the preceding commit", async () => {
	const ids = await waitingDrafts(runtime, batch + 11);
	const [confirmed, pending, changed, edited, retaken, unready, failed, late, active, withdrawn] =
		ids.slice(batch);
	expect.assert(
		confirmed &&
			pending &&
			changed &&
			edited &&
			retaken &&
			unready &&
			failed &&
			late &&
			active &&
			withdrawn,
	);
	const { db } = ctx;
	await db
		.updateTable("card")
		.set({ extraction_status: "failed" })
		.where("id", "=", late)
		.execute();
	const execute = transactions.writeTransaction;
	vi.spyOn(transactions, "writeTransaction").mockImplementationOnce(async (db, run) => {
		const result = await execute(db, run);
		const template = await db
			.selectFrom("card")
			.selectAll()
			.where("id", "=", confirmed)
			.executeTakeFirstOrThrow();
		await db
			.insertInto("card")
			.values({ ...template, id: newId() })
			.execute();
		await db.updateTable("card").set({ status: "confirmed" }).where("id", "=", confirmed).execute();
		await db
			.updateTable("card")
			.set({ extraction_status: "pending" })
			.where("id", "=", pending)
			.execute();
		await enqueueRead(db, template.updated_at, pending, template.image_rev);
		await db
			.updateTable("card")
			.set({ updated_at: "2030-01-01T00:00:00.000Z" })
			.where("id", "=", changed)
			.execute();
		// An edit in the same millisecond has the same timestamp.
		await db
			.updateTable("card")
			.set({ draft_json: JSON.stringify(emptyDraft()) })
			.where("id", "=", edited)
			.execute();
		await db.updateTable("card").set({ image_rev: 1 }).where("id", "=", retaken).execute();
		await db
			.updateTable("card")
			.set({ process_status: "queued" })
			.where("id", "=", unready)
			.execute();
		await db
			.updateTable("card")
			.set({ extraction_status: "failed" })
			.where("id", "=", failed)
			.execute();
		await db
			.updateTable("card")
			.set({ extraction_status: "skipped" })
			.where("id", "=", late)
			.execute();
		await enqueueRead(db, template.updated_at, active, template.image_rev);
		await db
			.updateTable("card")
			.set({ extraction_status: "not_requested" })
			.where("id", "=", withdrawn)
			.execute();
		return result;
	});
	expect(await read()).toBe(batch + 1);
	expect(await queued()).toEqual([...ids.slice(0, batch), pending, active, ids.at(-1)]);
	expect(
		(
			await db
				.selectFrom("card")
				.select("id")
				.where("extraction_status", "=", "pending")
				.orderBy("id")
				.execute()
		).map((r) => r.id),
	).toEqual([...ids.slice(0, batch), pending, ids.at(-1)]);
});

it("rolls back a failed second batch and publishes only committed jobs before retry", async () => {
	const ids = await waitingDrafts(runtime, 450);
	await ctx.db
		.updateTable("card")
		.set({ extraction_status: "failed" })
		.where("id", "=", ids.at(-1) ?? "")
		.execute();
	const events: string[] = [];
	ctx.events.subscribe((e) => {
		if (e.type === "card") events.push(e.cardId);
		if (e.type === "job") events.push("job");
	});
	const execute = transactions.writeTransaction;
	vi.spyOn(transactions, "writeTransaction")
		.mockImplementationOnce(execute)
		.mockImplementationOnce((db, run) =>
			execute(db, async (tx) => {
				await run(tx);
				throw new Error("interrupt before commit");
			}),
		);
	await expect(read(true)).rejects.toThrow("interrupt before commit");
	expect(await queued()).toEqual(ids.slice(0, batch));
	expect(events).toEqual([...ids.slice(0, batch), "job"]);
	expect(await countUnreadCards(ctx.db)).toEqual({ skipped: 449 - batch, failed: 1 });
	expect(await read(true)).toBe(450 - batch);
	expect(await read(true)).toBe(0);
	expect(await queued()).toEqual(ids);
});

it.each(["calls", "tokens"])("explains insufficient %s for 151 cards", async (which) => {
	await waitingDrafts(runtime, batch + 1);
	const client = await signedInApp(runtime);
	await writeSetting(
		ctx.db,
		ctx.now().toISOString(),
		"aiLimits",
		aiLimitsSchema.parse(which === "calls" ? { monthlyCalls: batch } : { monthlyTokens: batch }),
	);
	const response = await client.request("/api/cards/read-waiting", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ includeFailed: false }),
	});
	expect(response.status).toBe(429);
	expect(await queued()).toEqual([]);
	expect(await countUnreadCards(ctx.db)).toEqual({ skipped: batch + 1, failed: 0 });
	expect(await ctx.db.selectFrom("ai_usage").select("id").execute()).toEqual([]);
	expect(await response.json()).toEqual({
		error: {
			code: "quota_exceeded",
			message:
				which === "calls"
					? "Not enough AI quota left this month for 151 cards (0/150 calls used). Try fewer cards or raise the limit."
					: "Not enough AI quota left this month for 151 cards (0/150 tokens used). Each card needs at least one token. Try fewer cards or raise the limit.",
			details: {
				which,
				limit: batch,
				usage: 0,
				resetsAt: expect.any(String),
				selectedCards: batch + 1,
			},
		},
	});
});

it("advances over a fully withdrawn page without announcing jobs", async () => {
	const ids = await waitingDrafts(runtime, batch * 2 + 1);
	const execute = transactions.writeTransaction;
	vi.spyOn(transactions, "writeTransaction").mockImplementationOnce(async (db, run) => {
		const result = await execute(db, run);
		await db
			.updateTable("card")
			.set({ extraction_status: "not_requested" })
			.where("id", "in", ids.slice(batch, 2 * batch))
			.execute();
		return result;
	});
	const publish = vi.spyOn(ctx.events, "publish");
	expect(await read(true)).toBe(batch + 1);
	expect(await queued()).toEqual([...ids.slice(0, batch), ids.at(-1)]);
	expect(publish.mock.calls.filter(([event]) => event.type === "job")).toHaveLength(2);
});
