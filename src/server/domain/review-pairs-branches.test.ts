import { createWriteStream } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { legacyPersonMerge } from "../../../test/helpers/legacy-merge.ts";
import { person } from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	openSecondDatabase,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { Hold, readsTable, writesColumn } from "../../../test/helpers/staging.ts";
import { newId } from "../../shared/ids.ts";
import { personDetailSchema } from "../../shared/model.ts";
import { reviewSubject as key, reviewPayloadSchemas } from "../../shared/review.ts";
import { reviewAnswerResultSchema, reviewListSchema } from "../../shared/review-answer.ts";
import { createApiToken } from "../auth/tokens.ts";
import { restoreBackup } from "../backup/index.ts";
import { createRuntime } from "../bootstrap.ts";
import type { AppContext } from "../context.ts";
import type { ReviewItemTable } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";
import { createLogger } from "../log.ts";
import { restoreInstallationBackup, schemaVersion, writeInstallationBackup } from "./backup.ts";
import { currentMerge } from "./changelog.ts";
import { getDashboard } from "./dashboard.ts";
import { archivePerson, deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import type { PersonMergeRecord } from "./merge-record.ts";
import { savePerson } from "./people.ts";
import {
	closeReviewItems,
	getReviewRow,
	openReviewItem,
	type ReviewChange,
	reviewPayload,
} from "./review.ts";
import { answerReviewItem, listReviewWithContext } from "./review-actions.ts";

const at = "2026-05-01T12:00:00.000Z";
let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

async function add(latin: string, nickname = "") {
	const edit = person({ latin }, { nickname });
	return (await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
}

const reviews = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
const history = () => ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute();
const people = () => ctx.db.selectFrom("person").selectAll().orderBy("id").execute();

async function pair(a: string, b: string) {
	const id = await openReviewItem(ctx.db, at, {
		kind: "duplicate_person",
		subjectKey: key.duplicatePair(a, b),
		personId: a,
		payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
	});
	expect.assert(id);
	return getReviewRow(ctx.db, id);
}

async function legacy(row: ReviewItemTable, person_id = row.person_id) {
	const payload = JSON.parse(row.payload_json);
	delete payload.originalPersonIds;
	const change = { person_id, subject_key: row.subject_key, payload_json: JSON.stringify(payload) };
	await ctx.db.updateTable("review_item").set(change).where("id", "=", row.id).execute();
	return { ...row, ...change };
}

function moved(row: ReviewItemTable, a: string, b: string) {
	return {
		person_id: a,
		subject_key: key.duplicatePair(a, b),
		payload_json: JSON.stringify({ ...JSON.parse(row.payload_json), personIds: [a, b] }),
	};
}

async function merge(source: string, keeper: string, changes: ReviewChange[]) {
	const before = await history();
	const { mergeId, ...record } = await mergePeople(ctx, keeper, source, "owner");
	expect(record.reviewChanges).toEqual(changes);
	expect(record.reviewItemIds).toEqual(
		changes.filter((c) => c.after && c.before.person_id === source).map((c) => c.before.id),
	);
	const stamp = {
		group_id: mergeId,
		action: "merge",
		actor: "owner",
		created_at: at,
		before_json: null,
	};
	expect(await history()).toEqual([
		...before,
		{
			...stamp,
			id: expect.any(String),
			entity_type: "merge",
			entity_id: source,
			after_json: JSON.stringify(record),
		},
		{
			...stamp,
			id: expect.any(String),
			entity_type: "person",
			entity_id: keeper,
			after_json: expect.any(String),
		},
	]);
	return mergeId;
}

async function redirectedPair() {
	const ana = await add("Ana");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const original = await pair(ana, cal);
	await mergePeople(ctx, ben, ana, "owner");
	// v0.1.0 moved the foreign key but left the subject and endpoints as they were.
	await legacyPersonMerge(ctx.db, ana, "before snapshots");
	const row = await legacy(original, ben);
	return { ana, ben, cal, row };
}

for (const action of ["merge", "different", "dismiss"] as const) {
	it(`rejects ${action} for a redirected v0.1.0 pair and accepts the two people shown after reload`, async () => {
		const { ana, ben, cal, row } = await redirectedPair();
		const client = await signedInApp(runtime);
		const answer = (personIds: string[]) =>
			client.request(`/api/review/${row.id}/answer`, {
				method: "POST",
				body: JSON.stringify({
					action,
					personIds,
					...(action === "merge" && { keepPersonId: cal }),
				}),
			});
		const before = await people();
		const log = await history();
		const stale = await answer([ana, cal]);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ error: { code: "conflict" } });
		expect(await reviews()).toEqual([row]);
		expect(await people()).toEqual(before);
		expect(await history()).toEqual(log);

		const list = reviewListSchema.parse(await (await client.request("/api/review")).json());
		expect(list.items).toMatchObject([{ id: row.id, personId: ben, status: "open" }]);
		const shown = reviewPayloadSchemas.duplicate_person.parse(list.items[0]?.payload);
		expect.assert(shown.scope === "pair");
		expect(shown.personIds).toEqual([ben, cal]);
		expect(shown.originalPersonIds).toBeUndefined();
		for (const id of shown.personIds) {
			expect(list.people[id]?.id).toBe(id);
			const detail = await client.request(`/api/people/${id}`);
			expect(personDetailSchema.parse(await detail.json()).id).toBe(id);
		}
		const response = await answer(shown.personIds);
		expect(response.status).toBe(200);
		const result = reviewAnswerResultSchema.parse(await response.json());
		expect(result.item.payload.personIds).toEqual(shown.personIds);
		if (action === "merge") expect([result.mergedId, result.keptId]).toEqual([ben, cal]);
		else expect(result.item.status).toBe("dismissed");
	});

	it(`applies ${action} to the current v0.1.0 pair when the caller omits personIds`, async () => {
		const { ben, cal, row } = await redirectedPair();
		const answer = action === "merge" ? { action, keepPersonId: cal } : { action };
		const result = await answerReviewItem(ctx, row.id, answer, "owner");
		expect(result.item.payload.personIds).toEqual([ben, cal]);
		if (action === "merge") expect([result.mergedId, result.keptId]).toEqual([ben, cal]);
		else expect((await getReviewRow(ctx.db, row.id)).subject_key).toBe(key.duplicatePair(ben, cal));
	});

	it(`rejects ${action} when a stored endpoint with origins redirects to someone else`, async () => {
		const ana = await add("Ana");
		const ben = await add("Ben");
		const cal = await add("Cal");
		await mergePeople(ctx, ben, ana, "owner");
		const row = await pair(cal, ana);
		const personIds: [string, string] = [ana, cal];
		const answer =
			action === "merge" ? { action, personIds, keepPersonId: cal } : { action, personIds };
		await expect(answerReviewItem(ctx, row.id, answer, "owner")).rejects.toMatchObject({
			code: "conflict",
		});
		expect(await reviews()).toEqual([row]);
	});

	it(`rejects ${action} naming the live contacts of a stored pair that redirects`, async () => {
		const ana = await add("Ana");
		const ben = await add("Ben");
		const cal = await add("Cal");
		await mergePeople(ctx, ben, ana, "owner");
		const row = await pair(cal, ana);
		// The question still names Ana, so an answer about Ben and Cal is not this question's.
		const personIds: [string, string] = [ben, cal];
		const answer =
			action === "merge" ? { action, personIds, keepPersonId: cal } : { action, personIds };
		await expect(answerReviewItem(ctx, row.id, answer, "owner")).rejects.toMatchObject({
			code: "conflict",
		});
		expect(await reviews()).toEqual([row]);
	});
}

