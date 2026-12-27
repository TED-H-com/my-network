import { afterEach, beforeEach, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { fillRoleCards } from "../../../test/helpers/merge-cards.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { mergeLimits, previewMergeLimit } from "../../shared/merge-preview.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { applyFaceDecision, setAvatar } from "./faces.ts";
import { applyImport, previewImport } from "./import.ts";
import { archivePerson, deletePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { openReviewItem } from "./review.ts";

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
const add = async (latin: string, extra: Partial<PersonEdit> = {}) =>
	(await save(null, person({ latin }, extra))).id;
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

it("keeps the renewed tag", async () => {
	const tag = { name: "Tech", category: "industry" as const };
	const a = (
		await save(
			null,
			person({ latin: "A" }, { identities: [role("Atlas")], tags: [{ ...tag, source: "user" }] }),
		)
	).id;
	const b = await add("B");
	const { mergeId } = await mergePeople(ctx, b, a, actor);
	const doc = await edit(b);
	doc.tags = [];
	await save(b, doc);
	const identityId = doc.identities[0]?.id;
	expect.assert(identityId);
	await confirm(
		await card(),
		b,
		draft({ latin: "B" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "VP" }], { identityId })], {
			tags: [tag],
		}),
	);
	expect((await edit(b)).tags.map((t) => t.name)).toEqual(["Tech"]);
	await undoMergePeople(ctx, a, actor, mergeId);
	expect((await edit(b)).tags.map((t) => t.name)).toEqual(["Tech"]);
});

const merge = (a: string, b: string) => mergePeople(ctx, b, a, actor);
const undo = (a: string) => undoMergePeople(ctx, a, actor);
const get = (id: string) => getPerson(ctx.db, id);
const vec = embedding({ 1: 1 });
const logs = () => ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute();

it("keeps a manually renewed tag and later work while restoring the original details", async () => {
	const a = await add("A", {
		identities: [role("Moved")],
		contacts: [contact("mobile", "0912345678")],
		tags: [{ name: "vip", category: "custom", source: "ai" }],
	});
	const b = await add("B", { identities: [role("Base")] });
	await merge(a, b);
	const doc = await edit(b);
	doc.tags = [];
	const phone = doc.contacts[0];
	expect.assert(phone);
	phone.value = "0922222222";
	doc.identities.push(role("Later"));
	for (const r of doc.identities) r.isPrimary = r.organization.latin === "Moved";
	doc.note = "corrected";
	await save(b, doc);
	const update = await edit(b);
	update.tags = [
		{ name: "vip", category: "custom", source: "user" },
		{ name: "New", category: "custom", source: "user" },
	];
	await save(b, update);
	const face = await insertFace(ctx, vec);
	await applyFaceDecision(ctx, face, { action: "assign", personId: b }, actor);
	const result = await undo(a);
	const left = await get(a),
		right = await get(b);
	expect(result.keptLaterAdditions).toBe(true);
	expect(right.tags.map((t) => t.name).sort()).toEqual(["New", "vip"]);
	expect(right.tags.find((t) => t.name === "vip")?.source).toBe("user");
	expect(right.contacts[0]?.value).toBe("0922222222");
	expect(left.tags[0]?.source).toBe("ai");
	expect(right.identities).toHaveLength(2);
	expect(right.identities.filter((r) => r.isPrimary)).toHaveLength(1);
	expect(right.note).toBe("corrected");
	expect(right.faces[0]?.id).toBe(face);
	expect(left.contacts[0]?.value).toBe("0912345678");
});

it("leaves the newer self profile in place and both contacts editable after returning a face", async () => {
	const a = await add("A", { isSelf: true }),
		b = await add("B");
	const af = await insertFace(ctx, vec, { personId: a });
	const bf = await insertFace(ctx, vec, { personId: b });
	await setAvatar(ctx, b, bf, actor);
	await merge(a, b);
	const doc = await edit(b);
	doc.isSelf = false;
	doc.avatarFaceId = af;
	await save(b, doc);
	const d = await add("D", { isSelf: true });
	expect(await undo(a)).toMatchObject({ selfNotRestored: true });
	const self = await ctx.db
		.selectFrom("person")
		.select("id")
		.where("is_self", "=", 1)
		.where("status", "=", "active")
		.execute();
	expect(self).toEqual([{ id: d }]);
	expect((await edit(b)).avatarFaceId).toBeNull();
	await save(b, await edit(b));
	await save(a, await edit(a));
});

