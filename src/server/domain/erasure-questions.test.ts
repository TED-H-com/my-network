import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import {
	embedding,
	frontCrop,
	insertFace,
	insertPhoto,
	ScriptedFaceEngine,
} from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { bilingual, EMPTY_BILINGUAL } from "../../shared/bilingual.ts";
import type { IdentityEdit } from "../../shared/edit.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard, detachCard, resolveTitleHistory } from "./confirm.ts";
import { applyFaceDecision, detectCardImageFaces, suggestForFace } from "./faces.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { getReviewRow, openReviewItem, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

let runtime: TestRuntime;
let ctx: AppContext;
const actor = "owner";
beforeEach(async () => {
	runtime = await createTestRuntime();
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});

const add = async (latin: string, ...identities: IdentityEdit[]) =>
	(
		await savePerson(
			ctx,
			null,
			{ edit: person({ latin }, { identities }), baseUpdatedAt: null },
			actor,
		)
	).id;
const card = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
const confirm = (
	cardId: string,
	personId: string,
	roles: ReturnType<typeof draftIdentity>[] = [],
	introducerPersonId: string | null = null,
) =>
	confirmCard(
		ctx,
		cardId,
		{
			draft: draft({}, roles),
			personId,
			isSelf: false,
			baseUpdatedAt: null,
			relationship: relationship({ introducerPersonId }),
			faceIds: [],
		},
		actor,
	);
const merge = (source: string, keeper: string) => mergePeople(ctx, keeper, source, actor);
const undo = (source: string) => undoMergePeople(ctx, source, actor);
const detach = (id: string) => detachCard(ctx, id, { removeAdded: false }, actor);
const erase = (id: string, deleteCards = false) => deletePerson(ctx, id, { deleteCards }, actor);
const questions = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
const question = (id: string) => getReviewRow(ctx.db, id);
const dismiss = (id: string) => answerReviewItem(ctx, id, { action: "dismiss" }, actor);
async function record(group: string, entity = "merge") {
	const row = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("group_id", "=", group)
		.where("entity_type", "=", entity)
		.executeTakeFirstOrThrow();
	expect.assert(row.after_json);
	return JSON.parse(row.after_json);
}
const vec = embedding({ 1: 1 });
describe("questions on a card returned to drafts", () => {
	it.each(["open", "assigned", "rejected"])(
		"keeps the third person's face match (%s)",
		async (state) => {
			const source = await add("Source"),
				third = await add("Third");
			await insertFace(ctx, vec, { personId: third });
			if (state === "rejected") await insertFace(ctx, vec, { personId: source });
			const id = await card();
			const photoId = await insertPhoto(ctx, { cardId: id });
			const face = await insertFace(ctx, vec, { photoId });
			await confirm(id, source);
			await suggestForFace(ctx.db, ctx.now().toISOString(), face);
			const [match] = await questions();
			expect.assert(match);
			expect(match).toMatchObject({ kind: "face_match", card_id: id, person_id: null });
			if (state === "assigned")
				await applyFaceDecision(ctx, face, { action: "assign", personId: third }, actor);
			if (state === "rejected")
				await answerReviewItem(ctx, match.id, { action: "reject_face" }, actor);
			const before = await question(match.id);
			await erase(source);
			const kept = await question(match.id);
			if (state === "rejected") {
				expect(before.resolution_json).toContain(source);
				expect(kept.resolution_json).toEqual(JSON.stringify({ rejected: [third] }));
				expect(reviewPayload(kept, "face_match").candidates).toEqual([
					{ personId: third, similarity: 1 },
				]);
			} else expect(kept).toEqual(before);
		},
	);

	it("preserves the keeper's checked reading when the card returns to the source", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper");
		const cardId = await card();
		await confirmCard(
			ctx,
			cardId,
			{
				draft: draft({ latin: "Printed name" }, [], {
					uncertain: [{ path: "person.name.latin", reason: "blurred" }],
				}),
				personId: source,
				isSelf: false,
				baseUpdatedAt: null,
				relationship: relationship(),
				faceIds: [],
			},
			actor,
		);
		const { reviewItemIds } = await merge(source, keeper);
		const [id] = reviewItemIds;
		expect.assert(id);
		await answerReviewItem(ctx, id, { action: "checked" }, actor);
		await undo(source);
		const before = await question(id);
		expect(before).toMatchObject({ person_id: keeper, card_id: cardId, status: "resolved" });
		await erase(source);
		expect(await question(id)).toEqual(before);
		expect(
			await ctx.db
				.selectFrom("card")
				.select(["status", "person_id"])
				.where("id", "=", cardId)
				.executeTakeFirst(),
		).toEqual({ status: "draft", person_id: null });
	});

	it.each(["portrait", "print"])("removes a cardless match for a deleted %s", async (kind) => {
		const source = await add("Source"),
			third = await add("Third");
		const cardId = await card();
		await confirm(cardId, source);
		const faces = new ScriptedFaceEngine();
		faces.next({ vector: vec });
		const faceId =
			kind === "portrait"
				? await insertFace(ctx, vec, { photoId: await insertPhoto(ctx, { cardId }) })
				: (await detectCardImageFaces({ ...ctx, faces }, await frontCrop(ctx, cardId)))[0];
		expect.assert(faceId);
		// A match can be keyed only by the face. No card FK will cascade.
		await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "face_match",
			subjectKey: reviewSubject.faceMatch(faceId),
			payload: { faceId, candidates: [{ personId: third, similarity: 1 }] },
		});
		expect(await questions()).toMatchObject([{ card_id: null, person_id: null }]);
		await erase(source, true);
		expect(await questions()).toEqual([]);
	});
});