it("reloading skips a displaced v0.1.0 pair and undo returns it to its original contacts", async () => {
	const { ana, ben, cal, row } = await redirectedPair();
	const winner = await pair(ben, cal);
	const client = await signedInApp(runtime);
	const list = reviewListSchema.parse(await (await client.request("/api/review")).json());
	expect(list.items.map((item) => item.id)).toEqual([winner.id]);
	expect(list.counts.duplicate_person).toBe(1);
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
	await undoMergePeople(ctx, ana, "owner");
	expect(await getReviewRow(ctx.db, row.id)).toMatchObject({
		status: "open",
		person_id: ana,
		subject_key: key.duplicatePair(ana, cal),
	});
	expect(await getReviewRow(ctx.db, winner.id)).toEqual(winner);
});

it("a nickname matching the reviewChanges filter cannot hide a legacy pair's original contacts", async () => {
	const ann = await add("Ann", "reviewChanges");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const original = await pair(ann, cal);
	const mergeId = await merge(ann, ben, [{ before: original, after: moved(original, ben, cal) }]);
	// v0.1.0 moved only the foreign key. A literal field value also passes the SQL LIKE.
	await legacyPersonMerge(ctx.db, ann, "before snapshots");
	await legacy(original, ben);
	const entry = await currentMerge(ctx.db, ann, "merge");
	expect.assert(entry?.after_json);
	const record = JSON.parse(entry.after_json);
	expect(record).toMatchObject({
		fields: { after: { nickname: "reviewChanges" } },
		reviewItemIds: [original.id],
	});
	expect(record).not.toHaveProperty("reviewChanges");
	const prior = await history();
	await undoMergePeople(ctx, ann, "owner", mergeId);
	expect(await reviews()).toEqual([original]);
	const log = await history();
	expect(log.slice(0, -2)).toEqual(prior);
	expect(log.slice(-2)).toMatchObject([
		{ action: "unmerge", entity_type: "merge", entity_id: ann },
		{ action: "unmerge", entity_type: "person", entity_id: ben },
	]);
	for (const row of log.slice(-2)) expect(JSON.parse(row.after_json ?? "{}").mergeId).toBe(mergeId);
});

it("skips an unreadable before-image and recovers the next surviving pair in its original order", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const original = await pair(ann, cal);
	const first = await merge(ann, ben, [{ before: original, after: moved(original, ben, cal) }]);
	await undoMergePeople(ctx, ann, "owner", first);
	const entry = await ctx.db
		.selectFrom("change_log")
		.selectAll()
		.where("group_id", "=", first)
		.where("entity_type", "=", "merge")
		.executeTakeFirstOrThrow();
	expect.assert(entry.after_json);
	const record = JSON.parse(entry.after_json) as PersonMergeRecord;
	const change = record.reviewChanges?.[0];
	expect.assert(change);
	// A damaged historical payload in a restored log cannot identify the original pair.
	change.before.payload_json = "{}";
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("id", "=", entry.id)
		.execute();
	const old = await legacy(original);
	const second = await merge(ann, dee, [{ before: old, after: moved(original, dee, cal) }]);
	const projected = { ...original, ...moved(original, dee, cal) };
	expect(await reviews()).toEqual([projected]);
	await legacy(projected);
	const log = await history();
	await undoMergePeople(ctx, ann, "owner", second);
	expect(await reviews()).toEqual([original]);
	expect((await history()).slice(0, -2)).toEqual(log);
});