it("undoes two contributions to the same keeper note in insertion order", async () => {
	const a = await add("A", { note: "one" }),
		b = await add("B", { note: "base" }),
		d = await add("D", { note: "two" });
	await merge(a, b);
	await merge(d, b);
	await undo(a);
	expect((await edit(b)).note).toBe("base\n\ntwo");
	await undo(d);
	expect((await edit(b)).note).toBe("base");
});

it("erases the keeper from a source-indexed snapshot after undo", async () => {
	const a = await add("UniqueSource", { note: "privateA" }),
		b = await add("Keeper", { note: "privateB" });
	await merge(a, b);
	await undo(a);
	await deletePerson(ctx, b, { deleteCards: true }, actor);
	const residual = (await logs()).filter((l) => JSON.stringify(l).includes("privateB"));
	expect(residual).toHaveLength(0);
	expect(JSON.stringify(await logs())).toContain("privateA");
	await expect(undo(a)).rejects.toMatchObject({ details: { reason: "not_merged" } });
});

it("keeps a face rejection renewed after assignment", async () => {
	const a = await add("Source"),
		b = await add("Keeper");
	const f = await insertFace(ctx, vec);
	await applyFaceDecision(ctx, f, { action: "reject", personIds: [a] }, actor);
	await merge(a, b);
	await applyFaceDecision(ctx, f, { action: "assign", personId: b }, actor);
	await applyFaceDecision(ctx, f, { action: "unassign", rejectPersonId: b }, actor);
	const rows = () =>
		ctx.db.selectFrom("face_rejection").selectAll().where("face_id", "=", f).execute();
	const before = await rows();
	await undo(a);

	expect(before).toHaveLength(2);
	expect((await rows()).map((r) => r.person_id).sort()).toEqual([a, b].sort());
});

it("distinguishes a repeated rejection from an untouched copy at the same instant", async () => {
	const a = await add("Source"),
		b = await add("Keeper");
	const first = await insertFace(ctx, vec),
		second = await insertFace(ctx, vec);
	for (const id of [first, second])
		await applyFaceDecision(ctx, id, { action: "reject", personIds: [a] }, actor);
	await merge(a, b);
	await applyFaceDecision(ctx, first, { action: "reject", personIds: [b] }, actor);
	await undo(a);
	expect(
		await ctx.db
			.selectFrom("face_rejection")
			.select("face_id")
			.where("person_id", "=", b)
			.execute(),
	).toEqual([{ face_id: first }]);
});

it("keeps an edited note intact and reports it over HTTP", async () => {
	const a = await add("Source", { note: "one" }),
		b = await add("Keeper", { note: "base" });
	const { mergeId } = await merge(a, b);
	const note = "edited base\n\none";
	await save(b, { ...(await edit(b)), note });
	const client = await signedInApp(runtime);
	const res = await client.request(`/api/people/${a}/unmerge`, {
		method: "POST",
		body: JSON.stringify({ mergeId }),
	});
	expect(await res.json()).toMatchObject({ noteNeedsReview: true });
	expect((await edit(b)).note).toBe(note);
});

it("will not restore an archived duplicate self profile from older data", async () => {
	const a = await add("Source"),
		b = await add("Keeper", { isSelf: true });
	await archivePerson(ctx, a, actor);
	await ctx.db.updateTable("person").set({ is_self: 1 }).where("id", "=", a).execute();
	const client = await signedInApp(runtime);
	const response = await client.request(`/api/people/${a}/restore`, { method: "POST" });
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({
		error: { code: "conflict", details: { reason: "multiple_self_profiles" } },
	});
	expect((await get(b)).isSelf).toBe(true);
});

it("erases source data in later snapshots, closed and Google questions while preserving a sibling undo", async () => {
	const a = await add("UniqueSource", { note: "secret source note" }),
		b = await add("Keeper", { note: "base" }),
		c = await add("Sibling", { note: "other" });
	await merge(a, b);
	const baseline = { linkId: "original", names: { mine: [{ givenName: "Keeper" }] } };
	await ctx.db
		.insertInto("google_link")
		.values({
			person_id: b,
			resource_name: "people/k",
			etag: "tag",
			deleted_in_google: 1,
			keep_after_merge: 0,
			last_synced_at: ctx.now().toISOString(),
			last_error: "",
			baseline_json: JSON.stringify({
				...baseline,
				biographies: { mine: [{ value: (await edit(b)).note }] },
			}),
		})
		.execute();
	await save(b, { ...(await edit(b)), nickname: "new" });
	await merge(c, b);
	const at = ctx.now().toISOString();
	await openReviewItem(ctx.db, at, {
		kind: "google_merged",
		personId: b,
		subjectKey: reviewSubject.googleMerged(a),
		payload: {
			mergedId: a,
			mergedName: "UniqueSource",
			resourceName: "people/k",
			linkedResourceName: "people/a",
			etag: "tag",
			hash: "hash",
			deferred: false,
			google: { notes: "secret source note" },
		},
	});
	await undo(a);
	await deletePerson(ctx, a, { deleteCards: true }, actor);
	expect(JSON.stringify(await logs())).not.toMatch(/UniqueSource|secret source note/);
	const link = await ctx.db
		.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", b)
		.executeTakeFirstOrThrow();
	expect(link.deleted_in_google).toBe(1);
	expect(JSON.parse(link.baseline_json)).toEqual(baseline);
	expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([]);
	await undo(c);
	expect((await edit(b)).note).toBe("base");
});

