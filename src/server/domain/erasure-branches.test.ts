import { TableNode } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { googleFixture } from "../../../test/helpers/google.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import {
	legacyPersonMerge,
	legacyPersonUndo,
	legacyRedaction,
} from "../../../test/helpers/legacy-merge.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { bilingual, EMPTY_BILINGUAL } from "../../shared/bilingual.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "../google/jobs.ts";
import { answerGoogle, sendAgainGoogle } from "../google/sync.ts";
import { createCard } from "./cards.ts";
import { confirmCard, detachCard, resolveTitleHistory } from "./confirm.ts";
import { setAvatar, suggestForFace } from "./faces.ts";
import {
	archiveCard,
	archivePerson,
	deletePerson,
	restoreCard,
	restorePerson,
} from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { getReviewRow, listReviewItems, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";
import { readSetting } from "./settings.ts";

let ctx: AppContext;
const actor = "owner";
const role = (department = "", title = "Lead", org = "Acme") =>
	identity({ latin: org }, [{ latin: title }], { department: bilingual("", department) });
const add = async (latin: string, extra: Partial<PersonEdit> = {}) =>
	(await savePerson(ctx, null, { edit: person({ latin }, extra), baseUpdatedAt: null }, actor)).id;
const merge = (source: string, keeper: string) => mergePeople(ctx, keeper, source, actor);
const undo = (source: string) => undoMergePeople(ctx, source, actor);
const erase = (id: string, deleteCards = false) => deletePerson(ctx, id, { deleteCards }, actor);
async function edit(id: string) {
	const doc = await snapshotPersonEdit(ctx.db, id);
	expect.assert(doc);
	return doc;
}
async function roleId(id: string, index = 0) {
	const value = (await edit(id)).identities[index]?.id;
	expect.assert(value);
	return value;
}
const save = (id: string, edit: PersonEdit) =>
	savePerson(ctx, id, { edit, baseUpdatedAt: null }, actor);
const card = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
async function attach(personId: string, identityId: string, title = "Lead", department = "") {
	const cardId = await card();
	await confirmCard(
		ctx,
		cardId,
		{
			draft: draft({}, [
				draftIdentity({ latin: "Acme" }, [{ latin: title }], {
					identityId,
					department: bilingual("", department),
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
	return cardId;
}
const cardOwner = (id: string) =>
	ctx.db.selectFrom("card").select(["status", "person_id"]).where("id", "=", id).executeTakeFirst();
const question = (id: string) => getReviewRow(ctx.db, id);
const titleQuestion = (cardId: string) =>
	ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "title_history")
		.where("card_id", "=", cardId)
		.executeTakeFirstOrThrow();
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
const vector = embedding({ 1: 1 });

describe("archive and erasure history", () => {
	let runtime: TestRuntime;
	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("refuses archive, restore and deletion of a merged source without breaking undo", async () => {
		const source = await add("David Wang"),
			keeper = await add("Meiching Lin");
		await merge(source, keeper);
		for (const operation of [archivePerson, restorePerson])
			await expect(operation(ctx, source, actor)).rejects.toMatchObject({ code: "conflict" });
		await expect(erase(source, true)).rejects.toMatchObject({ code: "conflict" });
		expect(await undo(source)).toMatchObject({ keptId: keeper });
		expect((await edit(source)).name.latin).toBe("David Wang");
	});

	it("rejects missing cards and logs only real archive and restore transitions", async () => {
		const id = await card();
		for (const operation of [archiveCard, restoreCard]) {
			await expect(operation(ctx, newId(), actor)).rejects.toMatchObject({
				code: "not_found",
			});
			await operation(ctx, id, actor);
			await operation(ctx, id, actor);
		}
		expect(await cardOwner(id)).toEqual({ status: "draft", person_id: null });
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("action")
				.where("entity_id", "=", id)
				.where("action", "in", ["archive", "restore"])
				.orderBy("id")
				.execute(),
		).toEqual([{ action: "archive" }, { action: "restore" }]);
	});

	it("removes an open legacy comparison left on the keeper's card when its target disappears", async () => {
		const source = await add("David Wang", { identities: [role("Research")] }),
			keeper = await add("Meiching Lin", { identities: [role()] });
		const old = await roleId(source);
		const id = await attach(source, old, "Lead", "Sales");
		const before = await titleQuestion(id);
		await merge(source, keeper);
		await legacyPersonMerge(ctx.db, source, "before mapping");
		const doc = await edit(keeper);
		for (const entry of doc.identities) entry.cardIds = [];
		await save(keeper, doc);
		expect(await undo(source)).toMatchObject({ skippedCardLinks: true });
		const pending = async () =>
			(await listReviewItems(ctx.db, { kind: "title_history", status: "open", limit: 10 })).items;
		expect(await pending()).toEqual([
			expect.objectContaining({
				id: before.id,
				personId: keeper,
				cardId: id,
				payload: { ...JSON.parse(before.payload_json), blockIdentityId: undefined },
			}),
		]);
		expect(await roleId(source)).toBe(old);
		await erase(source, true);
		expect(await pending()).toEqual([]);
		expect(await cardOwner(id)).toEqual({ status: "confirmed", person_id: keeper });
	});

	it("clears a folded duplicate title ID but keeps the printed title and release without a department", async () => {
		const source = await add("David Wang", { identities: [role(), role("", "Director")] });
		const old = await roleId(source);
		const id = await attach(source, old, "Director");
		const before = await titleQuestion(id);
		const payload = reviewPayload(before, "title_history");
		const added = payload.added[0];
		expect.assert(added);
		expect(payload.department).toBeNull();
		await detachCard(ctx, id, { removeAdded: false }, actor);
		await mergeIdentities(ctx, source, await roleId(source, 1), old, actor);
		expect(
			await ctx.db.selectFrom("identity_title").select("id").where("id", "=", added.id).execute(),
		).toEqual([]);
		const released = await question(before.id);
		expect(released.payload_json).toBe(before.payload_json);
		await erase(source);
		const kept = await question(before.id);
		expect(kept).toEqual({
			...released,
			subject_key: `replaced:${before.id}`,
			payload_json: expect.any(String),
		});
		expect(reviewPayload(kept, "title_history")).toEqual({
			...payload,
			blockIdentityId: undefined,
			identityId: "",
			organization: EMPTY_BILINGUAL,
			notOnCard: [],
			added: [{ id: "", title: bilingual("", "Director") }],
		});
	});

	it.each([true, false])(
		"removes the source card from whole-role children before another undo (deleteCards %s)",
		async (deleteCards) => {
			const source = await add("David Wang", { identities: [role()] }),
				keeper = await add("Meiching Lin", { identities: [role()] }),
				third = await add("An Chen");
			const target = await roleId(keeper);
			const home = await attach(source, await roleId(source)),
				own = await attach(keeper, target);
			await merge(source, keeper);
			const onward = await merge(keeper, third);
			expect(onward.identities[0]?.children?.cardIds.sort()).toEqual([home, own].sort());
			await expect(undo(source)).rejects.toMatchObject({
				details: { reason: "later_person_merge" },
			});
			await undo(keeper);
			await undo(source);
			expect(await cardOwner(home)).toMatchObject({ person_id: source });
			const later = await merge(keeper, third);
			await erase(source, deleteCards);
			await expect(undoMergePeople(ctx, keeper, actor, onward.mergeId)).rejects.toMatchObject({
				details: { reason: "stale_merge" },
			});
			const result = await undoMergePeople(ctx, keeper, actor, later.mergeId);
			expect(result.skippedCardLinks).toBeUndefined();
			expect(await cardOwner(home)).toEqual(
				deleteCards ? undefined : { status: "draft", person_id: null },
			);
			expect(await cardOwner(own)).toEqual({ status: "confirmed", person_id: keeper });
			expect((await edit(keeper)).identities).toMatchObject([{ id: target, cardIds: [own] }]);
			for (const move of [onward, later])
				expect(await record(move.mergeId)).toMatchObject({
					cardIds: [own],
					identities: [{ id: target, children: { cardIds: [own] } }],
				});
		},
	);

	it("keeps an unrelated face rejection and its full answer", async () => {
		const source = await add("David Wang"),
			other = await add("Meiching Lin");
		await insertFace(ctx, vector, { personId: other });
		const face = await insertFace(ctx, vector);
		await suggestForFace(ctx.db, ctx.now().toISOString(), face);
		const { id } = await ctx.db
			.selectFrom("review_item")
			.select("id")
			.where("kind", "=", "face_match")
			.executeTakeFirstOrThrow();
		await answerReviewItem(ctx, id, { action: "reject_face" }, actor);
		const before = await question(id);
		expect(JSON.parse(before.resolution_json ?? "null")).toEqual({ rejected: [other] });
		// A rewrite of an identical answer would be invisible in the payload alone.
		let updates = 0;
		const db = ctx.db.withPlugin({
			transformQuery({ node }) {
				if (
					node.kind === "UpdateQueryNode" &&
					node.table &&
					TableNode.is(node.table) &&
					node.table.table.identifier.name === "review_item"
				)
					updates++;
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		await deletePerson({ ...ctx, db }, source, { deleteCards: false }, actor);
		expect(await question(id)).toEqual(before);
		expect(updates).toBe(0);
	});

	it("clears the copied self flag and avatar but preserves the keeper's own avatar edits", async () => {
		const source = await add("David Wang", { isSelf: true }),
			keeper = await add("Meiching Lin"),
			third = await add("An Chen");
		const face = await insertFace(ctx, vector, { personId: source }),
			own = await insertFace(ctx, vector, { personId: keeper });
		await merge(source, keeper);
		// Selecting the face after the merge creates a partial avatar-only snapshot.
		await setAvatar(ctx, keeper, face, actor);
		await save(keeper, { ...(await edit(keeper)), nickname: "Mei" });
		const onward = await merge(keeper, third);
		expect(onward.mergedAvatarFaceId).toBe(face);
		await undo(keeper);
		await setAvatar(ctx, keeper, own, actor);
		await undo(source);
		await erase(source);
		const rows = await ctx.db
			.selectFrom("change_log")
			.select(["action", "before_json", "after_json"])
			.where("entity_id", "=", keeper)
			.where("action", "in", ["avatar", "update"])
			.orderBy("id")
			.execute();
		expect(
			rows.map((row) => [
				JSON.parse(row.before_json ?? "null"),
				JSON.parse(row.after_json ?? "null"),
			]),
		).toMatchObject([
			[{ avatarFaceId: null }, { avatarFaceId: null }],
			[{ avatarFaceId: null }, { avatarFaceId: null, nickname: "Mei" }],
			[{ avatarFaceId: null }, { avatarFaceId: own }],
		]);
		expect(JSON.stringify(rows)).not.toContain("isSelf");
		expect(await record(onward.mergeId)).not.toHaveProperty("mergedAvatarFaceId");
		expect(await edit(keeper)).toMatchObject({ avatarFaceId: own, isSelf: false });
	});

	it("removes only the copied department from a later role fold and preserves the keeper's role note", async () => {
		const source = await add("David Wang", { identities: [role("Research")] }),
			keeper = await add("Meiching Lin", {
				identities: [{ ...role(), note: "Own note" }, role("", "Analyst")],
			});
		const from = await roleId(keeper),
			to = await roleId(keeper, 1);
		await merge(source, keeper);
		const fold = await mergeIdentities(ctx, keeper, to, from, actor);
		expect.assert(fold.mergeId);
		expect((await record(fold.mergeId, "person")).after.identity).toMatchObject({
			department_latin: "Research",
			note: "Own note",
		});
		await undoMergeIdentities(ctx, keeper, from, actor);
		await undo(source);
		await erase(source);
		const saved = await record(fold.mergeId, "person");
		for (const side of [saved.merged, saved.after]) {
			expect(side.identity).not.toHaveProperty("department_latin");
			expect(side.identity.note).toBe("Own note");
		}
		expect(saved.kept.identity.department_latin).toBe("");
	});

	it("drops a saved comparison whose moved target is erased while the original stays answerable", async () => {
		const source = await add("David Wang", { identities: [role("Research", "Director")] }),
			keeper = await add("Meiching Lin", { identities: [role("Sales")] });
		const original = await roleId(keeper),
			lost = await roleId(source);
		const cardId = await attach(keeper, original, "Lead", "Marketing");
		const before = await titleQuestion(cardId);
		await merge(source, keeper);
		const fold = await mergeIdentities(ctx, keeper, lost, original, actor);
		expect.assert(fold.mergeId);
		expect(reviewPayload(await question(before.id), "title_history").identityId).toBe(lost);
		await undoMergeIdentities(ctx, keeper, original, actor);
		await undo(source);
		await erase(source);
		const saved = await record(fold.mergeId, "person");
		expect(saved.reviewChanges).not.toContainEqual(
			expect.objectContaining({ before: expect.objectContaining({ id: before.id }) }),
		);
		expect(await question(before.id)).toEqual(before);
		await resolveTitleHistory(ctx, before.id, "card_is_newer", actor);
		expect((await edit(keeper)).identities[0]?.department.latin).toBe("Marketing");
	});

	it("keeps independent role fills and their undo when another source supplied a different field", async () => {
		const source = await add("David Wang", { identities: [role("Research")] }),
			keeper = await add("Meiching Lin", { identities: [role(), role("", "Lead", "North")] }),
			other = await add("An Chen", {
				identities: [{ ...role(), note: "Supplier" }, role("Sales", "Lead", "North")],
			});
		await merge(source, keeper);
		const later = await merge(other, keeper);
		expect(later.identityFields).toHaveLength(2);
		await undo(source);
		await erase(source);
		const saved = await record(later.mergeId);
		expect(saved.identityFields).toEqual(later.identityFields);
		expect(saved.fieldsErased).toBeUndefined();
		expect((await undo(other)).fieldsErased).toBeUndefined();
		expect((await edit(keeper)).identities).toMatchObject([
			{ note: "", department: EMPTY_BILINGUAL },
			{ department: EMPTY_BILINGUAL },
		]);
	});

	it("forgets a new note sequence based on a copied paragraph and warns on sibling undo", async () => {
		const source = await add("David Wang", { note: "Research meeting" }),
			keeper = await add("Meiching Lin"),
			other = await add("An Chen", { note: "Call Monday" });
		await merge(source, keeper);
		await save(keeper, { ...(await edit(keeper)), note: "Owner edit\n\nResearch meeting" });
		const later = await merge(other, keeper);
		expect(later.noteSequence?.base).toBe("Owner edit\n\nResearch meeting");
		await undo(source);
		const edited = (await edit(keeper)).note;
		await erase(source);
		const saved = await record(later.mergeId);
		expect(saved).toMatchObject({ fieldsErased: true, noteContribution: "Call Monday" });
		expect(saved).not.toHaveProperty("noteSequence");
		expect(saved.fields).toEqual({ before: {}, after: {} });
		expect(await undo(other)).toMatchObject({ fieldsErased: true });
		expect((await edit(keeper)).note).toBe(edited);
		expect((await edit(other)).note).toBe("Call Monday");
	});

	it("traces only the source's fields and paragraph through an onward merge and editor snapshots", async () => {
		const source = await add("David Wang", {
				name: bilingual("王大明", "David Wang"),
				note: "Research meeting",
				identities: [role("Research")],
			}),
			keeper = await add("Meiching Lin", {
				note: "Lunch",
				nickname: "Mei",
				identities: [{ ...role(), note: "Supplier" }, role("Sales", "Lead", "North")],
			}),
			third = await add("An Chen", { identities: [role(), role("", "Lead", "North")] });
		await merge(source, keeper);
		const onward = await merge(keeper, third);
		expect(onward.identityFields).toHaveLength(2);
		expect(onward.fields.after).toMatchObject({
			name_local: "王大明",
			nickname: "Mei",
			note: "Lunch\n\nResearch meeting",
		});
		await save(third, { ...(await edit(third)), reading: "An" });
		await undo(keeper);
		await undo(source);
		await erase(source);
		const saved = await record(onward.mergeId);
		expect(saved.fields).toEqual({ before: { nickname: "" }, after: { nickname: "Mei" } });
		expect(saved.noteContribution).toBe("Lunch");
		expect(saved).not.toHaveProperty("noteSequence");
		expect(saved.fieldsErased).toBe(true);
		expect(saved.identityFields).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ before: { note: "" }, after: { note: "Supplier" } }),
				expect.objectContaining({
					before: { department_latin: "" },
					after: { department_latin: "Sales" },
				}),
			]),
		);
		expect((await record(onward.mergeId, "person")).name).toEqual({ latin: "Meiching Lin" });
		const change = await ctx.db
			.selectFrom("change_log")
			.select(["before_json", "after_json"])
			.where("entity_id", "=", third)
			.where("action", "=", "update")
			.executeTakeFirstOrThrow();
		for (const raw of [change.before_json, change.after_json]) {
			expect.assert(raw);
			expect(JSON.parse(raw)).toMatchObject({
				nickname: "Mei",
				note: "Lunch",
				identities: [{ note: "Supplier" }, { department: bilingual("", "Sales") }],
			});
			expect(raw).not.toContain("Research");
			expect(raw).not.toContain("王大明");
		}
	});

	it("removes the last saved onward contribution after both note sources are erased", async () => {
		const first = await add("David Wang", { note: "Lunch" }),
			second = await add("An Chen", { note: "Call Monday" }),
			keeper = await add("Meiching Lin"),
			third = await add("Bo Wu");
		await merge(first, keeper);
		await merge(second, keeper);
		const onward = await merge(keeper, third);
		await undo(keeper);
		await undo(second);
		await undo(first);
		await erase(first);
		expect((await record(onward.mergeId)).noteContribution).toBe("Call Monday");
		await erase(second);
		const saved = await record(onward.mergeId);
		expect(saved).not.toHaveProperty("noteContribution");
		expect(saved.fields).toEqual({ before: {}, after: {} });
	});

	// A real deletion first, then a snapshot that is already gone. Only an
	// unreleased build left such gaps (see legacyRedaction), but the history
	// column is nullable and deletion must not fail on it.
	async function earlierErasure(keeper: string, extra: Partial<PersonEdit>) {
		const previous = await add("Bo Wu", extra);
		await merge(previous, keeper);
		await undo(previous);
		await erase(previous);
	}

	it("still retires a released comparison when a prior erasure removed the fold snapshot", async () => {
		const source = await add("David Wang", {
			identities: [role("Research"), role("", "Director")],
		});
		const old = await roleId(source);
		const id = await attach(source, old, "Lead", "Sales");
		await detachCard(ctx, id, { removeAdded: false }, actor);
		const fold = await mergeIdentities(ctx, source, await roleId(source, 1), old, actor);
		expect.assert(fold.mergeId);
		await earlierErasure(source, { nickname: "Research" });
		await legacyRedaction(ctx.db, fold.mergeId, "person", "Research");
		const released = await titleQuestion(id);
		await erase(source);
		const kept = await question(released.id);
		expect(kept.resolution_json).toBe(released.resolution_json);
		expect(reviewPayload(kept, "title_history")).toEqual({
			...reviewPayload(released, "title_history"),
			blockIdentityId: undefined,
			identityId: "",
			organization: EMPTY_BILINGUAL,
			department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Sales") },
			notOnCard: [],
		});
	});

	it("clears the keeper summary even when an earlier erasure removed the source snapshot", async () => {
		const source = await add("David Wang", { nickname: "Dave" }),
			keeper = await add("Meiching Lin");
		const prior = await merge(source, keeper);
		await undo(source);
		await earlierErasure(keeper, { nickname: "Dave" });
		await legacyRedaction(ctx.db, prior.mergeId, "merge", "Dave");
		expect((await record(prior.mergeId, "person")).name.latin).toBe("David Wang");
		await erase(source);
		expect(await record(prior.mergeId, "person")).toEqual({ mergedId: source });
		expect((await edit(keeper)).name.latin).toBe("Meiching Lin");
	});

	it("cleans onward fields without recreating a name removed by an earlier erasure", async () => {
		const source = await add("David Wang", { nickname: "Dave" }),
			keeper = await add("Meiching Lin"),
			third = await add("An Chen");
		await merge(source, keeper);
		const onward = await merge(keeper, third);
		await undo(keeper);
		await undo(source);
		await earlierErasure(third, { nickname: "Meiching Lin" });
		await legacyRedaction(ctx.db, onward.mergeId, "person", "Meiching Lin");
		await erase(source);
		expect(await record(onward.mergeId, "person")).toEqual({});
		const saved = await record(onward.mergeId);
		expect(saved.fieldsErased).toBe(true);
		expect(saved.fields).toEqual({ before: {}, after: {} });
	});

	it("clears a sibling's private note baseline when its combined note was already erased", async () => {
		const source = await add("David Wang", { note: "Research meeting" }),
			keeper = await add("Meiching Lin"),
			other = await add("An Chen", { note: "Lunch meeting" }),
			previous = await add("Bo Wu", { note: "Lunch" });
		await merge(previous, keeper);
		await undo(previous);
		await merge(source, keeper);
		const later = await merge(other, keeper);
		await undo(source);
		await erase(previous);
		await legacyRedaction(ctx.db, later.mergeId, "combined note", "Lunch");
		expect((await record(later.mergeId)).fields.before.note).toBe("Research meeting");
		await erase(source);
		const saved = await record(later.mergeId);
		expect(saved.fields).toEqual({ before: {}, after: {} });
		expect(saved).not.toHaveProperty("noteContribution");
		expect(saved.noteSequence).toEqual(later.noteSequence);
		await undo(other);
		expect((await edit(keeper)).note).toBe("");
		expect((await edit(other)).note).toBe("Lunch meeting");
	});

	it("ends the legacy merge window at an undo with no after-image", async () => {
		const source = await add("David Wang", { nickname: "Dave" }),
			keeper = await add("Meiching Lin");
		await merge(source, keeper);
		await legacyPersonMerge(ctx.db, source, "before snapshots");
		await save(keeper, { ...(await edit(keeper)), reading: "Mei" });
		await undo(source);
		await legacyPersonUndo(ctx.db, source);
		await save(keeper, { ...(await edit(keeper)), nickname: "Dave" });
		await erase(source);
		const rows = await ctx.db
			.selectFrom("change_log")
			.select("after_json")
			.where("entity_id", "=", keeper)
			.where("action", "=", "update")
			.orderBy("id")
			.execute();
		expect(rows.map(({ after_json }) => JSON.parse(after_json ?? "{}").nickname)).toEqual([
			undefined,
			"Dave",
		]);
	});

	it.each(["before mapping", "before snapshots"] as const)(
		"keeps legacy whole roles and unrelated combined card links (%s)",
		async (era) => {
			const source = await add("David Wang", { nickname: "Dave" }),
				keeper = await add("Meiching Lin", {
					identities: [role(), role("Sales", "Lead", "North")],
				}),
				third = await add("An Chen", { identities: [role()] });
			const id = await attach(keeper, await roleId(keeper));
			await merge(source, keeper);
			const onward = await merge(keeper, third);
			await legacyPersonMerge(ctx.db, keeper, era);
			await undo(keeper);
			if (era === "before snapshots") await legacyPersonUndo(ctx.db, keeper);
			await undo(source);
			await erase(source);
			const saved = await record(onward.mergeId);
			expect(saved.cardLinks).toEqual([
				{
					cardId: id,
					fromIdentityId: await roleId(keeper),
					toIdentityId: await roleId(third),
					added: true,
				},
			]);
			expect(saved.identities).toMatchObject([{ id: await roleId(keeper, 1) }]);
			expect(saved.fields).toEqual({ before: {}, after: {} });
			expect(saved).not.toHaveProperty("reviewChanges");
			if (era === "before snapshots") {
				expect(saved).not.toHaveProperty("originals");
				expect(saved.identities[0]).not.toHaveProperty("children");
			} else {
				expect(saved.originals).toEqual({ titles: onward.originals?.titles, contacts: [] });
				expect(saved.identities).toEqual(onward.identities);
			}
		},
	);
});

describe("Google agreements after erasure", () => {
	const fixture = googleFixture();
	beforeEach(async () => {
		ctx = fixture().ctx;
		await fixture().connect();
	});
	const link = (id: string) =>
		ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", id)
			.executeTakeFirstOrThrow();
	async function send() {
		const { id } = await queueSend(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).last).toMatchObject({ jobId: id, error: null });
	}
	async function receive() {
		const { id } = await queueReceive(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).lastReceive).toMatchObject({ jobId: id, error: null });
	}
	const open = (id: string) =>
		ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("person_id", "=", id)
			.where("status", "=", "open")
			.execute();

	it("redacts an inherited agreement but leaves identical words on a different link untouched", async () => {
		const source = await add("David Wang", { note: "Call Monday" }),
			keeper = await add("Meiching Lin"),
			other = await add("An Chen", { note: "Call Monday" });
		await merge(source, keeper);
		await send();
		const original = await link(keeper),
			independent = await link(other);
		for (const row of [original, independent]) expect(row.baseline_json).toContain("Call Monday");
		await undo(source);
		const recipient = await add("Bo Wu");
		const inherited = await merge(keeper, recipient);
		await undo(keeper);
		const later = await merge(other, recipient);
		await erase(source);
		const saved = (await record(inherited.mergeId)).googleLinkBeforeMerge;
		expect(saved.resource_name).toBe(original.resource_name);
		expect(saved.baseline_json).not.toContain("Call Monday");
		expect((await link(keeper)).baseline_json).not.toContain("Call Monday");
		expect((await record(later.mergeId)).googleLinkBeforeMerge).toEqual(independent);
		expect(await link(recipient)).toEqual({ ...independent, person_id: recipient });
		await undo(other);
		expect(await link(other)).toEqual(independent);
	});

	it("resets a later inherited agreement even when no copied note was sent", async () => {
		const keeper = await add("Meiching Lin");
		const source = await add("David Wang", { note: "Call Monday" });
		await merge(source, keeper);
		await save(keeper, { ...(await edit(keeper)), note: "Lunch" });
		await send();
		const original = await link(keeper);
		expect(original.baseline_json).not.toContain("Call Monday");
		await undo(source);
		const recipient = await add("An Chen");
		const inherited = await merge(keeper, recipient);
		fixture().control.google.edit(original.resource_name, {
			biographies: [{ value: "Call Monday" }],
		});
		await receive();
		const before = await open(recipient);
		expect(before).toHaveLength(1);
		expect(before[0]?.payload_json).toContain("Call Monday");
		await erase(source);
		const saved = (await record(inherited.mergeId)).googleLinkBeforeMerge;
		expect(JSON.parse(saved.baseline_json)).toEqual({
			linkId: JSON.parse(original.baseline_json).linkId,
			reset: true,
			contributors: [],
		});
		expect(await link(recipient)).toEqual({ ...saved, person_id: recipient, last_error: "" });
		expect(await open(recipient)).toEqual([]);
		expect((await link(recipient)).deleted_in_google).toBe(1);
	});

	it("drops both incoming comparisons even when the first erasure already cleared the sync token", async () => {
		const first = await add("David Wang", { note: "Call Monday" }),
			second = await add("An Chen", { note: "Expo meeting" }),
			left = await add("Meiching Lin"),
			right = await add("Bo Wu");
		await merge(first, left);
		await merge(second, right);
		await send();
		await undo(first);
		await undo(second);
		for (const keeper of [left, right])
			fixture().control.google.edit((await link(keeper)).resource_name, {
				biographies: [{ value: "Remote edit" }],
			});
		await receive();
		const run = () => readSetting(ctx.db, "googleRun");
		expect((await run()).syncToken).toBeTruthy();
		const pending = await open(right);
		expect(pending).toHaveLength(1);
		expect(pending[0]?.payload_json).toContain("Expo meeting");
		await erase(first);
		expect(await open(left)).toEqual([]);
		expect((await link(left)).deleted_in_google).toBe(1);
		expect(await open(right)).toEqual(pending);
		const cleared = await run();
		expect(cleared.syncToken).toBeUndefined();
		expect(cleared.syncParams).toBeUndefined();
		const state = () =>
			ctx.db
				.selectFrom("setting")
				.selectAll()
				.where("key", "=", "googleRun")
				.executeTakeFirstOrThrow();
		const prior = await state();
		fixture().advance(1000);
		await erase(second);
		expect(await state()).toEqual(prior);
		expect(await open(right)).toEqual([]);
		expect((await link(right)).deleted_in_google).toBe(1);
		expect(await run()).toEqual(cleared);
		await receive();
		for (const keeper of [left, right]) {
			expect(await open(keeper)).toEqual([]);
			expect((await link(keeper)).deleted_in_google).toBe(1);
		}
	});

	async function foldedContact() {
		const survivor = await add("David Wang"),
			owner = await add("Meiching Lin");
		await send();
		const resourceName = (await link(survivor)).resource_name,
			target = (await link(owner)).resource_name;
		const { google } = fixture().control;
		google.fold(resourceName, target);
		await receive();
		const [row] = await open(survivor);
		expect.assert(row);
		const payload = reviewPayload(row, "google_deleted");
		expect(payload).toEqual({
			resourceName,
			mergedWith: { personId: owner, resourceName: target },
		});
		return { survivor, owner, row, payload, resourceName, google };
	}

	it("drops a stale open shared question after a legacy rename without touching the new link", async () => {
		const { survivor, owner, row, resourceName, google } = await foldedContact();
		// e34415a committed the rename before the outgoing write closed Review.
		// Reproduce the persisted link after an interrupted send in that version.
		google.edit(resourceName, { names: [{ givenName: "David", familyName: "Wang" }] });
		const renamed = google.rename(resourceName);
		await save(survivor, { ...(await edit(survivor)), note: "Lunch" });
		await ctx.db
			.updateTable("google_link")
			.set({ resource_name: renamed })
			.where("person_id", "=", survivor)
			.execute();
		const current = await link(survivor);
		expect(await question(row.id)).toEqual(row);
		await erase(owner);
		expect(await link(survivor)).toEqual(current);
		expect(await open(survivor)).toEqual([]);
		await expect(question(row.id)).rejects.toMatchObject({ code: "not_found" });
	});

	it("keeps a Stop answer without the shared owner after Send again creates a separate contact", async () => {
		const { survivor, owner, row, payload, resourceName, google } = await foldedContact();
		await answerGoogle(ctx, row, { action: "google_deleted", decision: "stop", ...payload });
		const stopped = await question(row.id);
		expect(stopped).toMatchObject({
			status: "resolved",
			resolution_json: JSON.stringify({ decision: "stop" }),
		});
		google.edit(resourceName, {});
		google.deleteContact(resourceName);
		await sendAgainGoogle(ctx, { personId: survivor, preview: false, expected: "create" });
		await send();
		const fresh = await link(survivor);
		expect(fresh.resource_name).not.toBe(resourceName);
		await erase(owner);
		expect(await link(survivor)).toEqual(fresh);
		expect(await question(row.id)).toEqual({
			...stopped,
			payload_json: JSON.stringify({ resourceName }),
		});
	});
});
