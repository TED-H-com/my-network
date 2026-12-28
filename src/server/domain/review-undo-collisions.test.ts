import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import { restoreBackup } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { schemaVersion } from "./backup.ts";
import { currentMerge } from "./changelog.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import * as review from "./review.ts";
import { getReviewRow, openReviewItem, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

const at = "2026-05-01T12:00:00.000Z";
let runtime: TestRuntime;
let ctx: AppContext;
const names = new Map<string, string>();
beforeEach(async () => {
	names.clear();
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => {
	vi.restoreAllMocks();
	await runtime.dispose();
});

async function add(latin: string) {
	const { id } = await savePerson(
		ctx,
		null,
		{ edit: person({ latin }), baseUpdatedAt: null },
		"owner",
	);
	names.set(id, latin);
	return id;
}
const named = (text: string) => {
	let result = text;
	for (const [id, name] of names) result = result.replaceAll(id, name);
	return result;
};
async function pair(a: string, b: string) {
	const id = await openReviewItem(ctx.db, at, {
		kind: "duplicate_person",
		subjectKey: key.duplicatePair(a, b),
		personId: a,
		payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
	});
	expect.assert(id);
	return id;
}
const merge = (from: string, to: string) => mergePeople(ctx, to, from, "owner");
const undo = (from: string) => undoMergePeople(ctx, from, "owner");
async function state(id: string) {
	const row = await getReviewRow(ctx.db, id);
	const payload = reviewPayload(row, "duplicate_person");
	return {
		status: row.status,
		subject: row.subject_key.startsWith("replaced:") ? "replaced" : named(row.subject_key),
		personIds: payload.scope === "pair" ? payload.personIds.map(named) : null,
	};
}
const open = (x: string, y: string) => ({
	status: "open",
	subject: named(key.duplicatePair(x, y)),
	personIds: [named(x), named(y)],
});

async function sharedBen() {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	// Both questions move. Ask Ben/Dee first so Ann/Ben is the displaced row.
	const benDee = await pair(ben, dee);
	const annBen = await pair(ann, ben);
	await merge(ben, cal);
	await merge(ann, dee);
	expect((await state(annBen)).status).toBe("dismissed");
	return { ann, ben, cal, dee, annBen, benDee };
}

it("R21-D1: undoing Ben then Ann leaves both questions open on their original pairs", async () => {
	const { ann, ben, dee, annBen, benDee } = await sharedBen();
	await undo(ben);
	await undo(ann);
	expect({ annBen: await state(annBen), benDee: await state(benDee) }).toEqual({
		annBen: open(ann, ben),
		benDee: open(ben, dee),
	});
});

it("R21-D1-control: undoing Ann then Ben leaves both questions open on their original pairs", async () => {
	const { ann, ben, dee, annBen, benDee } = await sharedBen();
	await undo(ann);
	await undo(ben);
	expect({ annBen: await state(annBen), benDee: await state(benDee) }).toEqual({
		annBen: open(ann, ben),
		benDee: open(ben, dee),
	});
});

async function collapsed() {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const id = await pair(ann, cal);
	await merge(ann, ben);
	await merge(cal, ben);
	expect((await state(id)).status).toBe("resolved");
	await undo(ann);
	expect(await state(id)).toEqual(open(ann, ben));
	return { ann, ben, cal, id };
}

it.each(["merge", "answer"] as const)(
	"R21-D2: after Ann is merged into Ben again (%s), undoing Cal then Ann ends on Ann and Cal",
	async (how) => {
		const { ann, ben, cal, id } = await collapsed();
		if (how === "merge") await merge(ann, ben);
		else await answerReviewItem(ctx, id, { action: "merge", keepPersonId: ben }, "owner");
		expect((await state(id)).status).toBe("resolved");
		await undo(cal);
		await undo(ann);
		expect(await state(id)).toEqual(open(ann, cal));
	},
);

it("R21-D2-control: the same merges undone as Ann then Cal end on Ann and Cal", async () => {
	const { ann, ben, cal, id } = await collapsed();
	await merge(ann, ben);
	await undo(ann);
	await undo(cal);
	expect(await state(id)).toEqual(open(ann, cal));
});

it("R21-D3: a question reopened by undoing the collision follows Cal into Dee", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const id = await pair(ann, cal);
	await answerReviewItem(ctx, await pair(ben, cal), { action: "different" }, "owner");
	await merge(ann, ben);
	expect((await state(id)).status).toBe("dismissed");
	await merge(cal, dee);
	await undo(ann);
	expect(await state(id)).toEqual(open(ann, dee));
});

it("R21-D3-control: with Cal undone from Dee first, undoing Ann reopens Ann and Cal", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const id = await pair(ann, cal);
	await answerReviewItem(ctx, await pair(ben, cal), { action: "different" }, "owner");
	await merge(ann, ben);
	await merge(cal, dee);
	await undo(cal);
	await undo(ann);
	expect(await state(id)).toEqual(open(ann, cal));
});