it("cannot undo an erased merge over HTTP", async () => {
	const a = await add("Source"),
		b = await add("Keeper");
	const { mergeId } = await merge(a, b);
	await deletePerson(ctx, b, { deleteCards: true }, actor);
	const client = await signedInApp(runtime);
	const response = await client.request(`/api/people/${a}/unmerge`, {
		method: "POST",
		body: JSON.stringify({ mergeId }),
	});
	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ error: { details: { reason: "person_missing" } } });
});

const list = <T>(length: number, build: (index: number) => T) =>
	Array.from({ length }, (_, i) => build(i));
const details = (n: number) => list(n, (i) => contact("email", `person${i}@example.org`));
const cases: Array<[keyof typeof mergeLimits, (n: number) => Partial<PersonEdit>, number]> = [
	["note", (n) => ({ note: String(n % 10).repeat(n) }), 10000],
	["identities", (n) => ({ identities: list(n, (i) => role(`Role${n}-${i}`)) }), 51],
	[
		"titles",
		(n) => ({
			identities: [
				identity(
					{ latin: "Shared" },
					list(n, (i) => ({ latin: `Title${n}-${i}` })),
				),
			],
		}),
		26,
	],
	["cardIds", () => ({ identities: [role("Shared")] }), 1],
	["contacts", (n) => ({ contacts: details(n) }), 51],
	["roleContacts", (n) => ({ identities: [{ ...role("Shared"), contacts: details(n) }] }), 51],
	[
		"tags",
		(n) => ({
			tags: list(n, (i) => ({
				category: "custom" as const,
				source: "user" as const,
				name: `Tag${n}-${i}`,
			})),
		}),
		101,
	],
];
it.each(cases)(
	"previews and refuses the %s edit limit over HTTP without changing either contact",
	async (field, build, n) => {
		const a = await add("Source", build(n));
		const other = build(n - 1);
		if (field === "note") other.note = "B".repeat(10000);
		for (const row of [...(other.contacts ?? []), ...(other.identities?.[0]?.contacts ?? [])])
			row.value = `b${row.value}`;
		const b = await add("Keeper", other);
		if (field === "cardIds") await fillRoleCards(ctx.db, await card(), [a, b]);
		const left = await get(a),
			right = await get(b);
		expect(previewMergeLimit(right, left)).toBe(field);
		const client = await signedInApp(runtime);
		const before = await logs();
		const response = await client.request(`/api/people/${b}/merge`, {
			method: "POST",
			body: JSON.stringify({ mergedId: a }),
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: {
				code: "bad_request",
				details: { reason: "person_merge_limit", field, limit: mergeLimits[field] },
			},
		});
		expect(await get(a)).toEqual(left);
		expect(await get(b)).toEqual(right);
		expect(await logs()).toEqual(before);
	},
);

it("allows the exact note limit and counts repeated tags and details once", async () => {
	const same = {
		tags: list(105, (i) => ({
			category: "custom" as const,
			source: "user" as const,
			name: `Tag${i}`,
		})),
		contacts: details(60),
		identities: [
			identity(
				{ latin: "Shared" },
				list(30, (i) => ({ latin: `Title${i}` })),
			),
		],
	};
	const a = await add("Source", { ...same, note: "A".repeat(10000) });
	const b = await add("Keeper", { ...same, note: "B".repeat(9998) });
	expect(previewMergeLimit(await get(b), await get(a))).toBeNull();
	await merge(a, b);
	expect((await edit(b)).note.length).toBe(20000);
	await save(b, await edit(b));
});

