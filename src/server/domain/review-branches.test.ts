import { afterEach, beforeEach, expect, it } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { IdentityEdit } from "../../shared/edit.ts";
import type { Identity } from "../../shared/model.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { deleteCard } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import {
	closeReviewItems,
	getReviewRow,
	listReviewItems,
	openReviewItem,
	reviewPayload,
} from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

const at = "2026-05-01T12:00:00.000Z";
let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});

async function add(latin: string, identities: IdentityEdit[] = []) {
	return (
		await savePerson(
			ctx,
			null,
			{ edit: person({ latin }, { identities }), baseUpdatedAt: null },
			"owner",
		)
	).id;
}
const row = (id: string) => getReviewRow(ctx.db, id);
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

it("refuses a kind-only bulk dismissal and treats an empty subject list as matching nothing", async () => {
	const id = await pair(await add("David Wang"), await add("Mei Lin"));
	const before = await row(id);
	await expect(
		closeReviewItems(ctx.db, at, { kind: "duplicate_person" }, "dismissed", null),
	).rejects.toMatchObject({
		code: "internal",
		message: "Refusing to close review items without a subject",
	});
	expect(await closeReviewItems(ctx.db, at, { subjectKey: [] }, "dismissed", null)).toBe(0);
	expect(await row(id)).toEqual(before);
	expect(
		await closeReviewItems(ctx.db, at, { subjectKey: before.subject_key }, "dismissed", null),
	).toBe(1);
	expect(await row(id)).toEqual({
		...before,
		status: "dismissed",
		resolution_json: "{}",
		resolved_at: at,
	});
});

it("lists a damaged non-object payload as empty and refuses to answer it or read it as another kind", async () => {
	const id = await pair(await add("David Wang"), await add("Mei Lin"));
	const original = await row(id);
	expect(() => reviewPayload(original, "face_match")).toThrow(
		expect.objectContaining({
			code: "bad_request",
			message: "This review item is not of kind face_match",
		}),
	);
	// The app never stores such a payload, but restore copies rows as stored and the column is
	// free text, so its JSON can parse without being a question.
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: "[]" })
		.where("id", "=", id)
		.execute();
	const page = await listReviewItems(ctx.db, { status: "open", limit: 1 });
	expect(page.items).toMatchObject([{ id, kind: "duplicate_person" }]);
	expect(page.items[0]?.payload).toEqual({});
	await expect(answerReviewItem(ctx, id, { action: "different" }, "owner")).rejects.toMatchObject({
		code: "internal",
		message: "A stored review item has an unreadable payload",
	});
	expect(await row(id)).toEqual({ ...original, payload_json: "[]" });
});

const role = (latin: string) => identity({ latin: "Example Tech" }, [{ latin }]);
async function rolePair(personId: string, a: string, b: string) {
	const id = await openReviewItem(ctx.db, at, {
		kind: "duplicate_role",
		personId,
		subjectKey: key.duplicateRole(a, b),
		payload: { identityIds: [a, b] },
	});
	expect.assert(id);
	return id;
}

it("collapses only redundant role pairs and omits unchanged comparisons from the undo record", async () => {
	const personId = await add("David Wang", ["Lead", "Chair", "Director", "Engineer"].map(role));
	const [a, b, c, d] = (await getPerson(ctx.db, personId)).identities.map((r) => r.id);
	expect.assert(a && b && c && d);
	const existing = await rolePair(personId, a, c);
	await answerReviewItem(ctx, existing, { action: "dismiss" }, "owner");
	const overlap = await rolePair(personId, b, c);
	const moving = await rolePair(personId, b, d);
	const untouched = await rolePair(personId, c, d);
	const all = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
	const before = await all();
	const { mergeId } = await mergeIdentities(ctx, personId, a, b, "owner");
	expect.assert(mergeId);
	expect(await row(existing)).toEqual(before.find((q) => q.id === existing));
	expect(await row(untouched)).toEqual(before.find((q) => q.id === untouched));
	expect(await row(overlap)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ replacementId: existing, mergeId }),
	});
	expect(await row(moving)).toMatchObject({
		subject_key: key.duplicateRole(a, d),
		status: "open",
		payload_json: JSON.stringify({ identityIds: [a, d] }),
	});
	const log = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("group_id", "=", mergeId)
		.where("entity_type", "=", "person")
		.executeTakeFirstOrThrow();
	expect.assert(log.after_json);
	const { reviewChanges } = JSON.parse(log.after_json) as {
		reviewChanges: { before: { id: string } }[];
	};
	expect(reviewChanges.map((change) => change.before.id).sort()).toEqual([overlap, moving].sort());
	await undoMergeIdentities(ctx, personId, b, "owner");
	expect(await all()).toEqual(before);
});

