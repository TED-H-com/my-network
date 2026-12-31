import { TableNode } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import {
	importApplyRequestSchema,
	importPreviewSchema,
	importReportSchema,
} from "../../shared/api.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { type PersonDetail, personDetailSchema } from "../../shared/model.ts";
import { importDecision } from "../../web/features/admin/import-decision.ts";
import { forMatch } from "../../web/features/cards/model.ts";
import { toCsv } from "../export/csv.ts";
import { createCard, getCardDetail, saveCardDraft } from "./cards.ts";
import { confirmCard, previewConfirm } from "./confirm.ts";
import { applyImport, previewImport } from "./import.ts";
import {
	mergeIdentities,
	mergeOrganizations,
	mergePeople,
	undoMergeIdentities,
	undoMergeOrganizations,
} from "./merge.ts";
import { deleteOrganization, getOrganization, saveOrganization } from "./organizations.ts";
import { emptyFilter, findPeopleIds, getPerson, savePerson, searchTerms } from "./people.ts";
import { personSearchRows } from "./people-read.ts";

let rt: TestRuntime;
let ctx: TestRuntime["ctx"];
beforeEach(async () => {
	rt = await createTestRuntime({}, { now: () => new Date("2026-12-27T12:00:00Z") });
	ctx = rt.ctx;
});
afterEach(async () => rt?.dispose());
const actor = "owner";
function required<T>(value: T | undefined | null) {
	if (value == null) throw new Error("Expected saved record");
	return value;
}
async function add(
	latin: string,
	company: string,
	local = "",
	organizationId: string | null = null,
) {
	const edit = person(
		{ latin },
		{ identities: [identity({ latin: company, local }, [], { organizationId })] },
	);
	return savePerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
}
function org(p: PersonDetail) {
	const id = p.identities[0]?.organization?.id;
	expect.assert(id);
	return id;
}
async function merge(a: PersonDetail, b: PersonDetail) {
	return mergeOrganizations(ctx, org(b), org(a), actor);
}
async function get(id: string) {
	return getPerson(ctx.db, id);
}
async function active() {
	return ctx.db
		.selectFrom("organization")
		.select(["name_local", "name_latin"])
		.where("status", "=", "active")
		.orderBy("id")
		.execute();
}
it("web card match preserves the saved choice", async () => {
	const a = await add("One", "Alpha");
	const b = await add("Two", "Bravo");
	const c = await add("Three", "Charlie");
	const card = await createCard(ctx, { front: await renderTestCard() });
	await saveCardDraft(
		ctx,
		card.id,
		draft({ latin: "Four" }, [draftIdentity({ latin: "Alpha" }, [], { organizationId: org(a) })]),
	);
	await merge(a, b);
	await merge(b, c);
	const saved = (await getCardDetail(ctx.db, card.id)).draft;
	expect(saved.identities[0]?.organizationId).toBe(org(a));
	const preview = await previewConfirm(ctx, card.id, {
		draft: forMatch(saved),
		personId: null,
		isSelf: false,
		autoLink: true,
	});
	const result = await confirmCard(
		ctx,
		card.id,
		{
			draft: preview.draft,
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
			relationship: relationship(),
		},
		actor,
	);
	expect({ names: await active(), target: org(await get(result.personId)) }).toEqual({
		names: [{ name_local: "", name_latin: "Charlie" }],
		target: org(c),
	});
});

it("native import still recognizes an intermediate organization after a name fill", async () => {
	const a = await add("One", "", "甲方");
	const b = await add("Two", "Bravo");
	const c = await add("Three", "Charlie");
	const bytes = Buffer.from(toCsv([b]));
	await merge(a, b);
	await merge(b, c);
	const preview = await previewImport(ctx, bytes);
	const report = await applyImport(
		ctx,
		bytes,
		{ fileSha256: preview.fileSha256, decisions: [{ position: 1, action: "new" }] },
		actor,
	);
	expect(report.failed).toEqual([]);
	expect({
		preview: preview.contacts[0]?.summary.roles[0]?.organizationMatch?.id,
		target: org(await get(required(report.created[0]?.personId))),
		names: await active(),
	}).toEqual({
		preview: org(c),
		target: org(c),
		names: [{ name_local: "甲方", name_latin: "Charlie" }],
	});
});

