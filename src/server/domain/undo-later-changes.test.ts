import { afterEach, beforeEach, expect, it } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { insertLegacyTag } from "../../../test/helpers/legacy-tags.ts";
import { contact, identity, person, personWithTags } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { editFromDetail, type IdentityEdit, type PersonEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { BACKUP_TABLES } from "../backup/tables.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard, detachCard } from "./confirm.ts";
import { setAvatar } from "./faces.ts";
import { deleteCard, deletePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

let runtime: TestRuntime;
let ctx: AppContext;
const actor = "owner";
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date("2026-12-26T12:00:00Z") });
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});

const role = (latin: string, title = "Lead") =>
	identity({ latin }, [{ latin: title }], { department: { latin: "Sales", local: "業務部" } });
const save = (id: string | null, edit: PersonEdit) =>
	savePerson(ctx, id, { edit, baseUpdatedAt: null }, actor);
const add = async (latin: string, ...identities: IdentityEdit[]) =>
	(await save(null, person({ latin }, { identities }))).id;
async function edit(id: string) {
	const doc = await snapshotPersonEdit(ctx.db, id);
	expect.assert(doc);
	return doc;
}
const card = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
const openTitleQuestions = (cardId: string) =>
	ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("card_id", "=", cardId)
		.where("kind", "=", "title_history")
		.where("status", "=", "open");
const confirm = (
	id: string,
	personId: string | null,
	content: ReturnType<typeof draft>,
	faceIds: string[] = [],
) =>
	confirmCard(
		ctx,
		id,
		{
			draft: content,
			personId,
			isSelf: false,
			baseUpdatedAt: null,
			relationship: relationship(),
			faceIds,
		},
		actor,
	);

async function history(id: string) {
	const row = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("entity_type", "=", "person")
		.where("entity_id", "=", id)
		.where("action", "=", "unmerge")
		.executeTakeFirstOrThrow();
	expect.assert(row.after_json);
	return JSON.parse(row.after_json);
}

it("keeps a later card, title, email and chosen portrait with the keeper and reports the split", async () => {
	const a = await add("A", { ...role("Atlas"), contacts: [contact("phone", "12345")] });
	const original = await edit(a);
	const moved = original.identities[0];
	expect.assert(moved?.id);
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const id = await card();
	const photoId = await insertPhoto(ctx, { cardId: id });
	const face = await insertFace(ctx, embedding({ 1: 1 }), { photoId });
	await confirm(
		id,
		b,
		draft({ latin: "B" }, [
			draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }, { latin: "VP" }], {
				identityId: moved.id,
				contacts: [cardContact("email", "b@example.org")],
			}),
		]),
		[face],
	);
	await setAvatar(ctx, b, face, actor);
	const before = await ctx.db.selectFrom("person").select(["id", "updated_at"]).execute();
	const client = await signedInApp(runtime);
	const response = await client.request(`/api/people/${a}/unmerge`, {
		method: "POST",
		body: JSON.stringify({ mergeId }),
	});
	expect(response.status).toBe(200);
	expect(await edit(a)).toEqual(original);
	const right = await edit(b);
	expect(right.avatarFaceId).toBe(face);
	expect(right.identities).toMatchObject([
		{
			organizationId: moved.organizationId,
			department: moved.department,
			isPrimary: true,
			titles: [{ title: { latin: "VP" } }],
			contacts: [{ value: "b@example.org" }],
			cardIds: [id],
		},
	]);
	const kept = right.identities[0];
	expect.assert(kept?.id);
	expect(kept.id).not.toBe(moved.id);
	expect((await getPerson(ctx.db, b)).cards.map((c) => c.id)).toEqual([id]);
	expect(await response.json()).toMatchObject({ keptId: b, mergedId: a, keptLaterAdditions: true });
	expect(await history(b)).toMatchObject({
		mergeId,
		keptAdditions: [
			{
				fromIdentityId: moved.id,
				toIdentityId: kept.id,
				titleIds: [kept.titles[0]?.id],
				contactIds: [kept.contacts[0]?.id],
				cardIds: [id],
			},
		],
	});
	for (const row of before)
		expect((await getPerson(ctx.db, row.id)).updatedAt > row.updated_at).toBe(true);
	await save(a, original);
	await save(b, right);
});

it("appends manual additions to the matching department without copying the old role's note", async () => {
	const a = await add("A", { ...role("Atlas"), note: "A only" });
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	const moved = doc.identities[0];
	expect.assert(moved);
	moved.contacts.push(contact("email", "b@example.org"));
	doc.identities.push(
		{ ...role("Atlas", "Engineer"), department: { local: "", latin: "Design" } },
		role("Atlas", "Director"),
	);
	await save(b, doc);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await edit(a)).identities[0]?.contacts).toEqual([]);
	expect((await edit(b)).identities).toMatchObject([
		{ contacts: [] },
		{ note: "", contacts: [{ value: "b@example.org" }] },
	]);
});

it.each(["another person", "the keeper", "no one"])(
	"leaves a detached card with %s even when its old role link exists again",
	async (owner) => {
		const id = await card();
		const photoId = await insertPhoto(ctx, { cardId: id });
		const face = await insertFace(ctx, embedding({ 1: 1 }), { photoId });
		const content = draft({ latin: "A" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }])]);
		const a = (await confirm(id, null, content, [face])).personId;
		const b = await add("B", role("Atlas"));
		const { mergeId } = await mergePeople(ctx, b, a, actor);
		await detachCard(ctx, id, { removeAdded: false }, actor);
		const current = owner === "the keeper" ? b : owner === "another person" ? await add("C") : null;
		if (current) {
			const identityId = (await edit(current)).identities[0]?.id ?? null;
			await confirm(
				id,
				current,
				draft({ latin: "Holder" }, [
					draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }], { identityId }),
				]),
				[face],
			);
			await setAvatar(ctx, current, face, actor);
		}
		const result = await undoMergePeople(ctx, a, actor, mergeId);
		const left = await edit(a);
		expect(left.identities[0]?.cardIds).toEqual([]);
		expect((await getPerson(ctx.db, a)).cards).toEqual([]);
		expect(result).toMatchObject({ skippedCardLinks: true });
		expect(await history(b)).toMatchObject({ mergeId, skippedCardIds: [id] });
		if (current) {
			const holder = await getPerson(ctx.db, current);
			expect(holder.cards.map((c) => c.id)).toEqual([id]);
			expect(holder.avatarFaceId).toBe(face);
			expect(holder.identities[0]?.cardIds).toEqual([id]);
		}
		await save(a, left);
		await save(b, await edit(b));
	},
);

it("respects removal of a merge-created link even when the keeper still owns the card", async () => {
	const id = await card();
	const a = (
		await confirm(
			id,
			null,
			draft({ latin: "A" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }])]),
		)
	).personId;
	const b = await add("B", role("Atlas"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	for (const item of doc.identities) item.cardIds = [];
	await save(b, doc);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await edit(a)).identities[0]?.cardIds).toEqual([]);
	expect((await getPerson(ctx.db, b)).cards.map((c) => c.id)).toEqual([id]);
});