it("an unreadable open question reserves its subject when a second pair moves there", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const incoming = await pair(ann, cal);
	// The restored payload is valid for a card, but cannot identify a pair.
	const fixed = { ...(await pair(ben, cal)), payload_json: '{"scope":"card","candidates":[]}' };
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: fixed.payload_json })
		.where("id", "=", fixed.id)
		.execute();
	const mergeId = await merge(ann, ben, [{ before: incoming, after: null }]);
	expect(await reviews()).toEqual([
		{
			...incoming,
			...moved(incoming, ben, cal),
			subject_key: `replaced:${incoming.id}`,
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ replacementId: fixed.id, mergeId }),
		},
		fixed,
	]);
	await undoMergePeople(ctx, ann, "owner", mergeId);
	expect(await reviews()).toEqual([incoming, fixed]);
});

it("a restored redirect with no keeper leaves its endpoint alone while the other endpoint moves", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const original = await pair(ann, cal);
	await ctx.db
		.updateTable("person")
		.set({ status: "merged", merged_into: null })
		.where("id", "=", ann)
		.execute();
	const after = moved(original, ann, ben);
	const mergeId = await merge(cal, ben, [{ before: original, after }]);
	expect(await reviews()).toEqual([{ ...original, ...after }]);
	await undoMergePeople(ctx, cal, "owner", mergeId);
	expect(await reviews()).toEqual([original]);
});

it("a cycle on the other endpoint rolls back the merge and every question and history change", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const original = await pair(ann, cal);
	for (const [id, target] of [
		[ann, ben],
		[ben, ann],
	] as const) {
		await ctx.db
			.updateTable("person")
			.set({ status: "merged", merged_into: target })
			.where("id", "=", id)
			.execute();
	}
	const prior = await history();
	const contacts = await people();
	await expect(mergePeople(ctx, dee, cal, "owner")).rejects.toMatchObject({
		code: "bad_request",
		message: "Person merge cycle",
	});
	expect(await reviews()).toEqual([original]);
	expect(await history()).toEqual(prior);
	expect(await people()).toEqual(contacts);
});

it("pairs with missing merge history survive erasure of the unrelated keeper that triggered reconciliation", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const eve = await add("Eve");
	const fay = await add("Fay");
	await merge(ann, ben, []);
	const old = await merge(ben, cal, []);
	// Restored v0.1.0 questions still name Ann after two redirects. The last log is missing.
	await ctx.db.deleteFrom("change_log").where("group_id", "=", old).execute();
	const original = await pair(ann, cal);
	const collapsed = await legacy(original, cal);
	const other = await pair(ann, dee);
	const displaced = await legacy(other, cal);
	const winner = await pair(cal, dee);
	const prior = await history();
	await merge(eve, fay, [
		{ before: collapsed, after: null },
		{ before: displaced, after: null },
	]);
	const expected = [
		{
			...original,
			person_id: cal,
			status: "resolved",
			resolved_at: at,
			resolution_json: JSON.stringify({ answer: "merged", keptId: cal }),
		},
		{
			...other,
			...moved(other, cal, dee),
			subject_key: `replaced:${other.id}`,
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ replacementId: winner.id }),
		},
		winner,
	];
	expect.soft(await reviews()).toEqual(expected);
	await deletePerson(ctx, fay, { deleteCards: true }, "owner");
	expect(await reviews()).toEqual(expected);
	expect(await history()).toEqual([
		...prior.filter((row) => row.entity_id !== eve && row.entity_id !== fay),
		expect.objectContaining({
			entity_type: "person",
			entity_id: fay,
			action: "delete",
			after_json: '{"cards":0,"cardsDeleted":true}',
		}),
	]);
});

it("a missing branch history leaves the joining merge unknown even when the other merge can be undone", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const first = await merge(ann, cal, []);
	const second = await merge(ben, cal, []);
	await ctx.db.deleteFrom("change_log").where("group_id", "=", first).execute();
	const original = await pair(ann, ben);
	const before = await legacy(original, cal);
	await merge(await add("Dee"), await add("Eve"), [{ before, after: null }]);
	expect(await reviews()).toEqual([
		{
			...original,
			person_id: cal,
			status: "resolved",
			resolved_at: at,
			resolution_json: JSON.stringify({ answer: "merged", keptId: cal }),
		},
	]);
	await undoMergePeople(ctx, ben, "owner", second);
	expect(await reviews()).toEqual([{ ...original, ...moved(original, cal, ben) }]);
});

it("a collision on undo keeps its own merge through another legacy pair's reconciliation and erasure", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const original = await pair(ann, ben);
	const mergeId = await merge(ann, cal, [{ before: original, after: moved(original, cal, ben) }]);
	// A legacy answer already occupies the subject to which this row will return.
	const winner = await pair(ann, ben);
	await answerReviewItem(ctx, winner.id, { action: "different" }, "owner");
	const answered = await getReviewRow(ctx.db, winner.id);
	await undoMergePeople(ctx, ann, "owner", mergeId);
	const displaced = {
		...original,
		subject_key: `replaced:${original.id}`,
		status: "dismissed",
		resolved_at: at,
		resolution_json: JSON.stringify({ replacementId: winner.id, mergeId }),
	};
	expect(await reviews()).toEqual([displaced, answered]);
	const dee = await add("Dee");
	const eve = await add("Eve");
	const fay = await add("Fay");
	const other = await pair(dee, fay);
	const before = await legacy(other);
	const after = moved(other, eve, fay);
	await merge(dee, eve, [{ before, after }]);
	expect.soft(await reviews()).toEqual([displaced, answered, { ...other, ...after }]);
	await deletePerson(ctx, eve, { deleteCards: true }, "owner");
	expect(await reviews()).toEqual([displaced, answered]);

	// Once the former keeper is erased, only the pointer to its merge is obsolete.
	await deletePerson(ctx, cal, { deleteCards: true }, "owner");
	const survivor = { ...displaced, resolution_json: JSON.stringify({ replacementId: winner.id }) };
	expect(await reviews()).toEqual([survivor, answered]);
	const afterErase = await history();
	expect(afterErase.filter((row) => row.group_id === mergeId)).toMatchObject([
		{
			entity_type: "merge",
			entity_id: ann,
			after_json: JSON.stringify({ keptId: null, mergedId: ann }),
		},
	]);
	const next = moved(original, fay, ben);
	await merge(ann, fay, []);
	expect(await reviews()).toEqual([{ ...original, ...next }, answered]);
});

