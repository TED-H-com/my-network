import { afterEach, beforeEach, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { importPreviewSchema } from "../../shared/api.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { AppContext } from "../context.ts";
import { toCsv } from "../export/csv.ts";
import { createCard, saveCardDraft } from "./cards.ts";
import { confirmCard, previewConfirm } from "./confirm.ts";
import { applyImport, previewImport } from "./import.ts";
import {
	mergeIdentities,
	mergeOrganizations,
	undoMergeIdentities,
	undoMergeOrganizations,
} from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { personSearchRows } from "./people-read.ts";

const actor = "owner";
let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date("2026-12-27T12:00:00Z") });
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

function member(
	latin: string,
	name: { latin?: string; local?: string },
	organizationId: string | null = null,
) {
	const edit = person({ latin }, { identities: [identity(name, [], { organizationId })] });
	return savePerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
}
function org(p: PersonDetail) {
	const id = p.identities[0]?.organization?.id;
	expect.assert(id);
	return id;
}
const get = (id: string) => getPerson(ctx.db, id);
async function chain() {
	const a = await member("One", { latin: "Alpha" });
	const b = await member("Two", { latin: "Bravo" });
	const c = await member("Three", { latin: "Charlie" });
	async function merge() {
		const first = await mergeOrganizations(ctx, org(b), org(a), actor);
		const second = await mergeOrganizations(ctx, org(c), org(b), actor);
		return { first, second };
	}
	return { a, b, c, merge };
}

async function state() {
	return {
		organizations: await ctx.db.selectFrom("organization").selectAll().orderBy("id").execute(),
		roles: await ctx.db.selectFrom("identity").selectAll().orderBy("id").execute(),
		people: await ctx.db.selectFrom("person").selectAll().orderBy("id").execute(),
		history: await ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute(),
	};
}

it("offers and undoes only the current organization merge when the first sorts last", async () => {
	const { a, b } = await chain();
	const first = await mergeOrganizations(ctx, org(b), org(a), actor);
	await undoMergeOrganizations(ctx, org(a), actor);
	const extra = await member("Four", { latin: "Alpha" });
	const second = await mergeOrganizations(ctx, org(b), org(a), actor);
	await ctx.db
		.updateTable("change_log")
		.set({ id: newId() })
		.where("entity_type", "=", "merge")
		.where("group_id", "=", first.mergeId)
		.execute();
	const client = await signedInApp(runtime);
	const detail = await client.request(`/api/organizations/${org(a)}`);
	expect(await detail.json()).toMatchObject({ id: org(b), mergeId: second.mergeId });
	const before = await state();
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "stale_merge" },
	});
	expect(await state()).toEqual(before);
	await undoMergeOrganizations(ctx, org(a), actor, second.mergeId);
	for (const p of [a, b, extra]) expect(org(await get(p.id))).toBe(org(p));
});

it("pairs a legacy organization undo with the closest earlier merge", async () => {
	const { a, b } = await chain();
	const first = await mergeOrganizations(ctx, org(b), org(a), actor);
	await undoMergeOrganizations(ctx, org(a), actor);
	const second = await mergeOrganizations(ctx, org(b), org(a), actor);
	// The original pair stays in order, but both ids precede the clock rollback.
	const log = ctx.db.updateTable("change_log").where("entity_id", "=", org(a));
	await log.set({ id: newId() }).where("group_id", "=", first.mergeId).execute();
	await log
		.set({ id: newId(), after_json: null })
		.where("action", "=", "unmerge_organization")
		.execute();
	await undoMergeOrganizations(ctx, org(a), actor, second.mergeId);
	expect(org(await get(a.id))).toBe(org(a));
});

it("refuses out-of-order undo without writes and restores each role in reverse order", async () => {
	const { a, b, c, merge } = await chain();
	const { first, second } = await merge();
	const before = await state();
	await expect(undoMergeOrganizations(ctx, org(a), actor, first.mergeId)).rejects.toMatchObject({
		code: "conflict",
		message: expect.stringContaining("undo that merge first"),
	});
	expect(await state()).toEqual(before);
	await undoMergeOrganizations(ctx, org(b), actor, second.mergeId);
	await undoMergeOrganizations(ctx, org(a), actor, first.mergeId);
	for (const p of [a, b, c]) expect(org(await get(p.id))).toBe(org(p));
});