const acme = (department = "", ...titles: string[]) =>
	identity(
		{ latin: "Acme" },
		["Lead", ...titles].map((latin) => ({ latin })),
		{ department: bilingual("", department) },
	);
async function edit(personId: string) {
	const doc = await snapshotPersonEdit(ctx.db, personId);
	expect.assert(doc);
	return doc;
}
async function roleOf(personId: string) {
	const id = (await edit(personId)).identities[0]?.id;
	expect.assert(id);
	return id;
}
async function changeRole(personId: string, change: (role: IdentityEdit) => void) {
	const doc = await edit(personId);
	const [role] = doc.identities;
	expect.assert(role);
	change(role);
	await savePerson(ctx, personId, { edit: doc, baseUpdatedAt: null }, actor);
}
const printed = (identityId: string, title = "Lead") =>
	draftIdentity({ latin: "Acme" }, [{ latin: title }], {
		identityId,
		department: bilingual("", "Printed"),
	});
async function ask(personId: string, id?: string, title = "Lead") {
	const cardId = id ?? (await card());
	const role = await roleOf(personId);
	await confirm(cardId, personId, [printed(role, title)]);
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("card_id", "=", cardId)
		.where("kind", "=", "title_history")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	return { cardId, role, id: row.id };
}
const privateDept = "Source department";
describe("stored and printed values in title history", () => {
	it.each(["kept", "reassigned", "deleted"])(
		"handles the keeper's answer when the source card is %s",
		async (state) => {
			const source = await add("Source", acme(privateDept, "Private title"));
			const keeper = await add("Keeper", acme());
			const { id, cardId } = await ask(source);
			const moved = await merge(source, keeper);
			expect(moved.reviewItemIds).toContain(id);
			const role = await roleOf(keeper);
			expect((await question(id)).payload_json).toContain("Private title");
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			await undo(source);
			if (state === "reassigned") {
				await detach(cardId);
				await confirm(cardId, await add("Third"));
			}
			const before = await question(id);
			expect(before).toMatchObject({ person_id: keeper, status: "resolved" });
			await erase(source, state !== "kept");
			if (state === "deleted") {
				expect(await questions()).toEqual([]);
				return;
			}
			const kept = await question(id);
			expect(kept).toEqual({ ...before, payload_json: expect.any(String) });
			expect(reviewPayload(kept, "title_history")).toMatchObject({
				identityId: role,
				organization: EMPTY_BILINGUAL,
				department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
				notOnCard: [],
				otherCardsLatestDate: null,
			});
		},
	);

	it.each(["direct", "person undo", "role merge"])(
		"clears the stored side of a released comparison (%s)",
		async (path) => {
			const source =
				path === "role merge"
					? await add("Source", acme(), acme(privateDept, "Private title"))
					: await add("Source", acme(privateDept, "Private title"));
			if (path === "role merge") {
				const [first, second] = (await edit(source)).identities;
				expect.assert(first?.id && second?.id);
				await mergeIdentities(ctx, source, first.id, second.id, actor);
			}
			const roleId = await roleOf(source);
			await confirmCard(
				ctx,
				await card(),
				{
					draft: draft({}, [draftIdentity({ latin: "Acme" }, [], { identityId: roleId })]),
					personId: source,
					isSelf: false,
					baseUpdatedAt: null,
					relationship: relationship({ receivedDate: "2025-03-12" }),
					faceIds: [],
				},
				actor,
			);
			const { id, cardId } = await ask(source, undefined, "Printed title");
			if (path === "person undo") {
				await merge(source, await add("Keeper", acme()));
				await undo(source);
			}
			await detach(cardId);
			await confirm(cardId, await add("Third"));
			const before = await question(id);
			expect(before).toMatchObject({ status: "dismissed", person_id: null });
			for (const text of [privateDept, "Private title", "2025-03-12"])
				expect(before.payload_json).toContain(text);
			await erase(source, true);
			const kept = await question(id);
			expect(kept.resolution_json).toEqual(before.resolution_json);
			expect(JSON.stringify(kept)).not.toContain(roleId);
			expect(reviewPayload(kept, "title_history")).toMatchObject({
				identityId: "",
				organization: EMPTY_BILINGUAL,
				department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
				notOnCard: [],
				added: [{ id: "", title: bilingual("", "Printed title") }],
				otherCardsLatestDate: null,
			});
		},
	);

	it("clears a comparison released before its role was folded", async () => {
		const source = await add("Source", acme(privateDept), acme());
		const { id, cardId, role } = await ask(source);
		await detach(cardId);
		const target = (await edit(source)).identities[1]?.id;
		expect.assert(target);
		await mergeIdentities(ctx, source, target, role, actor);
		expect((await question(id)).payload_json).toContain(privateDept);
		await erase(source);
		const kept = await question(id);
		expect(kept.payload_json).not.toContain(privateDept);
		expect(kept.payload_json).toContain("Printed");
	});

	it("removes the source's own answered comparison even on a kept card", async () => {
		const source = await add("Source", acme(privateDept));
		const { id } = await ask(source);
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await erase(source);
		expect(await questions()).toEqual([]);
	});

	it("keeps a comparison refreshed on the keeper under the transferred ID", async () => {
		const source = await add("Source", acme(privateDept)),
			keeper = await add("Keeper", acme());
		const { id, cardId } = await ask(source);
		await merge(source, keeper);
		await detach(cardId);
		await changeRole(keeper, (role) => {
			role.department.latin = "Keeper department";
		});
		expect((await ask(keeper, cardId)).id).toBe(id);
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await undo(source);
		const before = await question(id);
		expect(before.payload_json).toContain("Keeper department");
		await erase(source);
		expect(await question(id)).toEqual(before);
	});

	it.each(["before", "during", "after"])(
		"preserves the keeper's department asked %s the merge window",
		async (time) => {
			const keeper = await add("Keeper", acme(time === "before" ? privateDept : ""));
			const source = await add("Source", acme(privateDept));
			const set = (value: string) =>
				changeRole(keeper, (role) => {
					role.department.latin = value;
				});
			if (time !== "before") {
				await merge(source, keeper);
				if (time === "after") await undo(source);
				await set(time === "after" ? privateDept : "Keeper department");
			}
			const { id } = await ask(keeper);
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			const before = await question(id);
			if (time === "before") {
				await set("");
				await merge(source, keeper);
			}
			if (time !== "after") await undo(source);
			await erase(source);
			expect(await question(id)).toEqual(before);
		},
	);

	it("removes a formerly transferred title from a mixed keeper answer after the title is deleted", async () => {
		const source = await add("Source", acme("", "Private title")),
			keeper = await add("Keeper", acme());
		const move = await merge(source, keeper);
		const { id } = await ask(keeper, undefined, "Director");
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await undo(source);
		await changeRole(source, (role) => {
			role.titles = role.titles.filter((t) => t.id !== move.titles[0]?.id);
		});
		const before = reviewPayload(await question(id), "title_history");
		expect(before.notOnCard.map((t) => t.title.latin)).toContain("Private title");
		await erase(source);
		expect(reviewPayload(await question(id), "title_history")).toEqual({
			...before,
			notOnCard: before.notOnCard.filter((t) => t.title.latin === "Lead"),
		});
	});
});