it("native import never takes an active organization that shares only one script", async () => {
	const other = await createTestRuntime({}, { now: () => new Date("2026-12-27T12:00:00Z") });
	let bytes: Buffer;
	try {
		const edit = person({ latin: "One" }, { identities: [identity({ local: "藍海" }, [])] });
		const exported = await savePerson(other.ctx, null, { edit, baseUpdatedAt: null }, actor);
		bytes = Buffer.from(toCsv([exported]));
	} finally {
		await other.dispose();
	}
	const kept = await add("Two", "Ocean", "藍海");
	const preview = await previewImport(ctx, bytes);
	const report = await applyImport(
		ctx,
		bytes,
		{ fileSha256: preview.fileSha256, decisions: [{ position: 1, action: "new" }] },
		actor,
	);
	expect(report.failed).toEqual([]);
	const created = await get(required(report.created[0]?.personId));
	const names = await active();
	expect({
		preview: preview.contacts[0]?.summary.roles[0]?.organizationMatch?.id ?? null,
		separate: org(created) !== org(kept),
		names: names.sort((x, y) => x.name_latin.localeCompare(y.name_latin)),
	}).toEqual({
		preview: null,
		separate: true,
		names: [
			{ name_local: "藍海", name_latin: "" },
			{ name_local: "藍海", name_latin: "Ocean" },
		],
	});
});

it("undo preserves a valid keeper name after a later edit", async () => {
	const a = await add("One", "Alpha");
	const b = await add("Two", "", "乙方");
	const op = await merge(a, b);
	const kept = await getOrganization(ctx.db, org(b));
	await saveOrganization(
		ctx,
		org(b),
		{
			name: { local: "", latin: "Alpha" },
			kind: kept.kind,
			note: "",
			website: "",
			baseUpdatedAt: kept.updatedAt,
		},
		actor,
	);
	const before = await getOrganization(ctx.db, org(b));
	const tracked = countStatements();
	await expect(
		undoMergeOrganizations(tracked.ctx, org(a), actor, op.mergeId),
	).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "organization_name_required" },
	});
	expect(tracked.counts.writes).toBe(0);
	expect(await getOrganization(ctx.db, org(b))).toEqual(before);
});

it("keyword searches reflect merge and undo for every cohort", async () => {
	const a = await add("One", "Pacific");
	const b = await add("Two", "", "藍海");
	const op = await merge(a, b);
	const d = await add("Three", "", "藍海");
	const search = (q: string) => findPeopleIds(ctx, { ...emptyFilter(), terms: searchTerms(q) });
	for (const q of ["Pacific", "藍海"])
		expect(new Set(await search(q))).toEqual(new Set([a.id, b.id, d.id]));
	await undoMergeOrganizations(ctx, org(a), actor, op.mergeId);
	expect(await search("Pacific")).toEqual([a.id]);
	expect(new Set(await search("藍海"))).toEqual(new Set([b.id, d.id]));
});

it("chains longer than fifty and ordinary edits", async () => {
	const a = await add("One", "Alpha");
	const ordinary = await savePerson(
		ctx,
		a.id,
		{ edit: editFromDetail(a), baseUpdatedAt: a.updatedAt },
		actor,
	);
	expect(editFromDetail(ordinary)).toEqual(editFromDetail(a));
	let last = org(a);
	for (let i = 0; i < 52; i++) {
		const b = await saveOrganization(
			ctx,
			null,
			{
				name: { local: "", latin: `Kept${i}` },
				kind: "company",
				note: "",
				website: "",
				baseUpdatedAt: null,
			},
			actor,
		);
		await mergeOrganizations(ctx, b.id, last, actor);
		last = b.id;
	}
	expect((await getOrganization(ctx.db, org(a))).id).toBe(last);
	expect(org(await add("Four", "Alpha", "", org(a)))).toBe(last);
	const bytes = Buffer.from("Name,Company\nFive,Alpha");
	const p = await previewImport(ctx, bytes);
	expect(p.contacts[0]?.summary.roles[0]?.organizationMatch?.id).toBe(last);
	const r = await applyImport(
		ctx,
		bytes,
		{ fileSha256: p.fileSha256, decisions: [{ position: 1, action: "new" }] },
		actor,
	);
	expect(org(await get(required(r.created[0]?.personId)))).toBe(last);
});

