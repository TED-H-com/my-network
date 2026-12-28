import { afterEach, beforeEach, expect, it } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { currentMerge } from "./changelog.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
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
// Person IDs are printed as names so that failures read the same on both databases.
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

async function people() {
	return {
		a: await add("Ann"),
		b: await add("Ben"),
		c: await add("Cal"),
		d: await add("Dee"),
		e: await add("Eve"),
	};
}

// Ann/Cal open, Ben/Dee answered different; merge Ann->Ben, Cal->Dee (closes
// Ann/Cal by collision), Dee->Eve, then undo Ann (records the split only).
async function split() {
	const p = await people();
	const id = await pair(p.a, p.c);
	const other = await pair(p.b, p.d);
	await answerReviewItem(ctx, other, { action: "different" }, "owner");
	const decision = await getReviewRow(ctx.db, other);
	await merge(p.a, p.b);
	await merge(p.c, p.d);
	await merge(p.d, p.e);
	await undo(p.a);
	expect((await state(id)).status).toBe("dismissed");
	return { ...p, id, other, decision };
}

it.each(["Fran", "Ben"] as const)(
	"once every merge is undone, the question that followed Ann into %s is back on Ann and Cal",
	async (into) => {
		const { a, b, c, d, id, other, decision } = await split();
		const target = into === "Fran" ? await add("Fran") : b;
		await merge(a, target);
		await undo(d);
		await undo(c);
		// The question follows Ann to the contact she is in now.
		expect(await state(id)).toEqual(open(target, c));
		// Undo the last remaining merge. Every person is separate again.
		await undo(a);
		expect(await state(id)).toEqual(open(a, c));
		expect(await getReviewRow(ctx.db, other)).toEqual(decision);
	},
);

it.each(["Fran", "Ben"] as const)(
	"the same undos with Ann's merge into %s undone first end on Ann and Cal",
	async (into) => {
		const { a, b, c, d, id, other, decision } = await split();
		const target = into === "Fran" ? await add("Fran") : b;
		await merge(a, target);
		await undo(a);
		await undo(d);
		await undo(c);
		expect(await state(id)).toEqual(open(a, c));
		expect(await getReviewRow(ctx.db, other)).toEqual(decision);
	},
);

it("after Ann's split is recorded, undoing Dee from Eve reopens Ann and Dee as undoing Ann alone does", async () => {
	const { a, d, id } = await split();
	await undo(d);
	// Same people state as the control below: Ann and Ben separate, Cal in Dee,
	// Dee separate.
	expect(await state(id)).toEqual(open(a, d));
});

it("without Dee's further merge, undoing Ann reopens Ann and Dee", async () => {
	const p = await people();
	const id = await pair(p.a, p.c);
	const other = await pair(p.b, p.d);
	await answerReviewItem(ctx, other, { action: "different" }, "owner");
	await merge(p.a, p.b);
	await merge(p.c, p.d);
	await undo(p.a);
	expect(await state(id)).toEqual(open(p.a, p.d));
});

it("an answer given to the reopened question survives undoing the merge it followed", async () => {
	const { a, c, d, id } = await split();
	const fran = await add("Fran");
	await merge(a, fran);
	await undo(d);
	await undo(c);
	await answerReviewItem(ctx, id, { action: "different" }, "owner");
	const answered = await getReviewRow(ctx.db, id);
	await undo(a);
	expect(await getReviewRow(ctx.db, id)).toEqual(answered);
});

it("the split survives Dee being merged into Eve again before Cal is undone", async () => {
	const { a, c, d, e, id } = await split();
	await undo(d);
	await merge(d, e);
	await undo(d);
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
});

it("undoing Dee from Eve before Ann reopens Ann and Dee", async () => {
	const p = await people();
	const id = await pair(p.a, p.c);
	const other = await pair(p.b, p.d);
	await answerReviewItem(ctx, other, { action: "different" }, "owner");
	await merge(p.a, p.b);
	await merge(p.c, p.d);
	await merge(p.d, p.e);
	await undo(p.d);
	await undo(p.a);
	expect(await state(id)).toEqual(open(p.a, p.d));
});

it("after Ben is permanently deleted, undoing Cal still reopens the question about Ann and Cal", async () => {
	const { a, b, c, d, id } = await split();
	await undo(d);
	await deletePerson(ctx, b, { deleteCards: true }, "owner");
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
});

it("without Ben's deletion the same undos reopen Ann and Cal", async () => {
	const { a, c, d, id } = await split();
	await undo(d);
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
});

it("keeps a different-people answer for Fran and Dee through both remaining undos", async () => {
	const { a, c, d, id, other, decision } = await split();
	const fran = await add("Fran");
	await merge(a, fran);
	await undo(d);
	expect(await state(id)).toEqual(open(fran, d));
	await answerReviewItem(ctx, id, { action: "different" }, "owner");
	const answered = await getReviewRow(ctx.db, id);
	await undo(a);
	await undo(c);
	expect(await getReviewRow(ctx.db, id)).toEqual(answered);
	expect(await getReviewRow(ctx.db, other)).toEqual(decision);
});

it("keeps Ann's question when Fran is deleted after Ann returns", async () => {
	const { a, c, d, id } = await split();
	const fran = await add("Fran");
	await merge(a, fran);
	await undo(d);
	expect(await state(id)).toEqual(open(fran, d));
	await undo(a);
	await eraseAndCheck(fran, id);
	expect(await state(id)).toEqual(open(a, d));
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
});

