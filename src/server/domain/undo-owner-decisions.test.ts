import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { legacyMergeRecord } from "../../../test/helpers/legacy-merge.ts";
import { fillRoleCards } from "../../../test/helpers/merge-cards.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { mergeLimits, previewMergeLimit } from "../../shared/merge-preview.ts";
import { personDetailSchema } from "../../shared/model.ts";
import { reviewSubject } from "../../shared/review.ts";
import { createApiToken } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard, detachCard, resolveTitleHistory } from "./confirm.ts";
import { applyFaceDecision, setAvatar, suggestForFace } from "./faces.ts";
import { applyImport, previewImport } from "./import.ts";
import { insertImportPeople } from "./import-people.ts";
import { archiveCard, archivePerson, deletePerson, restorePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { preparePersonEdit } from "./person-edit.ts";
import { getReviewRow, openReviewItem } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";
import { defaultRegion } from "./settings.ts";
import { mergeTags, tagPeople } from "./tags.ts";

let runtime: TestRuntime;
let ctx: AppContext;
let clock: number;
const actor = "owner";
beforeEach(async () => {
	clock = Date.parse("2026-12-26T12:00:00Z");
	runtime = await createTestRuntime({}, { now: () => new Date(clock) });
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});

const role = (latin: string, title = "Lead") =>
	identity({ latin }, [{ latin: title }], { department: { latin: "Sales", local: "業務部" } });
const save = (id: string | null, edit: PersonEdit) =>
	savePerson(ctx, id, { edit, baseUpdatedAt: null }, actor);
const add = async (
	name: string | { local?: string; latin?: string },
	extra: Partial<PersonEdit> = {},
) => (await save(null, person(typeof name === "string" ? { latin: name } : name, extra))).id;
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
const undo = (a: string, mergeId?: string) => undoMergePeople(ctx, a, actor, mergeId);
const erase = (id: string) => deletePerson(ctx, id, { deleteCards: true }, actor);
const get = (id: string) => getPerson(ctx.db, id);
const vec = embedding({ 1: 1 });
const logs = () => ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute();
const historyText = async () =>
	(await logs()).flatMap((row) => [row.before_json, row.after_json]).join("\n");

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
	expect(JSON.parse(link.baseline_json)).toEqual({
		linkId: baseline.linkId,
		reset: true,
		contributors: [],
	});
	expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([]);
	await undo(c);
	expect((await edit(b)).note).toBe("base");
});

it("explains over HTTP when erasure removed the earlier value of a later merge field", async () => {
	const keeper = await add("Keeper");
	const first = await add("First", { lastContactedDate: "2024-01-01" });
	const second = await add("Second", { lastContactedDate: "2025-01-01", nickname: "later" });
	await merge(first, keeper);
	const { mergeId } = await merge(second, keeper);
	await undo(first);
	await erase(first);
	expect(JSON.stringify(await logs())).not.toContain("2024-01-01");
	const client = await signedInApp(runtime);
	const response = await client.request(`/api/people/${second}/unmerge`, {
		method: "POST",
		body: JSON.stringify({ mergeId }),
	});
	expect(await response.json()).toMatchObject({ fieldsErased: true });
	expect(await edit(keeper)).toMatchObject({ lastContactedDate: "2025-01-01", nickname: "" });
});

const list = <T>(length: number, build: (index: number) => T) =>
	Array.from({ length }, (_, i) => build(i));