it("R21-D4: after undoing Ann, Cal, then Ben, both questions are open on their original pairs", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const annCal = await pair(ann, cal);
	const annBen = await pair(ann, ben);
	await merge(ann, dee);
	await merge(ben, cal);
	expect((await state(annBen)).status).toBe("dismissed");
	await merge(cal, dee);
	expect((await state(annCal)).status).toBe("resolved");
	await undo(ann);
	await undo(cal);
	await undo(ben);
	expect({ annBen: await state(annBen), annCal: await state(annCal) }).toEqual({
		annBen: open(ann, ben),
		annCal: open(ann, cal),
	});
});

async function threeMerges() {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const annBen = await pair(ann, ben);
	const annCal = await pair(ann, cal);
	await merge(ann, dee);
	await merge(ben, cal);
	await merge(cal, dee);
	return { ann, ben, cal, annBen, annCal };
}

it("R21-D4-control: undoing Cal, Ben, then Ann leaves both questions open on their original pairs", async () => {
	const { ann, ben, cal, annBen, annCal } = await threeMerges();
	await undo(cal);
	await undo(ben);
	await undo(ann);
	expect({ annBen: await state(annBen), annCal: await state(annCal) }).toEqual({
		annBen: open(ann, ben),
		annCal: open(ann, cal),
	});
});

it("R21-D1b: undoing Cal, Ann, then Ben leaves both questions open on their original pairs", async () => {
	const { ann, ben, cal, annBen, annCal } = await threeMerges();
	await undo(cal);
	await undo(ann);
	await undo(ben);
	expect({ annBen: await state(annBen), annCal: await state(annCal) }).toEqual({
		annBen: open(ann, ben),
		annCal: open(ann, cal),
	});
});

it("R21-D1c: with Ann/Cal asked first and touched by an undone merge, undoing Cal, Ann, then Ben leaves both open", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const eve = await add("Eve");
	const annCal = await pair(ann, cal);
	const annBen = await pair(ann, ben);
	await merge(cal, eve);
	await undo(cal);
	expect(await state(annCal)).toEqual(open(ann, cal));
	await merge(ann, dee);
	await merge(ben, cal);
	await merge(cal, dee);
	await undo(cal);
	await undo(ann);
	await undo(ben);
	expect({ annBen: await state(annBen), annCal: await state(annCal) }).toEqual({
		annBen: open(ann, ben),
		annCal: open(ann, cal),
	});
});

it.each(["Ben/Dee", "Ann/Cal"])(
	"the older Ann/Ben question wins a tie with a moved %s question",
	async (other) => {
		const ann = await add("Ann");
		const ben = await add("Ben");
		const cal = await add("Cal");
		const dee = await add("Dee");
		const annBen = await pair(ann, ben);
		const shared = other === "Ben/Dee";
		const second = shared ? await pair(ben, dee) : await pair(ann, cal);
		if (shared) {
			await merge(ben, cal);
			await merge(ann, dee);
		} else {
			await merge(ann, dee);
			await merge(ben, cal);
		}
		expect(await state(annBen)).toEqual(open(dee, cal));
		expect((await state(second)).status).toBe("dismissed");
		if (!shared) {
			await merge(cal, dee);
			expect((await state(second)).status).toBe("resolved");
		}
		await undo(shared ? ben : ann);
		if (!shared) await undo(cal);
		expect(await state(second)).toEqual(shared ? open(ben, dee) : open(ann, cal));
		expect((await state(annBen)).status).toBe("dismissed");
		await undo(shared ? ann : ben);
		expect(await state(annBen)).toEqual(open(ann, ben));
		expect(await state(second)).toEqual(shared ? open(ben, dee) : open(ann, cal));
	},
);