it("recovering a stale legacy pair on an unrelated undo gives its collision no invented merge ID", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const eve = await add("Eve");
	const unrelated = await merge(dee, eve, []);
	const original = await pair(ann, ben);
	const after = moved(original, cal, ben);
	const first = await merge(ann, cal, [{ before: original, after }]);
	await undoMergePeople(ctx, ann, "owner", first);
	// A restored pre-upgrade question still sits on its last moved pair. Its
	// original subject has since received a separate owner decision.
	await legacy({ ...original, ...after });
	const fixed = await pair(ann, ben);
	await answerReviewItem(ctx, fixed.id, { action: "dismiss", personIds: [ann, ben] }, "owner");
	const decision = await getReviewRow(ctx.db, fixed.id);
	const prior = await history();
	await undoMergePeople(ctx, dee, "owner", unrelated);
	const recovered = {
		...original,
		subject_key: `replaced:${original.id}`,
		status: "dismissed",
		resolved_at: at,
		resolution_json: JSON.stringify({ replacementId: fixed.id }),
	};
	expect(await reviews()).toEqual([recovered, decision]);
	const log = await history();
	expect(log.slice(0, -2)).toEqual(prior);
	for (const entry of log.slice(-2))
		expect(JSON.parse(entry.after_json ?? "{}").mergeId).toBe(unrelated);
	await deletePerson(ctx, eve, { deleteCards: true }, "owner");
	expect(await reviews()).toEqual([recovered, decision]);
});

it("erasing the actual keeper removes the collapsed pair and preserves an unrelated question", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const original = await pair(ann, ben);
	const other = await pair(await add("Cal"), await add("Dee"));
	const mergeId = await merge(ann, ben, [{ before: original, after: null }]);
	expect(await reviews()).toEqual([
		{
			...original,
			status: "resolved",
			resolved_at: at,
			resolution_json: JSON.stringify({ answer: "merged", keptId: ben, mergeId }),
		},
		other,
	]);
	const prior = await history();
	await deletePerson(ctx, ben, { deleteCards: true }, "owner");
	expect(await reviews()).toEqual([other]);
	expect(await history()).toEqual([
		...prior.filter((row) => row.entity_id !== ann && row.entity_id !== ben),
		expect.objectContaining({
			entity_id: ben,
			action: "delete",
			after_json: '{"cards":0,"cardsDeleted":true}',
		}),
	]);
});

it("a legacy merge answer cannot claim a winner when the intervening closure lacks a resolution", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const original = await pair(ann, ben);
	const hold = new Hold(readsTable("review_item"));
	const running = answerReviewItem(
		{ ...ctx, db: ctx.db.withPlugin(hold) },
		original.id,
		{ action: "merge", keepPersonId: ann },
		"owner",
	);
	await hold.reached;
	try {
		await merge(ben, ann, [{ before: original, after: null }]);
		await ctx.db
			.updateTable("review_item")
			.set({ resolution_json: null })
			.where("id", "=", original.id)
			.execute();
		const log = await history();
		const contacts = await people();
		hold.release();
		await expect(running).rejects.toMatchObject({
			status: 409,
			code: "conflict",
			message: "This question is already answered",
		});
		expect(await reviews()).toEqual([{ ...original, status: "resolved", resolved_at: at }]);
		expect(await history()).toEqual(log);
		expect(await people()).toEqual(contacts);
	} finally {
		hold.release();
	}
});

// A standalone Postgres statement can win after the transaction's read. SQLite
// serializes that window, so pause after the initial read on that backend.
for (const action of ["different", "dismiss"] as const) {
	it.each(["move", "close"])(
		`rejects ${action} when an outside writer wins with a %s`,
		async (change) => {
			const ann = await add("Ann");
			const ben = await add("Ben");
			const cal = await add("Cal");
			const original = await pair(ann, ben);
			const prior = await history();
			const contacts = await people();
			const pauseAt = TEST_DIALECT === "postgres" ? 2 : 1;
			let reads = 0;
			const hold = new Hold((node) => readsTable("review_item")(node) && ++reads === pauseAt);
			const running = answerReviewItem(
				{ ...ctx, db: ctx.db.withPlugin(hold) },
				original.id,
				change === "move" ? { action, personIds: [ben, ann] } : { action },
				"owner",
			);
			await hold.reached;
			try {
				const changed =
					change === "move"
						? moved(original, ann, cal)
						: {
								status: "dismissed",
								resolution_json: '{"by":"owner"}',
								resolved_at: at,
							};
				if (change === "move") {
					await ctx.db
						.updateTable("review_item")
						.set(moved(original, ann, cal))
						.where("id", "=", original.id)
						.execute();
				} else {
					expect(
						await closeReviewItems(ctx.db, at, { ids: [original.id] }, "dismissed", {
							by: "owner",
						}),
					).toBe(1);
				}
				hold.release();
				await expect(running).rejects.toMatchObject({
					status: 409,
					code: "conflict",
					message: "These contacts changed. Reload before answering.",
				});
				expect(await reviews()).toEqual([{ ...original, ...changed }]);
				expect(await history()).toEqual(prior);
				expect(await people()).toEqual(contacts);
			} finally {
				hold.release();
			}
		},
	);
}