describe("question versions in merge history", () => {
	const suggest = (
		personId: string,
		name: string,
		subjectKey = reviewSubject.tagSuggestion(personId),
	) =>
		openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "tag_suggestion",
			personId,
			subjectKey,
			payload: { tags: [{ name, category: "custom" }] },
		});
	it("keeps a dismissed suggestion the keeper sent onward", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper"),
			third = await add("Third");
		const id = await suggest(keeper, "Keeper suggestion");
		expect.assert(id);
		await merge(source, keeper);
		await merge(keeper, third);
		await dismiss(id);
		await undo(keeper);
		await undo(source);
		const before = await question(id);
		expect(before).toMatchObject({ person_id: third, status: "dismissed" });
		await erase(source);
		expect(await question(id)).toEqual(before);
	});

	it("keeps the keeper's refreshed tags on a transferred suggestion", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper");
		const id = await suggest(source, "Private tag");
		expect.assert(id);
		await merge(source, keeper);
		// Refresh the exact moved subject, including its collision suffix.
		expect(await suggest(keeper, "Keeper tag", (await question(id)).subject_key)).toBe(id);
		await dismiss(id);
		await undo(source);
		const before = await question(id);
		expect(before.person_id).toBe(keeper);
		await erase(source);
		expect(await question(id)).toEqual(before);
	});

	it("keeps the onward snapshot of a match that only named the source as a candidate", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper"),
			third = await add("Third");
		await insertFace(ctx, vec, { personId: source });
		await insertFace(ctx, vec, { personId: await add("Other") });
		const cardId = await card();
		const face = await insertFace(ctx, vec, { photoId: await insertPhoto(ctx, { cardId }) });
		await confirm(cardId, keeper);
		await suggestForFace(ctx.db, ctx.now().toISOString(), face);
		const first = await merge(source, keeper);
		expect(first.reviewItemIds).toEqual([]);
		const onward = await merge(keeper, third);
		expect(onward.reviewChanges).toHaveLength(1);
		await undo(keeper);
		await undo(source);
		await erase(source);
		expect(await questions()).toMatchObject([{ card_id: cardId, status: "open" }]);
		expect((await record(onward.mergeId)).reviewChanges).toEqual(onward.reviewChanges);
	});

	it("erasing the contact whose question once displaced a pair leaves the reopened pair unchanged", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper"),
			third = await add("Third"),
			other = await add("Other");
		const pair = (personId: string) =>
			openReviewItem(ctx.db, ctx.now().toISOString(), {
				kind: "duplicate_person",
				personId,
				subjectKey: reviewSubject.duplicatePair(personId, other),
				payload: {
					scope: "pair",
					personIds: [personId, other],
					reasons: ["email"],
					faceSimilarity: null,
				},
			});
		const replacement = await pair(source);
		const id = await pair(third);
		expect.assert(id && replacement);
		await merge(source, keeper);
		const later = await merge(third, keeper);
		expect(JSON.parse((await question(id)).resolution_json ?? "{}")).toEqual({
			replacementId: replacement,
			mergeId: later.mergeId,
		});
		await undo(source);
		const before = await question(id);
		expect(before).toMatchObject({
			status: "open",
			subject_key: reviewSubject.duplicatePair(keeper, other),
			resolution_json: null,
		});
		await erase(source);
		expect(await question(id)).toEqual(before);
		await undo(third);
		expect((await question(id)).status).toBe("open");
	});
});