const details = (n: number) => list(n, (i) => contact("email", `person${i}@example.org`));
const cases: Array<[keyof typeof mergeLimits, (n: number) => Partial<PersonEdit>, number]> = [
	["note", (n) => ({ note: String(n % 10).repeat(n) }), 10000],
	["identities", (n) => ({ identities: list(n, (i) => role(`Role${i}`, `Title${n}`)) }), 51],
	[
		"titles",
		(n) => {
			// The planner compares sets. Repeated titles still occupy rows on the keeper.
			const shared = identity(
				{ latin: "Shared" },
				list(mergeLimits.titles, (i) => ({ latin: `Title ${i % (mergeLimits.titles - 1)}` })),
			);
			const last = shared.titles.at(-1);
			expect.assert(last);
			last.isCurrent = n === 0;
			return { identities: [shared] };
		},
		1,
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

it("erasing one duplicate leaves a later, unrelated merge of another duplicate undoable", async () => {
	// Two duplicates of the same invented person share their Latin name, which the keeper lacks.
	const keeper = await add({ local: "王小明" });
	const first = await add({ latin: "Xiaoming Wang" }, { note: "first private" });
	const second = await add({ latin: "Xiaoming Wang" }, { note: "second own" });
	await merge(first, keeper);
	await undo(first);
	// The second merge happens after the first was undone: it holds none of the first's data.
	const { mergeId } = await merge(second, keeper);
	await erase(first);
	const record = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("group_id", "=", mergeId)
		.where("entity_type", "=", "merge")
		.executeTakeFirstOrThrow();
	expect(record.after_json).not.toBeNull();
	await undo(second, mergeId);
	expect((await getPerson(ctx.db, keeper)).name.latin).toBe("");
	expect((await getPerson(ctx.db, second)).status).toBe("active");
});

it("erasing a merged source keeps the keeper's own history from before the merge", async () => {
	const keeper = await add(
		{ latin: "Keeper Example" },
		{
			identities: [
				identity({ latin: "Acme" }, [{ latin: "Lead" }]),
				identity({ latin: "Beta" }, [{ latin: "Advisor" }], {
					department: { local: "", latin: "Sales" },
				}),
			],
		},
	);
	const source = await add(
		{ latin: "Source Example" },
		{
			note: "source private",
			identities: [
				identity({ latin: "Acme" }, [{ latin: "Lead" }], {
					department: { local: "", latin: "Sales" },
				}),
			],
		},
	);
	const created = async () =>
		(await logs()).find((row) => row.entity_id === keeper && row.action === "create");
	expect((await created())?.after_json).toContain("Beta");
	await merge(source, keeper);
	await undo(source);
	await erase(source);
	// The keeper's creation predates the source's merge and holds only the keeper's data.
	expect((await created())?.after_json ?? null).not.toBeNull();
	expect((await created())?.after_json).toContain("Keeper Example");
});

it("reports legacy tag and face associations created at the same time as the merge", async () => {
	const source = await add(
		{ latin: "Legacy Source" },
		{ tags: [{ name: "Partner", category: "custom", source: "user" }] },
	);
	const keeper = await add({ latin: "Legacy Keeper" });
	const face = await insertFace(ctx, embedding({ 1: 1 }));
	await applyFaceDecision(ctx, face, { action: "reject", personIds: [source] }, actor);
	await merge(source, keeper);
	await legacyMergeRecord(ctx.db, source);
	// 0008_owner_decisions adds the provenance columns without a backfill: every
	// association copied by a merge made on 0007 or earlier is unmarked after the upgrade.
	await ctx.db.updateTable("person_tag").set({ copied_by_merge: null }).execute();
	await ctx.db.updateTable("face_rejection").set({ copied_by_merge: null }).execute();
	// Nothing touched the keeper's tags or rejections after the merge.
	const result = await undo(source);
	const tags = (await getPerson(ctx.db, keeper)).tags.map((tag) => tag.name);
	const rejections = await ctx.db
		.selectFrom("face_rejection")
		.select("face_id")
		.where("person_id", "=", keeper)
		.execute();
	expect(tags).toEqual(["Partner"]);
	expect(rejections).toEqual([{ face_id: face }]);
	expect(result).toMatchObject({ keptTags: ["Partner"], keptRejections: [face] });
});

it("erasing a second contributor removes its note even when it contains the first erased contributor's note", async () => {
	const first = await add({ latin: "First Example" }, { note: "Taipei" });
	const second = await add({ latin: "Second Example" }, { note: "Lunch in Taipei" });
	const keeper = await add({ latin: "Keeper Example" }, { note: "base" });
	await merge(first, keeper);
	await merge(second, keeper);
	await undo(first);
	await erase(first);
	expect(await historyText()).not.toContain("base\\n\\nTaipei");
	expect(await historyText()).toContain("Lunch in Taipei");
	// A later edit while the second is still merged: its snapshot holds the second's note.
	await save(keeper, { ...(await edit(keeper)), nickname: "later" });
	await undo(second);
	expect((await edit(keeper)).note).toBe("base");
	await erase(second);
	expect(JSON.stringify(await logs())).not.toContain("Lunch in Taipei");
});

const sales = { department: { local: "", latin: "Sales" } };

it("erasing a merged source keeps the keeper's own open question", async () => {
	const keeper = await add(
		{ latin: "Keeper Example" },
		{ identities: [identity({ latin: "Acme" }, [{ latin: "Lead" }])] },
	);
	const source = await add(
		{ latin: "Source Example" },
		{ identities: [identity({ latin: "Acme" }, [{ latin: "Lead" }], sales)] },
	);
	// The keeper's own question, about the keeper only.
	await openReviewItem(ctx.db, ctx.now().toISOString(), {
		kind: "tag_suggestion",
		personId: keeper,
		subjectKey: reviewSubject.tagSuggestion(keeper),
		payload: { tags: [{ name: "Sales", category: "function" }] },
	});
	await merge(source, keeper);
	await undo(source);
	await erase(source);
	const open = await ctx.db
		.selectFrom("review_item")
		.select("kind")
		.where("person_id", "=", keeper)
		.where("status", "=", "open")
		.execute();
	expect(open).toEqual([{ kind: "tag_suggestion" }]);
});

it("erasing a merged source leaves the keeper's own role merge undoable", async () => {
	const keeper = await add(
		{ latin: "Keeper Example" },
		{
			identities: [
				identity({ latin: "Acme" }, [{ latin: "Lead" }]),
				identity({ latin: "Beta" }, [{ latin: "Advisor" }], sales),
				identity({ latin: "Beta" }, [{ latin: "Mentor" }], {
					department: { local: "", latin: "Support" },
				}),
			],
		},
	);
	const [, kept, folded] = (await edit(keeper)).identities.map((role) => role.id);
	expect.assert(kept && folded);
	// The keeper's own decision, unrelated to the source.
	const fold = await mergeIdentities(ctx, keeper, kept, folded, actor);
	const source = await add(
		{ latin: "Source Example" },
		{ identities: [identity({ latin: "Acme" }, [{ latin: "Lead" }], sales)] },
	);
	await merge(source, keeper);
	await undo(source);
	await erase(source);
	await undoMergeIdentities(ctx, keeper, folded, actor, undefined, fold.mergeId);
	expect((await edit(keeper)).identities).toHaveLength(3);
});

it("erases a second duplicate's phone and note after an earlier deletion and a name correction", async () => {
	const keeper = await add({ local: "王小明" });
	const first = await add({ latin: "Xiaoming Wang" }, { note: "first private" });
	const second = await add(
		{ latin: "Xiaoming Wang" },
		{ note: "second private", contacts: [contact("mobile", "0911-222-333")] },
	);
	await merge(first, keeper);
	await undo(first);
	await merge(second, keeper);
	// The owner corrects the name order, then edits again while the second is merged.
	const doc = await edit(keeper);
	doc.name.latin = "Wang Xiaoming";
	await save(keeper, doc);
	await save(keeper, { ...(await edit(keeper)), nickname: "later" });
	await undo(second);
	await erase(first);
	await erase(second);
	const text = JSON.stringify(await logs());
	expect(text).not.toContain("second private");
	expect(text).not.toContain("0911-222-333");
});

it("erasing a merged source keeps a minimal record of the merge in the keeper's history", async () => {
	const source = await add({ latin: "Source Example" }, { note: "source private" });
	const keeper = await add({ latin: "Keeper Example" });
	const { mergeId } = await merge(source, keeper);
	await undo(source);
	await erase(source);
	const rows = (await logs()).filter((row) => row.group_id === mergeId);
	expect(JSON.stringify(rows)).not.toMatch(/source private|Source Example/);
	// The keeper retains the action and time without the erased source ID.
	expect(rows).toMatchObject([
		{
			entity_id: keeper,
			action: "merge",
			before_json: null,
			after_json: JSON.stringify({ mergedId: null }),
		},
	]);
});

it("a later tag merge does not turn the merge's copied tag into a permanent tag on the keeper", async () => {
	const tag = (name: string) => ({ name, category: "custom" as const, source: "user" as const });
	const source = await add({ latin: "Source Example" }, { tags: [tag("client")] });
	const keeper = await add({ latin: "Keeper Example" });
	await add({ latin: "Other Example" }, { tags: [tag("customer")] });
	await merge(source, keeper);
	const tags = await ctx.db.selectFrom("tag").select(["id", "name"]).execute();
	const id = (name: string) => tags.find((row) => row.name === name)?.id ?? "";
	// The owner tidies the vocabulary: "client" and "customer" mean the same.
	await mergeTags(ctx, id("customer"), id("client"), actor);
	await undo(source);
	expect((await getPerson(ctx.db, keeper)).tags).toEqual([]);
	expect((await getPerson(ctx.db, source)).tags.map((row) => row.name)).toEqual(["customer"]);
});

it("the merge preview pairs roles the way the server does", async () => {
	const titles = Array.from({ length: 50 }, (_, i) => ({ latin: `Title ${i}` }));
	const keeper = await add(
		{ latin: "Keeper Example" },
		{
			identities: [
				identity({ latin: "Acme" }, [{ latin: "Lead" }], sales),
				identity({ latin: "Acme" }, titles, {
					isPrimary: true,
					department: { local: "", latin: "Board" },
				}),
			],
		},
	);
	const source = await add(
		{ latin: "Source Example" },
		{ identities: [identity({ latin: "Acme" }, [{ latin: "Engineer" }])] },
	);
	const preview = previewMergeLimit(
		await getPerson(ctx.db, keeper),
		await getPerson(ctx.db, source),
	);
	// Neither Acme role contains the incoming title, so all three stay separate.
	await merge(source, keeper);
	expect((await get(keeper)).identities).toHaveLength(3);
	expect(preview).toBeNull();
});

it("lets the owner edit either legacy profile, unmark one and restore it from the archive", async () => {
	const a = await add("First", { isSelf: true });
	const b = await add("Second");
	await ctx.db.updateTable("person").set({ is_self: 1 }).where("id", "=", b).execute();
	for (const id of [a, b]) await save(id, { ...(await edit(id)), nickname: "checked" });
	await expect(add("Third", { isSelf: true })).rejects.toMatchObject({ code: "conflict" });
	await archivePerson(ctx, b, actor);
	await save(b, { ...(await edit(b)), isSelf: false });
	await restorePerson(ctx, b, actor);
	expect((await get(a)).isSelf).toBe(true);
	expect(await get(b)).toMatchObject({ isSelf: false, status: "active", nickname: "checked" });
});

it("removes only matching legacy copies from before the merge", async () => {
	const tags = ["Partner", "Changed"].map((name) => ({
		name,
		source: "user" as const,
		category: "custom" as const,
	}));
	const source = await add("Source", { tags });
	const keeper = await add("Keeper");
	const face = await insertFace(ctx, vec);
	await applyFaceDecision(ctx, face, { action: "reject", personIds: [source] }, actor);
	await merge(source, keeper);
	await legacyMergeRecord(ctx.db, source);
	const old = { copied_by_merge: null, created_at: "2026-12-01T00:00:00.000Z" };
	await ctx.db.updateTable("person_tag").set(old).execute();
	await ctx.db.updateTable("face_rejection").set(old).execute();
	await ctx.db
		.updateTable("person_tag")
		.set({ source: "ai" })
		.where("person_id", "=", keeper)
		.where("tag_id", "in", ctx.db.selectFrom("tag").select("id").where("name", "=", "Changed"))
		.execute();
	expect(await undo(source)).toEqual({ keptId: keeper, keptTags: ["Changed"] });
	expect((await get(keeper)).tags.map((t) => t.name)).toEqual(["Changed"]);
	expect(await ctx.db.selectFrom("face_rejection").select("person_id").execute()).toEqual([
		{ person_id: source },
	]);
});

it("keeps an owner edit identical to the old combined note after a new sequence starts", async () => {
	const a = await add("Keeper", { note: "a" });
	const b = await add("First", { note: "b" });
	const c = await add("Second", { note: "c" });
	await merge(b, a);
	await save(a, { ...(await edit(a)), note: "x" });
	await merge(c, a);
	await save(a, { ...(await edit(a)), note: "a\n\nb" });
	const result = await undo(b);
	expect((await edit(a)).note).toBe("a\n\nb");
	expect(result.noteNeedsReview).toBe(true);
});

it("undoes notes in merge order when the sources were created in reverse order", async () => {
	const a = await add("Keeper", { note: "a" });
	const b = await add("Second", { note: "b" });
	const c = await add("First", { note: "c" });
	await merge(c, a);
	await merge(b, a);
	expect((await edit(a)).note).toBe("a\n\nc\n\nb");
	const result = await undo(c);
	expect((await edit(a)).note).toBe("a\n\nb");
	expect(result.noteNeedsReview).toBeUndefined();
	await undo(b);
	expect((await edit(a)).note).toBe("a");
});

it("erases a contribution moved to the beginning of edited notes", async () => {
	const a = await add("Keeper", { note: "a" });
	const c = await add("Source", { note: "c-unique-text" });
	await merge(c, a);
	for (const note of ["c-unique-text", "c-unique-text, met in Taipei"])
		await save(a, { ...(await edit(a)), note });
	expect((await undo(c)).noteNeedsReview).toBe(true);
	await erase(c);
	expect(await historyText()).not.toContain("c-unique-text");
});

it("erases contact and title originals and ids from an indirect merge", async () => {
	const a = await add("Keeper");
	const b = await add("Source", {
		contacts: [contact("mobile", "0911-222-333"), contact("email", "private@example.org")],
		identities: [role("First", "Private job")],
	});
	const dest = await add("Destination");
	const { originals } = await merge(b, a);
	expect.assert(originals);
	const { mergeId } = await merge(a, dest);
	await save(dest, { ...(await edit(dest)), nickname: "later" });
	await undo(a);
	await undo(b);
	await erase(b);
	const history = await historyText();
	for (const text of [
		"0911-222-333",
		"private@example.org",
		"Private job",
		...originals.contacts.map((c) => c.id),
		...originals.titles.map((t) => t.id),
	])
		expect(history).not.toContain(text);
	expect(
		(await logs()).find((row) => row.group_id === mergeId && row.entity_type === "merge")
			?.after_json,
	).toContain(dest);
});

it("redacts only the filled role and script during the merge, preserving edits on both sides of undo", async () => {
	const a = await add(
		{ local: "王小明" },
		{ identities: [identity({ latin: "Acme" }, []), identity({ latin: "Beta" }, [], sales)] },
	);
	const b = await add("Xiaoming Wang", { identities: [identity({ latin: "Acme" }, [], sales)] });
	await merge(b, a);
	await save(a, { ...(await edit(a)), nickname: "Sales" });
	await undo(b);
	await save(a, { ...(await edit(a)), name: { local: "王小明", latin: "Xiaoming Wang" } });
	await erase(b);
	const updates = (await logs()).filter((row) => row.entity_id === a && row.action === "update");
	const [during, after] = updates;
	expect.assert(during?.before_json && during.after_json && after?.after_json);
	for (const raw of [during.before_json, during.after_json]) {
		const snapshot = JSON.parse(raw);
		expect(snapshot.name).toEqual({ local: "王小明" });
		expect(snapshot.identities[0].department).toEqual({ local: "" });
		expect(snapshot.identities[1].department.latin).toBe("Sales");
	}
	expect(JSON.parse(during.after_json).nickname).toBe("Sales");
	expect(JSON.parse(after.after_json).name.latin).toBe("Xiaoming Wang");
});

const tagLinks = (personId: string) =>
	ctx.db.selectFrom("person_tag").selectAll().where("person_id", "=", personId).execute();

async function importCsv(csv: string) {
	const bytes = Buffer.from(csv);
	const { contacts, fileSha256 } = await previewImport(ctx, bytes);
	const report = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: contacts.map((row) => ({ position: row.position, action: "new" })) },
		actor,
	);
	expect(report.failed).toEqual([]);
	return report.created.map((row) => {
		expect.assert(row.personId);
		return row.personId;
	});
}