function countStatements() {
	const counts = { queries: 0, updates: 0, writes: 0, updatedPeople: 0 };
	const people = new Set<object>();
	const db = ctx.db.withPlugin({
		transformQuery({ node, queryId }) {
			counts.queries++;
			if (node.kind !== "SelectQueryNode") counts.writes++;
			if (node.kind === "UpdateQueryNode") {
				counts.updates++;
				if (node.table && TableNode.is(node.table) && node.table.table.identifier.name === "person")
					people.add(queryId);
			}
			return node;
		},
		async transformResult({ result, queryId }) {
			if (people.has(queryId)) counts.updatedPeople += Number(result.numAffectedRows);
			return result;
		},
	});
	return { ctx: { ...ctx, db }, counts };
}

it.each([false, true])(
	"batches search writes for 401 keeper members (name filled: %s)",
	async (fill) => {
		const a = await add("One", "Alpha", fill ? "甲方" : "");
		const b = await add("Two", "Bravo");
		const bytes = Buffer.from(
			["Name,Company", ...Array.from({ length: 400 }, (_, i) => `Added${i},Bravo`)].join("\n"),
		);
		const p = await previewImport(ctx, bytes);
		const r = await applyImport(
			ctx,
			bytes,
			{
				fileSha256: p.fileSha256,
				decisions: p.contacts.map(({ position }) => ({ position, action: "new" })),
			},
			actor,
		);
		expect(r.created).toHaveLength(400);
		const merging = countStatements();
		const op = await mergeOrganizations(merging.ctx, org(b), org(a), actor);
		const undoing = countStatements();
		await undoMergeOrganizations(undoing.ctx, org(a), actor, op.mergeId);
		for (const { counts } of [merging, undoing]) {
			expect(counts.queries).toBeLessThan(50);
			expect(counts.updates).toBeLessThanOrEqual(fill ? 7 : 4);
			expect(counts.updatedPeople).toBe(fill ? 402 : 1);
		}
		const version = (await get(b.id)).updatedAt;
		if (fill) expect(Date.parse(version)).toBeGreaterThan(Date.parse(b.updatedAt));
		else expect(version).toBe(b.updatedAt);
		const [fresh] = await personSearchRows(ctx.db, [b.id]);
		expect(
			(
				await ctx.db
					.selectFrom("person")
					.select("search_text")
					.where("id", "=", b.id)
					.executeTakeFirstOrThrow()
			).search_text,
		).toBe(fresh?.search_text);
	},
);

it("undo cannot steal a role moved back by another live merge", async () => {
	const a = await add("One", "Alpha"),
		b = await add("Two", "Bravo"),
		d = await add("Three", "Delta");
	const another = await add("Four", "Alpha");
	const first = await merge(a, b);
	const current = await get(a.id);
	const edit = editFromDetail(current);
	required(edit.identities[0]).organizationId = org(d);
	await savePerson(ctx, a.id, { edit, baseUpdatedAt: current.updatedAt }, actor);
	expect(org(await get(a.id))).toBe(org(d));
	const second = await merge(d, b);
	expect(second.identityIds).toContain(required(a.identities[0]).id);
	const tracked = countStatements();
	await expect(
		undoMergeOrganizations(tracked.ctx, org(a), actor, first.mergeId),
	).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "organization_role_changed" },
	});
	expect(tracked.counts.writes).toBe(0);
	expect(org(await get(another.id))).toBe(org(b));
	expect(org(await get(a.id))).toBe(org(b));
	await undoMergeOrganizations(ctx, org(d), actor, second.mergeId);
	expect(org(await get(a.id))).toBe(org(d));
});

it("folding a legacy role resolves its stored organization", async () => {
	const a = await add("One", "Alpha"),
		b = await add("Two", "Bravo"),
		c = await add("Three", "Charlie");
	await merge(a, b);
	await merge(b, c);
	const edit = person(
		{ latin: "Four" },
		{ identities: [identity({}, [{ latin: "Lead" }]), identity({ latin: "Charlie" }, [])] },
	);
	const p = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
	const kept = required(p.identities[0]).id,
		folded = required(p.identities[1]).id;
	// This is the one-hop result written by the shipped draft path.
	for (const [target, source] of [
		[kept, folded],
		[folded, kept],
	] as const) {
		// Exercise both the incoming organization and one already on the kept role.
		await ctx.db
			.updateTable("identity")
			.set({ organization_id: org(b) })
			.where("id", "=", folded)
			.execute();
		const result = await mergeIdentities(
			ctx,
			p.id,
			target,
			source,
			actor,
			(await get(p.id)).updatedAt,
		);
		const after = await get(p.id);
		expect(org(after)).toBe(org(c));
		await undoMergeIdentities(ctx, p.id, source, actor, after.updatedAt, result.mergeId);
		const restored = await get(p.id);
		expect(restored.identities.find((r) => r.id === folded)?.organization?.id).toBe(org(c));
	}
});