it.each([true, false])(
	"requires undoing the dependent role merge first (transferred role folded = %s)",
	async (folded) => {
		const a = await add("A", role("Atlas", "Director"));
		const b = await add("B", role("Beacon"));
		const ai = (await edit(a)).identities[0]?.id;
		const bi = (await edit(b)).identities[0]?.id;
		expect.assert(ai && bi);
		const { mergeId } = await mergePeople(ctx, b, a, actor);
		const nested = await mergeIdentities(ctx, b, folded ? bi : ai, folded ? ai : bi, actor);
		const before = await edit(b);
		await expect(undoMergePeople(ctx, a, actor, mergeId)).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringContaining(nested.mergeId ?? ""),
			details: { reason: "later_role_merge", mergeId: nested.mergeId, mergedId: nested.mergedId },
		});
		expect(await edit(b)).toEqual(before);
		await undoMergeIdentities(ctx, b, nested.mergedId, actor, nested.updatedAt, nested.mergeId);
		await undoMergePeople(ctx, a, actor, mergeId);
		expect((await edit(a)).identities).toMatchObject([
			{ id: ai, titles: [{ title: { latin: "Director" } }] },
		]);
		expect((await edit(b)).identities).toMatchObject([{ id: bi }]);
	},
);

it.each(["Moved", "Later"])(
	"restores one primary per contact after choosing %s as primary",
	async (choice) => {
		const a = await add("A", role("Moved"));
		const b = await add("B", role("Base"));
		const { mergeId } = await mergePeople(ctx, b, a, actor);
		const doc = await edit(b);
		doc.identities.push(role("Later"));
		for (const r of doc.identities) r.isPrimary = r.organization.latin === choice;
		await save(b, doc);
		await undoMergePeople(ctx, a, actor, mergeId);
		const primary = async (id: string) =>
			(await edit(id)).identities.filter((r) => r.isPrimary).map((r) => r.organization.latin);
		expect(await primary(a)).toEqual(["Moved"]);
		expect(await primary(b)).toEqual([choice === "Moved" ? "Base" : "Later"]);
	},
);

it("recovers transferred rows from the first edit for an older merge record", async () => {
	const a = await add("A", role("Atlas"));
	const b = await add("B");
	const { mergeId, ...record } = await mergePeople(ctx, b, a, actor);
	for (const role of record.identities) delete role.children;
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("entity_type", "=", "merge")
		.where("group_id", "=", mergeId)
		.execute();
	const doc = await edit(b);
	const moved = doc.identities[0];
	expect.assert(moved);
	moved.contacts.push(contact("email", "b@example.org"));
	await save(b, doc);
	await save(b, await edit(b));
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await edit(a)).identities).toMatchObject([
		{ titles: [{ title: { latin: "Lead" } }], contacts: [] },
	]);
	expect((await edit(b)).identities).toMatchObject([
		{ titles: [], contacts: [{ value: "b@example.org" }] },
	]);
});

it("leaves unrelated role merges alone and preserves a later choice on a returning role", async () => {
	const a = await add("A", role("Atlas"), role("Bridge"));
	const b = await add("B", role("Central"), role("Depot"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	for (const item of doc.identities) item.isPrimary = item.organization.latin === "Bridge";
	await save(b, doc);
	const first = doc.identities[0]?.id;
	const second = doc.identities[1]?.id;
	expect.assert(first && second);
	await mergeIdentities(ctx, b, first, second, actor);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await edit(a)).identities).toMatchObject([{ isPrimary: false }, { isPrimary: true }]);
	expect((await edit(b)).identities).toMatchObject([{ id: first, isPrimary: true }]);
});

it("returns an unchanged multi-role card while keeping a new link to the keeper's card", async () => {
	const original = await card();
	const a = (
		await confirm(
			original,
			null,
			draft({ latin: "A" }, [
				draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }]),
				draftIdentity({ latin: "Bridge" }, [{ latin: "Director" }]),
			]),
		)
	).personId;
	const b = await add("B", role("Atlas"));
	const other = await card();
	await confirm(other, b, draft({ latin: "B" }, []));
	const before = await edit(a);
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	const moved = doc.identities.find((item) => item.organization.latin === "Bridge");
	expect.assert(moved);
	moved.cardIds.push(other);
	await save(b, doc);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect(await edit(a)).toEqual(before);
	expect((await edit(b)).identities).toMatchObject([
		{ cardIds: [] },
		{ cardIds: [other], titles: [] },
	]);
});

async function firstRole(id: string) {
	const item = (await edit(id)).identities[0];
	expect.assert(item?.id);
	return { ...item, id: item.id };
}

it("fills stay on B", async () => {
	const a = await add("A", { ...role("Atlas"), contacts: [contact("phone", "2125550100")] });
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const identityId = (await firstRole(b)).id;
	const id = await card();
	await confirm(
		id,
		b,
		draft({ latin: "B" }, [
			draftIdentity({ latin: "Atlas" }, [{ latin: "Lead", local: "主管" }], {
				identityId,
				contacts: [cardContact("phone", "2125550100", { extension: "456", label: "B desk" })],
			}),
		]),
	);
	const filled = await firstRole(b);
	expect(filled.contacts[0]?.extension).toBe("456");
	expect(filled.titles[0]?.title.local).toBe("主管");
	expect(await undoMergePeople(ctx, a, actor, mergeId)).toMatchObject({ keptLaterAdditions: true });
	const [left, right] = await Promise.all([edit(a), edit(b)]);
	expect(await history(b)).toMatchObject({
		keptAdditions: [
			{
				titleIds: [right.identities[0]?.titles[0]?.id],
				contactIds: [right.identities[0]?.contacts[0]?.id],
				cardIds: [id],
			},
		],
	});
	expect(
		[left, right].map((p) =>
			p.identities.map((i) => [
				i.titles.map((t) => t.title.local),
				i.contacts.map((c) => c.extension),
			]),
		),
	).toEqual([[[[""], [""]]], [[["主管"], ["456"]]]]);
});

it("keeps both edited copies when detaching the original card with removeAdded", async () => {
	const id = await card();
	const a = (
		await confirm(
			id,
			null,
			draft({ latin: "A" }, [
				draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }], {
					contacts: [cardContact("phone", "2125550100")],
				}),
			]),
		)
	).personId;
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	const atlas = doc.identities[0];
	expect.assert(atlas?.titles[0] && atlas.contacts[0]);
	atlas.titles[0].title.local = "主管";
	atlas.contacts[0].extension = "456";
	// Revoking this link keeps the card on B, where detach checks for rows it supplied.
	atlas.cardIds = [];
	await save(b, doc);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await getPerson(ctx.db, a)).identities).toMatchObject([
		{
			titles: [{ sourceCardId: id, title: { local: "" } }],
			contacts: [{ sourceCardId: id, extension: "" }],
		},
	]);
	const copy = await firstRole(b);
	expect(copy).toMatchObject({
		titles: [{ title: { local: "主管" } }],
		contacts: [{ extension: "456" }],
	});
	expect(await detachCard(ctx, id, { removeAdded: true }, actor)).toMatchObject({ personId: b });
	expect(await firstRole(b)).toEqual(copy);
});

