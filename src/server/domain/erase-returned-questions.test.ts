import { afterEach, beforeEach, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import type { ReviewKind } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { ReviewItemTable } from "../db/schema.ts";
import { createCard } from "./cards.ts";
import { confirmCard, detachCard } from "./confirm.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { getReviewRow, type NewReviewItem, openReviewItem, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

const at = "2026-05-01T12:00:00.000Z";
const actor = "owner";
const david = { local: "王大明", latin: "David Wang" };
const mei = { local: "林美菁", latin: "Meiching Lin" };
const company = { local: "範例科技", latin: "Example Tech" };
let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

function add(name: typeof david, ...titles: string[]) {
	const identities = titles.map((latin) => identity(company, [{ latin }]));
	return savePerson(ctx, null, { edit: person(name, { identities }), baseUpdatedAt: null }, actor);
}
const reviews = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
const history = () => ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute();
const erase = (id: string) => deletePerson(ctx, id, { deleteCards: true }, actor);

async function ask<K extends ReviewKind>(item: NewReviewItem<K>) {
	const id = await openReviewItem(ctx.db, at, item);
	expect.assert(id);
	return getReviewRow(ctx.db, id);
}

const tag = (personId: string, name: string) =>
	ask({
		kind: "tag_suggestion",
		personId,
		subjectKey: key.tagSuggestion(personId),
		payload: { tags: [{ name, category: "custom" }] },
	});

const roles = (personId: string, a: string, b: string) =>
	ask({
		kind: "duplicate_role",
		personId,
		subjectKey: key.duplicateRole(a, b),
		payload: { identityIds: [a, b] },
	});

const pair = (a: string, b: string) =>
	ask({
		kind: "duplicate_person",
		personId: a,
		subjectKey: key.duplicatePair(a, b),
		payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
	});

async function titleQuestion(personId: string, identityId: string, department = "") {
	const cardId = (await createCard(ctx, { front: await renderTestCard() })).id;
	const { reviewItemIds } = await confirmCard(
		ctx,
		cardId,
		{
			draft: draft({}, [
				draftIdentity(company, [{ latin: "Chair" }], {
					identityId,
					department: { local: "", latin: department },
				}),
			]),
			personId,
			isSelf: false,
			baseUpdatedAt: null,
			relationship: relationship(),
			faceIds: [],
		},
		actor,
	);
	expect.assert(reviewItemIds[0]);
	const row = await getReviewRow(ctx.db, reviewItemIds[0]);
	expect(row).toMatchObject({
		kind: "title_history",
		status: "open",
		person_id: personId,
		subject_key: key.titleHistory(cardId, identityId),
	});
	return row;
}

// Keep the source history without references to the erased keeper.
async function eraseKeeper(keptId: string, mergedId: string, mergeId: string) {
	const before = await history();
	const surviving = before.filter((row) => row.entity_id !== keptId);
	expect(surviving.filter((row) => row.entity_type === "merge")).toMatchObject([
		{ entity_id: mergedId, group_id: mergeId, action: "merge", before_json: null },
		{ entity_id: mergedId, action: "unmerge", before_json: JSON.stringify({ keptId }) },
	]);
	await erase(keptId);
	expect(await history()).toEqual([
		...surviving.map((row) => {
			if (row.group_id === mergeId)
				return { ...row, after_json: JSON.stringify({ keptId: null, mergedId }) };
			if (row.action !== "unmerge") return row;
			const undo = JSON.parse(row.after_json ?? "{}");
			undo.primaryRoles = undo.primaryRoles.filter(
				(role: { personId: string }) => role.personId === mergedId,
			);
			return {
				...row,
				before_json: JSON.stringify({ keptId: null }),
				after_json: JSON.stringify(undo),
			};
		}),
		{
			id: expect.any(String),
			group_id: expect.any(String),
			entity_type: "person",
			entity_id: keptId,
			action: "delete",
			actor,
			created_at: at,
			before_json: null,
			after_json: '{"cards":0,"cardsDeleted":true}',
		},
	]);
}

async function checkReturn(
	keeper: string,
	mergeId: string,
	original: ReviewItemTable,
	replacement: ReviewItemTable,
) {
	const source = original.person_id;
	expect.assert(source);
	expect(replacement.subject_key).toBe(original.subject_key);
	const displaced = {
		...original,
		status: "dismissed",
		resolved_at: at,
		subject_key: `replaced:${original.id}`,
		resolution_json: JSON.stringify({ replacementId: replacement.id, mergeId }),
	};
	await undoMergePeople(ctx, source, actor, mergeId);
	expect(await reviews()).toEqual([displaced, replacement]);
	await eraseKeeper(keeper, source, mergeId);
	expect(await reviews()).toEqual([
		{ ...displaced, resolution_json: JSON.stringify({ replacementId: replacement.id }) },
		replacement,
	]);
}

it("keeps a returned tag suggestion and the newer answer when the former keeper is erased", async () => {
	const { id: source } = await add(david);
	const { id: keeper } = await add(mei);
	const original = await tag(source, "Conference");
	const { mergeId } = await mergePeople(ctx, keeper, source, actor);
	// As with a restored database, the old subject already has a newer answer at undo.
	const newer = await tag(source, "Exhibitor");
	await answerReviewItem(ctx, newer.id, { action: "dismiss" }, actor);
	await checkReturn(keeper, mergeId, original, {
		...newer,
		status: "dismissed",
		resolved_at: at,
		resolution_json: '{"by":"owner"}',
	});
});

it("keeps a returned role comparison and its open replacement on the source", async () => {
	const source = await add(david, "Lead", "Chair");
	const keeper = await add(mei, "Lead", "Chair");
	const [a, b] = source.identities.map((r) => r.id);
	expect.assert(a && b);
	const original = await roles(source.id, a, b);
	const { mergeId } = await mergePeople(ctx, keeper.id, source.id, actor);
	await checkReturn(keeper.id, mergeId, original, await roles(source.id, b, a));
});

it("keeps the original printed and stored titles when a returned card question is replaced", async () => {
	const source = await add(david, "Lead");
	const keeper = await add(mei, "Lead");
	const role = source.identities[0];
	expect.assert(role);
	const original = await titleQuestion(source.id, role.id);
	const { mergeId } = await mergePeople(ctx, keeper.id, source.id, actor);
	const replacement = await ask({
		kind: "title_history",
		cardId: original.card_id,
		personId: source.id,
		subjectKey: original.subject_key,
		payload: { ...reviewPayload(original, "title_history"), otherCardsLatestDate: "2026-04-30" },
	});
	await checkReturn(keeper.id, mergeId, original, replacement);
});

it("keeps a returned duplicate pair with a third contact and their separate decision", async () => {
	const { id: source } = await add(david);
	const { id: keeper } = await add(mei);
	const { id: third } = await add({ local: "陳安", latin: "An Chen" });
	const original = await pair(source, third);
	const { mergeId } = await mergePeople(ctx, keeper, source, actor);
	const newer = await pair(source, third);
	await answerReviewItem(ctx, newer.id, { action: "different" }, actor);
	await checkReturn(keeper, mergeId, original, await getReviewRow(ctx.db, newer.id));
});

it("rejects both undo and repeating the merge after erasing the keeper", async () => {
	const { id: source } = await add(david);
	const { id: keeper } = await add(mei);
	await tag(source, "Conference");
	const { mergeId } = await mergePeople(ctx, keeper, source, actor);
	await tag(source, "Exhibitor");
	await undoMergePeople(ctx, source, actor, mergeId);
	await eraseKeeper(keeper, source, mergeId);
	const log = await history();
	const questions = await reviews();
	await expect(undoMergePeople(ctx, source, actor, mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "not_merged" },
	});
	await expect(mergePeople(ctx, keeper, source, actor)).rejects.toMatchObject({
		code: "not_found",
		details: { reason: "person_missing" },
	});
	expect(await reviews()).toEqual(questions);
	expect(await history()).toEqual(log);
});

