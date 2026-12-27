import { afterEach, expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { newId } from "../../shared/ids.ts";
import * as transactions from "../db/util.ts";
import { archivePerson } from "../domain/lifecycle.ts";
import { currentPersonId, mergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";
import * as lease from "./lease.ts";
import * as mapping from "./mapping.ts";
import { readMergedState } from "./merged.ts";
import * as updateWrites from "./update-writes.ts";

const fixture = googleFixture({ restoreMocks: true });
afterEach(() => {
	vi.useRealTimers();
});

async function send() {
	const { ctx } = fixture();
	const { id } = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	await googleWorker(ctx).idle();
	const { last } = await googleStatus(ctx);
	expect(last?.jobId).toBe(id);
	return last;
}

async function add(latin: string) {
	const { ctx } = fixture();
	return (await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner"))
		.id;
}

function link(id: string) {
	return fixture()
		.ctx.db.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", id)
		.executeTakeFirstOrThrow();
}

function question() {
	return fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_conflict")
		.executeTakeFirstOrThrow();
}

async function setupPair() {
	const { ctx, connect } = fixture();
	await connect();
	const first = await add("First");
	const second = await add("Second");
	expect(await send()).toMatchObject({ created: 2 });
	await ctx.db.updateTable("person").set({ note: "My version" }).execute();
	return [await link(first), await link(second)] as const;
}

function beforeWrite(when: () => boolean, run: () => Promise<void>) {
	const { writeTransaction } = transactions;
	const pause = vi.spyOn(transactions, "writeTransaction").mockImplementation(async (db, work) => {
		if (when()) {
			pause.mockRestore();
			await run();
		}
		return writeTransaction(db, work);
	});
}

function afterComparison(run: () => Promise<void>) {
	const compare = vi.spyOn(mapping, "compare");
	beforeWrite(() => compare.mock.calls.length > 0, run);
}

function expire() {
	fixture().advance(46_000);
	vi.advanceTimersByTime(46_000);
}

async function conflict() {
	const { ctx, control } = fixture();
	const [first, second] = await setupPair();
	control.google.edit(first.resource_name, { biographies: [{ value: "Other version" }] });
	expect(await send()).toMatchObject({ conflicts: 1, updated: 1 });
	const q = await question();
	const { hash, etag } = reviewPayload(q, "google_conflict");
	await ctx.db
		.updateTable("person")
		.set({ note: "New note" })
		.where("id", "=", second.person_id)
		.execute();
	return {
		first,
		second,
		answer: (decision: "later" | "keep_google") =>
			answerReviewItem(ctx, q.id, { action: "google_conflict", decision, etag, hash }, "owner"),
	};
}

it.each(["later", "keep_google"] as const)(
	"preserves %s after lease expires between comparison and transaction",
	async (decision) => {
		const { first, second, answer } = await conflict();
		// The second contact would advance its baseline without a Google mutation.
		fixture().control.google.edit(second.resource_name, { biographies: [{ value: "New note" }] });
		const previous = await link(second.person_id);
		let answered: Awaited<ReturnType<typeof question>> | undefined;
		let saved: typeof first | undefined;
		vi.useFakeTimers({ toFake: ["performance"] });
		afterComparison(async () => {
			expire();
			await answer(decision);
			answered = await question();
			saved = await link(first.person_id);
		});
		expect(await send()).toMatchObject({ reason: "google_busy" });
		const current = await question();
		expect(current).toEqual(answered);
		expect(current.status).toBe(decision === "later" ? "open" : "resolved");
		expect(reviewPayload(current, "google_conflict").deferred).toBe(decision === "later");
		expect(await link(first.person_id)).toEqual(saved);
		expect(await link(second.person_id)).toEqual(previous);
	},
);

it.each(["later", "keep_google"] as const)(
	"skips only the contact answered with %s while the lease is still held",
	async (decision) => {
		const { first, answer } = await conflict();
		let answered: Awaited<ReturnType<typeof question>> | undefined;
		let saved: typeof first | undefined;
		afterComparison(async () => {
			// Run the real answer under the send's lease to isolate snapshot validation.
			vi.spyOn(lease, "exclusiveGoogle").mockImplementationOnce((_, work) => work());
			await answer(decision);
			expect(lease.currentGoogleLease()?.signal.aborted).toBe(false);
			answered = await question();
			saved = await link(first.person_id);
		});
		expect(await send()).toMatchObject({ skipped: 1, updated: 1, conflicts: 0, error: null });
		expect(await question()).toEqual(answered);
		expect(await link(first.person_id)).toEqual(saved);
		expect(await send()).toMatchObject({ skipped: decision === "later" ? 1 : 0, conflicts: 0 });
	},
);

it("skips a contact answered before a rename batch reads the link state", async () => {
	const { control } = fixture();
	const { first, second, answer } = await conflict();
	// A renamed contact makes the batch read every link before it compares.
	control.google.rename(second.resource_name);
	const { readUpdateState } = updateWrites;
	let answered: Awaited<ReturnType<typeof question>> | undefined;
	vi.spyOn(updateWrites, "readUpdateState").mockImplementationOnce(async (db, names) => {
		vi.spyOn(lease, "exclusiveGoogle").mockImplementationOnce((_, work) => work());
		await answer("later");
		answered = await question();
		return readUpdateState(db, names);
	});
	expect(await send()).toMatchObject({ skipped: 1, updated: 1, conflicts: 0, error: null });
	expect(answered && reviewPayload(answered, "google_conflict").deferred).toBe(true);
	expect(await question()).toEqual(answered);
	expect((await link(second.person_id)).resource_name).not.toBe(second.resource_name);
	expect((await link(first.person_id)).etag).toBe(first.etag);
});

it("keeps an archived contact's dismissal while sending the other contact", async () => {
	const { ctx } = fixture();
	const { first } = await conflict();
	afterComparison(() => archivePerson(ctx, first.person_id, "owner"));
	expect(await send()).toMatchObject({ skipped: 1, updated: 1, conflicts: 0, failed: 0 });
	expect(await question()).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ reason: "archived" }),
	});
});