it.each(["snapshots", "IDs only"])("recovers a legacy pair from a merge with %s", async (era) => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const id = await pair(ann, cal);
	const original = await getReviewRow(ctx.db, id);
	function legacy(json: string) {
		const payload = JSON.parse(json);
		delete payload.originalPersonIds;
		return JSON.stringify(payload);
	}
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: legacy(original.payload_json) })
		.where("id", "=", id)
		.execute();
	await merge(ann, ben);
	const entry = await currentMerge(ctx.db, ann, "merge");
	expect.assert(entry?.after_json);
	const record = JSON.parse(entry.after_json);
	const moved = await getReviewRow(ctx.db, id);
	if (era === "IDs only") {
		expect(record.reviewItemIds).toContain(id);
		delete record.reviewChanges;
		await ctx.db
			.updateTable("review_item")
			.set({ payload_json: legacy(original.payload_json), subject_key: original.subject_key })
			.where("id", "=", id)
			.execute();
	} else {
		record.reviewChanges[0].after.payload_json = legacy(moved.payload_json);
		await ctx.db
			.updateTable("review_item")
			.set({ payload_json: legacy(moved.payload_json) })
			.where("id", "=", id)
			.execute();
	}
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("id", "=", entry.id)
		.execute();
	await undo(ann);
	expect(await state(id)).toEqual(open(ann, cal));
	expect((await getReviewRow(ctx.db, id)).person_id).toBe(ann);
});

it("a rescan of the moved pair keeps the original presentation order for undo", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const id = await pair(ann, cal);
	const original = await getReviewRow(ctx.db, id);
	await merge(ann, ben);
	expect(await pair(cal, ben)).toBe(id);
	await undo(ann);
	expect(await getReviewRow(ctx.db, id)).toEqual(original);
});

it.each(["different", "dismiss"] as const)(
	"a %s answer survives erasure of the former source",
	async (action) => {
		const ann = await add("Ann");
		const ben = await add("Ben");
		const cal = await add("Cal");
		const id = await pair(ann, cal);
		await merge(ann, ben);
		await answerReviewItem(ctx, id, { action }, "owner");
		const answered = await getReviewRow(ctx.db, id);
		await undo(ann);
		await deletePerson(ctx, ann, { deleteCards: true }, "owner");
		expect(await getReviewRow(ctx.db, id)).toEqual(answered);
		expect(JSON.stringify(answered)).not.toContain(ann);
	},
);

it("deleting a former source of the winning question preserves the displaced question", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const winner = await pair(dee, cal);
	const displaced = await pair(ben, ann);
	await merge(ann, dee);
	await merge(cal, ben);
	await answerReviewItem(ctx, winner, { action: "different" }, "owner");
	await undo(cal);
	expect((await state(displaced)).status).toBe("dismissed");
	await deletePerson(ctx, cal, { deleteCards: true }, "owner");
	await undo(ann);
	expect(await state(displaced)).toEqual(open(ben, ann));
});

it("reopens the merged question in the released v0.1.0 backup", async () => {
	await restoreBackup(ctx, resolve("test/fixtures/backups/v0.1.0.zip"), {
		schemaVersion: schemaVersion(ctx.dialect),
	});
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("subject_key", "like", "duplicate_person:pair:%")
		.executeTakeFirstOrThrow();
	const payload = reviewPayload(row, "duplicate_person");
	expect.assert(payload.scope === "pair");
	const [kept, source] = payload.personIds;
	expect(JSON.parse(row.resolution_json ?? "{}")).toEqual({ answer: "merged", keptId: kept });
	await undo(source);
	expect(await state(row.id)).toEqual(open(kept, source));
});

it("reopens a legacy collision whose replacement was erased", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const id = await pair(ann, cal);
	const before = await getReviewRow(ctx.db, id);
	const { mergeId } = await merge(ann, ben);
	const payload = JSON.parse(before.payload_json);
	delete payload.originalPersonIds;
	await ctx.db
		.updateTable("review_item")
		.where("id", "=", id)
		.set({
			...before,
			payload_json: JSON.stringify(payload),
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ mergeId }),
		})
		.execute();
	await undo(ann);
	expect(await state(id)).toEqual(open(ann, cal));
});

// Builds before this one stored no original pair.
async function forgetOriginal(
	id: string,
	{ payload: change, ...set }: { payload?: object; subject_key?: string; person_id?: string } = {},
) {
	const payload = JSON.parse((await getReviewRow(ctx.db, id)).payload_json);
	delete payload.originalPersonIds;
	await ctx.db
		.updateTable("review_item")
		.set({ ...set, payload_json: JSON.stringify({ ...payload, ...change }) })
		.where("id", "=", id)
		.execute();
}