it("review survives the split", async () => {
	const a = await add("A", role("Atlas"));
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const identityId = (await firstRole(b)).id;
	const later = await edit(b);
	expect.assert(later.identities[0]);
	later.identities[0].titles.push(...role("Atlas", "Manager").titles);
	await save(b, later);
	const id = await card();
	await confirm(
		id,
		b,
		draft({ latin: "B" }, [
			draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }, { latin: "VP" }], { identityId }),
		]),
	);
	const q = () => openTitleQuestions(id).executeTakeFirst();
	expect(await q()).toBeDefined();
	await undoMergePeople(ctx, a, actor, mergeId);
	const question = await q();
	expect.assert(question);
	const destination = await firstRole(b);
	expect(question.subject_key).toBe(`title_history:${id}:${destination.id}`);
	expect(JSON.parse(question.payload_json)).toMatchObject({
		identityId: destination.id,
		added: [{ title: { latin: "VP" } }],
		notOnCard: [{ title: { latin: "Manager" } }],
	});
	const ans = await answerReviewItem(
		ctx,
		question.id,
		{ action: "title_history", decision: "card_is_older" },
		actor,
	);
	expect([
		ans.item.status,
		(await edit(b)).identities[0]?.titles.find((t) => t.title.latin === "VP")?.isCurrent,
	]).toEqual(["resolved", false]);
});

it("preserves both sets of title references when the destination already has an open question", async () => {
	const a = await add("A", role("Atlas"));
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	const moved = doc.identities[0];
	expect.assert(moved?.id);
	moved.titles.push(...role("Atlas", "Manager").titles);
	doc.identities.push(role("Atlas", "Director"));
	const destination = (await save(b, doc)).identities[1];
	expect.assert(destination);
	const id = await card();
	await confirm(
		id,
		b,
		draft({ latin: "B" }, [
			draftIdentity({ latin: "Atlas" }, [{ latin: "VP" }], { identityId: moved.id }),
			draftIdentity({ latin: "Atlas" }, [{ latin: "CEO" }], { identityId: destination.id }),
		]),
	);
	expect(await openTitleQuestions(id).execute()).toHaveLength(2);
	await undoMergePeople(ctx, a, actor, mergeId);
	const open = await openTitleQuestions(id).execute();
	expect(open).toHaveLength(1);
	const [question] = open;
	expect.assert(question);
	expect(question.subject_key).toBe(`title_history:${id}:${destination.id}`);
	const payload = reviewPayload(question, "title_history");
	const titles = (await firstRole(b)).titles;
	const ref = (latin: string) => {
		const title = titles.find((t) => t.title.latin === latin);
		expect.assert(title?.id);
		return { id: title.id, title: title.title };
	};
	expect(new Set(payload.added)).toEqual(new Set([ref("VP"), ref("CEO")]));
	expect(new Set(payload.notOnCard)).toEqual(new Set([ref("Manager"), ref("Director")]));
});

it.each([
	{ destination: "personal", extension: "" },
	{ destination: "personal", extension: "456" },
	{ destination: "keeper role", extension: "789" },
])(
	"returns a refiled work phone from $destination (extension '$extension')",
	async ({ destination, extension }) => {
		const a = await add("A", role("Beacon"));
		const b = await add("B", {
			...role("Atlas"),
			contacts: [contact("email", "office@example.org"), contact("phone", "2125550100")],
		});
		const original = await edit(b);
		const storedPhone = () =>
			ctx.db
				.selectFrom("contact_point")
				.select(["id", "person_id", "identity_id", "sort_order", "normalized"])
				.where("person_id", "=", b)
				.where("kind", "=", "phone")
				.executeTakeFirstOrThrow();
		const before = await storedPhone();
		const { mergeId } = await mergePeople(ctx, a, b, actor);
		const doc = await edit(a);
		const [beacon, atlas] = doc.identities;
		const phone = atlas?.contacts.pop();
		expect.assert(beacon && phone?.id);
		phone.extension = extension;
		const personal = destination === "personal";
		if (!personal) phone.value = "2125550199";
		(personal ? doc.contacts : beacon.contacts).push(phone);
		doc.note = "Keep this note";
		await save(a, doc);
		const result = await undoMergePeople(ctx, b, actor, mergeId);
		expect(await edit(b)).toEqual(original);
		expect(await storedPhone()).toEqual(before);
		const kept = await edit(a);
		const copies = [...kept.contacts, ...kept.identities.flatMap((r) => r.contacts)];
		expect(kept.note).toBe(doc.note);
		expect(copies).toHaveLength(extension ? 1 : 0);
		expect(result.keptLaterAdditions).toBe(extension ? true : undefined);
		if (extension) {
			const copy = copies[0];
			expect.assert(copy?.id);
			expect(copy.id).not.toBe(phone.id);
			expect(personal ? kept.contacts : kept.identities[0]?.contacts).toEqual([
				{ ...phone, id: copy.id },
			]);
			expect((await history(a)).keptAdditions).toMatchObject([
				{ toIdentityId: personal ? null : beacon.id, contactIds: [copy.id] },
			]);
			copy.label = "New desk";
		}
		await save(a, kept);
		await save(b, original);
		await deletePerson(ctx, b, { deleteCards: true }, actor);
		expect(await edit(a)).toEqual(kept);
		const logs = await ctx.db
			.selectFrom("change_log")
			.select(["before_json", "after_json"])
			.execute();
		expect(JSON.stringify(logs)).not.toContain(phone.id);
		expect(JSON.stringify(logs)).not.toContain("office@example.org");
		expect(await ctx.db.selectFrom("contact_point").select("id").execute()).toEqual(
			copies.map(({ id }) => ({ id })),
		);
		await expect(undoMergePeople(ctx, b, actor, mergeId)).rejects.toMatchObject({
			code: "not_found",
		});
	},
);

it("leaves deleted and reassigned details out of the returning role", async () => {
	const a = await add("A");
	const b = await add("B", {
		...role("Atlas"),
		contacts: [contact("phone", "2125550100"), contact("email", "office@example.org")],
	});
	const { mergeId } = await mergePeople(ctx, a, b, actor);
	const doc = await edit(a);
	const phone = doc.identities[0]?.contacts.splice(0)[0];
	expect.assert(phone?.id);
	await save(a, doc);
	const c = (
		await save(null, person({ latin: "C" }, { contacts: [{ ...phone, extension: "123" }] }))
	).id;
	const other = await edit(c);
	expect(other.contacts[0]?.id).toBe(phone.id);
	await undoMergePeople(ctx, b, actor, mergeId);
	expect(await edit(c)).toEqual(other);
	expect((await firstRole(b)).contacts).toEqual([]);
	expect((await edit(a)).contacts).toEqual([]);
});

it("keeps a phone moved between returning roles separate from the keeper's correction", async () => {
	const a = await add("A");
	const b = await add("B", role("Atlas"), {
		...role("Bridge"),
		contacts: [contact("phone", "2125550100")],
	});
	const { mergeId } = await mergePeople(ctx, a, b, actor);
	const doc = await edit(a);
	const [atlas, bridge] = doc.identities;
	const phone = bridge?.contacts.pop();
	expect.assert(atlas && phone?.id);
	atlas.contacts.push({ ...phone, extension: "456" });
	await save(a, doc);
	await undoMergePeople(ctx, b, actor, mergeId);
	const returned = await edit(b);
	expect(returned.identities).toEqual([{ ...atlas, contacts: [phone] }, bridge]);
	const copy = await firstRole(a);
	expect(copy.organizationId).toBe(atlas.organizationId);
	expect(copy.contacts).toMatchObject([{ value: phone.value, extension: "456" }]);
	expect(copy.contacts[0]?.id).not.toBe(phone.id);
	await deletePerson(ctx, a, { deleteCards: true }, actor);
	expect(await edit(b)).toEqual(returned);
});

