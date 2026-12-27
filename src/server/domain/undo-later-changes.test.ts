import { afterEach, beforeEach, expect, it } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { IdentityEdit, PersonEdit } from "../../shared/edit.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard, detachCard } from "./confirm.ts";
import { setAvatar } from "./faces.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";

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