it("erases the question with Fran when Ann is still merged into her", async () => {
	const { a, c, d, id } = await split();
	const fran = await add("Fran");
	await merge(a, fran);
	await undo(d);
	expect(await state(id)).toEqual(open(fran, d));
	await deletePerson(ctx, fran, { deleteCards: true }, "owner");
	await undo(c);
	await expect(getReviewRow(ctx.db, id)).rejects.toMatchObject({ code: "not_found" });
	expect(
		await ctx.db.selectFrom("person").select("id").where("id", "in", [a, fran]).execute(),
	).toEqual([]);
});

it("requires Dee to return from Eve before Cal can return from Dee", async () => {
	const { a, c, d, id } = await split();
	const before = await getReviewRow(ctx.db, id);
	await expect(undo(c)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "later_person_merge", mergedId: d },
	});
	expect(await getReviewRow(ctx.db, id)).toEqual(before);
	await undo(d);
	expect(await state(id)).toEqual(open(a, d));
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
});

it("leaves a card question with three candidates alone when a split pair reopens", async () => {
	const { a, b, c, d, id } = await split();
	const cardId = (await createCard(ctx, { front: await renderTestCard() })).id;
	const question = await openReviewItem(ctx.db, at, {
		kind: "duplicate_person",
		subjectKey: key.duplicateCard(cardId),
		cardId,
		payload: {
			scope: "card",
			candidates: [a, b, d].map((personId) => ({
				personId,
				reasons: ["name"],
				score: 0.6,
				faceSimilarity: null,
			})),
		},
	});
	expect.assert(question);
	const before = await getReviewRow(ctx.db, question);
	await undo(d);
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
	expect(await getReviewRow(ctx.db, question)).toEqual(before);
});

async function eraseAndCheck(personId: string, id: string) {
	await deletePerson(ctx, personId, { deleteCards: true }, "owner");
	expect(JSON.stringify(await getReviewRow(ctx.db, id))).not.toContain(personId);
	const records = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("action", "=", "merge")
		.execute();
	for (const record of records) {
		const { reviewChanges } = JSON.parse(record.after_json ?? "{}");
		expect(JSON.stringify(reviewChanges ?? [])).not.toContain(personId);
	}
}

it("can lose Ben and his answer before Dee returns without losing Ann's split", async () => {
	const { a, b, c, d, id, other } = await split();
	await eraseAndCheck(b, id);
	await expect(getReviewRow(ctx.db, other)).rejects.toMatchObject({ code: "not_found" });
	await undo(d);
	expect(await state(id)).toEqual(open(a, d));
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
});

it("tracks every step when Ann moves twice while the question is closed", async () => {
	const { a, c, d, id } = await split();
	const fran = await add("Fran");
	const gin = await add("Gin");
	await merge(a, fran);
	await merge(fran, gin);
	await undo(d);
	expect(await state(id)).toEqual(open(gin, d));
	await undo(c);
	expect(await state(id)).toEqual(open(gin, c));
	await undo(fran);
	expect(await state(id)).toEqual(open(fran, c));
	await undo(a);
	expect(await state(id)).toEqual(open(a, c));
});

it("waits for the answered Ben and Dee pair to split again", async () => {
	const { a, b, c, d, id, other, decision } = await split();
	await merge(a, b);
	await undo(d);
	expect((await state(id)).status).toBe("dismissed");
	await undo(a);
	expect(await state(id)).toEqual(open(a, d));
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
	expect(await getReviewRow(ctx.db, other)).toEqual(decision);
});

it("keeps Cal's undo after Dee returns first and Ben is erased", async () => {
	const { a, b, c, d, e } = await people();
	const id = await pair(a, c);
	await answerReviewItem(ctx, await pair(b, d), { action: "different" }, "owner");
	await merge(a, b);
	await merge(c, d);
	await merge(d, e);
	await undo(d);
	await undo(a);
	expect(await state(id)).toEqual(open(a, d));
	await eraseAndCheck(b, id);
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
});

it("keeps a second answered pair closed until Cal returns from Dee", async () => {
	const { a, c, d, id } = await split();
	const second = await pair(a, d);
	await answerReviewItem(ctx, second, { action: "different" }, "owner");
	const answer = await getReviewRow(ctx.db, second);
	await undo(d);
	expect((await state(id)).status).toBe("dismissed");
	await undo(c);
	expect(await state(id)).toEqual(open(a, c));
	expect(await getReviewRow(ctx.db, second)).toEqual(answer);
});

it("recovers a saved split from an older undo even after its replacement is erased", async () => {
	const { a, b, c, d, id } = await split();
	const saved = await getReviewRow(ctx.db, id);
	const closing = await currentMerge(ctx.db, c, "merge");
	expect.assert(closing);
	await undo(d);
	// Earlier builds returned Dee without touching either the split or Cal's snapshot.
	await ctx.db.updateTable("review_item").set(saved).where("id", "=", id).execute();
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: closing.after_json })
		.where("id", "=", closing.id)
		.execute();
	await eraseAndCheck(b, id);
	const fran = await add("Fran");
	await merge(a, fran);
	await undo(c);
	expect(await state(id)).toEqual(open(fran, c));
	await undo(a);
	expect(await state(id)).toEqual(open(a, c));
});

it("restores a split in the original presentation order when Cal was listed first", async () => {
	const { a, b, c, d, e } = await people();
	const id = await pair(c, a);
	const original = await getReviewRow(ctx.db, id);
	await answerReviewItem(ctx, await pair(b, d), { action: "different" }, "owner");
	await merge(a, b);
	await merge(c, d);
	await merge(d, e);
	await undo(a);
	await undo(d);
	expect(await state(id)).toEqual(open(d, a));
	expect((await getReviewRow(ctx.db, id)).person_id).toBe(d);
	await undo(c);
	expect(await getReviewRow(ctx.db, id)).toEqual(original);
});