it("drops both obsolete links when a later answer leaves the replacement on the erased keeper", async () => {
	const { id: source } = await add(david);
	const { id: keeper } = await add(mei);
	const original = await tag(source, "Conference");
	const { mergeId } = await mergePeople(ctx, keeper, source, actor);
	const newer = await tag(source, "Exhibitor");
	await undoMergePeople(ctx, source, actor, mergeId);
	const later = await mergePeople(ctx, keeper, source, actor);
	await answerReviewItem(ctx, newer.id, { action: "dismiss" }, actor);
	await undoMergePeople(ctx, source, actor, later.mergeId);
	const displaced = {
		...original,
		status: "dismissed",
		resolved_at: at,
		subject_key: `replaced:${original.id}`,
		resolution_json: JSON.stringify({ replacementId: newer.id, mergeId }),
	};
	expect(await reviews()).toEqual([
		displaced,
		{
			...newer,
			person_id: keeper,
			subject_key: `${key.tagSuggestion(keeper)}:${newer.id}`,
			status: "dismissed",
			resolved_at: at,
			resolution_json: '{"by":"owner"}',
		},
	]);
	await erase(keeper);
	expect(await reviews()).toEqual([{ ...displaced, resolution_json: "{}" }]);
});

it.each(["source", "third contact", "keeper"])(
	"retired title comparison on the %s survives only when it contains no erased role",
	async (owner) => {
		const source = await add(david, "Lead");
		const keeper = await add(mei);
		const role = source.identities[0];
		expect.assert(role);
		const prior = owner === "keeper" ? null : await titleQuestion(source.id, role.id);
		const { mergeId } = await mergePeople(ctx, keeper.id, source.id, actor);
		const question = prior ?? (await titleQuestion(keeper.id, role.id));
		// Keep the card link intact so the source's card can go home on undo.
		const edit = await snapshotPersonEdit(ctx.db, keeper.id);
		expect.assert(edit?.identities[0]);
		if (prior) edit.identities[0].titles = [];
		else edit.identities = [];
		await savePerson(ctx, keeper.id, { edit, baseUpdatedAt: null }, actor);
		await undoMergePeople(ctx, source.id, actor, mergeId);
		const retired = {
			...question,
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ reason: "person_unmerge", mergeId }),
		};
		expect(await reviews()).toEqual([retired]);
		if (owner === "third contact") {
			const cardId = question.card_id;
			expect.assert(cardId);
			await detachCard(ctx, cardId, { removeAdded: false }, actor);
			const third = await add({ local: "陳安", latin: "An Chen" });
			await confirmCard(
				ctx,
				cardId,
				{
					draft: draft({}, []),
					personId: third.id,
					isSelf: false,
					baseUpdatedAt: null,
					relationship: relationship(),
					faceIds: [],
				},
				actor,
			);
			retired.person_id = null;
			expect(await reviews()).toEqual([retired]);
		}
		if (prior) {
			await eraseKeeper(keeper.id, source.id, mergeId);
			expect(await reviews()).toEqual([
				{ ...retired, resolution_json: '{"reason":"person_unmerge"}' },
			]);
		} else {
			// The comparison on the keeper still names the erased source's transferred identity.
			await erase(source.id);
			expect(await reviews()).toEqual([]);
		}
	},
);