async function putEdit(client: TestClient, id: string, doc: PersonEdit) {
	const response = await client.request(`/api/people/${id}`, {
		method: "PUT",
		body: JSON.stringify({ edit: doc, baseUpdatedAt: (await getPerson(ctx.db, id)).updatedAt }),
	});
	expect(response.status).toBe(200);
}

async function refuseUndo(
	client: TestClient,
	id: string,
	mergeId: string,
	field: "roleContacts" | "titles",
	limit: number,
) {
	const before = await snapshot();
	const response = await client.request(`/api/people/${id}/unmerge`, {
		method: "POST",
		body: JSON.stringify({ mergeId }),
	});
	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({
		error: {
			code: "bad_request",
			message: expect.stringMatching(/undo/i),
			details: { reason: "person_merge_limit", operation: "undo", field, limit },
		},
	});
	expect(await snapshot()).toEqual(before);
}

const editable = async (id: string) => editFromDetail(await getPerson(ctx.db, id));

it("refuses the 101st role on undo, then restores the role and the contact after making room", async () => {
	const client = await signedInApp(runtime);
	const keeper = await add("Keeper", ...Array.from({ length: 99 }, (_, i) => role(`Desk ${i}`)));
	const source = await add("Source", role("Bridge", "Director"));
	const original = await editable(source);
	const incoming = original.identities[0]?.id;
	const first = (await editable(keeper)).identities[0]?.id;
	expect.assert(incoming && first);
	const contactMerge = await mergePeople(ctx, keeper, source, actor);
	const fold = await mergeIdentities(ctx, keeper, first, incoming, actor);
	expect.assert(fold.mergeId);
	const edit = await editable(keeper);
	edit.identities.push(role("Later"));
	await putEdit(client, keeper, edit);
	const full = await getPerson(ctx.db, keeper);
	expect(full.identities).toHaveLength(100);
	await expect(undoMergePeople(ctx, source, actor, contactMerge.mergeId)).rejects.toMatchObject({
		details: { reason: "later_role_merge", mergeId: fold.mergeId, mergedId: incoming },
	});

	const undo = (baseUpdatedAt: string, mergeId?: string) =>
		client.request(`/api/people/${keeper}/identities/${incoming}/unmerge`, {
			method: "POST",
			body: JSON.stringify({ baseUpdatedAt, mergeId }),
		});
	const before = await snapshot();
	// Older clients can omit the merge id. The same limit applies.
	for (const id of [fold.mergeId, undefined]) {
		const refusal = await undo(full.updatedAt, id);
		expect(refusal.status).toBe(400);
		expect(await refusal.json()).toMatchObject({
			error: {
				code: "bad_request",
				details: {
					reason: "person_merge_limit",
					operation: "undo",
					field: "identities",
					limit: 100,
				},
			},
		});
		expect(await snapshot()).toEqual(before);
	}

	const correction = await editable(keeper);
	expect(correction.identities.pop()?.organization.latin).toBe("Later");
	await putEdit(client, keeper, correction);
	expect((await undo(full.updatedAt, fold.mergeId)).status).toBe(409);
	const current = await getPerson(ctx.db, keeper);
	expect((await undo(current.updatedAt, fold.mergeId)).status).toBe(200);
	const restored = await editable(keeper);
	expect(restored.identities).toHaveLength(100);
	expect(restored.identities.at(-1)?.id).toBe(incoming);
	await undoMergePeople(ctx, source, actor, contactMerge.mergeId);
	expect(await editable(source)).toEqual(original);
	expect((await editable(keeper)).identities).toHaveLength(99);
});

async function moveWorkEmails(count: number, ...keeperRoles: IdentityEdit[]) {
	const contacts = Array.from({ length: count }, (_, i) =>
		contact("email", `desk${i}@example.org`),
	);
	const a = await add("Keeper", ...keeperRoles);
	const b = await add(
		"Source",
		{ ...role("Atlas"), contacts },
		{ ...role("Bridge"), contacts: [contact("email", "bridge@example.org")] },
	);
	const original = await editable(b);
	const { mergeId } = await mergePeople(ctx, a, b, actor);
	const doc = await editable(a);
	const [atlas, bridge] = doc.identities.slice(keeperRoles.length);
	const personal = atlas?.contacts.pop();
	const moved = bridge?.contacts.pop();
	expect.assert(atlas && bridge && personal?.id && moved?.id);
	doc.contacts.push(personal);
	atlas.contacts.push(moved);
	return { a, b, original, mergeId, doc, atlas, bridge, moved, personal };
}

const titledRole = (length: number, latin = "Atlas") =>
	identity(
		{ latin },
		Array.from({ length }, (_, i) => ({ latin: `Title ${i}` })),
	);

it("refuses 101 returning role contacts atomically and retries at 100 after a correction", async () => {
	const client = await signedInApp(runtime);
	const { a, b, original, mergeId, doc, atlas, bridge, moved } = await moveWorkEmails(100);
	await putEdit(client, a, doc);
	await refuseUndo(client, b, mergeId, "roleContacts", 100);

	// Move the Bridge email back, leaving the Atlas email in personal details.
	atlas.contacts.pop();
	bridge.contacts.push(moved);
	await putEdit(client, a, doc);
	await undoMergePeople(ctx, b, actor, mergeId);
	expect(await editable(b)).toEqual(original);
	expect(await editable(a)).toMatchObject({ contacts: [], identities: [] });
});

it("refuses 51 keeper titles atomically and retains both versions at 50 on retry", async () => {
	const client = await signedInApp(runtime);
	const a = await add("Keeper", titledRole(49));
	const b = await add("Source", role("Bridge"));
	const { mergeId } = await mergePeople(ctx, a, b, actor);
	const doc = await editable(a);
	const [atlas, bridge] = doc.identities;
	const original = bridge?.titles.pop();
	expect.assert(atlas && original?.id);
	const corrected = { ...original, title: { ...original.title, latin: "Director" } };
	atlas.titles.push(corrected);
	await putEdit(client, a, doc);
	await refuseUndo(client, b, mergeId, "titles", 50);

	const other = atlas.titles.shift();
	expect.assert(other);
	doc.identities.push({ ...role("Beacon"), titles: [other] });
	await putEdit(client, a, doc);
	await undoMergePeople(ctx, b, actor, mergeId);
	const [kept, added] = (await editable(a)).identities;
	expect(kept?.titles).toHaveLength(50);
	expect(kept?.titles).toEqual(expect.arrayContaining([...atlas.titles.slice(0, -1), original]));
	const copy = kept?.titles.find((t) => t.title.latin === "Director");
	expect.assert(copy?.id);
	expect(copy.title).toEqual(corrected.title);
	expect(copy.id).not.toBe(original.id);
	expect(added?.titles).toEqual([other]);
	expect((await editable(b)).identities[0]?.titles).toEqual([]);
});