it.each(["one CSV", "separate CSVs", "same-millisecond saves", "bulk tagging"])(
	"keeps the keeper's folded tag without an origin notice after %s",
	async (writer) => {
		const tag = (name: string) => ({ name, category: "custom" as const, source: "user" as const });
		let keeper: string | undefined, source: string | undefined;
		if (writer === "one CSV") {
			[keeper, source] = await importCsv("Name,Tags\nKeeper Lin,customer\nSource Lin,client");
		} else if (writer === "separate CSVs") {
			[keeper] = await importCsv("Name,Tags\nKeeper Lin,customer");
			clock++;
			[source] = await importCsv("Name,Tags\nSource Lin,client");
		} else if (writer === "bulk tagging") {
			keeper = await add("Keeper Lin");
			source = await add("Source Lin");
			const at = ctx.now().toISOString();
			await tagPeople(ctx.db, at, [keeper], tag("customer"), "add", { actor });
			await tagPeople(ctx.db, at, [source], tag("client"), "add", { actor });
		} else {
			keeper = await add("Keeper Lin", { tags: [tag("customer")] });
			source = await add("Source Lin", { tags: [tag("client")] });
		}
		expect.assert(keeper && source);
		const [own] = await tagLinks(keeper);
		const [copied] = await tagLinks(source);
		expect.assert(own && copied);
		expect(own.source).toBe(copied.source);
		expect(own.created_at === copied.created_at).toBe(writer !== "separate CSVs");
		clock += 86_400_000;
		const { mergeId } = await merge(source, keeper);
		expect(await tagLinks(keeper)).toContainEqual({
			...copied,
			person_id: keeper,
			copied_by_merge: mergeId,
		});
		clock += 86_400_000;
		await mergeTags(ctx, copied.tag_id, own.tag_id, actor);
		const folded = [{ ...own, tag_id: copied.tag_id }];
		expect(await tagLinks(keeper)).toEqual(folded);
		clock += 86_400_000;
		const result = await undo(source);
		expect(await tagLinks(keeper)).toEqual(folded);
		expect(result.keptTags).toBeUndefined();
	},
);

it("removes a common tag when undoing the only merge that copied it", async () => {
	const [keeper, first, second] = await importCsv(
		"Name,Tags\nKeeper Lin,\nFirst Lin,client\nSecond Lin,client",
	);
	expect.assert(keeper && first && second);
	await merge(first, keeper);
	expect((await merge(second, keeper)).tagIds).toEqual([]);
	await undo(first);
	expect(await tagLinks(keeper)).toEqual([]);
	expect(
		await ctx.db
			.selectFrom("person")
			.select(["status", "merged_into"])
			.where("id", "=", second)
			.executeTakeFirstOrThrow(),
	).toEqual({ status: "merged", merged_into: keeper });
});

it("keeps a re-added tag and a renewed face rejection without origin notices", async () => {
	const tag = { name: "vip", category: "custom", source: "user" } as const;
	const source = await add("Source Lin", { tags: [tag] });
	const keeper = await add("Keeper Lin");
	const face = await insertFace(ctx, vec);
	await applyFaceDecision(ctx, face, { action: "reject", personIds: [source] }, actor);
	clock++;
	await merge(source, keeper);
	clock++;
	await save(keeper, { ...(await edit(keeper)), tags: [] });
	await save(keeper, { ...(await edit(keeper)), tags: [tag] });
	await applyFaceDecision(ctx, face, { action: "reject", personIds: [keeper] }, actor);
	clock++;
	expect(await undo(source)).toEqual({ keptId: keeper });
	expect((await get(keeper)).tags).toMatchObject([{ name: "vip", source: "user" }]);
	expect(
		await ctx.db
			.selectFrom("face_rejection")
			.select(["face_id", "copied_by_merge"])
			.where("person_id", "=", keeper)
			.execute(),
	).toEqual([{ face_id: face, copied_by_merge: null }]);
});

async function addClientTags(customer: string, client: string) {
	const kept = await tagPeople(
		ctx.db,
		"2026-12-01T00:00:00.000Z",
		[customer],
		{ name: "customer", category: "custom" },
		"add",
		{ actor },
	);
	const folded = await tagPeople(
		ctx.db,
		"2026-12-02T00:00:00.000Z",
		[client],
		{ name: "client", category: "custom" },
		"add",
		{ actor, source: "ai" },
	);
	return { kept: kept.tag.id, folded: folded.tag.id };
}

const customerLink = (personId: string, tagId: string, mergeId: string | null) => ({
	person_id: personId,
	tag_id: tagId,
	source: "user",
	created_at: "2026-12-01T00:00:00.000Z",
	copied_by_merge: mergeId,
});

it("preserves the kept link when both tags are the person's own", async () => {
	const keeper = await add("Keeper");
	const { kept, folded } = await addClientTags(keeper, keeper);
	await mergeTags(ctx, kept, folded, actor);
	expect(await tagLinks(keeper)).toEqual([customerLink(keeper, kept, null)]);
});

it.each([
	{ foldedCopy: "earlier", undoFirst: "later" },
	{ foldedCopy: "later", undoFirst: "later" },
	{ foldedCopy: "earlier", undoFirst: "earlier" },
	{ foldedCopy: "later", undoFirst: "earlier" },
])(
	"folds the $foldedCopy copy and undoes the $undoFirst merge first",
	async ({ foldedCopy, undoFirst }) => {
		const keeper = await add("Keeper");
		const earlier = await add("Earlier");
		const later = await add("Later");
		const { kept, folded } =
			foldedCopy === "earlier"
				? await addClientTags(later, earlier)
				: await addClientTags(earlier, later);
		const { mergeId } = await merge(earlier, keeper);
		await merge(later, keeper);
		await mergeTags(ctx, kept, folded, actor);
		const combined = customerLink(keeper, kept, mergeId);
		expect(await tagLinks(keeper)).toEqual([combined]);

		const laterFirst = undoFirst === "later";
		await undo(laterFirst ? later : earlier);
		expect(await tagLinks(keeper)).toEqual(laterFirst ? [combined] : []);
		await undo(laterFirst ? earlier : later);
		expect(await tagLinks(keeper)).toEqual([]);
	},
);

it.each(["own", "copied"])(
	"keeps the keeper's tag after folding its %s tag into the other",
	async (folded) => {
		const tag = (name: string) => ({ name, category: "custom" as const, source: "user" as const });
		const source = await add("Source", { tags: [{ ...tag("client"), source: "ai" }] });
		const keeper = await add("Keeper", { tags: [tag("customer")] });
		const copied = (await get(source)).tags[0];
		const own = (await get(keeper)).tags[0];
		const [from, to] = folded === "own" ? [own, copied] : [copied, own];
		expect.assert(from && to);
		await merge(source, keeper);
		await mergeTags(ctx, to.id, from.id, actor);
		await undo(source);
		expect((await get(source)).tags).toMatchObject([{ id: to.id, source: "ai" }]);
		expect((await get(keeper)).tags).toMatchObject([{ id: to.id, source: "user" }]);
	},
);