const list = (db = ctx.db) => listReviewWithContext(db, { status: "open", limit: 50 }, ctx.now);

it("reload drops an orphaned pair and builds the cursor and counts from the surviving questions", async () => {
	const a = await add("Ana");
	const b = await add("Ben");
	const c = await add("Cal");
	const older = await pair(a, b);
	const newer = await pair(a, c);
	const missing = await add("Dee");
	const orphan = await pair(a, missing);
	// Recreate the state after an older detach left a non-owner endpoint behind.
	await ctx.db.deleteFrom("person").where("id", "=", missing).execute();
	const page = await listReviewWithContext(ctx.db, { status: "open", limit: 1 }, ctx.now);
	expect(page.items.map((item) => item.id)).toEqual([newer.id]);
	expect(page.nextCursor).toBe(newer.id);
	expect(page.counts.duplicate_person).toBe(2);
	expect(Object.keys(page.people).sort()).toEqual([a, c]);
	const next = await listReviewWithContext(
		ctx.db,
		{ status: "open", limit: 1, cursor: newer.id },
		ctx.now,
	);
	expect(next.items.map((item) => item.id)).toEqual([older.id]);
	expect(next.nextCursor).toBeNull();
	expect((await getReviewRow(ctx.db, orphan.id)).status).toBe("dismissed");
});

it("reload keeps a pair with an archived contact while it clears an orphaned pair", async () => {
	const a = await add("Ana");
	const b = await add("Ben");
	const kept = await pair(a, b);
	await archivePerson(ctx, b, "owner");
	const missing = await add("Dee");
	const orphan = await pair(a, missing);
	await ctx.db.deleteFrom("person").where("id", "=", missing).execute();
	const page = await listReviewWithContext(ctx.db, { status: "open", limit: 20 }, ctx.now);
	expect(page.items.map((item) => item.id)).toEqual([kept.id]);
	expect(page.counts.duplicate_person).toBe(1);
	expect((await getReviewRow(ctx.db, orphan.id)).status).toBe("dismissed");
	expect(await getReviewRow(ctx.db, kept.id)).toEqual(kept);
});

it("the page and count share a snapshot when Different wins mid-read", async ({
	onTestFinished,
}) => {
	const a = await add("Ana");
	const b = await add("Ben");
	const { id } = await pair(a, b);
	const reader = await openSecondDatabase(runtime.dataDir);
	onTestFinished(() => reader.close());
	const hold = new Hold(readsTable("review_item"));
	const pending = list(reader.db.withPlugin(hold));
	await hold.reached;
	try {
		await answerReviewItem(ctx, id, { action: "different", personIds: [b, a] }, "owner");
	} finally {
		hold.release();
	}
	const page = await pending;
	expect(page.items.map((item) => item.id)).toEqual([id]);
	expect(page.counts.duplicate_person).toBe(1);
	expect((await list()).counts.duplicate_person).toBe(0);
});

it.runIf(TEST_DIALECT === "postgres")(
	"a legacy answer refuses a standalone retarget after the locked read",
	async () => {
		const a = await add("Ana");
		const b = await add("Ben");
		const c = await add("Cal");
		const row = await legacy(await pair(a, b));
		const prior = await history();
		const contacts = await people();
		let reads = 0;
		const hold = new Hold((node) => readsTable("review_item")(node) && ++reads === 2);
		const pending = answerReviewItem(
			{ ...ctx, db: ctx.db.withPlugin(hold) },
			row.id,
			{ action: "merge", keepPersonId: a },
			"owner",
		);
		await hold.reached;
		const changed = moved(row, a, c);
		try {
			await ctx.db.updateTable("review_item").set(changed).where("id", "=", row.id).execute();
		} finally {
			hold.release();
		}
		await expect(pending).rejects.toMatchObject({ status: 409, code: "conflict" });
		expect(await reviews()).toEqual([{ ...row, ...changed }]);
		expect(await people()).toEqual(contacts);
		expect(await history()).toEqual(prior);
	},
);

for (const reverse of [false, true]) {
	for (const redirect of [false, true]) {
		it(`a collapsed legacy pair names the joining merge (${reverse ? "reversed" : "forward"}, ${redirect ? "later redirect" : "same keeper"})`, async () => {
			const a = await add("Ana");
			const b = await add("Ben");
			const c = await add("Cal");
			const row = reverse ? await pair(c, a) : await pair(a, c);
			await mergePeople(ctx, b, a, "owner");
			await legacyPersonMerge(ctx.db, a, "before snapshots");
			const joining = await mergePeople(ctx, b, c, "owner");
			await legacyPersonMerge(ctx.db, c, "before snapshots");
			const keeper = redirect ? await add("Dee") : b;
			if (redirect) await mergePeople(ctx, keeper, b, "owner");
			await ctx.db
				.updateTable("review_item")
				.set({ status: "open", resolution_json: null, resolved_at: null })
				.where("id", "=", row.id)
				.execute();
			await legacy(row, keeper);
			expect((await list()).items).toHaveLength(0);
			const resolved = await listReviewWithContext(
				ctx.db,
				{ status: "resolved", limit: 50 },
				ctx.now,
			);
			expect(resolved.items).toMatchObject([{ id: row.id, mergeId: joining.mergeId }]);
			if (redirect) await undoMergePeople(ctx, b, "owner");
			await undoMergePeople(ctx, c, "owner", resolved.items[0]?.mergeId);
			expect((await list()).items[0]?.payload.personIds).toEqual(reverse ? [c, b] : [b, c]);
		});
	}
}