it("rechecks both people when one of two overflows is corrected", async () => {
	const client = await signedInApp(runtime);
	const { a, b, original, mergeId, doc, atlas, bridge, moved } = await moveWorkEmails(
		100,
		titledRole(49, "Beacon"),
	);
	const beacon = doc.identities[0];
	const title = bridge.titles.pop();
	expect.assert(beacon && title?.id);
	title.title.latin = "Director";
	beacon.titles.push(title);
	await putEdit(client, a, doc);
	await refuseUndo(client, b, mergeId, "titles", 50);

	beacon.titles.pop();
	bridge.titles.push(title);
	await putEdit(client, a, doc);
	await refuseUndo(client, b, mergeId, "roleContacts", 100);

	atlas.contacts.pop();
	bridge.contacts.push(moved);
	await putEdit(client, a, doc);
	const result = await client.request(`/api/people/${b}/unmerge`, {
		method: "POST",
		body: JSON.stringify({ mergeId }),
	});
	expect(result.status).toBe(200);
	expect(await editable(b)).toEqual(original);
	const kept = await editable(a);
	expect(kept.identities[0]?.titles).toEqual(beacon.titles);
	expect(kept.identities[1]?.titles).toMatchObject([{ title: title.title }]);
});

it.each([98, 99])(
	"checks %i originals plus a moved email only after splitting later additions",
	async (count) => {
		const { a, b, mergeId, doc, atlas, personal } = await moveWorkEmails(count);
		atlas.contacts.push(contact("email", "later@example.org"));
		await save(a, doc);
		const later = (await editable(a)).identities[0]?.contacts.at(-1);
		expect.assert(later?.id);
		await undoMergePeople(ctx, b, actor, mergeId);
		const returned = await editable(b);
		expect(returned.identities[0]?.contacts).toHaveLength(count + 1);
		expect(returned.identities[0]?.contacts).toEqual(
			expect.arrayContaining([...atlas.contacts.slice(0, -1), personal]),
		);
		expect(returned.identities[1]?.contacts).toEqual([]);
		expect((await editable(a)).identities[0]?.contacts).toEqual([later]);
	},
);

it("allows a temporary 51st title when the correction splits off and preserves existing tags", async () => {
	const a = (await save(null, personWithTags("Keeper", 200))).id;
	const b = await add("Source", titledRole(50));
	const original = await editable(b);
	const { mergeId } = await mergePeople(ctx, a, b, actor);
	await insertLegacyTag(ctx.db, a);
	const doc = await editable(a);
	const title = doc.identities[0]?.titles[0];
	expect.assert(title);
	title.title.latin = "Director";
	await save(a, doc);
	await undoMergePeople(ctx, b, actor, mergeId);
	expect(await editable(b)).toEqual(original);
	const kept = await editable(a);
	expect(kept.tags).toHaveLength(201);
	expect(kept.identities[0]?.titles).toMatchObject([{ title: title.title }]);
});

it("rolls back undo without reporting a limit if a stored date prevents editing", async () => {
	const a = (await save(null, person({ latin: "Keeper" }, { nextFollowupDate: "2026-02-28" }))).id;
	const b = (await save(null, person({ latin: "Source" }, { nextFollowupDate: "2026-02-29" }))).id;
	const { mergeId } = await mergePeople(ctx, a, b, actor);
	const before = await snapshot();
	await expect(undoMergePeople(ctx, b, actor, mergeId)).rejects.toMatchObject({
		code: "bad_request",
		message: "Cannot undo the merge because a resulting contact cannot be saved in the editor.",
		details: undefined,
	});
	expect(await snapshot()).toEqual(before);
});

it("keeps a refiled work phone in place when its original role was removed", async () => {
	const a = await add("A");
	const b = await add("B", role("Bridge"), {
		...role("Atlas"),
		contacts: [contact("phone", "2125550100")],
	});
	const { mergeId } = await mergePeople(ctx, a, b, actor);
	const doc = await edit(a);
	const phone = doc.identities.pop()?.contacts[0];
	expect.assert(phone?.id);
	phone.extension = "456";
	doc.contacts.push(phone);
	await save(a, doc);
	await undoMergePeople(ctx, b, actor, mergeId);
	expect((await edit(a)).contacts).toEqual([phone]);
	expect((await edit(b)).identities).toEqual(doc.identities);
});

it("returns refiled original rows", async () => {
	const a = await add(
		"A",
		{ ...role("Atlas", "Director"), contacts: [contact("email", "a@example.com")] },
		role("Bridge"),
	);
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	const [r, s] = doc.identities;
	expect.assert(r && s);
	s.contacts.push(...r.contacts.splice(0));
	s.titles.push(...r.titles.splice(0));
	await save(b, doc);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await edit(a)).identities).toEqual([r, s]);
	const details = (p: PersonEdit) =>
		p.identities
			.flatMap((i) => [...i.titles.map((t) => t.title.latin), ...i.contacts.map((c) => c.value)])
			.sort();
	expect([details(await edit(a)), details(await edit(b))]).toEqual([
		["Director", "Lead", "a@example.com"],
		[],
	]);
});

it("leaves a title refiled on a third person during a later merge", async () => {
	const a = await add("A", role("Atlas", "VP"));
	const b = await add("B", identity({ latin: "Atlas" }, []));
	const c = await add("C", identity({ latin: "Cove" }, []));
	const first = await mergePeople(ctx, b, a, actor);
	const second = await mergePeople(ctx, c, b, actor);
	const doc = await edit(c);
	const [cove, atlas] = doc.identities;
	expect.assert(cove && atlas?.titles[0]);
	cove.titles.push(...atlas.titles.splice(0));
	await save(c, doc);
	await undoMergePeople(ctx, b, actor, second.mergeId);
	expect((await firstRole(c)).titles).toEqual(cove.titles);
	await undoMergePeople(ctx, a, actor, first.mergeId);
	expect((await firstRole(c)).titles).toEqual(cove.titles);
	expect((await firstRole(a)).titles).toEqual([]);
});

async function sortLast(mergeId: string, entityType = "merge") {
	await ctx.db
		.updateTable("change_log")
		.set({ id: newId() })
		.where("entity_type", "=", entityType)
		.where("group_id", "=", mergeId)
		.execute();
}

it("offers and undoes only the current person merge when the first sorts last", async () => {
	const a = await add("A");
	const b = await add("B");
	const first = await mergePeople(ctx, b, a, actor);
	await undoMergePeople(ctx, a, actor);
	const doc = await edit(a);
	doc.identities.push(role("Atlas"));
	await save(a, doc);
	const original = await edit(a);
	const second = await mergePeople(ctx, b, a, actor);
	await sortLast(first.mergeId);
	const client = await signedInApp(runtime);
	const detail = await client.request(`/api/people/${a}`);
	expect(await detail.json()).toMatchObject({ id: b, mergeId: second.mergeId });
	const before = await snapshot();
	await expect(undoMergePeople(ctx, a, actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "stale_merge" },
	});
	expect(await snapshot()).toEqual(before);
	await undoMergePeople(ctx, a, actor, second.mergeId);
	expect(await edit(a)).toEqual(original);
	expect((await edit(b)).identities).toEqual([]);
});

it("names the keeper's current person merge when its undone merge sorts last", async () => {
	const a = await add("A");
	const b = await add("B");
	const c = await add("C");
	const source = await mergePeople(ctx, b, a, actor);
	const first = await mergePeople(ctx, c, b, actor);
	await undoMergePeople(ctx, b, actor);
	const second = await mergePeople(ctx, c, b, actor);
	await sortLast(first.mergeId);
	await expect(undoMergePeople(ctx, a, actor, source.mergeId)).rejects.toMatchObject({
		details: { reason: "later_person_merge", mergedId: b, mergeId: second.mergeId },
	});
});