it("import preview and person merge agree for a distinct native organization", async () => {
	const base = await add("One", "Grove");
	const incoming = structuredClone(base);
	required(required(incoming.identities[0]).organization).kind = "academic";
	required(incoming.identities[0]).titles = [
		{
			id: "t",
			title: { local: "", latin: "Professor" },
			isCurrent: true,
			sourceCardId: null,
		},
	];
	const bytes = Buffer.from(toCsv([incoming]));
	const p = await previewImport(ctx, bytes);
	expect(p.contacts[0]?.summary.roles[0]?.organizationMatch).toBeUndefined();
	const r = await applyImport(
		ctx,
		bytes,
		{ fileSha256: p.fileSha256, decisions: [{ position: 1, action: "merge", personId: base.id }] },
		actor,
	);
	expect(r.failed).toEqual([]);
	const result = await get(base.id);
	expect(
		result.identities.map((i) => [i.organization?.kind, i.titles.map((t) => t.title.latin)]),
	).toEqual([
		["company", []],
		["academic", ["Professor"]],
	]);
});

it("undo rejects a deleted role id reused on another person", async () => {
	const a = await add("One", "Alpha"),
		b = await add("Two", "Bravo");
	const first = await merge(a, b);
	const current = await get(a.id);
	const edit = editFromDetail(current);
	edit.identities = [];
	await savePerson(ctx, a.id, { edit, baseUpdatedAt: current.updatedAt }, actor);
	const oldId = required(a.identities[0]).id;
	const client = await signedInApp(rt);
	const submitted = person(
		{ latin: "New" },
		{
			identities: [
				identity({ latin: "Bravo" }, [{ latin: "Director" }], {
					id: oldId,
					organizationId: org(b),
				}),
			],
		},
	);
	const response = await client.request("/api/people", {
		method: "POST",
		body: JSON.stringify({ edit: submitted, baseUpdatedAt: null }),
	});
	expect(response.status).toBe(201);
	const newcomer = personDetailSchema.parse(await response.json());
	expect(newcomer.identities[0]?.titles[0]?.title.latin).toBe("Director");
	const newId = required(newcomer.identities[0]).id;
	expect(newId).not.toBe(oldId);
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
	});
	// Also model a replacement already saved by a previous release, at the same timestamp.
	await ctx.db.deleteFrom("identity_title").where("identity_id", "=", newId).execute();
	await ctx.db.updateTable("identity").set({ id: oldId }).where("id", "=", newId).execute();
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "organization_role_changed" },
	});
	expect(org(await get(newcomer.id))).toBe(org(b));
});

it("one oversized matched contact does not block a valid import", async () => {
	await add("One", "Grove");
	const bytes = Buffer.from(
		[
			"BEGIN:VCARD",
			"VERSION:3.0",
			"FN:Many",
			...Array(101).fill("ORG:Grove"),
			"END:VCARD",
			"BEGIN:VCARD",
			"VERSION:3.0",
			"FN:Valid",
			"ORG:River",
			"END:VCARD",
			"",
		].join("\r\n"),
	);
	const p = importPreviewSchema.parse(await previewImport(ctx, bytes));
	expect(p.contacts[0]?.summary.roles.length).toBe(101);
	expect(
		p.contacts.every((row) => row.candidates.length === 0 && row.duplicatePosition === null),
	).toBe(true);
	const decisions = p.contacts.map((row) =>
		importDecision(row, undefined, { 100: { id: "other", name: { local: "", latin: "Other" } } }),
	);
	const request = {
		file: new File([bytes], "test.vcf"),
		encoding: p.encoding,
		fileSha256: p.fileSha256,
	};
	const validated = importApplyRequestSchema.parse({ ...request, decisions });
	expect(validated.decisions).toEqual([
		{ position: 1, action: "new" },
		{ position: 2, action: "new" },
	]);
	const r = await applyImport(ctx, bytes, validated, actor);
	expect(r.created.map((c) => c.position)).toEqual([2]);
	expect(r.failed.map((c) => c.position)).toEqual([1]);
});