it("removes a transferred translation from a folded title without deleting the keeper's title", async () => {
	const keeper = await add("Keeper", {
		identities: [
			identity({ latin: "Original" }, [{ latin: "Director" }]),
			identity({ latin: "Acme" }, []),
		],
	});
	const source = await add("Source", {
		identities: [identity({ latin: "Acme" }, [{ latin: "Director", local: "私人職稱" }])],
	});
	const [first, second] = (await edit(keeper)).identities;
	expect.assert(first?.id && second?.id);
	await merge(source, keeper);
	const { mergeId } = await mergeIdentities(ctx, keeper, first.id, second.id, actor);
	expect((await edit(keeper)).identities[0]?.titles[0]?.title.local).toBe("私人職稱");
	await undoMergeIdentities(ctx, keeper, second.id, actor, undefined, mergeId);
	await undo(source);
	await erase(source);
	expect(await historyText()).not.toContain("私人職稱");
	const fold = (await logs()).find(
		(row) => row.group_id === mergeId && row.entity_type === "person",
	);
	expect(fold?.after_json).toContain("Director");
});

it("resets even independent fields on a legacy link without contributors", async () => {
	const keeper = await add("Keeper");
	const source = await add("Source", {
		contacts: [contact("email", "private@example.org")],
		identities: [role("Org", "Analyst")],
	});
	await merge(source, keeper);
	const own = {
		linkId: "link",
		nicknames: { mine: [{ value: "Analyst" }] },
		biographies: { mine: [{ value: "Keeper note" }] },
	};
	await ctx.db
		.insertInto("google_link")
		.values({
			person_id: keeper,
			resource_name: "people/k",
			etag: "tag",
			deleted_in_google: 0,
			keep_after_merge: 0,
			last_synced_at: ctx.now().toISOString(),
			last_error: "",
			baseline_json: JSON.stringify({
				...own,
				organizations: { mine: [{ title: "Lead / Analyst" }] },
				emailAddresses: { mine: [{ value: "private@example.org" }] },
			}),
		})
		.execute();
	await undo(source);
	await erase(source);
	const link = await ctx.db
		.selectFrom("google_link")
		.select("baseline_json")
		.where("person_id", "=", keeper)
		.executeTakeFirstOrThrow();
	expect(JSON.parse(link.baseline_json)).toEqual({
		linkId: own.linkId,
		reset: true,
		contributors: [],
	});
});

it("keeps the owner's nickname edits between two merges of the same source", async () => {
	const keeper = await add("Keeper");
	const source = await add("Source", { nickname: "Sunny" });
	await merge(source, keeper);
	await undo(source);
	for (const nickname of ["Sunny", ""]) await save(keeper, { ...(await edit(keeper)), nickname });
	await merge(source, keeper);
	await undo(source);
	await erase(source);
	const edits = (await logs()).filter((row) => row.entity_id === keeper && row.action === "update");
	expect(
		edits.map((row) => [
			JSON.parse(row.before_json ?? "{}").nickname,
			JSON.parse(row.after_json ?? "{}").nickname,
		]),
	).toEqual([
		["", "Sunny"],
		["Sunny", ""],
	]);
});

it("keeps the owner's exact paragraphs after erasing a leading contribution", async () => {
	const keeper = await add("Keeper", { note: "My notes" });
	const source = await add("Source", { note: "Private" });
	await merge(source, keeper);
	for (const note of ["Private\n\nMy notes", "Private\n\nMy notes\n\nNext visit"])
		await save(keeper, { ...(await edit(keeper)), note });
	await undo(source);
	await erase(source);
	const edits = (await logs()).filter((row) => row.entity_id === keeper && row.action === "update");
	expect(
		edits.map((row) => [
			JSON.parse(row.before_json ?? "{}").note,
			JSON.parse(row.after_json ?? "{}").note,
		]),
	).toEqual([
		["My notes", "My notes"],
		["My notes", "My notes\n\nNext visit"],
	]);
});

it("keeps an independently dated legacy tag on the keeper", async () => {
	const tags = [{ name: "Partner", source: "user" as const, category: "custom" as const }];
	const source = await add("Source", { tags });
	const keeper = await add("Keeper", { tags });
	const { mergeId } = await merge(source, keeper);
	const tagId = (await get(keeper)).tags[0]?.id;
	expect.assert(tagId);
	await legacyMergeRecord(ctx.db, source);
	// A legacy undo lists a possible copy without a copied_by_merge marker.
	const row = (await logs()).find((r) => r.group_id === mergeId && r.entity_type === "merge");
	expect.assert(row?.after_json);
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify({ ...JSON.parse(row.after_json), tagIds: [tagId] }) })
		.where("id", "=", row.id)
		.execute();
	for (const [id, day] of [
		[source, "01"],
		[keeper, "02"],
	] as const)
		await ctx.db
			.updateTable("person_tag")
			.set({ created_at: `2026-12-${day}T00:00:00.000Z`, copied_by_merge: null })
			.where("person_id", "=", id)
			.execute();
	await undo(source);
	expect((await get(keeper)).tags.map((t) => t.name)).toEqual(["Partner"]);
});

it("reopens a closed pair without restoring an erased candidate", async () => {
	const erased = await add("Candidate"),
		source = await add("Source"),
		keeper = await add("Keeper");
	const payload = {
		scope: "pair" as const,
		personIds: [source, keeper] as [string, string],
		reasons: ["name" as const],
		faceSimilarity: null,
	};
	const id = await openReviewItem(ctx.db, ctx.now().toISOString(), {
		kind: "duplicate_person",
		subjectKey: reviewSubject.duplicatePair(source, keeper),
		payload,
	});
	expect.assert(id);
	// Today's pair writer strips extra fields. A stored pair can also carry a shortlist.
	const candidates = [erased, keeper].map((personId) => ({
		personId,
		reasons: ["name"],
		score: 1,
		faceSimilarity: null,
	}));
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: JSON.stringify({ ...payload, candidates }) })
		.where("id", "=", id)
		.execute();
	const { reviewChanges } = await merge(source, keeper);
	expect(reviewChanges).toMatchObject([{ before: { id }, after: null }]);
	await erase(erased);
	const read = async () => {
		const row = await getReviewRow(ctx.db, id);
		return { status: row.status, candidates: JSON.parse(row.payload_json).candidates };
	};
	expect(await read()).toEqual({ status: "resolved", candidates: candidates.slice(1) });
	await undo(source);
	expect(await read()).toEqual({ status: "open", candidates: candidates.slice(1) });
});

it("redacts both shortlists in a moved face question and restores the surviving candidates", async () => {
	const erased = await add("Candidate"),
		source = await add("Source"),
		keeper = await add("Keeper");
	const faceId = await insertFace(ctx, vec);
	const id = await openReviewItem(ctx.db, ctx.now().toISOString(), {
		kind: "face_match",
		subjectKey: reviewSubject.faceMatch(faceId),
		payload: {
			faceId,
			candidates: [
				{ personId: erased, similarity: 0.92 },
				{ personId: source, similarity: 0.88 },
			],
		},
	});
	expect.assert(id);
	const { mergeId } = await merge(source, keeper);
	await erase(erased);
	const record = (await logs()).find(
		(row) => row.group_id === mergeId && row.entity_type === "merge",
	);
	expect(record?.after_json).not.toContain(erased);
	await undo(source);
	expect(JSON.parse((await getReviewRow(ctx.db, id)).payload_json).candidates).toEqual([
		{ personId: source, similarity: 0.88 },
	]);
});

it("erases moved questions from an undone chain of person merges", async () => {
	const s = await add("Source"),
		k = await add("Keeper"),
		d = await add("Destination");
	const id = await openReviewItem(ctx.db, ctx.now().toISOString(), {
		kind: "tag_suggestion",
		personId: s,
		subjectKey: reviewSubject.tagSuggestion(s),
		payload: { tags: [{ name: "Source only", category: "custom" }] },
	});
	expect.assert(id);
	await merge(s, k);
	const later = await merge(k, d);
	expect(later.reviewChanges).toMatchObject([
		{ before: { id, person_id: k }, after: { person_id: d } },
	]);
	await undo(k);
	await undo(s);
	await erase(s);
	expect(await historyText()).not.toContain(id);
	expect(await historyText()).not.toContain("Source only");
});

it("removes erased role questions from both the fold and the remaining person undo", async () => {
	const s = await add("Source", { identities: [role("Atlas", "Lead")] });
	const k = await add("Keeper");
	const t = await add("Other", { identities: [role("Atlas", "Director")] });
	const [left] = (await get(s)).identities,
		[right] = (await get(t)).identities;
	expect.assert(left && right);
	await merge(s, k);
	const later = await merge(t, k);
	const id = later.roleReviewIds?.[0];
	expect.assert(id);
	const fold = await mergeIdentities(ctx, k, right.id, left.id, actor);
	await undoMergeIdentities(ctx, k, left.id, actor, fold.updatedAt, fold.mergeId);
	await undo(s);
	await erase(s);
	expect(
		await ctx.db.selectFrom("review_item").select("id").where("id", "=", id).execute(),
	).toEqual([]);
	const history = await logs();
	expect
		.soft(
			history.find((r) => r.group_id === fold.mergeId && r.entity_type === "person")?.after_json,
		)
		.not.toContain(id);
	expect
		.soft(
			history.find((r) => r.group_id === later.mergeId && r.entity_type === "merge")?.after_json,
		)
		.not.toContain(id);
	await undo(t);
	expect((await get(t)).identities[0]?.id).toBe(right.id);
});