it("requires and undoes only the current role merge when the first sorts last", async () => {
	const a = await add("A", role("Atlas"));
	const b = await add("B", role("Beacon"));
	const moved = (await firstRole(a)).id;
	const kept = (await firstRole(b)).id;
	const source = await mergePeople(ctx, b, a, actor);
	const first = await mergeIdentities(ctx, b, kept, moved, actor);
	expect.assert(first.mergeId);
	await undoMergeIdentities(ctx, b, moved, actor);
	const doc = await edit(b);
	const roleToMerge = doc.identities.find((item) => item.id === moved);
	expect.assert(roleToMerge);
	roleToMerge.note = "Added between merges";
	await save(b, doc);
	const original = await edit(b);
	const second = await mergeIdentities(ctx, b, kept, moved, actor);
	expect.assert(second.mergeId);
	await sortLast(first.mergeId, "person");
	const before = await snapshot();
	await expect(
		undoMergeIdentities(ctx, b, moved, actor, undefined, first.mergeId),
	).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "stale_merge" },
	});
	await expect(undoMergePeople(ctx, a, actor, source.mergeId)).rejects.toMatchObject({
		details: { reason: "later_role_merge", mergedId: moved, mergeId: second.mergeId },
	});
	expect(await snapshot()).toEqual(before);
	await undoMergeIdentities(ctx, b, moved, actor, undefined, second.mergeId);
	expect(await edit(b)).toEqual(original);
	await undoMergePeople(ctx, a, actor, source.mergeId);
});

it("does not send a title to a third person's role named by an older merge record", async () => {
	const c = await add("C", identity({ latin: "Atlas" }, []));
	const a = await add("A");
	const b = await add("B", identity({ latin: "Atlas" }, []));
	const transfer = await mergePeople(ctx, a, c, actor);
	const doc = await edit(a);
	expect.assert(doc.identities[0]);
	doc.identities[0].titles.push(...role("Atlas", "VP").titles);
	await save(a, doc);
	const first = await mergePeople(ctx, b, a, actor);
	await undoMergePeople(ctx, a, actor, first.mergeId);
	await undoMergePeople(ctx, c, actor, transfer.mergeId);
	// The old role went back to C, while A kept the VP title on a replacement role.
	const second = await mergePeople(ctx, b, a, actor);
	expect(first.titles[0]?.fromIdentityId).toBe((await firstRole(c)).id);
	expect(second.titles[0]?.id).toBe(first.titles[0]?.id);
	// A restored log can sort the first merge last if the new host's clock was behind.
	await ctx.db
		.updateTable("change_log")
		.set({ id: newId() })
		.where("entity_type", "=", "merge")
		.where("group_id", "=", first.mergeId)
		.execute();
	const before = await firstRole(b);
	await expect(undoMergePeople(ctx, a, actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "stale_merge" },
	});
	expect((await firstRole(c)).titles).toEqual([]);
	expect((await firstRole(b)).titles).toEqual(before.titles);
});

it("relink does not restore a revoked link", async () => {
	const id = await card();
	const a = (
		await confirm(
			id,
			null,
			draft({ latin: "A" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }])]),
		)
	).personId;
	const b = await add("B", role("Atlas"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	expect.assert(doc.identities[0]);
	doc.identities[0].cardIds = [];
	await save(b, doc);
	doc.identities[0].cardIds = [id];
	await save(b, doc);
	const result = await undoMergePeople(ctx, a, actor, mergeId);
	expect([
		(await edit(a)).identities[0]?.cardIds,
		(await edit(b)).identities[0]?.cardIds,
		result.skippedCardLinks,
	]).toEqual([[], [id], true]);
});

it("undo of second person restores its card", async () => {
	const id = await card();
	const c = (
		await confirm(
			id,
			null,
			draft({ latin: "C" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "VP" }])]),
		)
	).personId;
	const a = await add("A", role("Atlas"));
	const b = await add("B");
	const first = await mergePeople(ctx, b, a, actor);
	const second = await mergePeople(ctx, b, c, actor);
	await undoMergePeople(ctx, a, actor, first.mergeId);
	expect((await firstRole(b)).cardIds).toEqual([id]);
	const result = await undoMergePeople(ctx, c, actor, second.mergeId);
	expect([
		(await edit(c)).identities[0]?.cardIds,
		(await edit(b)).identities.flatMap((i) => i.cardIds),
		result.skippedCardLinks,
	]).toEqual([[id], [], undefined]);
});

it("blocks the dependent merge on a shared role", async () => {
	const a = await add("A", identity({ latin: "Atlas" }, [{ latin: "VP" }, { latin: "Lead" }]));
	const b = await add("B", role("Atlas"), role("Beacon", "VP"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const [r, s] = (await edit(b)).identities;
	expect.assert(r?.id && s?.id);
	const fold = await mergeIdentities(ctx, b, s.id, r.id, actor);
	await expect(undoMergePeople(ctx, a, actor, mergeId)).rejects.toMatchObject({
		details: { reason: "later_role_merge", mergeId: fold.mergeId },
	});
	await undoMergeIdentities(ctx, b, fold.mergedId, actor, undefined, fold.mergeId);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await firstRole(a)).titles.map((t) => t.title.latin)).toEqual(["VP", "Lead"]);
	expect((await firstRole(b)).titles.map((t) => t.title.latin)).toEqual(["Lead"]);
});

it("points to the next actionable fold", async () => {
	const a = await add("A", role("Atlas", "VP"));
	const b = await add("B", role("Beacon"), role("Cove"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const [r, s, t] = (await edit(b)).identities;
	expect.assert(r?.id && s?.id && t?.id);
	const first = await mergeIdentities(ctx, b, r.id, t.id, actor);
	const second = await mergeIdentities(ctx, b, s.id, r.id, actor);
	for (const fold of [second, first]) {
		await expect(undoMergePeople(ctx, a, actor, mergeId)).rejects.toMatchObject({
			details: { reason: "later_role_merge", mergeId: fold.mergeId, mergedId: fold.mergedId },
		});
		await undoMergeIdentities(ctx, b, fold.mergedId, actor, undefined, fold.mergeId);
	}
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await firstRole(a)).titles[0]?.title.latin).toBe("VP");
});

it("names the newest dependent fold when only the transferred organization connects them", async () => {
	const a = await add("A", identity({ latin: "Atlas" }, []));
	const b = await add("B", role("Beacon"), role("Cove"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const [beacon, cove, atlas] = (await edit(b)).identities;
	expect.assert(beacon?.id && cove?.id && atlas?.id);
	await mergeIdentities(ctx, b, beacon.id, atlas.id, actor);
	const second = await mergeIdentities(ctx, b, cove.id, beacon.id, actor);
	await expect(undoMergePeople(ctx, a, actor, mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "later_role_merge", mergeId: second.mergeId, mergedId: beacon.id },
	});
});

it("ignores a role merge the keeper made before the person merge", async () => {
	const b = await add(
		"B",
		identity({ latin: "Atlas" }, [{ latin: "Lead" }]),
		identity({ latin: "Beacon" }, [{ latin: "Lead" }]),
	);
	const [atlas, beacon] = (await edit(b)).identities;
	expect.assert(atlas?.id && beacon?.id);
	await mergeIdentities(ctx, b, atlas.id, beacon.id, actor);
	const a = await add("A", role("Atlas"));
	const { mergeId, identityFields } = await mergePeople(ctx, b, a, actor);
	// The merge fills the department into the role the earlier fold kept.
	expect(identityFields.map((field) => field.id)).toEqual([atlas.id]);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await firstRole(a)).titles.map((t) => t.title.latin)).toEqual(["Lead"]);
	expect((await edit(b)).identities).toMatchObject([
		{ id: atlas.id, department: { latin: "", local: "" } },
	]);
});