it("removes a retired comparison on a surviving role when its missing title went back to the erased source", async () => {
	const edit = person(david, {
		identities: [identity(company, [{ latin: "Chair" }, { latin: "Lead" }])],
	});
	const source = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
	const keeper = await add(mei, "Chair");
	const role = keeper.identities[0];
	expect.assert(role);
	const { mergeId, titles } = await mergePeople(ctx, keeper.id, source.id, actor);
	const question = await titleQuestion(keeper.id, role.id);
	expect.assert(titles[0]);
	expect(reviewPayload(question, "title_history").notOnCard).toEqual([
		{ id: titles[0].id, title: { local: "", latin: "Lead" } },
	]);
	await undoMergePeople(ctx, source.id, actor, mergeId);
	expect(await reviews()).toEqual([
		{
			...question,
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ reason: "person_unmerge", mergeId }),
		},
	]);
	await erase(source.id);
	expect(await reviews()).toEqual([]);
});

it.each(["copied", "edited"])(
	"erasing the source checks the %s department in a retired comparison on the keeper",
	async (version) => {
		const role = identity(company, [{ latin: "Chair" }], {
			department: { local: "", latin: "Research" },
		});
		const source = await savePerson(
			ctx,
			null,
			{
				edit: person(david, { identities: [role] }),
				baseUpdatedAt: null,
			},
			actor,
		);
		const keeper = await add(mei, "Chair");
		const target = keeper.identities[0];
		expect.assert(target);
		const { mergeId } = await mergePeople(ctx, keeper.id, source.id, actor);
		if (version === "edited") {
			const edit = await snapshotPersonEdit(ctx.db, keeper.id);
			expect.assert(edit?.identities[0]);
			edit.identities[0].department.latin = "Sales";
			await savePerson(ctx, keeper.id, { edit, baseUpdatedAt: null }, actor);
		}
		const question = await titleQuestion(keeper.id, target.id, "Marketing");
		expect(reviewPayload(question, "title_history").department?.stored.latin).toBe(
			version === "edited" ? "Sales" : "Research",
		);
		await savePerson(ctx, keeper.id, { edit: person(mei), baseUpdatedAt: null }, actor);
		await undoMergePeople(ctx, source.id, actor, mergeId);
		const retired = {
			...question,
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ reason: "person_unmerge", mergeId }),
		};
		expect(await reviews()).toEqual([retired]);
		await erase(source.id);
		expect(await reviews()).toEqual(
			version === "edited" ? [{ ...retired, resolution_json: '{"reason":"person_unmerge"}' }] : [],
		);
	},
);