it("forgets cleared introductions on cards removed from an onward merge", async () => {
	const s = await add("Source"),
		k = await add("Keeper"),
		d = await add("Destination");
	const id = await card();
	await confirm(id, s, draft({ latin: "Source" }, []));
	await ctx.db.updateTable("card").set({ introducer_person_id: d }).where("id", "=", id).execute();
	await merge(s, k);
	const later = await merge(k, d);
	expect(later.clearedIntroductions).toEqual([{ cardId: id, introducerId: d }]);
	await undo(k);
	await undo(s);
	await erase(s);
	const rows = (await logs()).filter((r) => r.group_id === later.mergeId);
	expect(rows).toHaveLength(2);
	for (const row of rows)
		expect(JSON.parse(row.after_json ?? "{}").clearedIntroductions).toEqual([]);
});

it("keeps an unrelated introduction undoable after another card is erased", async () => {
	const source = await add("Source"),
		keeper = await add("Keeper"),
		other = await add("Other");
	const first = await card(),
		second = await card();
	await confirm(first, source, draft({ latin: "Source" }, []));
	await confirm(second, keeper, draft({ latin: "Keeper" }, []));
	await ctx.db
		.updateTable("card")
		.set({ introducer_person_id: other })
		.where("id", "in", [first, second])
		.execute();
	await merge(source, keeper);
	const later = await merge(other, keeper);
	expect(later.clearedIntroductions).toHaveLength(2);
	await undo(source);
	await erase(source);
	await undo(other);
	const remaining = await ctx.db
		.selectFrom("card")
		.select("introducer_person_id")
		.where("id", "=", second)
		.executeTakeFirstOrThrow();
	expect(remaining.introducer_person_id).toBe(other);
	for (const row of (await logs()).filter((row) => row.group_id === later.mergeId))
		expect(JSON.parse(row.after_json ?? "{}").clearedIntroductions).toEqual([
			{ cardId: second, introducerId: other },
		]);
});

it("previews archived introductions only for the owner and counts what the merge clears", async () => {
	const source = await add("Source");
	const keeper = await add("Keeper");
	const other = await add("Other");
	const id = await card();
	const otherCard = await card();
	const unintroduced = await card();
	await confirm(id, source, draft({ latin: "Source" }, []));
	await confirm(otherCard, other, draft({ latin: "Other" }, []));
	await confirm(unintroduced, source, draft({ latin: "Source" }, []));
	await ctx.db
		.updateTable("card")
		.set({ introducer_person_id: keeper })
		.where("id", "in", [id, otherCard])
		.execute();
	await archiveCard(ctx, id, actor);
	const client = await signedInApp(runtime);
	const path = `/api/people/${source}`;
	const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
		name: "reader",
		scope: "read",
	});
	const reader = await client.anonymous(path, { headers: { Authorization: `Bearer ${token}` } });
	expect(reader.status).toBe(200);
	const detail = await reader.json();
	const cards = [{ id: unintroduced, introducerPersonId: null }];
	expect(detail).toMatchObject({ cards });
	expect(detail).not.toHaveProperty("introducerCounts");
	const owner = personDetailSchema.parse(await (await client.request(path)).json());
	const { clearedIntroductions } = await merge(source, keeper);
	expect(clearedIntroductions).toEqual([{ cardId: id, introducerId: keeper }]);
	expect(owner).toMatchObject({ cards });
	expect(owner.introducerCounts).toEqual({ [keeper]: clearedIntroductions?.length });
});

it("moves disjoint titles as a whole role over HTTP without a limit warning", async () => {
	const fields = (n: number) => ({
		identities: [
			identity(
				{ latin: "Shared" },
				list(n, (i) => ({ latin: `Title${n}-${i}` })),
			),
		],
	});
	const source = await add("Source", fields(26)),
		keeper = await add("Keeper", fields(25));
	const incoming = await get(source);
	expect(previewMergeLimit(await get(keeper), incoming)).toBeNull();
	const client = await signedInApp(runtime);
	const response = await client.request(`/api/people/${keeper}/merge`, {
		method: "POST",
		body: JSON.stringify({ mergedId: source }),
	});
	expect(response.status).toBe(200);
	const roles = (await get(keeper)).identities;
	expect(roles).toHaveLength(2);
	expect(roles.find((r) => r.id === incoming.identities[0]?.id)?.titles).toEqual(
		incoming.identities[0]?.titles,
	);
});

it.each(["contacts", "roleContacts"] as const)(
	"counts a new extension at the %s limit",
	async (field) => {
		const phone = contact("phone", "02-2345-6789");
		const rows = [...details(99), phone];
		const keeper = await add(
			"Keeper",
			field === "contacts"
				? { contacts: rows }
				: { identities: [{ ...role("Shared"), contacts: rows }] },
		);
		const extra = [{ ...phone, extension: "123" }];
		const source = await add(
			"Source",
			field === "contacts"
				? { contacts: extra }
				: { identities: [{ ...role("Shared"), contacts: extra }] },
		);
		await expect(merge(source, keeper)).rejects.toMatchObject({
			details: { reason: "person_merge_limit", field },
		});
		expect(previewMergeLimit(await get(keeper), await get(source))).toBe(field);
	},
);

async function expectMergeLimit(source: string, keeper: string, field: keyof typeof mergeLimits) {
	const preview = previewMergeLimit(await get(keeper), await get(source));
	await expect(merge(source, keeper)).rejects.toMatchObject({
		details: { reason: "person_merge_limit", field },
	});
	expect(preview).toBe(field);
}

// Repeated titles fill the role while leaving its set of titles a subset of the incoming set.
const fullTitles = () =>
	identity(
		{ latin: "Board" },
		list(mergeLimits.titles, () => ({ latin: "Lead" })),
	);
const moreTitles = () => identity({ latin: "Board" }, [{ latin: "Lead" }, { latin: "Chair" }]);
const fullContacts = () => ({ ...role("Office"), contacts: details(mergeLimits.roleContacts) });
const moreContacts = () => ({
	...role("Office"),
	contacts: [contact("email", "desk@example.org")],
});

it("checks roles in stored order even when the primary role appears first", async () => {
	const keeper = await add("Keeper", {
		identities: [fullTitles(), { ...fullContacts(), isPrimary: true }],
	});
	const source = await add("Source", { identities: [moreTitles(), moreContacts()] });
	expect((await get(keeper)).identities.map((r) => r.sortOrder)).toEqual([1, 0]);
	await expectMergeLimit(source, keeper, "titles");
});

it("reports a role limit before an overflowing tag list", async () => {
	const tags = (n: number) =>
		list(n, (i) => ({
			name: `Tag${n}-${i}`,
			source: "user" as const,
			category: "custom" as const,
		}));
	const keeper = await add("Keeper", {
		identities: [fullContacts()],
		tags: tags(mergeLimits.tags),
	});
	const source = await add("Source", { identities: [moreContacts()], tags: tags(1) });
	await expectMergeLimit(source, keeper, "roleContacts");
});

it("counts a personal detail already on a whole moving role only once", async () => {
	const keeper = await add("Keeper", { contacts: details(mergeLimits.contacts) });
	const source = await add("Source", {
		identities: [moreContacts()],
		contacts: moreContacts().contacts,
	});
	const preview = previewMergeLimit(await get(keeper), await get(source));
	await merge(source, keeper);
	const saved = await get(keeper);
	expect(saved.contacts).toHaveLength(mergeLimits.contacts);
	expect(saved.identities[0]?.contacts).toHaveLength(1);
	expect(preview).toBeNull();
});

it("reports titles before excess card links on the same role", async () => {
	const keeper = await add("Keeper", { identities: [fullTitles()] });
	const source = await add("Source", { identities: [moreTitles()] });
	await fillRoleCards(ctx.db, await card(), [source, keeper]);
	await expectMergeLimit(source, keeper, "titles");
});

it("breaks equal contact sort orders by id before checking the personal limit", async () => {
	const keeper = await add("Keeper", { contacts: details(mergeLimits.contacts - 1) });
	const phone = contact("phone", "02-2345-6789");
	// The plain number has the earlier id but was inserted last. Only the extension covers both.
	const id = newId();
	const source = await add("Source", { contacts: [{ ...phone, extension: "123" }, phone] });
	await ctx.db
		.updateTable("contact_point")
		.set({ id, sort_order: 0 })
		.where("person_id", "=", source)
		.where("extension", "=", "")
		.execute();
	await expectMergeLimit(source, keeper, "contacts");
});

it("breaks equal title sort orders by id before checking the role limit", async () => {
	const chair = { latin: "Chair" };
	const keeper = await add("Keeper", {
		identities: [
			identity(
				{ latin: "Board" },
				list(mergeLimits.titles - 1, () => chair),
			),
		],
	});
	const id = newId();
	const source = await add("Source", {
		identities: [
			identity({ latin: "Board" }, [{ latin: "Lead", local: "主任" }, { latin: "Lead" }, chair]),
		],
	});
	const [role] = (await get(source)).identities;
	expect.assert(role);
	await ctx.db
		.updateTable("identity_title")
		.set({ id, sort_order: 0 })
		.where("identity_id", "=", role.id)
		.where("sort_order", "=", 1)
		.execute();
	await expectMergeLimit(source, keeper, "titles");
});