it("a read-only token leaves the stored orphan open and the owner repairs it", async () => {
	const orphan = await legacy(await pair(await add("Ana"), newId()));
	const client = await signedInApp(runtime);
	const { token } = await createApiToken(ctx.db, at, { name: "reader", scope: "read" });
	const log = await history();
	const res = await client.anonymous("/api/review", {
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	const page = reviewListSchema.parse(await res.json());
	expect(page).toMatchObject({
		items: [],
		people: {},
		nextCursor: null,
		counts: { duplicate_person: 0 },
	});
	expect(await reviews()).toEqual([orphan]);
	expect(await history()).toEqual(log);

	const owner = await client.request("/api/review");
	expect(owner.status).toBe(200);
	expect(await owner.json()).toEqual(page);
	expect(await reviews()).toMatchObject([
		{
			id: orphan.id,
			status: "dismissed",
			resolution_json: JSON.stringify({ reason: "person_gone" }),
		},
	]);
	expect(await history()).toEqual(log);
});

it("a repair leaves answered pairs as they were answered, for a reader's counts and in what the owner stores", async () => {
	const ana = await add("Ana");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const open = await pair(ana, await add("Eve"));
	const lost = await pair(ana, cal);
	const loser = await pair(ben, cal);
	// Ben joins Ana, so Ben's question about Cal gives way to Ana's.
	await mergePeople(ctx, ana, ben, "owner");
	const joined = await pair(ana, dee);
	await answerReviewItem(ctx, joined.id, { action: "merge", keepPersonId: ana }, "owner");
	// An earlier version deleted Cal and left both of Ana's questions about Cal behind. It also
	// kept no record of the two contacts an answered question first named.
	await ctx.db.deleteFrom("person").where("id", "=", cal).execute();
	const displaced = await getReviewRow(ctx.db, loser.id);
	expect(displaced).toMatchObject({ status: "dismissed", resolution_json: expect.any(String) });
	const answered = await legacy(await getReviewRow(ctx.db, joined.id));
	expect(answered.status).toBe("resolved");
	const stored = await reviews();

	const shown = { items: [{ id: open.id }], counts: { duplicate_person: 1 } };
	expect(
		await listReviewWithContext(ctx.db, { status: "open", limit: 50 }, ctx.now, "read"),
	).toMatchObject(shown);
	expect(await reviews()).toEqual(stored);

	expect(await list()).toMatchObject(shown);
	expect(await getReviewRow(ctx.db, lost.id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ reason: "person_gone" }),
	});
	expect(await getReviewRow(ctx.db, loser.id)).toEqual(displaced);
	const repaired = await getReviewRow(ctx.db, joined.id);
	expect(repaired).toEqual({ ...answered, payload_json: expect.any(String) });
	expect(reviewPayload(repaired, "duplicate_person")).toMatchObject({
		originalPersonIds: [ana, dee],
	});
});

it("dashboard and paged reads agree across missing, redirected and colliding pairs", async () => {
	const { ana, ben, cal, row } = await redirectedPair();
	const original = await pair(ben, cal);
	const orphan = await pair(ben, newId());
	const otherOrphan = await pair(cal, newId());
	const latest = await pair(await add("Dee"), ana);
	const before = await reviews();
	const client = await signedInApp(runtime);
	const { token } = await createApiToken(ctx.db, at, { name: "reader", scope: "read" });
	const read = async (path: string) => {
		const res = await client.anonymous(path, { headers: { Authorization: `Bearer ${token}` } });
		expect(res.status).toBe(200);
		return res.json();
	};
	for (const dashboard of [
		await read("/api/dashboard"),
		await (await client.request("/api/dashboard")).json(),
	]) {
		expect(dashboard).toMatchObject({ review: { total: 2, byKind: { duplicate_person: 2 } } });
	}
	const url = "/api/review?kind=duplicate_person&limit=1";
	const first = reviewListSchema.parse(await read(url));
	expect(first).toMatchObject({
		items: [{ id: latest.id, payload: { personIds: [latest.person_id, ben] } }],
		nextCursor: latest.id,
		counts: { duplicate_person: 2 },
	});
	expect(Object.keys(first.people).sort()).toEqual([ben, latest.person_id].sort());
	const second = await read(`${url}&cursor=${latest.id}`);
	expect(second).toMatchObject({
		items: [{ id: original.id }],
		nextCursor: null,
		counts: { duplicate_person: 2 },
	});
	expect(await read("/api/review?kind=tag_suggestion")).toMatchObject({
		items: [],
		counts: { duplicate_person: 2 },
	});
	const closed = await read("/api/review?status=dismissed");
	expect(closed).toMatchObject({
		items: [{ id: otherOrphan.id }, { id: orphan.id }, { id: row.id }],
		counts: { duplicate_person: 2 },
	});
	expect(await reviews()).toEqual(before);
	expect(await (await client.request(url)).json()).toEqual(first);
	expect(await (await client.request(`${url}&cursor=${latest.id}`)).json()).toEqual(second);
	expect(await (await client.request("/api/review?status=dismissed")).json()).toEqual(closed);
});