it.each(["removed", "reassigned"])(
	"refuses the whole undo if a recorded role was %s",
	async (change) => {
		const { a, b, c } = await chain();
		const other = await member("Another", { latin: "Alpha" });
		const { mergeId } = await mergeOrganizations(ctx, org(b), org(a), actor);
		const current = await get(other.id);
		const edit = editFromDetail(current);
		const role = edit.identities[0];
		expect.assert(role);
		if (change === "removed") edit.identities = [];
		else role.organizationId = org(c);
		await savePerson(ctx, current.id, { edit, baseUpdatedAt: current.updatedAt }, actor);
		const before = await state();
		await expect(undoMergeOrganizations(ctx, org(a), actor, mergeId)).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringContaining("role"),
		});
		expect(await state()).toEqual(before);
	},
);

async function checkSearch(changed: PersonDetail[], unchanged: PersonDetail[]) {
	const members = [...changed, ...unchanged];
	const rows = await personSearchRows(
		ctx.db,
		members.map((p) => p.id),
	);
	for (const p of members) {
		const fresh = rows.find((row) => row.id === p.id);
		expect.assert(fresh);
		const stored = await ctx.db
			.selectFrom("person")
			.select(["search_text", "updated_at"])
			.where("id", "=", p.id)
			.executeTakeFirstOrThrow();
		expect(stored.search_text).toBe(fresh.search_text);
		if (unchanged.includes(p)) expect(stored.updated_at).toBe(p.updatedAt);
		else expect(Date.parse(stored.updated_at)).toBeGreaterThan(Date.parse(p.updatedAt));
	}
}