it("matches the server for 160 seeded pairs near edit limits", async () => {
	let seed = 1009;
	const random = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * n);
	};
	const sample = <T>(...values: T[]) => values[random(values.length)] as T;
	const variants = () => [
		contact(sample("phone", "mobile"), "02-2345-6789", {
			extension: sample("", "123", "456"),
			label: sample("", "Desk"),
			status: sample("active", "retired"),
		}),
		contact("address", sample("台北市", "台北市", ""), { valueLatin: "Taipei" }),
		contact("address", "高雄市", { valueLatin: sample("", "Kaohsiung") }),
	];
	// These new people have no links or tags. Batch their titles and contacts instead of
	// saving each row separately and loading both full profiles twice per pair.
	const region = await defaultRegion(ctx.db);
	const fixture = (latin: string, fields: Partial<PersonEdit>) => ({
		personId: newId(),
		edit: preparePersonEdit(person({ latin }, fields)),
		native: false,
		tags: [],
	});
	const outcomes = new Set<string | null>();
	for (let i = 0; i < 160; i++) {
		const roles = i % 8 === 0,
			personal = i % 2 === 1;
		const titles = list(48 + random(3), (j) => ({ latin: `Title ${j}` }));
		const extra = { latin: "Director" };
		const incoming = sample(titles.slice(0, 3), titles, [...titles.slice(1), extra], [extra]);
		const shared = (source: boolean) =>
			identity({ latin: "Shared" }, source ? incoming : titles, {
				department: { local: "", latin: sample("", "Sales", source ? "Support" : "Sales") },
				startDate: sample(null, "2020-01-01", source ? "2021-01-01" : null),
				endDate: sample(null, "2024-01-01"),
				contacts:
					personal || roles ? [] : [...(source ? [] : details(95 + random(3))), ...variants()],
			});
		// In 40 pairs both titles and role contacts overflow. Vary stored and display order independently.
		const extraKept = [];
		const extraSource = [];
		if (i % 4 === 1) {
			const boardFirst = sample(true, false);
			const primary = sample(true, false);
			const board = { ...fullTitles(), isPrimary: primary };
			const office = { ...fullContacts(), isPrimary: !primary };
			extraKept.push(...(boardFirst ? [board, office] : [office, board]));
			extraSource.push(moreContacts(), moreTitles());
		}
		const kept = fixture(`Keeper ${i}`, {
			identities: [
				shared(false),
				...extraKept,
				...(roles ? list(99, (j) => role(`Office ${j}`)) : []),
			],
			contacts: personal ? [...details(95 + random(3)), ...variants()] : [],
		});
		const incomingPerson = fixture(`Source ${i}`, {
			identities: [shared(true), ...extraSource],
			contacts: personal ? variants() : [],
		});
		await ctx.db
			.transaction()
			.execute((tx) =>
				insertImportPeople(tx, [kept, incomingPerson], [], ctx.now().toISOString(), actor, region),
			);
		const keeper = kept.personId;
		const source = incomingPerson.personId;
		const preview = previewMergeLimit(await get(keeper), await get(source));
		let field: string | null = null;
		try {
			await merge(source, keeper);
		} catch (error) {
			if (
				!(error instanceof AppError) ||
				error.details?.reason !== "person_merge_limit" ||
				typeof error.details.field !== "string"
			)
				throw error;
			field = error.details.field;
		}
		if (extraKept.length)
			expect(field).toBe(extraKept[0]?.organization.latin === "Board" ? "titles" : "roleContacts");
		outcomes.add(field);
		expect(preview, `case ${i}`).toBe(field);
	}
	expect(outcomes).toEqual(new Set([null, "contacts", "roleContacts", "identities", "titles"]));
}, 300_000);

it("erases a face shortlist saved by a candidate merge when only the photographed card is deleted", async () => {
	const source = await add("Source"),
		keeper = await add("Keeper"),
		owner = await add("Owner");
	await insertFace(ctx, vec, { personId: source });
	const cardId = await card();
	const photoId = await insertPhoto(ctx, { cardId });
	const faceId = await insertFace(ctx, vec, { photoId });
	await suggestForFace(ctx.db, ctx.now().toISOString(), faceId);
	const record = await merge(source, keeper);
	expect(record.cardIds).toEqual([]);
	expect(record.reviewChanges).toMatchObject([
		{
			before: { card_id: cardId, subject_key: reviewSubject.faceMatch(faceId) },
			after: { payload_json: expect.stringContaining(keeper) },
		},
	]);
	await confirm(cardId, owner, draft({ latin: "Owner" }, []));
	await erase(owner);
	const check = async () => {
		const rows = (await logs()).filter(
			(row) => row.group_id === record.mergeId && row.entity_type === "merge",
		);
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0]?.after_json ?? "{}").reviewChanges).toEqual([]);
		expect(
			await ctx.db.selectFrom("review_item").selectAll().where("card_id", "=", cardId).execute(),
		).toEqual([]);
	};
	await check();
	await undo(source);
	await check();
});

const introducer = async (cardId: string) =>
	(
		await ctx.db
			.selectFrom("card")
			.select("introducer_person_id")
			.where("id", "=", cardId)
			.executeTakeFirstOrThrow()
	).introducer_person_id;

it("erasing an undone source keeps the introducer of a card that stayed with the keeper", async () => {
	const source = await add("Source"),
		keeper = await add("Keeper"),
		friend = await add("Friend");
	const id = await card();
	await confirm(id, source, draft({ latin: "Source" }, []));
	await merge(source, keeper);
	// The owner reassigns the card. It now belongs to the keeper, introduced by the friend.
	await detachCard(ctx, id, { removeAdded: false }, actor);
	await confirmCard(
		ctx,
		id,
		{
			draft: draft({ latin: "Keeper" }, []),
			personId: keeper,
			isSelf: false,
			baseUpdatedAt: null,
			faceIds: [],
			relationship: relationship({ introducerPersonId: friend }),
		},
		actor,
	);
	expect(await undo(source)).toMatchObject({ skippedCardLinks: true });
	// Merging the friend into the keeper clears the self-introduction. Undo restores it.
	const later = await merge(friend, keeper);
	expect(later.clearedIntroductions).toEqual([{ cardId: id, introducerId: friend }]);
	expect(await introducer(id)).toBeNull();

	await erase(source);
	await undo(friend);
	expect(await introducer(id)).toBe(friend);
});

it("erasing an undone source keeps the keeper's open question about a card that stayed with the keeper", async () => {
	const source = await add("Source"),
		keeper = await add("Keeper");
	const id = await card();
	await confirm(id, source, draft({ latin: "Source" }, []));
	await merge(source, keeper);
	await detachCard(ctx, id, { removeAdded: false }, actor);
	await confirm(
		id,
		keeper,
		draft({ latin: "Keeper" }, [], {
			uncertain: [{ path: "person.name.latin", reason: "blurred" }],
		}),
	);
	expect(await undo(source)).toMatchObject({ skippedCardLinks: true });
	const question = () =>
		ctx.db
			.selectFrom("review_item")
			.select(["kind", "status", "person_id", "card_id"])
			.where("kind", "=", "field_uncertain")
			.execute();
	expect(await question()).toEqual([
		{ kind: "field_uncertain", status: "open", person_id: keeper, card_id: id },
	]);

	await erase(source);
	expect(await question()).toEqual([
		{ kind: "field_uncertain", status: "open", person_id: keeper, card_id: id },
	]);
});

it.each(["open", "answered"])(
	"clears the merged department from the keeper's %s title question",
	async (state) => {
		const acme = (department = "") =>
			identity({ latin: "Acme" }, [{ latin: "Lead" }], {
				department: { local: "", latin: department },
			});
		const keeper = await add("Keeper", { identities: [acme()] });
		const source = await add("Source", { identities: [acme("S Secret Dept")] });
		await merge(source, keeper);
		const role = (await get(keeper)).identities[0];
		expect(role?.department.latin).toBe("S Secret Dept");
		// A new card of the keeper prints another department for the combined role.
		expect.assert(role);
		await confirm(
			await card(),
			keeper,
			draft({ latin: "Keeper" }, [
				draftIdentity({ latin: "Acme" }, [{ latin: "Lead" }], {
					identityId: role.id,
					department: { local: "", latin: "Card Dept" },
				}),
			]),
		);
		const questions = () =>
			ctx.db.selectFrom("review_item").selectAll().where("kind", "=", "title_history").execute();
		const [item] = await questions();
		expect.assert(item);
		expect(item.payload_json).toContain("S Secret Dept");
		if (state === "answered") await resolveTitleHistory(ctx, item.id, "keep_all", actor);
		else {
			const onward = await merge(keeper, await add("Destination"));
			expect(JSON.stringify(onward.reviewChanges)).toContain("S Secret Dept");
			await undo(keeper);
		}
		await undo(source);
		if (state === "open") {
			const fresh = await getReviewRow(ctx.db, item.id);
			expect(fresh.status).toBe("open");
			expect(JSON.parse(fresh.payload_json).department).toEqual({
				stored: { local: "", latin: "" },
				card: { local: "", latin: "Card Dept" },
			});
		}
		await erase(source);
		expect(JSON.stringify(await questions())).not.toContain("S Secret Dept");
		expect(await historyText()).not.toContain("S Secret Dept");
	},
);