it.each(["linked", "missing"])(
	"keeps independent title questions when roles combine with the card reference %s",
	async (card) => {
		const personId = await add("David Wang", [role("Lead"), role("Director")]);
		const [a, b] = (await getPerson(ctx.db, personId)).identities;
		expect.assert(a && b);
		const cardId = (await createCard(ctx, { front: await renderTestCard() })).id;
		async function ask(r: Identity) {
			const id = await openReviewItem(ctx.db, at, {
				kind: "title_history",
				personId,
				// The app links every open title question to its card, but the column is nullable.
				cardId: card === "linked" ? cardId : null,
				subjectKey: key.titleHistory(cardId, r.id),
				payload: {
					identityId: r.id,
					organization: { local: "", latin: "Example Tech" },
					department: null,
					notOnCard: r.titles.map(({ id, title }) => ({ id, title })),
					added: [],
					cardReceivedDate: null,
					otherCardsLatestDate: null,
				},
			});
			expect.assert(id);
			return row(id);
		}
		const first = await ask(a),
			second = await ask(b);
		await mergeIdentities(ctx, personId, a.id, b.id, "owner");
		expect(await row(first.id)).toEqual(first);
		expect(await row(second.id)).toEqual({
			...second,
			subject_key: card === "linked" ? `${first.subject_key}:${second.id}` : second.subject_key,
			payload_json: JSON.stringify({ ...reviewPayload(second, "title_history"), identityId: a.id }),
		});
		await undoMergeIdentities(ctx, personId, b.id, "owner");
		expect(await row(second.id)).toEqual(second);
		expect(await row(first.id)).toEqual(first);
	},
);

it("undo skips a deleted draft question and still restores the surviving pair", async () => {
	const a = await add("David Wang"),
		b = await add("Dave Wang");
	const cardId = (await createCard(ctx, { front: await renderTestCard() })).id;
	const question = await openReviewItem(ctx.db, at, {
		kind: "duplicate_person",
		cardId,
		subjectKey: key.duplicateCard(cardId),
		payload: {
			scope: "card",
			candidates: [{ personId: a, reasons: ["name"], score: 0.6, faceSimilarity: null }],
		},
	});
	const original = await row(await pair(a, b));
	const record = await merge(a, b);
	expect(record.reviewChanges?.map((q) => q.before.id)).toContain(question);
	await deleteCard(ctx, cardId, "owner");
	await undo(a);
	expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([original]);
});

it("undo leaves a closed pair alone when restored data has no resolution identifying the merge", async () => {
	const a = await add("David Wang"),
		b = await add("Dave Wang");
	const id = await pair(a, b);
	await merge(a, b);
	await ctx.db
		.updateTable("review_item")
		.set({ resolution_json: null })
		.where("id", "=", id)
		.execute();
	const closed = await row(id);
	expect(closed.status).toBe("resolved");
	await undo(a);
	expect(await row(id)).toEqual(closed);
});

it.each(["original", "merged again"])(
	"a pair displaced by a kept-separate answer reopens once merges move it off that pair, then follows each undo (%s)",
	async (state) => {
		const a = await add("Ann"),
			b = await add("Ben"),
			c = await add("Cal"),
			d = await add("Dee"),
			e = await add("Eve");
		const id = await pair(a, c);
		const original = await row(id);
		const other = await pair(b, d);
		await answerReviewItem(ctx, other, { action: "different" }, "owner");
		const decision = await row(other);
		await merge(a, b);
		const { mergeId } = await merge(c, d);
		const closed = await row(id);
		expect(closed).toMatchObject({
			status: "dismissed",
			resolution_json: JSON.stringify({ replacementId: other, mergeId }),
		});
		await merge(d, e);
		await undo(a);
		expect(await row(id)).toEqual({
			...original,
			payload_json: JSON.stringify({
				...reviewPayload(original, "duplicate_person"),
				personIds: [a, e],
			}),
			subject_key: key.duplicatePair(a, e),
		});
		const target = state === "original" ? a : await add("Fran");
		if (target !== a) await merge(a, target);
		await undo(d);
		await undo(c);
		expect(await row(id)).toEqual({
			...original,
			person_id: target,
			subject_key: key.duplicatePair(target, c),
			payload_json: JSON.stringify({
				...reviewPayload(original, "duplicate_person"),
				personIds: [target, c],
			}),
		});
		expect(await row(other)).toEqual(decision);
	},
);

it("undo attributes a collision with a restored original subject to the merge being reversed", async () => {
	const a = await add("Ann"),
		b = await add("Ben"),
		c = await add("Cal");
	const original = await row(await pair(a, c));
	const { mergeId } = await merge(a, b);
	// A legacy question can still name the pre-merge contacts.
	const existing = await pair(a, c);
	await answerReviewItem(ctx, existing, { action: "different" }, "owner");
	const answer = await row(existing);
	await undo(a);
	expect(await row(existing)).toEqual(answer);
	expect(await row(original.id)).toMatchObject({
		person_id: a,
		payload_json: original.payload_json,
		subject_key: `replaced:${original.id}`,
		status: "dismissed",
		resolution_json: JSON.stringify({ replacementId: existing, mergeId }),
	});
});

it("role undo preserves a reopened comparison with a newer presentation order", async () => {
	const personId = await add("David Wang", [role("Lead"), role("Chair")]);
	const [a, b] = (await getPerson(ctx.db, personId)).identities.map((r) => r.id);
	expect.assert(a && b);
	const id = await rolePair(personId, a, b);
	await mergeIdentities(ctx, personId, a, b, "owner");
	expect((await row(id)).status).toBe("resolved");
	// Replay a refreshed question under the same symmetric subject before undo.
	expect(
		await openReviewItem(
			ctx.db,
			at,
			{
				kind: "duplicate_role",
				personId,
				subjectKey: key.duplicateRole(b, a),
				payload: { identityIds: [b, a] },
			},
			{ reopen: true },
		),
	).toBe(id);
	const refreshed = await row(id);
	expect(refreshed).toMatchObject({
		status: "open",
		payload_json: JSON.stringify({ identityIds: [b, a] }),
	});
	await undoMergeIdentities(ctx, personId, b, "owner");
	expect(await row(id)).toEqual(refreshed);
});