it("startup repairs stored pairs before the first request without changing the log", async () => {
	const { ben, cal, row } = await redirectedPair();
	const orphan = await pair(ben, newId());
	const log = await history();
	// The doctor command opens the records to inspect them and changes nothing.
	const stored = await reviews();
	const doctor = await createRuntime(runtime.config, {
		...runtime.storage,
		inspectSearchKeys: true,
	});
	await doctor.close();
	expect(await reviews()).toEqual(stored);
	runtime = await runtime.reopen();
	ctx = runtime.ctx;
	expect(reviewPayload(await getReviewRow(ctx.db, row.id), "duplicate_person")).toMatchObject({
		personIds: [ben, cal],
	});
	expect((await getReviewRow(ctx.db, orphan.id)).status).toBe("dismissed");
	expect(await history()).toEqual(log);
});

// On Postgres every start waits for the writer, because its migration check does.
it.runIf(TEST_DIALECT === "sqlite")(
	"a start with nothing to repair does not wait for another process that is writing",
	async ({ onTestFinished }) => {
		await pair(await add("Ana"), await add("Ben"));
		const other = await openSecondDatabase(runtime.dataDir);
		onTestFinished(() => other.close());
		const lines: string[] = [];
		await writeTransaction(other.db, async () => {
			const start = createRuntime(runtime.config, {
				...runtime.storage,
				log: createLogger("warn", (line) => lines.push(line)),
			});
			onTestFinished(async () => (await start).close());
			// Longer than a start takes, shorter than the wait for the writer.
			expect(await Promise.race([start, delay(4_000, null, { ref: false })])).not.toBeNull();
		});
		expect(lines).toEqual([]);
	},
);

it("pairs that cannot be planned stop neither startup, a restore, the dashboard nor other questions", async ({
	onTestFinished,
}) => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	await pair(ann, cal);
	const tags = await openReviewItem(ctx.db, at, {
		kind: "tag_suggestion",
		subjectKey: key.tagSuggestion(cal),
		personId: cal,
		payload: { tags: [{ name: "登山", category: "custom" }] },
	});
	// No version writes two merged contacts that point at each other. A damaged file can hold them.
	for (const [id, target] of [
		[ann, ben],
		[ben, ann],
	] as const) {
		await ctx.db
			.updateTable("person")
			.set({ status: "merged", merged_into: target })
			.where("id", "=", id)
			.execute();
	}
	const stored = await reviews();
	const log = await history();
	const lines: string[] = [];
	const overrides = {
		now: () => new Date(at),
		log: createLogger("warn", (line) => lines.push(line)),
	};
	const warnings = () =>
		lines
			.splice(0)
			.map((line) => JSON.parse(line))
			.filter((line) => line.message === "could not repair duplicate questions");
	const warning = { level: "warn", error: { name: "AppError", message: "Person merge cycle" } };

	await runtime.close();
	runtime = await createTestRuntime({}, overrides, runtime.dataDir);
	ctx = runtime.ctx;
	expect(warnings()).toMatchObject([warning]);

	// The list that shows the pairs reports the fault, to a reader and to the owner alike.
	const cycle = { code: "bad_request", message: "Person merge cycle" };
	await expect(list()).rejects.toMatchObject(cycle);
	await expect(
		listReviewWithContext(
			ctx.db,
			{ status: "open", limit: 50, kind: "duplicate_person" },
			ctx.now,
			"read",
		),
	).rejects.toMatchObject(cycle);
	// Every other list and the dashboard count the pair as it is stored.
	const counts = { duplicate_person: 1, tag_suggestion: 1 };
	for (const scope of ["read", "write"] as const) {
		expect(
			await listReviewWithContext(
				ctx.db,
				{ status: "open", limit: 50, kind: "tag_suggestion" },
				ctx.now,
				scope,
			),
		).toMatchObject({ items: [{ id: tags }], counts });
	}
	expect((await getDashboard(ctx)).review).toMatchObject({ total: 2, byKind: counts });
	expect(await reviews()).toEqual(stored);
	expect(await history()).toEqual(log);

	const path = resolve(runtime.dataDir, "cycle.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const fresh = await createTestRuntime({}, overrides);
	onTestFinished(() => fresh.dispose());
	await restoreInstallationBackup(fresh.ctx, path);
	expect(warnings()).toMatchObject([warning]);
	expect(await fresh.ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute()).toEqual(
		stored,
	);
});

it("concurrent GETs repair once and clean reads do not update review_item", async () => {
	await legacy(await pair(await add("Ana"), await add("Ben")));
	const log = await history();
	let updates = 0;
	const track = new Hold((node) => {
		if (writesColumn("review_item", "payload_json")(node)) updates++;
		return false;
	});
	const db = ctx.db.withPlugin(track);
	const [first, second] = await Promise.all([list(db), list(db)]);
	expect(first).toEqual(second);
	expect(updates).toBe(1);
	await list(db);
	await list(db);
	expect(updates).toBe(1);
	expect(await history()).toEqual(log);
	// A list of another kind only counts the pairs, and clean pairs need no plan.
	await listReviewWithContext(db, { status: "open", limit: 50, kind: "tag_suggestion" }, () => {
		throw new Error("Clean pairs should not be planned");
	});
});