it.each([{ local: "藍海" }, { latin: "Ocean" }])(
	"refreshes moved, existing and later members for keeper %j",
	async (name) => {
		const original = await member("First", name);
		const moved = await member("Second", { latin: "Pacific" });
		// When no name is filled, a stale index still needs refreshing.
		if (name.latin)
			await ctx.db
				.updateTable("person")
				.set({ search_text: "" })
				.where("id", "=", original.id)
				.execute();
		const { mergeId } = await mergeOrganizations(ctx, org(original), org(moved), actor);
		if (name.latin) await checkSearch([moved], [original]);
		else await checkSearch([original, moved], []);
		const later = await member("Third", name);
		if (name.latin)
			await ctx.db
				.updateTable("person")
				.set({ search_text: "" })
				.where("id", "=", later.id)
				.execute();
		const stale = await get(moved.id);
		const kept = await get(original.id);
		await undoMergeOrganizations(ctx, org(moved), actor, mergeId);
		if (name.latin) await checkSearch([stale], [kept, later]);
		else await checkSearch([kept, stale, later], []);
		await expect(
			savePerson(
				ctx,
				stale.id,
				{ edit: editFromDetail(stale), baseUpdatedAt: stale.updatedAt },
				actor,
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect(org(await get(moved.id))).toBe(org(moved));
	},
);

it("follows the full chain for saved drafts, automatic role links and person edits", async () => {
	const { a, c, merge } = await chain();
	const card = await createCard(ctx, { front: await renderTestCard() });
	const source = draft({ latin: "Fourth" }, [
		draftIdentity({ latin: "Alpha" }, [], { organizationId: org(a) }),
	]);
	await saveCardDraft(ctx, card.id, source);
	await merge();
	const result = await confirmCard(
		ctx,
		card.id,
		{
			draft: source,
			personId: null,
			baseUpdatedAt: null,
			relationship: relationship(),
			faceIds: [],
			isSelf: false,
		},
		actor,
	);
	expect(org(await get(result.personId))).toBe(org(c));
	expect(org(await member("Fifth", {}, org(a)))).toBe(org(c));
	const preview = await previewConfirm(ctx, card.id, {
		draft: source,
		personId: c.id,
		autoLink: true,
		isSelf: false,
	});
	expect(preview.draft.identities[0]).toMatchObject({
		organizationId: org(c),
		identityId: c.identities[0]?.id,
	});
});

it.each(["CSV", "native"])(
	"matches a former name in %s preview, batch creation and merge into a person",
	async (format) => {
		const { a, c, merge } = await chain();
		const bytes = Buffer.from(
			format === "CSV" ? "Name,Company,Job Title\nFourth,Alpha,Engineer" : toCsv([a]),
		);
		const { fileSha256 } = await previewImport(ctx, bytes);
		await merge();
		const created = await applyImport(
			ctx,
			bytes,
			{ fileSha256, decisions: [{ position: 1, action: "new" }] },
			actor,
		);
		expect(created.failed).toEqual([]);
		const saved = created.created[0];
		expect.assert(saved?.personId);
		expect(org(await get(saved.personId))).toBe(org(c));
		const preview = importPreviewSchema.parse(await previewImport(ctx, bytes));
		expect(preview.contacts[0]?.summary.roles[0]).toMatchObject({
			organization: { latin: "Alpha" },
			organizationMatch: { id: org(c), name: { latin: "Charlie" } },
		});
		const merged = await applyImport(
			ctx,
			bytes,
			{ fileSha256, decisions: [{ position: 1, action: "merge", personId: c.id }] },
			actor,
		);
		expect(merged.failed).toEqual([]);
		expect((await get(c.id)).identities.map((r) => r.organization?.id)).toEqual([org(c)]);
		expect(
			await ctx.db.selectFrom("organization").select("id").where("status", "=", "active").execute(),
		).toEqual([{ id: org(c) }]);
	},
);

it("honors a changed import match even when the selection is merged again", async () => {
	const { a, b, c } = await chain();
	const other = await member("Fourth", { latin: "Delta" });
	await mergeOrganizations(ctx, org(b), org(a), actor);
	const bytes = Buffer.from("Name,Company\nFifth,Alpha\nTwo,Alpha");
	const { fileSha256 } = await previewImport(ctx, bytes);
	await mergeOrganizations(ctx, org(other), org(c), actor);
	const report = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: [
				{ position: 1, action: "new", organizationIds: [org(c)] },
				{ position: 2, action: "merge", personId: b.id, organizationIds: [org(c)] },
			],
		},
		actor,
	);
	expect(report.failed).toEqual([]);
	const saved = report.created[0];
	expect.assert(saved?.personId);
	expect(org(await get(saved.personId))).toBe(org(other));
	expect((await get(b.id)).identities.map((r) => r.organization?.id)).toEqual([org(b), org(other)]);
});

it("resolves a saved organization when restoring a previously folded role", async () => {
	const { a, c, merge } = await chain();
	const edit = person(
		{ latin: "Fourth" },
		{
			identities: [identity({ latin: "Delta" }, []), identity({}, [], { organizationId: org(a) })],
		},
	);
	const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
	const [kept, folded] = saved.identities;
	expect.assert(kept && folded);
	const result = await mergeIdentities(ctx, saved.id, kept.id, folded.id, actor, saved.updatedAt);
	await merge();
	const current = await get(saved.id);
	await undoMergeIdentities(ctx, saved.id, folded.id, actor, current.updatedAt, result.mergeId);
	expect(
		(await get(saved.id)).identities.find((role) => role.id === folded.id)?.organization?.id,
	).toBe(org(c));
});

it("rejects a missing organization selection without creating a substitute on retry", async () => {
	const { c, merge } = await chain();
	await merge();
	const bytes = Buffer.from("Name,Company\nMissing,Unknown\nValid,Alpha");
	const { fileSha256 } = await previewImport(ctx, bytes);
	const result = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: [
				{ position: 1, action: "new", organizationIds: ["gone"] },
				{ position: 2, action: "new" },
			],
		},
		actor,
	);
	expect(result.failed).toMatchObject([
		{ position: 1, message: expect.stringContaining("organisation") },
	]);
	const saved = result.created[0];
	expect.assert(saved?.personId);
	expect(org(await get(saved.personId))).toBe(org(c));
	expect(
		await ctx.db.selectFrom("organization").select("id").where("status", "=", "active").execute(),
	).toEqual([{ id: org(c) }]);
});