it("unrelated note does not permanently block both undos", async () => {
	const a = await add("A", role("Atlas", "VP"));
	const b = await add("B", role("Beacon"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const [r, t] = (await edit(b)).identities;
	expect.assert(r?.id && t?.id);
	const fold = await mergeIdentities(ctx, b, r.id, t.id, actor);
	const doc = await edit(b);
	doc.note = "Unrelated";
	await save(b, doc);
	expect((await edit(b)).identities).toEqual(doc.identities);
	await expect(undoMergePeople(ctx, a, actor, mergeId)).rejects.toMatchObject({
		details: { mergeId: fold.mergeId },
	});
	await undoMergeIdentities(ctx, b, fold.mergedId, actor, undefined, fold.mergeId);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await edit(b)).note).toBe("Unrelated");
});

async function snapshot() {
	return Promise.all(
		([...BACKUP_TABLES.map((t) => t.name), "auth_secret", "job", "session"] as const).map(
			async (name) => [
				name,
				(await ctx.db.selectFrom(name).selectAll().execute())
					.map((row) => JSON.stringify(row))
					.sort(),
			],
		),
	);
}

it("atomic refusal, versions, keys, deleted cards", async () => {
	const id = await card();
	const make = async (name: string, org: string) =>
		(
			await savePerson(
				ctx,
				null,
				{
					edit: person({ latin: name }, { identities: [role(org)] }),
					baseUpdatedAt: null,
					clientKey: `client-key-${name}`,
				},
				actor,
			)
		).id;
	const a = await make("A", "Atlas"),
		b = await make("B", "Beacon");
	const keys = () =>
		ctx.db
			.selectFrom("person")
			.select(["id", "client_key", "client_key_hash"])
			.orderBy("id")
			.execute();
	const orig = await keys();
	await confirm(
		id,
		a,
		draft({ latin: "A" }, [
			draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }], {
				identityId: (await firstRole(a)).id,
			}),
		]),
	);
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const [r, s] = (await edit(b)).identities;
	expect.assert(r?.id && s?.id);
	const fold = await mergeIdentities(ctx, b, r.id, s.id, actor);
	const client = await signedInApp(runtime);
	const before = await snapshot();
	const events: unknown[] = [];
	const stop = ctx.events.subscribe((e) => events.push(e));
	const refused = await client.request(`/api/people/${a}/unmerge`, {
		method: "POST",
		body: JSON.stringify({ mergeId }),
	});
	expect(refused.status).toBe(409);
	expect(await refused.json()).toMatchObject({
		error: { details: { reason: "later_role_merge", mergeId: fold.mergeId } },
	});
	stop();
	expect(events).toEqual([]);
	expect(await snapshot()).toEqual(before);
	await undoMergeIdentities(ctx, b, fold.mergedId, actor, fold.updatedAt, fold.mergeId);
	await deleteCard(ctx, id, actor);
	expect(await keys()).toEqual(orig);
	const versions = () =>
		ctx.db.selectFrom("person").select(["id", "updated_at"]).orderBy("id").execute();
	const vs = await versions();
	expect(await undoMergePeople(ctx, a, actor, mergeId)).toMatchObject({ skippedCardLinks: true });
	for (const row of await versions()) {
		const old = vs.find((v) => v.id === row.id);
		expect.assert(old);
		expect(row.updated_at > old.updated_at).toBe(true);
	}
	expect(await keys()).toEqual(orig);
	expect((await edit(a)).identities[0]?.cardIds).toEqual([]);
});

it("second undo cannot silently edit A", async () => {
	const a = await add("A", identity({ latin: "Atlas" }, [{ latin: "Lead" }]));
	const b = await add("B");
	const c = await add("C", role("Atlas"));
	const first = await mergePeople(ctx, b, a, actor);
	const second = await mergePeople(ctx, b, c, actor);
	await undoMergePeople(ctx, a, actor, first.mergeId);
	const version = async () =>
		(
			await ctx.db
				.selectFrom("person")
				.select("updated_at")
				.where("id", "=", a)
				.executeTakeFirstOrThrow()
		).updated_at;
	const stale = await edit(a);
	const old = await version();
	await undoMergePeople(ctx, c, actor, second.mergeId);
	const current = await edit(a);
	expect(stale.identities[0]?.department.latin).toBe("Sales");
	expect(current.identities[0]?.department.latin).toBe("");
	expect((await version()) > old).toBe(true);
	const row = await ctx.db
		.selectFrom("person")
		.select("search_text")
		.where("id", "=", a)
		.executeTakeFirstOrThrow();
	expect(row.search_text).not.toContain("sales");
	await expect(
		savePerson(ctx, a, { edit: { ...stale, note: "Only notes" }, baseUpdatedAt: old }, actor),
	).rejects.toMatchObject({ code: "conflict" });
});

it("restores a department on a returned role even when the earlier undo kept no additions", async () => {
	const a = await add("A", identity({ latin: "Atlas" }, []));
	const b = await add("B");
	const c = await add(
		"C",
		identity({ latin: "Atlas" }, [], { department: { local: "", latin: "Sales" } }),
	);
	const first = await mergePeople(ctx, b, a, actor);
	const second = await mergePeople(ctx, b, c, actor);
	await undoMergePeople(ctx, a, actor, first.mergeId);
	expect(await history(b)).toMatchObject({ keptAdditions: [] });
	const before = await getPerson(ctx.db, a);
	expect(before.identities[0]?.department.latin).toBe("Sales");
	await undoMergePeople(ctx, c, actor, second.mergeId);
	const after = await getPerson(ctx.db, a);
	expect(after.identities[0]?.department.latin).toBe("");
	expect(after.updatedAt > before.updatedAt).toBe(true);
});

it("same inherited face explicitly reselected on reconfirmation stays with B", async () => {
	const id = await card();
	const photoId = await insertPhoto(ctx, { cardId: id });
	const face = await insertFace(ctx, embedding({ 1: 1 }), { photoId });
	const content = draft({ latin: "A" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }])]);
	const a = (await confirm(id, null, content, [face])).personId;
	await setAvatar(ctx, a, face, actor);
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const identityId = (await firstRole(b)).id;
	expect((await edit(b)).avatarFaceId).toBe(face);
	await detachCard(ctx, id, { removeAdded: false }, actor);
	await confirm(
		id,
		b,
		draft({ latin: "B" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }], { identityId })]),
		[face],
	);
	await setAvatar(ctx, b, face, actor);
	const result = await undoMergePeople(ctx, a, actor, mergeId);
	expect(result).toMatchObject({ skippedCardLinks: true, keptLaterAdditions: true });
	expect((await edit(b)).identities[0]?.cardIds).toEqual([id]);
	const choices = await ctx.db.selectFrom("person").select(["id", "avatar_face_id"]).execute();
	expect(choices).toEqual(
		expect.arrayContaining([
			{ id: a, avatar_face_id: null },
			{ id: b, avatar_face_id: face },
		]),
	);
	expect((await edit(b)).avatarFaceId).toBe(face);
});