describe("card links after erasure", () => {
	it("forgets kept drafts in onward card lists, links and cleared introductions", async () => {
		const source = await add("Source", acme()),
			keeper = await add("Keeper", acme()),
			third = await add("Third", acme());
		const id = await card();
		await confirm(id, source, [printed(await roleOf(source))], third);
		await merge(source, keeper);
		const onward = await merge(keeper, third);
		expect(onward.cardLinks).toMatchObject([{ cardId: id }]);
		expect(onward.clearedIntroductions).toEqual([{ cardId: id, introducerId: third }]);
		await undo(keeper);
		await undo(source);
		await erase(source);
		expect(await record(onward.mergeId)).toMatchObject({
			cardIds: [],
			cardLinks: [],
			clearedIntroductions: [],
		});
	});

	it("keeps only the reassigned card in the keeper's role merge", async () => {
		const source = await add("Source", acme()),
			keeper = await add(
				"Keeper",
				acme(),
				identity({ latin: "Acme" }, [{ latin: "Analyst" }], { department: bilingual("", "Other") }),
			);
		const role = await roleOf(source);
		const home = await card(),
			away = await card();
		for (const id of [home, away]) await confirm(id, source, [printed(role)]);
		await merge(source, keeper);
		const [first, second] = (await edit(keeper)).identities;
		expect.assert(first?.id && second?.id);
		const fold = await mergeIdentities(ctx, keeper, first.id, second.id, actor);
		expect.assert(fold.mergeId);
		const prior = await record(fold.mergeId, "person");
		expect(prior.after.cardIds).toEqual([home, away].sort());
		await undoMergeIdentities(ctx, keeper, second.id, actor, undefined, fold.mergeId);
		await undo(source);
		await detach(away);
		await confirm(away, await add("Third"));
		await erase(source);
		expect(await record(fold.mergeId, "person")).toMatchObject({
			kept: { cardIds: [away] },
			after: { cardIds: [away] },
		});
	});
});