it.each(["current", "legacy", "skipped cards only", "detached portrait"])(
	"keeps a reassigned card's questions and portrait after erasure (%s)",
	async (history) => {
		const source = await add("Source"),
			keeper = await add("Keeper"),
			candidate = await add("Candidate");
		const cardId = await card();
		const photoId = await insertPhoto(ctx, { cardId });
		const faceId = await insertFace(ctx, vec, { photoId });
		const uncertain = (latin: string) =>
			draft({ latin }, [], { uncertain: [{ path: "person.name.latin", reason: "blurred" }] });
		await confirm(cardId, source, uncertain("Source"), [faceId]);
		const record = await merge(source, keeper);
		expect(record.faceIds).toContain(faceId);
		expect(record.photoIds).toContain(photoId);
		expect(record.reviewItemIds).toHaveLength(1);
		await detachCard(ctx, cardId, { removeAdded: false }, actor);
		const owner = history === "legacy" ? await add("Third") : keeper;
		await confirm(cardId, owner, uncertain("New owner"));
		await insertFace(ctx, vec, { personId: candidate });
		await suggestForFace(ctx.db, ctx.now().toISOString(), faceId);
		expect(await undo(source)).toMatchObject({ skippedCardLinks: true });
		if (history === "legacy" || history === "skipped cards only") {
			for (const row of (await logs()).filter((row) => row.action === "unmerge")) {
				const data = JSON.parse(row.after_json ?? "{}");
				delete data.stayedMedia;
				if (history === "legacy") delete data.skippedCardIds;
				await ctx.db
					.updateTable("change_log")
					.set({ after_json: JSON.stringify(data) })
					.where("id", "=", row.id)
					.execute();
			}
		}
		if (history === "detached portrait") {
			const unmerge = (await logs()).find(
				(row) => row.action === "unmerge" && row.entity_type === "merge",
			);
			expect(JSON.parse(unmerge?.after_json ?? "{}").stayedMedia).toEqual({
				photoIds: [photoId],
				faceIds: [faceId],
				reviewItemIds: record.reviewItemIds,
			});
			await ctx.db
				.updateTable("person_photo")
				.set({ card_id: null })
				.where("id", "=", photoId)
				.execute();
		}
		const portrait = async () => ({
			photo: await ctx.db
				.selectFrom("person_photo")
				.selectAll()
				.where("id", "=", photoId)
				.executeTakeFirstOrThrow(),
			face: await ctx.db
				.selectFrom("face")
				.selectAll()
				.where("id", "=", faceId)
				.executeTakeFirstOrThrow(),
		});
		const before = await portrait();
		await erase(source);
		expect(await portrait()).toEqual(before);
		const rows = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("card_id", "=", cardId)
			.where("status", "=", "open")
			.orderBy("kind")
			.execute();
		expect(rows).toMatchObject([
			{ kind: "face_match", subject_key: reviewSubject.faceMatch(faceId) },
			{
				kind: "field_uncertain",
				id: record.reviewItemIds[0],
				person_id: owner,
				payload_json: expect.stringContaining("New owner"),
			},
		]);
	},
);

it("keeps a refreshed card question and a face match for a portrait that stayed on undo", async () => {
	const source = await add("Source"),
		keeper = await add("Keeper"),
		candidate = await add("Candidate");
	const cardId = await card();
	const photoId = await insertPhoto(ctx, { cardId });
	const faceId = await insertFace(ctx, vec, { photoId });
	const uncertain = (latin: string) =>
		draft({ latin }, [], { uncertain: [{ path: "person.name.latin", reason: "blurred" }] });
	await confirm(cardId, source, uncertain("Source"), [faceId]);
	const record = await merge(source, keeper);
	expect(record.faceIds).toContain(faceId);
	expect(record.photoIds).toContain(photoId);
	expect(record.reviewItemIds).toHaveLength(1);
	await detachCard(ctx, cardId, { removeAdded: false }, actor);
	await confirm(cardId, keeper, uncertain("Keeper"));
	await insertFace(ctx, vec, { personId: candidate });
	await suggestForFace(ctx.db, ctx.now().toISOString(), faceId);
	expect(await undo(source)).toMatchObject({ skippedCardLinks: true });
	await erase(source);
	const rows = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("card_id", "=", cardId)
		.where("status", "=", "open")
		.orderBy("kind")
		.execute();
	expect(rows).toMatchObject([
		{ kind: "face_match", subject_key: reviewSubject.faceMatch(faceId) },
		{
			kind: "field_uncertain",
			id: record.reviewItemIds[0],
			payload_json: expect.stringContaining("Keeper"),
		},
	]);
});

it("erases a department from a title question reopened by confirming the same card during a merge", async () => {
	const acme = (latin = "") =>
		identity({ latin: "Acme" }, [{ latin: "Lead" }], { department: { local: "", latin } });
	const keeper = await add("Keeper", { identities: [acme()] });
	const source = await add("Source", { identities: [acme("Private Dept")] });
	const role = (await get(keeper)).identities[0];
	expect.assert(role);
	const id = await card();
	const read = (latin = "") =>
		confirm(
			id,
			keeper,
			draft({ latin: "Keeper" }, [
				draftIdentity({ latin: "Acme" }, [{ latin: "VP" }], {
					identityId: role.id,
					department: { local: "", latin },
				}),
			]),
		);
	await read();
	const item = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "title_history")
		.executeTakeFirstOrThrow();
	await detachCard(ctx, id, { removeAdded: true }, actor);
	await merge(source, keeper);
	await read("Printed");
	expect((await getReviewRow(ctx.db, item.id)).payload_json).toContain("Private Dept");
	await resolveTitleHistory(ctx, item.id, "keep_all", actor);
	await undo(source);
	await erase(source);
	expect(
		JSON.stringify(await ctx.db.selectFrom("review_item").selectAll().execute()),
	).not.toContain("Private Dept");
});

it("erases the keeper and its absorbed person's questions together", async () => {
	const keeper = await add("Keeper");
	const source = await add("Source", { note: "Absorbed note" });
	await merge(source, keeper);
	await openReviewItem(ctx.db, ctx.now().toISOString(), {
		kind: "google_conflict",
		personId: keeper,
		subjectKey: reviewSubject.googleConflict(keeper),
		payload: {
			resourceName: "people/keeper",
			etag: "one",
			hash: "conflict",
			deferred: false,
			mine: { notes: "Absorbed note" },
			google: { notes: "Other" },
		},
	});
	await erase(keeper);
	expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([]);
	expect(await historyText()).not.toContain("Absorbed note");
});