it.each([true, false])(
	"keeps manual fills on a shared role with no later card (legacy = %s)",
	async (legacy) => {
		const a = await add("A", {
			...role("Atlas", "Director"),
			titles: [...role("Atlas").titles, ...role("Atlas", "Director").titles],
			contacts: [contact("phone", "2125550100")],
		});
		const original = await edit(a);
		const b = await add("B", role("Atlas"));
		const { mergeId, ...record } = await mergePeople(ctx, b, a, actor);
		if (legacy) {
			delete record.originals;
			await ctx.db
				.updateTable("change_log")
				.set({ after_json: JSON.stringify(record) })
				.where("entity_type", "=", "merge")
				.where("group_id", "=", mergeId)
				.execute();
		}
		const doc = await edit(b);
		const moved = doc.identities[0];
		const director = moved?.titles.find((t) => t.title.latin === "Director");
		expect.assert(moved?.contacts[0] && director);
		moved.contacts[0].extension = "123";
		director.title.local = "董事";
		await save(b, doc);
		expect(await undoMergePeople(ctx, a, actor, mergeId)).toMatchObject({
			keptLaterAdditions: true,
		});
		expect(await edit(a)).toEqual(original);
		const right = await firstRole(b);
		expect(right.titles).toMatchObject([
			{ title: { latin: "Lead" } },
			{ title: { latin: "Director", local: "董事" } },
		]);
		expect(right.contacts).toMatchObject([{ extension: "123" }]);
		expect(right.contacts[0]?.id).not.toBe(moved.contacts[0].id);
		expect(right.titles[1]?.id).not.toBe(director.id);
		expect(await history(b)).toMatchObject({
			keptAdditions: [
				{
					fromIdentityId: moved.id,
					toIdentityId: moved.id,
					created: false,
					cardIds: [],
					titleIds: [right.titles[1]?.id],
					contactIds: [right.contacts[0]?.id],
				},
			],
		});
	},
);

it.each(["contact", "card"])(
	"blocks a role merge depending only on a transferred %s",
	async (kind) => {
		const a = await add("A", {
			...role("Atlas"),
			contacts: kind === "contact" ? [contact("email", "a@example.org")] : [],
		});
		if (kind === "card")
			await confirm(
				await card(),
				a,
				draft({ latin: "A" }, [
					draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }], {
						identityId: (await firstRole(a)).id,
					}),
				]),
			);
		const b = await add("B", role("Atlas"), role("Beacon"));
		const { mergeId, titles, identities, identityFields } = await mergePeople(ctx, b, a, actor);
		expect([titles, identities, identityFields]).toEqual([[], [], []]);
		const [shared, other] = (await edit(b)).identities;
		expect.assert(shared?.id && other?.id);
		const fold = await mergeIdentities(ctx, b, other.id, shared.id, actor);
		await expect(undoMergePeople(ctx, a, actor, mergeId)).rejects.toMatchObject({
			details: { reason: "later_role_merge", mergeId: fold.mergeId },
		});
	},
);

it("retargets an open question to the keeper's copy of an edited title", async () => {
	const a = await add("A", role("Atlas"));
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	const moved = doc.identities[0];
	expect.assert(moved?.titles[0]);
	moved.titles[0].title.local = "主管";
	await save(b, doc);
	const id = await card();
	await confirm(
		id,
		b,
		draft({ latin: "B" }, [
			draftIdentity({ latin: "Atlas" }, [{ latin: "VP" }], { identityId: moved.id }),
		]),
	);
	await undoMergePeople(ctx, a, actor, mergeId);
	const question = await openTitleQuestions(id).executeTakeFirstOrThrow();
	const copy = (await firstRole(b)).titles.find((t) => t.title.local === "主管");
	expect.assert(copy?.id);
	expect(JSON.parse(question.payload_json)).toMatchObject({ notOnCard: [{ id: copy.id }] });
	await answerReviewItem(
		ctx,
		question.id,
		{ action: "title_history", decision: "card_is_newer" },
		actor,
	);
	expect((await firstRole(b)).titles.find((t) => t.id === copy.id)?.isCurrent).toBe(false);
	expect((await firstRole(a)).titles[0]?.isCurrent).toBe(true);
});

it("reports structured person undo refusals over HTTP", async () => {
	const a = await add("A"),
		b = await add("B"),
		c = await add("C");
	const client = await signedInApp(runtime);
	async function refusal(id: string, mergeId: string, reason: string) {
		const response = await client.request(`/api/people/${id}/unmerge`, {
			method: "POST",
			body: JSON.stringify({ mergeId }),
		});
		expect(response.status).toBe(reason === "person_missing" ? 404 : 409);
		expect(await response.json()).toMatchObject({ error: { details: { reason } } });
	}
	const missingPersonId = "019b0000-0000-7000-8000-000000000004";
	const oldMergeId = "019b0000-0000-7000-8000-000000000005";
	await refusal(missingPersonId, oldMergeId, "person_missing");
	await refusal(a, oldMergeId, "not_merged");
	const first = await mergePeople(ctx, b, a, actor);
	await refusal(a, oldMergeId, "stale_merge");
	const second = await mergePeople(ctx, c, b, actor);
	await refusal(a, first.mergeId, "later_person_merge");
	await undoMergePeople(ctx, b, actor, second.mergeId);
	const log = ctx.db
		.updateTable("change_log")
		.where("entity_type", "=", "merge")
		.where("group_id", "=", first.mergeId);
	await log.set({ after_json: JSON.stringify({ ...first, keptId: c }) }).execute();
	await refusal(a, first.mergeId, "merge_mismatch");
	await log.set({ after_json: null }).execute();
	await refusal(a, first.mergeId, "missing_merge");
});

it("restores both links when a prior split put one card into a single replacement role", async () => {
	const id = await card();
	const c = (
		await confirm(
			id,
			null,
			draft({ latin: "C" }, [
				draftIdentity({ latin: "Atlas" }, [{ latin: "VP" }]),
				draftIdentity({ latin: "Atlas" }, [{ latin: "CEO" }]),
			]),
		)
	).personId;
	const a = await add("A", role("Atlas", "VP"), role("Atlas", "CEO"));
	const b = await add("B");
	const first = await mergePeople(ctx, b, a, actor);
	const second = await mergePeople(ctx, b, c, actor);
	expect(second.cardLinks).toHaveLength(2);
	await undoMergePeople(ctx, a, actor, first.mergeId);
	expect((await edit(b)).identities.flatMap((role) => role.cardIds)).toEqual([id]);
	expect((await undoMergePeople(ctx, c, actor, second.mergeId)).skippedCardLinks).toBeUndefined();
	expect((await edit(c)).identities.map((role) => role.cardIds)).toEqual([[id], [id]]);
});

it("does not mistake removal of a temporary extra link for revoking the original link", async () => {
	const id = await card();
	const a = (
		await confirm(
			id,
			null,
			draft({ latin: "A" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }])]),
		)
	).personId;
	const b = await add("B", role("Atlas"), role("Beacon"));
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	const extra = doc.identities[1];
	expect.assert(extra);
	extra.cardIds = [id];
	await save(b, doc);
	extra.cardIds = [];
	await save(b, doc);
	expect((await undoMergePeople(ctx, a, actor, mergeId)).skippedCardLinks).toBeUndefined();
	expect((await firstRole(a)).cardIds).toEqual([id]);
});
