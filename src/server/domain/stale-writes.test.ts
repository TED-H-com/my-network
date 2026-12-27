import { afterEach, beforeEach, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { mergeResultSchema } from "../../shared/api.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { applyFaceDecision, deletePersonPhoto, setAvatar } from "./faces.ts";
import { archivePerson, deleteCard, restorePerson } from "./lifecycle.ts";
import {
	mergeOrganizations,
	mergePeople,
	undoMergeOrganizations,
	undoMergePeople,
} from "./merge.ts";
import { deleteOrganization, getOrganization, saveOrganization } from "./organizations.ts";
import { getPerson, markContacted, savePerson } from "./people.ts";
import { bulkTag, createTag, deleteTag, mergeTags, updateTag } from "./tags.ts";

let runtime: TestRuntime;
let ctx: AppContext;
const at = Date.parse("2026-12-26T23:59:59.999Z");
const actor = "owner";
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

const add = (edit: PersonEdit) => savePerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
const get = (id: string) => getPerson(ctx.db, id);
const member = (latin: string, organization: { local?: string; latin?: string }) =>
	add(person({ latin }, { identities: [identity(organization, [])] }));
function orgId(p: PersonDetail) {
	const id = p.identities[0]?.organization?.id;
	if (!id) throw new Error("Expected an organization");
	return id;
}
async function rejectStale(p: PersonDetail) {
	const edit = { ...editFromDetail(p), note: "Notes only" };
	await expect(
		savePerson(ctx, p.id, { edit, baseUpdatedAt: p.updatedAt }, actor),
	).rejects.toMatchObject({ code: "conflict" });
	const current = await get(p.id);
	expect(Date.parse(current.updatedAt)).toBeGreaterThan(Date.parse(p.updatedAt));
	return current;
}

it("protects a transferred phone from a same-millisecond save and restores it on undo", async () => {
	const source = await add(person({ latin: "A" }, { contacts: [contact("mobile", "0912345678")] }));
	const kept = await add(person({ latin: "B" }));
	await mergePeople(ctx, kept.id, source.id, actor);
	const merged = await rejectStale(kept);
	expect(merged.contacts[0]?.value).toBe("0912345678");
	await undoMergePeople(ctx, source.id, actor);
	await rejectStale(merged);
	expect((await rejectStale(source)).contacts).toEqual(source.contacts);
});

it("advances each person version by a millisecond until the clock catches up", async () => {
	const p = await add(person({ latin: "Lin" }));
	let n = 0;
	const check = async () => expect(Date.parse((await get(p.id)).updatedAt)).toBe(at + ++n);
	await savePerson(ctx, p.id, { edit: editFromDetail(p), baseUpdatedAt: p.updatedAt }, actor);
	await check();
	await markContacted(ctx, p.id, null, actor);
	await check();
	await archivePerson(ctx, p.id, actor);
	await check();
	await restorePerson(ctx, p.id, actor);
	await check();
	for (const action of ["add", "remove"] as const) {
		await bulkTag(ctx, [p.id], { name: "East", category: "region" }, action, actor);
		await check();
	}
	const face = await insertFace(ctx, embedding({ 0: 1 }));
	await applyFaceDecision(ctx, face, { action: "assign", personId: p.id }, actor);
	await check();
	await setAvatar(ctx, p.id, face, actor);
	await check();
	await applyFaceDecision(ctx, face, { action: "unassign" }, actor);
	await check();
	ctx.now = () => new Date(at + 60000);
	expect(Date.parse((await markContacted(ctx, p.id, null, actor)).updatedAt)).toBe(at + 60000);
});

it.each(["rename", "recategorize", "merge", "delete"])(
	"rejects stale saves after tag %s",
	async (op) => {
		const a = await add(wangDaming());
		const b = await add(wangDaming());
		const other = await add(person({ latin: "Unrelated" }));
		const tag = a.tags.find((t) => t.name === "半導體");
		if (!tag) throw new Error("Expected industry tag");
		if (op === "delete") await deleteTag(ctx, tag.id, actor);
		else if (op === "merge") {
			const target = await createTag(ctx, { name: "Chips", category: "industry" }, actor);
			await mergeTags(ctx, target.id, tag.id, actor);
		} else
			await updateTag(
				ctx,
				tag.id,
				op === "rename"
					? { ...tag, base: tag, name: "Chips" }
					: { ...tag, base: tag, category: "expertise" },
				actor,
			);
		for (const p of [a, b]) {
			const current = await rejectStale(p);
			expect(current.tags.some((t) => t.name === tag.name && t.category === tag.category)).toBe(
				false,
			);
		}
		expect((await get(other.id)).updatedAt).toBe(other.updatedAt);
	},
);

it.each(["rename", "kind change"])(
	"rejects stale person and organization saves after an organization %s",
	async (op) => {
		const p = await member("Pat", { latin: "Grove" });
		const org = await getOrganization(ctx.db, orgId(p));
		const base = { ...org, baseUpdatedAt: org.updatedAt };
		const change =
			op === "rename" ? { name: { local: "", latin: "Forest" } } : { kind: "association" as const };
		const saved = await saveOrganization(ctx, org.id, { ...base, ...change }, actor);
		await rejectStale(p);
		expect(Date.parse(saved.updatedAt)).toBe(at + 1);
		await expect(saveOrganization(ctx, org.id, base, actor)).rejects.toMatchObject({
			code: "conflict",
		});
	},
);

it("refuses organization deletion until the member moves and rejects the old document afterwards", async () => {
	const p = await member("Pat", { latin: "Grove" });
	await expect(deleteOrganization(ctx, orgId(p), actor)).rejects.toMatchObject({
		code: "conflict",
	});
	await savePerson(
		ctx,
		p.id,
		{ edit: { ...editFromDetail(p), identities: [] }, baseUpdatedAt: p.updatedAt },
		actor,
	);
	await deleteOrganization(ctx, orgId(p), actor);
	await rejectStale(p);
});

it.each(["merge", "undo"])(
	"rejects stale saves for moved and existing members after organization %s",
	async (op) => {
		const a = await member("Pat", { local: "藍海" });
		const b = await member("Sam", { latin: "Pacific" });
		const kept = orgId(a),
			source = orgId(b);
		await mergeOrganizations(ctx, kept, source, actor);
		const mergedOrg = await getOrganization(ctx.db, kept);
		expect(Date.parse(mergedOrg.updatedAt)).toBe(at + 1);
		if (op === "merge") {
			expect(orgId(await rejectStale(b))).toBe(kept);
			await rejectStale(a);
		} else {
			const stale = await get(b.id);
			const later = await member("Lee", { latin: "Pacific" });
			await undoMergeOrganizations(ctx, source, actor);
			expect(orgId(await rejectStale(stale))).toBe(source);
			await rejectStale(later);
			for (const id of [kept, source]) {
				expect(Date.parse((await getOrganization(ctx.db, id)).updatedAt)).toBe(at + 2);
			}
		}
	},
);

it("invalidates the organization and its members when another person fills its name", async () => {
	const first = await member("Pat", { latin: "Pacific" });
	const org = await getOrganization(ctx.db, orgId(first));
	await member("Sam", { local: "藍海", latin: "Pacific" });
	await rejectStale(first);
	const filled = await getOrganization(ctx.db, org.id);
	expect(filled.name.local).toBe("藍海");
	expect(Date.parse(filled.updatedAt)).toBe(at + 1);
	await expect(
		saveOrganization(ctx, org.id, { ...org, baseUpdatedAt: org.updatedAt }, actor),
	).rejects.toMatchObject({ code: "conflict" });
});

it("protects a shared organization filled by card confirmation and a role link removed by card deletion", async () => {
	const first = await member("Pat", { latin: "Pacific" });
	const second = await member("Sam", { latin: "Pacific" });
	const card = await createCard(ctx, { front: await renderTestCard() });
	const role = draftIdentity({ local: "藍海", latin: "Pacific" }, [], {
		identityId: second.identities[0]?.id ?? null,
	});
	await confirmCard(
		ctx,
		card.id,
		{
			draft: draft(second.name, [role]),
			personId: second.id,
			baseUpdatedAt: second.updatedAt,
			relationship: relationship(),
			faceIds: [],
			isSelf: false,
		},
		actor,
	);
	await rejectStale(first);
	const confirmed = await rejectStale(second);
	expect(confirmed.identities[0]?.cardIds).toContain(card.id);
	await deleteCard(ctx, card.id, actor);
	expect((await rejectStale(confirmed)).identities[0]?.cardIds).toEqual([]);
});

it("rejects stale avatar choices when another person's photo is deleted", async () => {
	const a = await add(person({ latin: "Pat" })),
		b = await add(person({ latin: "Sam" }));
	const photoId = await insertPhoto(ctx, { personId: a.id });
	const face = await insertFace(ctx, embedding({ 0: 1 }), { personId: b.id, photoId });
	await setAvatar(ctx, b.id, face, actor);
	const selected = await get(b.id);
	await deletePersonPhoto(ctx, photoId, actor);
	expect((await rejectStale(selected)).avatarFaceId).toBeNull();
});

it.each(["people", "organizations"])(
	"rejects replaying an old %s undo after merging the pair again",
	async (kind) => {
		const a = await member("Pat", { latin: "Grove" });
		const b = await member("Sam", { latin: "Forest" });
		const keptId = kind === "people" ? a.id : orgId(a);
		const mergedId = kind === "people" ? b.id : orgId(b);
		const client = await signedInApp(runtime);
		const post = (path: string, body: unknown) =>
			client.request(`/api/${kind}/${path}`, { method: "POST", body: JSON.stringify(body) });
		const merge = async () => {
			const response = await post(`${keptId}/merge`, { mergedId });
			expect(response.status).toBe(200);
			const { mergeId } = mergeResultSchema.parse(await response.json());
			if (!mergeId) throw new Error("Expected a merge operation id");
			return mergeId;
		};
		const undo = (mergeId: string) => post(`${mergedId}/unmerge`, { mergeId });
		const first = await merge();
		expect((await undo(first)).status).toBe(200);
		if (kind === "people") {
			const restored = await get(mergedId);
			const edit = editFromDetail(restored);
			edit.contacts.push(contact("mobile", "0912345678"));
			await savePerson(ctx, mergedId, { edit, baseUpdatedAt: restored.updatedAt }, actor);
		}
		const second = await merge();
		expect((await undo(first)).status).toBe(409);
		expect(second).not.toBe(first);
		expect(await (await client.request(`/api/${kind}/${mergedId}`)).json()).toMatchObject({
			id: keptId,
			mergeId: second,
		});
		if (kind === "people") expect((await get(keptId)).contacts[0]?.value).toBe("0912345678");
		expect((await undo(second)).status).toBe(200);
	},
);