// v0.1.0 merged Ann into Ben while the Ann/Dee question was open. It moved only
// person_id and listed the question by ID, without snapshots.
async function legacyMerge() {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const dee = await add("Dee");
	const id = await pair(ann, dee);
	await merge(ann, ben);
	const entry = await currentMerge(ctx.db, ann, "merge");
	expect.assert(entry?.after_json);
	const record = JSON.parse(entry.after_json);
	delete record.reviewChanges;
	record.reviewItemIds = [id];
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("id", "=", entry.id)
		.execute();
	await forgetOriginal(id, {
		payload: { personIds: [ann, dee] },
		subject_key: key.duplicatePair(ann, dee),
		person_id: ben,
	});
	return { ann, ben, dee, id };
}

it("a v0.1.0 question follows its merge on the next unrelated merge and keeps its pair after that merge is deleted", async () => {
	const { ann, ben, dee, id } = await legacyMerge();
	const cal = await add("Cal");
	const eve = await add("Eve");
	await merge(eve, cal);
	expect(await state(id)).toEqual(open(ben, dee));
	// Deleting Cal also deletes the record of the merge that first moved the question.
	await deletePerson(ctx, cal, { deleteCards: true }, "owner");
	await undo(ann);
	expect(await state(id)).toEqual(open(ann, dee));
});

it("a v0.1.0 question displaced by an unrelated merge survives deleting a contact from that merge", async () => {
	const { ann, ben, dee, id } = await legacyMerge();
	const modern = await pair(ben, dee);
	const cal = await add("Cal");
	const eve = await add("Eve");
	await merge(eve, cal);
	const displaced = { status: "dismissed", subject: "replaced", personIds: ["Ben", "Dee"] };
	expect({ legacy: await state(id), modern: await state(modern) }).toEqual({
		legacy: displaced,
		modern: open(ben, dee),
	});
	await deletePerson(ctx, cal, { deleteCards: true }, "owner");
	expect(await state(id)).toEqual(displaced);
	await undo(ann);
	expect({ legacy: await state(id), modern: await state(modern) }).toEqual({
		legacy: open(ann, dee),
		modern: open(ben, dee),
	});
});

it("a v0.1.0 question about two steps of one merge closes under the merge that joined them", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const eve = await add("Eve");
	const fay = await add("Fay");
	await merge(ann, cal);
	await merge(cal, ben);
	// v0.1.0 closed only the pair each merge joined directly.
	const id = await pair(ann, ben);
	await forgetOriginal(id, { person_id: ben });
	await merge(fay, eve);
	expect((await state(id)).status).toBe("resolved");
	await deletePerson(ctx, eve, { deleteCards: true }, "owner");
	expect((await state(id)).status).toBe("resolved");
	await undo(cal);
	expect(await state(id)).toEqual(open(cal, ben));
});

it("a displaced question keeps the merge that displaced it when an unrelated merge reconciles every pair", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const dee = await add("Dee");
	const cal = await add("Cal");
	const eve = await add("Eve");
	await pair(ben, dee);
	const displaced = await pair(ann, dee);
	await merge(ann, ben);
	const before = await getReviewRow(ctx.db, displaced);
	expect(before.subject_key).toBe(`replaced:${displaced}`);
	// A question from before the upgrade makes the next merge reconcile every pair.
	await forgetOriginal(await pair(await add("Gus"), await add("Hal")));
	await merge(eve, cal);
	expect(await getReviewRow(ctx.db, displaced)).toEqual(before);
	await deletePerson(ctx, cal, { deleteCards: true }, "owner");
	expect(await getReviewRow(ctx.db, displaced)).toEqual(before);
	await undo(ann);
	expect(await state(displaced)).toEqual(open(ann, dee));
});

it("a v0.1.0 decision made after the merge goes back to the merged contact on undo", async () => {
	const { ann, ben, dee, id } = await legacyMerge();
	await ctx.db
		.updateTable("review_item")
		.set({ status: "dismissed", resolved_at: at, resolution_json: '{"answer":"different"}' })
		.where("id", "=", id)
		.execute();
	await undo(ann);
	expect((await getReviewRow(ctx.db, id)).person_id).toBe(ann);
	// The decision is about Ann and Dee, so deleting Ben leaves it.
	await deletePerson(ctx, ben, { deleteCards: true }, "owner");
	expect(await state(id)).toEqual({ ...open(ann, dee), status: "dismissed" });
});