it.each(["etag", "baseline_json"] as const)(
	"skips a prepared update when only the link's %s changes",
	async (field) => {
		const { ctx, control } = fixture();
		const [first] = await setupPair();
		const value = field === "etag" ? "new-version" : "{}";
		afterComparison(async () => {
			await ctx.db
				.updateTable("google_link")
				.set({ [field]: value })
				.where("person_id", "=", first.person_id)
				.execute();
		});
		expect(await send()).toMatchObject({ skipped: 1, updated: 1, failed: 0 });
		expect(await link(first.person_id)).toEqual({ ...first, [field]: value });
		expect(control.google.contacts.get(first.resource_name)?.etag).toBe(first.etag);
	},
);

it("retries a refused rename after dismissing its own obsolete conflict", async () => {
	const { control } = fixture();
	const { first } = await conflict();
	const name = control.google.rename(first.resource_name);
	control.google.edit(name, { biographies: [] });
	control.enqueue({}, {}, {}, { status: 412 });
	expect(await send()).toMatchObject({ updated: 2, skipped: 0, failed: 0 });
	expect((await question()).status).toBe("dismissed");
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([{ value: "My version" }]);
	expect(
		control.requests
			.filter((request) => request.path === "/v1/people:batchUpdateContacts")
			.slice(-2)
			.map((request) => request.responseStatus),
	).toEqual([412, 200]);
});

