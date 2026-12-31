import { beforeEach, expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { newId } from "../../shared/ids.ts";
import * as transactions from "../db/util.ts";
import { savePerson } from "../domain/people.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";

const fixture = googleFixture({ restoreMocks: true });

async function send() {
	const { ctx } = fixture();
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const { last } = await googleStatus(ctx);
	expect(last?.jobId).toBe(id);
	return last;
}

beforeEach(async () => {
	const { ctx, connect } = fixture();
	await connect();
	await savePerson(ctx, null, { edit: person({ latin: "First" }), baseUpdatedAt: null }, "owner");
	const row = await ctx.db.selectFrom("person").selectAll().executeTakeFirstOrThrow();
	await ctx.db
		.insertInto("person")
		.values(
			Array.from({ length: 199 }, (_, i) => ({ ...row, id: newId(), name_latin: `Contact ${i}` })),
		)
		.execute();
	expect(await send()).toMatchObject({ created: 200, failed: 0 });
	await ctx.db.updateTable("person").set({ note: "Changed" }).execute();
});

function traceWrites() {
	const writes: string[][] = [];
	const { writeTransaction } = transactions;
	vi.spyOn(transactions, "writeTransaction").mockImplementation((db, work) =>
		writeTransaction(db, async (tx) => {
			const queries: string[] = [];
			writes.push(queries);
			return work(
				tx.withPlugin({
					transformQuery({ node, queryId }) {
						queries.push(tx.getExecutor().compileQuery(node, queryId).sql);
						return node;
					},
					async transformResult({ result }) {
						return result;
					},
				}),
			);
		}),
	);
	return () => writes.filter((queries) => queries.some((query) => query.includes("google_link")));
}

it("confirms 200 changed contacts with a single link write", async () => {
	const batches = traceWrites();
	expect(await send()).toMatchObject({ updated: 200, failed: 0 });
	const writes = batches();
	// Expired delete keys and stopped extras, then planning, staging and confirmation.
	expect(writes).toHaveLength(4);
	expect(writes.map((queries) => queries.length)).toEqual([2, 1, 3, 4]);
	expect(
		writes.flat().filter((query) => /update (?:"[^"]+"\.)?"google_link"/.test(query)),
	).toHaveLength(1);
});

it("batches renames and 200 questions, preserving open dates and reopening resolved conflicts", async () => {
	const {
		ctx,
		control: { google },
		advance,
	} = fixture();
	const names = [...google.contacts.keys()];
	for (const name of names.slice(0, 100)) google.deleteContact(name);
	for (const name of names.slice(100))
		google.edit(google.rename(name), { biographies: [{ value: "Remote edit" }] });
	const questions = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
	const batches = traceWrites();
	expect(await send()).toMatchObject({ conflicts: 200, failed: 0 });
	// Expired delete keys and stopped extras first. Then ownership, rename and dismiss,
	// two error stamps, two supersessions, two contributor reads and three inserts.
	const [cleanup, batch, ...rest] = batches();
	expect(rest).toHaveLength(0);
	expect(cleanup?.length).toBe(2);
	expect(batch?.length).toBe(12);
	const original = await questions();
	expect(original).toHaveLength(200);
	expect(original.filter((row) => row.kind === "google_deleted")).toHaveLength(100);
	expect(original.filter((row) => row.kind === "google_conflict")).toHaveLength(100);
	advance(1000);
	expect(await send()).toMatchObject({ conflicts: 200, failed: 0 });
	expect(await questions()).toEqual(original);
	// Matching edits still resolve without a write. A local revert alone now asks about the remote note.
	await ctx.db.updateTable("person").set({ note: "Remote edit" }).execute();
	expect(await send()).toMatchObject({ updated: 100, conflicts: 100, failed: 0 });
	const closed = await questions();
	expect(closed.filter((row) => row.status === "resolved")).toHaveLength(100);
	advance(1000);
	for (const name of google.contacts.keys())
		google.edit(name, { biographies: [{ value: "New remote edit" }] });
	await ctx.db.updateTable("person").set({ note: "Changed" }).execute();
	expect(await send()).toMatchObject({ conflicts: 200, failed: 0 });
	const reopened = await questions();
	expect(reopened).toEqual(
		original.map((row, index) => {
			if (row.kind !== "google_conflict") return row;
			const payload = JSON.parse(row.payload_json);
			const refreshed = JSON.parse(reopened[index]?.payload_json ?? "{}");
			const { revision } = refreshed;
			expect(refreshed).toMatchObject({
				resourceName: payload.resourceName,
				mine: payload.mine,
				google: { notes: "New remote edit" },
				deferred: false,
			});
			expect(revision > payload.revision).toBe(true);
			return {
				...row,
				created_at: ctx.now().toISOString(),
				payload_json: expect.any(String),
			};
		}),
	);
});