describe("ownership at erasure", () => {
	const uncertain = (latin: string) =>
		draft({ latin }, [], { uncertain: [{ path: "person.name.latin", reason: "blurred" }] });
	const questions = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
	const detach = (id: string) => detachCard(ctx, id, { removeAdded: false }, actor);

	async function returnedCard(content = draft({ latin: "Source" }, [])) {
		const source = await add("Source");
		const keeper = await add("Keeper");
		const id = await card();
		await confirm(id, source, content);
		const record = await merge(source, keeper);
		await undo(source);
		expect((await detach(id)).personId).toBe(source);
		return { source, keeper, id, record };
	}

	it.each(["open", "resolved"])(
		"keeps a third person's %s question on a returned card",
		async (state) => {
			const { source, id, record } = await returnedCard();
			expect(record.reviewItemIds).toEqual([]);
			const owner = await add("Third");
			await confirm(id, owner, uncertain("Third"));
			const [question] = await questions();
			expect.assert(question);
			if (state === "resolved")
				await answerReviewItem(ctx, question.id, { action: "checked" }, actor);
			const before = await questions();
			expect(before).toMatchObject([{ person_id: owner, status: state, card_id: id }]);
			await deletePerson(ctx, source, { deleteCards: state === "open" }, actor);
			expect(await questions()).toEqual(before);
		},
	);

	it("restores the introducer of a returned card moved back to the keeper", async () => {
		const { source, keeper, id } = await returnedCard();
		const friend = await add("Friend");
		await confirmCard(
			ctx,
			id,
			{
				draft: draft({ latin: "Keeper" }, []),
				personId: keeper,
				isSelf: false,
				baseUpdatedAt: null,
				faceIds: [],
				relationship: relationship({ introducerPersonId: friend }),
			},
			actor,
		);
		const later = await merge(friend, keeper);
		expect(later.clearedIntroductions).toEqual([{ cardId: id, introducerId: friend }]);
		await erase(source);
		await undo(friend);
		expect(await introducer(id)).toBe(friend);
	});

	it("preserves a refreshed question and the later merge that moved it", async () => {
		const { source, keeper, id, record } = await returnedCard(uncertain("Source"));
		const owner = await add("Third");
		await confirm(id, owner, uncertain("Third"));
		const before = await questions();
		expect(before).toMatchObject([
			{
				id: record.reviewItemIds[0],
				person_id: owner,
				payload_json: expect.stringContaining("Third"),
			},
		]);
		const later = await merge(owner, keeper);
		expect(later.reviewItemIds).toEqual(record.reviewItemIds);
		const entries = async () => (await logs()).filter((row) => row.group_id === later.mergeId);
		const saved = await entries();
		await erase(source);
		expect.soft(await entries()).toEqual(saved);
		await undo(owner);
		expect(await questions()).toEqual(before);
	});

	it("keeps a resolved match for a returned face reassigned independently of its photo", async () => {
		const source = await add("Source");
		const keeper = await add("Keeper");
		const owner = await add("Third");
		const photoId = await insertPhoto(ctx, { personId: owner });
		const faceId = await insertFace(ctx, vec, { photoId, personId: source });
		const record = await merge(source, keeper);
		expect(record.faceIds).toEqual([faceId]);
		expect(record.photoIds).toEqual([]);
		await undo(source);
		await applyFaceDecision(ctx, faceId, { action: "unassign" }, actor);
		await insertFace(ctx, vec, { personId: owner });
		await suggestForFace(ctx.db, ctx.now().toISOString(), faceId);
		await applyFaceDecision(ctx, faceId, { action: "assign", personId: owner }, actor);
		const before = await questions();
		expect(before).toMatchObject([
			{ card_id: null, subject_key: reviewSubject.faceMatch(faceId), status: "resolved" },
		]);
		await erase(source);
		expect((await get(owner)).faces.map((face) => face.id)).toContain(faceId);
		expect(await questions()).toEqual(before);
	});

	it("keeps a moved portrait, face and card in an onward merge record", async () => {
		const source = await add("Source");
		const keeper = await add("Keeper");
		const owner = await add("Third");
		const cardId = await card();
		const photoId = await insertPhoto(ctx, { cardId });
		const faceId = await insertFace(ctx, vec, { photoId });
		await confirm(cardId, source, draft({ latin: "Source" }, []), [faceId]);
		await merge(source, keeper);
		const onward = await merge(keeper, owner);
		await undo(keeper);
		await undo(source);
		await detach(cardId);
		await confirm(cardId, owner, draft({ latin: "Third" }, []), [faceId]);
		await erase(source);
		expect(
			await ctx.db
				.selectFrom("person_photo")
				.select("person_id")
				.where("id", "=", photoId)
				.executeTakeFirst(),
		).toEqual({ person_id: owner });
		expect((await get(owner)).faces.map((face) => face.id)).toContain(faceId);
		const row = (await logs()).find(
			(r) => r.entity_type === "merge" && r.group_id === onward.mergeId,
		);
		expect(JSON.parse(row?.after_json ?? "{}")).toMatchObject({
			cardIds: [cardId],
			photoIds: [photoId],
			faceIds: [faceId],
		});
	});

	it.each(["keeper", "draft"])(
		"keeps the question on a legacy returned card (%s)",
		async (target) => {
			const { source, keeper, id } = await returnedCard(uncertain("Card text"));
			for (const row of (await logs()).filter((r) => r.action === "unmerge")) {
				const data = JSON.parse(row.after_json ?? "{}");
				delete data.skippedCardIds;
				delete data.stayedMedia;
				delete data.mergeId;
				await ctx.db
					.updateTable("change_log")
					.set({ after_json: JSON.stringify(data) })
					.where("id", "=", row.id)
					.execute();
			}
			if (target === "keeper") await confirm(id, keeper, uncertain("Keeper"));
			const before = await questions();
			expect(before).toMatchObject([
				{ card_id: id, person_id: target === "keeper" ? keeper : null, status: "open" },
			]);
			await deletePerson(ctx, source, { deleteCards: target === "draft" }, actor);
			expect(await questions()).toEqual(before);
		},
	);

	it("redacts a copied department after detachment while keeping the new owner's question", async () => {
		const acme = (latin = "") =>
			identity({ latin: "Acme" }, [{ latin: "Lead" }], { department: { local: "", latin } });
		const source = await add("Source", { identities: [acme("Private Dept")] });
		const keeper = await add("Keeper", { identities: [acme()] });
		const owner = await add("Third");
		const role = (await get(keeper)).identities[0];
		expect.assert(role);
		await merge(source, keeper);
		const id = await card();
		await confirm(
			id,
			keeper,
			draft({ latin: "Keeper" }, [
				draftIdentity({ latin: "Acme" }, [{ latin: "Lead" }], {
					identityId: role.id,
					department: { local: "", latin: "Printed" },
				}),
			]),
		);
		expect(JSON.stringify(await questions())).toContain("Private Dept");
		const [title] = await questions();
		expect.assert(title);
		await resolveTitleHistory(ctx, title.id, "keep_all", actor);
		await undo(source);
		await detach(id);
		await confirm(id, owner, uncertain("Third"));
		const fresh = (await questions()).find((row) => row.person_id === owner);
		expect.assert(fresh);
		await erase(source);
		expect(await questions()).toContainEqual(fresh);
		const answered = await getReviewRow(ctx.db, title.id);
		expect(answered.status).toBe("resolved");
		expect(JSON.parse(answered.payload_json).department).toEqual({
			stored: { local: "", latin: "" },
			card: { local: "", latin: "Printed" },
		});
		expect(JSON.stringify(await questions())).not.toContain("Private Dept");
	});

	it("clears the old question from an onward snapshot when its ID is reused", async () => {
		const source = await add("Source");
		const keeper = await add("Keeper");
		const owner = await add("Third");
		const id = await card();
		await confirm(id, source, uncertain("Private reading"));
		const first = await merge(source, keeper);
		const onward = await merge(keeper, owner);
		expect(JSON.stringify(onward.reviewChanges)).toContain("Private reading");
		await undo(keeper);
		await undo(source);
		await detach(id);
		await confirm(id, owner, uncertain("Third"));
		const before = await questions();
		expect(before).toMatchObject([{ id: first.reviewItemIds[0], person_id: owner }]);
		await erase(source);
		expect(await questions()).toEqual(before);
		const saved = (await logs()).filter((row) => row.group_id === onward.mergeId);
		expect(JSON.stringify(saved)).not.toContain("Private reading");
	});

	it("removes a dismissed source suggestion without touching the keeper's own suggestion", async () => {
		const source = await add("Source");
		const keeper = await add("Keeper");
		const suggest = (personId: string, name: string) =>
			openReviewItem(ctx.db, ctx.now().toISOString(), {
				kind: "tag_suggestion",
				personId,
				subjectKey: reviewSubject.tagSuggestion(personId),
				payload: { tags: [{ name, category: "custom" }] },
			});
		const copied = await suggest(source, "Private tag");
		const own = await suggest(keeper, "Keeper tag");
		expect.assert(copied && own);
		const original = await getReviewRow(ctx.db, own);
		await merge(source, keeper);
		await answerReviewItem(ctx, copied, { action: "dismiss" }, actor);
		await undo(source);
		expect(await getReviewRow(ctx.db, copied)).toMatchObject({
			person_id: keeper,
			status: "dismissed",
		});
		await erase(source);
		expect(await questions()).toEqual([original]);
	});

	it.each([true, false])(
		"erases questions still owned at deletion (deleteCards %s)",
		async (deleteCards) => {
			const source = await add("Source");
			const keeper = await add("Keeper");
			const id = await card();
			await confirm(id, source, uncertain("Source"));
			await merge(source, keeper);
			await undo(source);
			const [question] = await questions();
			expect.assert(question);
			expect(question.person_id).toBe(source);
			await deletePerson(ctx, source, { deleteCards }, actor);
			expect(await questions()).toEqual([]);
			const row = await ctx.db
				.selectFrom("card")
				.select(["person_id", "status"])
				.where("id", "=", id)
				.executeTakeFirst();
			expect(row).toEqual(deleteCards ? undefined : { person_id: null, status: "draft" });
		},
	);

	it.each([true, false])(
		"follows a portrait's deletion for an unassigned face (deleteCards %s)",
		async (deleteCards) => {
			const source = await add("Source");
			const keeper = await add("Keeper");
			const owner = await add("Third");
			const photoId = await insertPhoto(ctx, { personId: source });
			const faceId = await insertFace(ctx, vec, { photoId, personId: source });
			await merge(source, keeper);
			await undo(source);
			await applyFaceDecision(ctx, faceId, { action: "unassign" }, actor);
			await insertFace(ctx, vec, { personId: owner });
			await suggestForFace(ctx.db, ctx.now().toISOString(), faceId);
			const before = await questions();
			expect(before).toMatchObject([
				{ card_id: null, subject_key: reviewSubject.faceMatch(faceId), status: "open" },
			]);
			await deletePerson(ctx, source, { deleteCards }, actor);
			expect(await questions()).toEqual(deleteCards ? [] : before);
		},
	);
});

it("keeps owner sentences containing a copied paragraph in merge-window edits", async () => {
	const keeper = await add("Keeper", { note: "Hsinchu" });
	const source = await add("Source", { note: "Taipei" });
	await merge(source, keeper);
	const note = "Moved to the Taipei office";
	await save(keeper, { ...(await edit(keeper)), note });
	await undo(source);
	await erase(source);
	const history = (await logs()).find((row) => row.entity_id === keeper && row.action === "update");
	expect(JSON.parse(history?.before_json ?? "{}").note).toBe("Hsinchu");
	expect(JSON.parse(history?.after_json ?? "{}").note).toBe(note);
});