it("records every accepted update when the lease expires after Google answers", async () => {
	const { control } = fixture();
	const pair = await setupPair();
	vi.useFakeTimers({ toFake: ["performance"] });
	beforeWrite(
		() => control.requests.at(-1)?.path === "/v1/people:batchUpdateContacts",
		async () => {
			expect(control.requests.at(-1)?.responseStatus).toBe(200);
			expire();
		},
	);
	expect(await send()).toMatchObject({ reason: "google_busy" });
	for (const before of pair) {
		const saved = await link(before.person_id);
		expect(saved.etag).not.toBe(before.etag);
		expect(saved.etag).toBe(control.google.contacts.get(before.resource_name)?.etag);
		expect(JSON.parse(saved.baseline_json)).toMatchObject({
			biographies: { mine: [{ value: "My version" }], google: [{ value: "My version" }] },
		});
	}
});

async function mergeChain(depth: number) {
	const { ctx, connect } = fixture();
	await connect();
	const extra = await add("First");
	const kept = await add("Second");
	expect(await send()).toMatchObject({ created: 2 });
	await mergePeople(ctx, kept, extra, "owner");
	// Keep the two real Google links and extend their chain with unlinked
	// intermediate records in one insert. Only the number of edges varies.
	const merged = await ctx.db
		.selectFrom("person")
		.selectAll()
		.where("id", "=", extra)
		.executeTakeFirstOrThrow();
	let parent = kept;
	const intermediate = Array.from({ length: depth - 1 }, () => {
		const row = { ...merged, id: newId(), merged_into: parent };
		parent = row.id;
		return row;
	});
	await ctx.db.insertInto("person").values(intermediate).execute();
	await ctx.db.updateTable("person").set({ merged_into: parent }).where("id", "=", extra).execute();
	return { extra, kept };
}

it.each(["keep", "delete"])(
	"accepts %s on an extra contact after 49 successive merges",
	async (decision) => {
		const { ctx, client, control } = fixture();
		const { extra, kept } = await mergeChain(49);
		expect(await send()).toMatchObject({ failed: 0 });
		const q = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "google_merged")
			.where("status", "=", "open")
			.executeTakeFirstOrThrow();
		const { hash, mergedId, linkedResourceName } = reviewPayload(q, "google_merged");
		expect(mergedId).toBe(extra);
		expect(q.person_id).toBe(kept);
		const response = await client.request(`/api/review/${q.id}/answer`, {
			method: "POST",
			body: JSON.stringify({ action: "google_merged", decision, hash }),
		});
		expect(response.status, await response.text()).toBe(200);
		expect(control.google.contacts.has(linkedResourceName)).toBe(decision === "keep");
		expect((await googleStatus(ctx)).conflicts).toBe(0);
	},
);

it("refuses 50 successive merges before opening an extra contact question", async () => {
	const { ctx } = fixture();
	await mergeChain(50);
	expect(await send()).toMatchObject({ error: "internal", failed: 1, updated: 0 });
	expect(
		await ctx.db
			.selectFrom("review_item")
			.select("id")
			.where("kind", "=", "google_merged")
			.execute(),
	).toEqual([]);
});

it("refuses a merge chain that is still going at its fiftieth record", async () => {
	const { ctx } = fixture();
	// A merge during a send can lengthen a chain after the send found it. The record
	// at the limit is then still merged and has no Google link of its own.
	const { extra, kept } = await mergeChain(51);
	const { resource_name } = await link(extra);
	await expect(
		readMergedState(ctx.db, [
			{ keptId: kept, mergedId: extra, mergedName: "First", linkedResourceName: resource_name },
		]),
	).rejects.toThrow("Merge chain does not end");
});

it("follows 50 merges to the kept person while the Google batch read still stops at its bound", async () => {
	const { ctx } = fixture();
	const { extra, kept } = await mergeChain(50);
	const { merged_into } = await ctx.db
		.selectFrom("person")
		.select("merged_into")
		.where("id", "=", extra)
		.executeTakeFirstOrThrow();
	expect(await currentPersonId(ctx.db, merged_into ?? "")).toBe(kept);
	expect(await currentPersonId(ctx.db, extra)).toBe(kept);
	expect(await send()).toMatchObject({ error: "internal", failed: 1, updated: 0 });
});