it("preflights the last undo batch before writing", async () => {
	const a = await add("One", "Alpha"),
		b = await add("Two", "Bravo");
	const bytes = Buffer.from(
		["Name,Company", ...Array.from({ length: 400 }, (_, i) => `Added${i},Alpha`)].join("\n"),
	);
	const p = await previewImport(ctx, bytes);
	await applyImport(
		ctx,
		bytes,
		{
			fileSha256: p.fileSha256,
			decisions: p.contacts.map(({ position }) => ({ position, action: "new" })),
		},
		actor,
	);
	const op = await merge(a, b);
	expect(op.identityIds).toHaveLength(401);
	const missing = await ctx.db
		.selectFrom("identity")
		.select("person_id")
		.where("id", "=", required(op.identityIds[400]))
		.executeTakeFirstOrThrow();
	const previous = await get(missing.person_id);
	const edit = editFromDetail(previous);
	edit.identities = [];
	await savePerson(ctx, previous.id, { edit, baseUpdatedAt: previous.updatedAt }, actor);
	const tracked = countStatements();
	await expect(
		undoMergeOrganizations(tracked.ctx, org(a), actor, op.mergeId),
	).rejects.toMatchObject({ code: "conflict", details: { reason: "organization_role_changed" } });
	expect(tracked.counts.writes).toBe(0);
});

it("default organization matches keep valid uploads within the configured limit", async () => {
	rt.config.maxUploadBytes = 1024 * 1024;
	const client = await signedInApp(rt);
	await add("One", "Grove");
	const text = [
		"Name,Company,Note",
		...Array.from({ length: 1000 }, (_, i) => `Member${i},Grove,${"a".repeat(970)}`),
	].join("\n");
	const file = new File([text], "book.csv");
	const form = new FormData();
	form.set("file", file);
	const preview = await client.request("/api/import/preview", { method: "POST", body: form });
	expect(preview.status).toBe(200);
	const p = importPreviewSchema.parse(await preview.json());
	expect(
		p.contacts.every((row) => row.candidates.length === 0 && row.duplicatePosition === null),
	).toBe(true);
	form.set("fileSha256", p.fileSha256);
	form.set("encoding", p.encoding);
	const decisions = p.contacts.map((row) => importDecision(row));
	expect(decisions).toEqual(p.contacts.map(({ position }) => ({ position, action: "new" })));
	form.set("decisions", JSON.stringify(decisions));
	const request = new Request("http://localhost/api/import/apply", { method: "POST", body: form });
	const body = await request.arrayBuffer();
	expect(body.byteLength).toBeLessThan(rt.config.maxUploadBytes);
	const response = await client.request("/api/import/apply", {
		method: "POST",
		headers: {
			"content-type": request.headers.get("content-type") ?? "",
			"content-length": String(body.byteLength),
		},
		body,
	});
	expect(response.status).toBe(200);
	expect(importReportSchema.parse(await response.json()).created).toHaveLength(1000);
});

it("a missing selection survives import report validation as a structured reason", async () => {
	const selected = await saveOrganization(
		ctx,
		null,
		{
			name: { local: "範例", latin: "" },
			kind: "company",
			website: "",
			note: "",
			baseUpdatedAt: null,
		},
		actor,
	);
	const bytes = Buffer.from("Name,Company\nNew,範例");
	const p = await previewImport(ctx, bytes);
	expect(p.contacts[0]?.summary.roles[0]?.organizationMatch?.id).toBe(selected.id);
	await deleteOrganization(ctx, selected.id, actor);
	const r = await applyImport(
		ctx,
		bytes,
		{
			fileSha256: p.fileSha256,
			decisions: [{ position: 1, action: "new", organizationIds: [selected.id] }],
		},
		actor,
	);
	expect(r.created).toEqual([]);
	expect(importReportSchema.parse(r).failed[0]).toMatchObject({
		position: 1,
		reason: "organization_missing",
	});
});

it("rejects a stale operation after undo and remerge", async () => {
	const a = await add("One", "Alpha"),
		b = await add("Two", "Bravo");
	const first = await merge(a, b);
	await undoMergeOrganizations(ctx, org(a), actor, first.mergeId);
	const second = await merge(a, b);
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
	});
	expect(org(await get(a.id))).toBe(org(b));
	await undoMergeOrganizations(ctx, org(a), actor, second.mergeId);
	expect(org(await get(a.id))).toBe(org(a));
});