it("erases a transferred role from a former keeper's role history and editor snapshots", async () => {
	const a = await add("Source", {
		identities: [
			{
				...role("Atlas"),
				note: "private role",
				contacts: [contact("email", "private@example.org")],
			},
		],
	});
	const b = await add("Keeper", { identities: [role("Beacon")] });
	const ai = (await edit(a)).identities[0]?.id;
	const bi = (await edit(b)).identities[0]?.id;
	expect.assert(ai && bi);
	await merge(a, b);
	await save(b, { ...(await edit(b)), nickname: "later" });
	const fold = await mergeIdentities(ctx, b, bi, ai, actor);
	await undoMergeIdentities(ctx, b, ai, actor, fold.updatedAt, fold.mergeId);
	await undo(a);
	await deletePerson(ctx, a, { deleteCards: true }, actor);
	expect(JSON.stringify(await logs())).not.toMatch(/private role|private@example.org/);
	expect((await edit(b)).nickname).toBe("later");
});

it("erases only the deleted candidate from another subject's review", async () => {
	const a = await add("Source"),
		b = await add("Keeper");
	const faceId = await insertFace(ctx, vec);
	await openReviewItem(ctx.db, ctx.now().toISOString(), {
		kind: "face_match",
		subjectKey: reviewSubject.faceMatch(faceId),
		payload: {
			faceId,
			candidates: [
				{ personId: a, similarity: 0.87 },
				{ personId: b, similarity: 0.86 },
			],
		},
	});
	await deletePerson(ctx, a, { deleteCards: true }, actor);
	const row = await ctx.db
		.selectFrom("review_item")
		.select("payload_json")
		.where("subject_key", "=", reviewSubject.faceMatch(faceId))
		.executeTakeFirstOrThrow();
	expect(JSON.parse(row.payload_json)).toEqual({
		faceId,
		candidates: [{ personId: b, similarity: 0.86 }],
	});
});

it("preserves unrelated merges and history even when a short note matches an id fragment", async () => {
	const a = await add("A", { note: "-", identities: [role("First")] }),
		b = await add("Keeper", { note: "base" }),
		c = await add("Sibling", { note: "another", identities: [role("Second")] });
	await merge(a, b);
	await merge(c, b);
	await undo(a);
	await deletePerson(ctx, a, { deleteCards: true }, actor);
	await undo(c);
	expect((await edit(b)).note).toBe("base");
	expect(
		(await logs()).find((row) => row.entity_id === b && row.action === "create")?.after_json,
	).toContain("Keeper");
});

it("imports a new contact without copying the self mark and retains it on an import into the owner", async () => {
	const owner = await add("Owner", { isSelf: true });
	const bytes = Buffer.from("Name,Tags\nFirst,Team\nOwner,VIP");
	const { fileSha256 } = await previewImport(ctx, bytes);
	const result = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: [
				{ position: 1, action: "new" },
				{ position: 2, action: "merge", personId: owner },
			],
		},
		actor,
	);
	expect(result.created).toHaveLength(1);
	expect((await edit(owner)).tags.map((tag) => tag.name)).toContain("VIP");
	expect(await ctx.db.selectFrom("person").select("id").where("is_self", "=", 1).execute()).toEqual(
		[{ id: owner }],
	);
});

it("starts a new note sequence after a correction and keeps it on out-of-order undo", async () => {
	const a = await add("First", { note: "one" }),
		b = await add("Keeper"),
		c = await add("Second", { note: "two" }),
		d = await add("Third", { note: "three" });
	await merge(a, b);
	await save(b, { ...(await edit(b)), note: "revised one" });
	await merge(c, b);
	await merge(d, b);
	expect(await undo(a)).toMatchObject({ noteNeedsReview: true });
	expect((await edit(b)).note).toBe("revised one\n\ntwo\n\nthree");
	await undo(d);
	await undo(c);
	expect((await edit(b)).note).toBe("revised one");
});

it("can erase a second contribution after its combined snapshot was redacted", async () => {
	const first = await add("First", { note: "private first" });
	const second = await add("Second", { note: "private second" });
	const keeper = await add("Keeper", { note: "base" });
	await merge(first, keeper);
	await merge(second, keeper);
	await undo(first);
	await save(keeper, { ...(await edit(keeper)), nickname: "later" });
	await undo(second);
	await save(second, { ...(await edit(second)), note: "new note" });
	await deletePerson(ctx, first, { deleteCards: true }, actor);
	expect(JSON.stringify(await logs())).not.toContain("private first");
	await deletePerson(ctx, second, { deleteCards: true }, actor);
	expect(JSON.stringify(await logs())).not.toContain("private second");
	expect((await edit(keeper)).note).toBe("base");
});