it("removes a retired role comparison that still names the erased source's role", async () => {
	const source = await add(david, "Lead");
	const keeper = await add(mei, "Chair");
	const a = source.identities[0],
		b = keeper.identities[0];
	expect.assert(a && b);
	const { mergeId, roleReviewIds } = await mergePeople(ctx, keeper.id, source.id, actor);
	expect.assert(roleReviewIds?.[0]);
	const row = await getReviewRow(ctx.db, roleReviewIds[0]);
	await undoMergePeople(ctx, source.id, actor, mergeId);
	expect(await reviews()).toEqual([
		{
			...row,
			kind: "duplicate_role",
			person_id: keeper.id,
			subject_key: key.duplicateRole(a.id, b.id),
			payload_json: JSON.stringify({ identityIds: [b.id, a.id] }),
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ reason: "person_unmerge", mergeId }),
		},
	]);
	await erase(source.id);
	expect(await reviews()).toEqual([]);
});

it("reopens a role collision on person undo and preserves a later role merge for its own undo", async () => {
	const source = await add(david, "Lead", "Chair", "Director");
	const keeper = await add(mei, "Lead", "Chair", "Director");
	const [a, b, c] = source.identities.map((r) => r.id);
	const [x, y] = keeper.identities.map((r) => r.id);
	expect.assert(a && b && c && x && y);
	const original = await roles(source.id, a, b);
	const fixed = await roles(keeper.id, x, y);
	const { mergeId } = await mergePeople(ctx, keeper.id, source.id, actor);
	expect(await reviews()).toEqual([
		{
			...original,
			status: "dismissed",
			resolved_at: at,
			resolution_json: JSON.stringify({ replacementId: fixed.id, mergeId }),
		},
		fixed,
	]);
	await undoMergePeople(ctx, source.id, actor, mergeId);
	expect(await reviews()).toEqual([original, fixed]);

	const other = await roles(source.id, a, c);
	const overlap = await roles(source.id, b, c);
	const fold = await mergeIdentities(ctx, source.id, a, b, actor);
	expect.assert(fold.mergeId);
	await erase(keeper.id);

	expect(await reviews()).toEqual([
		{
			...original,
			status: "resolved",
			resolved_at: fold.updatedAt,
			resolution_json: JSON.stringify({
				answer: "merged",
				keptId: source.id,
				mergeId: fold.mergeId,
			}),
		},
		other,
		{
			...overlap,
			status: "dismissed",
			resolved_at: fold.updatedAt,
			resolution_json: JSON.stringify({ replacementId: other.id, mergeId: fold.mergeId }),
		},
	]);
	await undoMergeIdentities(ctx, source.id, b, actor, fold.updatedAt, fold.mergeId);
	expect(await reviews()).toEqual([original, other, overlap]);
});

it("erases a collapsed pair and a displaced pair that still names the absorbed contact", async () => {
	const { id: source } = await add(david);
	const { id: keeper } = await add(mei);
	const { id: third } = await add({ local: "陳安", latin: "An Chen" });
	const together = await pair(source, keeper);
	const original = await pair(source, third);
	const fixed = await pair(keeper, third);
	const { mergeId } = await mergePeople(ctx, keeper, source, actor);
	expect(await reviews()).toEqual([
		{
			...together,
			status: "resolved",
			resolved_at: at,
			resolution_json: JSON.stringify({ answer: "merged", keptId: keeper, mergeId }),
		},
		{
			...original,
			status: "dismissed",
			resolved_at: at,
			person_id: keeper,
			subject_key: `replaced:${original.id}`,
			payload_json: JSON.stringify({
				...reviewPayload(original, "duplicate_person"),
				personIds: [keeper, third],
			}),
			resolution_json: JSON.stringify({ replacementId: fixed.id, mergeId }),
		},
		fixed,
	]);
	await erase(keeper);
	expect(await reviews()).toEqual([]);
});