it("allows undo after unrelated edits and a chain of person merges", async () => {
	const a = await add("One", "Alpha");
	const b = await add("Two", "Bravo");
	const c = await add("Three", "Charlie");
	const d = await add("Four", "Delta");
	const first = await merge(a, b);
	const current = await get(a.id);
	const edit = editFromDetail(current);
	required(edit.identities[0]).note = "Keep this edit";
	await savePerson(ctx, a.id, { edit, baseUpdatedAt: current.updatedAt }, actor);
	await mergePeople(ctx, c.id, a.id, actor);
	await mergePeople(ctx, d.id, c.id, actor);
	await undoMergeOrganizations(ctx, org(a), actor, first.mergeId);
	expect((await get(d.id)).identities.find((r) => r.id === a.identities[0]?.id)).toMatchObject({
		organization: { id: org(a) },
		note: "Keep this edit",
	});
});

it("refuses a manual reassignment away and back even within one clock tick", async () => {
	const a = await add("One", "Alpha");
	const b = await add("Two", "Bravo");
	const d = await add("Three", "Delta");
	const first = await merge(a, b);
	for (const destination of [d, b]) {
		const current = await get(a.id);
		const edit = editFromDetail(current);
		required(edit.identities[0]).organizationId = org(destination);
		await savePerson(ctx, a.id, { edit, baseUpdatedAt: current.updatedAt }, actor);
	}
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "organization_role_changed" },
	});
});

it("refuses an older merge without assignment history or a role with another creation time", async () => {
	const a = await add("One", "Alpha");
	const b = await add("Two", "Bravo");
	const { assignments, ...first } = await merge(a, b);
	expect(assignments).toHaveLength(1);
	await ctx.db
		.updateTable("identity")
		.set({ created_at: "2026-12-27T12:00:01.000Z" })
		.where("id", "=", required(first.identityIds[0]))
		.execute();
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "organization_role_changed" },
	});
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(first) })
		.where("group_id", "=", first.mergeId)
		.where("action", "=", "merge_organization")
		.execute();
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "organization_assignments_unknown" },
	});
});

it("keeps ambiguous historical names and conflicting translations separate on native import", async () => {
	const a = await add("One", "Bravo", "甲方");
	const c = await add("Two", "Charlie");
	const d = await add("Three", "Delta");
	await merge(a, c);
	const b = await add("Four", "Bravo", "乙方");
	await merge(b, d);
	const source = structuredClone(a);
	const organization = required(required(source.identities[0]).organization);
	for (const local of ["丙方", ""]) {
		organization.name.local = local;
		const bytes = Buffer.from(toCsv([source]));
		const preview = await previewImport(ctx, bytes);
		expect(preview.contacts[0]?.summary.roles[0]?.organizationMatch).toBeUndefined();
		const result = await applyImport(
			ctx,
			bytes,
			{ fileSha256: preview.fileSha256, decisions: [{ position: 1, action: "new" }] },
			actor,
		);
		const saved = await get(required(result.created[0]?.personId));
		expect(saved.identities[0]?.organization?.name).toEqual({ local, latin: "Bravo" });
		expect([org(c), org(d)]).not.toContain(org(saved));
	}
});

it("sends only changed organization selections in file order", async () => {
	const original = await add("One", "Grove");
	const other = await add("Two", "Bay");
	const bytes = Buffer.from(
		"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Three\r\nORG:Grove\r\nORG:Grove\r\nORG:Grove\r\nEND:VCARD\r\n",
	);
	const preview = await previewImport(ctx, bytes);
	const row = required(preview.contacts[0]);
	const same = row.summary.roles[0]?.organizationMatch;
	const selected = { id: org(other), name: { local: "", latin: "Bay" } };
	expect(importDecision(row, "new", { 0: same })).toEqual({ position: 1, action: "new" });
	expect(importDecision(row, "skip", { 1: selected })).toEqual({ position: 1, action: "skip" });
	const decision = importDecision(row, "new", { 0: same, 1: selected, 2: undefined });
	expect(decision).toEqual({ position: 1, action: "new", organizationIds: [null, org(other)] });
	const report = await applyImport(
		ctx,
		bytes,
		{ fileSha256: preview.fileSha256, decisions: [decision] },
		actor,
	);
	const saved = await get(required(report.created[0]?.personId));
	expect(saved.identities.map((role) => role.organization?.id)).toEqual([
		org(original),
		org(other),
		org(original),
	]);
});