it("a read token previews a legacy chain and a write token repairs it without audit noise", async () => {
	const a = await add("Ana"),
		b = await add("Ben"),
		c = await add("Cal"),
		d = await add("Dee");
	await mergePeople(ctx, b, a, "owner");
	await legacyPersonMerge(ctx.db, a, "before snapshots");
	await mergePeople(ctx, c, b, "owner");
	await legacyPersonMerge(ctx.db, b, "before snapshots");
	const { id } = await legacy(await pair(d, a));
	const client = await signedInApp(runtime);
	const { token } = await createApiToken(ctx.db, at, { name: "reader", scope: "read" });
	const read = async () => {
		const res = await client.anonymous("/api/review", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(200);
		return reviewListSchema.parse(await res.json());
	};
	const old = await history();
	const before = await reviews();
	const page = await read();
	expect(page.items[0]?.payload.personIds).toEqual([d, c]);
	expect(await reviews()).toEqual(before);
	const writer = await createApiToken(ctx.db, at, { name: "writer", scope: "write" });
	const saved = await client.anonymous("/api/review", {
		headers: { Authorization: `Bearer ${writer.token}` },
	});
	expect(await saved.json()).toEqual(page);
	const repaired = await reviews();
	expect(repaired).not.toEqual(before);
	expect(await read()).toEqual(page);
	expect(await reviews()).toEqual(repaired);
	expect(await history()).toEqual(old);
	await expect(
		answerReviewItem(ctx, id, { action: "different", personIds: [a, d] }, "owner"),
	).rejects.toMatchObject({ status: 409 });
	await answerReviewItem(ctx, id, { action: "different", personIds: [c, d] }, "owner");
	expect((await list()).items).toHaveLength(0);
});

it("restore repairs a modern pair with a stored redirect before reload", async ({
	onTestFinished,
}) => {
	const a = await add("Ana"),
		b = await add("Ben"),
		c = await add("Cal");
	await mergePeople(ctx, b, a, "owner");
	const { id } = await pair(c, a);
	const orphan = await legacy(await pair(c, newId()));
	const path = resolve(runtime.dataDir, "redirect.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const fresh = await createTestRuntime();
	onTestFinished(() => fresh.dispose());
	ctx = fresh.ctx;
	await restoreInstallationBackup(ctx, path);
	expect(reviewPayload(await getReviewRow(ctx.db, id), "duplicate_person")).toMatchObject({
		personIds: [c, b],
	});
	expect((await getReviewRow(ctx.db, orphan.id)).status).toBe("dismissed");
	await expect(
		answerReviewItem(ctx, id, { action: "dismiss", personIds: [c, a] }, "owner"),
	).rejects.toMatchObject({ status: 409 });
	const page = await list();
	expect(page.items[0]?.payload.personIds).toEqual([c, b]);
	expect(Object.keys(page.people).sort()).toEqual([b, c]);
	const reloaded = await listReviewWithContext(ctx.db, { status: "open", limit: 50 }, () => {
		throw new Error("An unchanged page should not start another repair");
	});
	expect(reloaded).toEqual(page);
	await expect(
		answerReviewItem(ctx, id, { action: "dismiss", personIds: [c, a] }, "owner"),
	).rejects.toMatchObject({ status: 409 });
	await answerReviewItem(ctx, id, { action: "dismiss", personIds: [c, b] }, "owner");
});

it("one winner across two tabs and no pair left after permanent deletion", async () => {
	const a = await add("Ana"),
		b = await add("Ben");
	const { id } = await pair(a, b);
	const hold = new Hold(readsTable("review_item"));
	const pending = answerReviewItem(
		{ ...ctx, db: ctx.db.withPlugin(hold) },
		id,
		{ action: "different", personIds: [a, b] },
		"owner",
	);
	await hold.reached;
	try {
		await answerReviewItem(
			ctx,
			id,
			{ action: "merge", keepPersonId: b, personIds: [b, a] },
			"owner",
		);
	} finally {
		hold.release();
	}
	await expect(pending).rejects.toMatchObject({ status: 409 });
	expect((await list()).items).toHaveLength(0);
	await undoMergePeople(ctx, a, "owner");
	expect((await list()).items).toHaveLength(1);
	await deletePerson(ctx, b, { deleteCards: true }, "owner");
	expect(await reviews()).toHaveLength(0);
});

it("restore the release ZIP and list a collapsed legacy pair", async () => {
	await restoreBackup(ctx, resolve("test/fixtures/backups/v0.1.0.zip"), {
		schemaVersion: schemaVersion(ctx.dialect),
	});
	const pairs = (await reviews()).filter((r) => r.subject_key.startsWith("duplicate_person:pair:"));
	expect(pairs.map((r) => r.status)).toEqual(["resolved"]);
	const row = pairs[0];
	expect.assert(row);
	const payload = reviewPayload(row, "duplicate_person");
	expect.assert(payload.scope === "pair");
	await ctx.db
		.updateTable("review_item")
		.set({ status: "open", resolution_json: null, resolved_at: null })
		.where("id", "=", row.id)
		.execute();
	const log = await history();
	expect((await list()).items.map((r) => r.id)).not.toContain(row.id);
	expect(await history()).toEqual(log);
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("resolved");
	await undoMergePeople(ctx, payload.personIds[1], "owner");
	expect((await list()).items.find((r) => r.id === row.id)?.payload.personIds).toEqual(
		payload.personIds,
	);
});

it("an unchanged duplicate scan does not turn Different into a conflict", async () => {
	const a = await add("Ana Green"),
		b = await add("Ana Green");
	await runDuplicateScan(ctx);
	const row = (await reviews()).find((r) => r.subject_key === key.duplicatePair(a, b));
	expect.assert(row);
	const hold = new Hold(readsTable("review_item"));
	const pending = answerReviewItem(
		{ ...ctx, db: ctx.db.withPlugin(hold) },
		row.id,
		{ action: "different", personIds: [b, a] },
		"owner",
	);
	await hold.reached;
	try {
		await runDuplicateScan(ctx);
	} finally {
		hold.release();
	}
	expect((await pending).item.status).toBe("dismissed");
	await runDuplicateScan(ctx);
	expect((await list()).items).toHaveLength(0);
});