it("a decision on the moved v0.1.0 question stays with the contacts it names after undo", async () => {
	const { ann, ben, dee, id } = await legacyMerge();
	await merge(await add("Eve"), await add("Cal"));
	expect(await state(id)).toEqual(open(ben, dee));
	await answerReviewItem(ctx, id, { action: "different" }, "owner");
	await undo(ann);
	expect((await getReviewRow(ctx.db, id)).person_id).toBe(ben);
	expect(await state(id)).toEqual({ ...open(ben, dee), status: "dismissed" });
});

it("an owner's Merge answer keeps its record when the kept contact is merged again and undone", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const id = await pair(ann, ben);
	await answerReviewItem(ctx, id, { action: "merge", keepPersonId: ann }, "owner");
	const answered = await getReviewRow(ctx.db, id);
	expect(answered.status).toBe("resolved");
	await merge(ann, cal);
	expect(await getReviewRow(ctx.db, id)).toEqual(answered);
	await undo(ann);
	expect(await getReviewRow(ctx.db, id)).toEqual(answered);
	await deletePerson(ctx, cal, { deleteCards: true }, "owner");
	expect(await getReviewRow(ctx.db, id)).toEqual(answered);
});

it("a v0.1.0 Merge answer for contacts already merged together reopens when undo separates them", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const dee = await add("Dee");
	await merge(ann, ben);
	await merge(dee, ben);
	const id = await pair(ann, dee);
	await forgetOriginal(id, { person_id: ben });
	await answerReviewItem(ctx, id, { action: "merge", keepPersonId: ann }, "owner");
	expect(JSON.parse((await getReviewRow(ctx.db, id)).resolution_json ?? "{}")).toEqual({
		keptId: ben,
	});
	await undo(dee);
	expect(await state(id)).toEqual(open(ben, dee));
});

it("recovers the original pair of a question moved twice by a build that stored no original", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const dee = await add("Dee");
	const id = await pair(ann, cal);
	await forgetOriginal(id);
	await merge(ann, ben);
	await forgetOriginal(id);
	await merge(cal, dee);
	await forgetOriginal(id);
	await undo(ann);
	expect(await state(id)).toEqual(open(ann, dee));
});

it("a question closed by merging its second contact names that merge for undo", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const dee = await add("Dee");
	const id = await pair(ann, dee);
	await merge(ann, ben);
	const { mergeId } = await merge(dee, ben);
	expect(review.toReviewItem(await getReviewRow(ctx.db, id)).mergeId).toBe(mergeId);
});

it("a question displaced by an older one keeps its own merge after the older one is answered", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const kim = await add("Kim");
	const xia = await add("Xia");
	const older = await pair(ann, xia);
	const younger = await pair(ben, xia);
	await merge(ben, kim);
	await merge(ann, kim);
	expect({ older: await state(older), younger: await state(younger) }).toEqual({
		older: open(kim, xia),
		younger: { status: "dismissed", subject: "replaced", personIds: ["Kim", "Xia"] },
	});
	await answerReviewItem(ctx, older, { action: "different" }, "owner");
	await undo(ann);
	await deletePerson(ctx, ann, { deleteCards: true }, "owner");
	expect((await state(younger)).status).toBe("dismissed");
	await undo(ben);
	expect(await state(younger)).toEqual(open(ben, xia));
});

// The answer reads the question, then another window changes it before the answer is saved.
function changeAfterRead(change: () => Promise<unknown>) {
	const read = review.getReviewRow;
	vi.spyOn(review, "getReviewRow").mockImplementationOnce(async (db, id) => {
		const row = await read(db, id);
		await change();
		return row;
	});
}

it("a Different answer fails if another window merges the pair after it was read", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const id = await pair(ann, ben);
	changeAfterRead(() => merge(ann, ben));
	await expect(answerReviewItem(ctx, id, { action: "different" }, "owner")).rejects.toThrow(
		"These contacts changed",
	);
	expect(JSON.parse((await getReviewRow(ctx.db, id)).resolution_json ?? "{}")).toMatchObject({
		answer: "merged",
	});
});

it("a Dismiss answer fails if another window moves the pair after it was read", async () => {
	const ann = await add("Ann");
	const ben = await add("Ben");
	const cal = await add("Cal");
	const id = await pair(ann, ben);
	changeAfterRead(() => merge(ann, cal));
	await expect(answerReviewItem(ctx, id, { action: "dismiss" }, "owner")).rejects.toThrow(
		"These contacts changed",
	);
	expect(await state(id)).toEqual(open(cal, ben));
});
