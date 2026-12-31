import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { draft, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { googleFixture } from "../../../test/helpers/google.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { googleImportJobSchema } from "../../shared/api.ts";
import { reviewSubject } from "../../shared/review.ts";
import { createCard, saveCardRelationship } from "../domain/cards.ts";
import { confirmCard } from "../domain/confirm.ts";
import { applyFaceDecision } from "../domain/faces.ts";
import * as imports from "../domain/import.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import {
	mergeOrganizations,
	mergePeople,
	undoMergeOrganizations,
	undoMergePeople,
} from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { askReviewItem } from "../domain/review.ts";
import { TAG_JOBS, tagJobKey } from "../domain/tag-suggest.ts";
import { bulkTag, deleteTag } from "../domain/tags.ts";
import { applyWallet, checkWalletRequest, walletStatus } from "../import/wallet/apply.ts";
import { previewWallet } from "../import/wallet/preview.ts";
import * as queue from "../jobs/queue.ts";
import { readGooglePreview } from "./import.ts";
import { cancelSend, googleWorker, queueGoogleImport } from "./jobs.ts";

const fixture = googleFixture({ restoreMocks: true });
const actor = "owner";
const address = "orchid@example.test";
const gone = { position: 1, personId: null, reason: "deleted" };
const erase = (id: string) => deletePerson(fixture().ctx, id, { deleteCards: false }, actor);
const merge = (personId: string) => ({ action: "merge" as const, personId, position: 1 });
const create = { action: "new" as const, position: 1 };
const work = () => googleWorker(fixture().ctx).idle();
async function preview() {
	const { ctx } = fixture();
	await queueGoogleImport(ctx, null);
	await work();
	return readGooglePreview(ctx.db);
}
async function report(id: string) {
	const response = await fixture().client.request(`/api/google/import/jobs/${id}`);
	expect(response.status).toBe(200);
	return googleImportJobSchema.parse(await response.json());
}
async function setup() {
	const { ctx, control, connect } = fixture();
	await connect();
	const original = await savePerson(
		ctx,
		null,
		{
			baseUpdatedAt: null,
			edit: person(
				{ latin: "Orchid Fiction" },
				{
					contacts: [contact("email", address)],
					identities: [identity({ latin: "Fictional Orbit" }, [{ latin: "Designer" }])],
					tags: [{ name: "Fictional tag", source: "user", category: "custom" }],
				},
			),
		},
		actor,
	);
	control.google.edit("people/orchid", {
		names: [{ givenName: "Orchid", familyName: "Fiction" }],
		emailAddresses: [{ value: address }],
	});
	const { previewId, contacts } = await preview();
	expect(contacts[0]?.candidates).toMatchObject([{ personId: original.id }]);
	return { original, previewId };
}

it("removes deleted candidates and fails both queued and resubmitted stale Google merges", async () => {
	const { ctx, client } = fixture();
	const { original, previewId } = await setup();
	const input = { previewId, decisions: [merge(original.id)] };
	const { id } = await queueGoogleImport(ctx, input);
	await erase(original.id);
	expect(
		JSON.stringify(await ctx.db.selectFrom("google_import").selectAll().execute()),
	).not.toContain(original.id);
	expect((await queue.getJob(ctx.db, id)).payload).toEqual({
		previewId,
		decisions: [{ action: "merge", ...gone }],
	});
	await work();
	expect(await report(id)).toMatchObject({ status: "failed", reason: "google_import_stale" });
	expect((await readGooglePreview(ctx.db)).contacts[0]?.candidates).toEqual([]);
	const jobs = () => ctx.db.selectFrom("job").selectAll().orderBy("id").execute();
	const before = await jobs();
	const stale = await client.request("/api/google/import/apply", {
		method: "POST",
		body: JSON.stringify(input),
	});
	expect(stale.status).toBe(409);
	expect(await stale.json()).toMatchObject({
		error: { details: { reason: "google_import_stale" } },
	});
	expect(await jobs()).toEqual(before);
	expect(JSON.stringify(before)).not.toContain(original.id);
});

it("keeps both merge positions when the first target is deleted before Google acknowledgement", async () => {
	const { ctx, control } = fixture();
	const { original } = await setup();
	const second = await savePerson(
		ctx,
		null,
		{
			baseUpdatedAt: null,
			edit: person(
				{ latin: "Fern Fiction" },
				{ contacts: [contact("email", "fern@example.test")] },
			),
		},
		actor,
	);
	control.google.edit("people/fern", { emailAddresses: [{ value: "fern@example.test" }] });
	const { previewId } = await preview();
	const other = { ...merge(second.id), position: 2 };
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [merge(original.id), other],
	});
	const complete = queue.completeJob;
	using ack = vi.spyOn(queue, "completeJob").mockImplementationOnce(async (...args) => {
		await erase(original.id);
		return complete(...args);
	});
	await work();
	expect(ack).toHaveBeenCalledOnce();
	expect((await queue.getJob(ctx.db, id)).payload).toEqual({
		previewId,
		decisions: [{ action: "merge", ...gone }, other],
	});
	expect(await report(id)).toMatchObject({
		status: "done",
		saved: 2,
		report: { merged: [gone, { position: 2, personId: second.id }] },
	});
	expect(control.google.contacts.has("people/orchid")).toBe(true);
});

it("keeps the redacted Google checkpoint when acknowledgement races deletion of an absorbed contact", async () => {
	const { ctx, control } = fixture();
	const { original } = await setup();
	control.google.edit("people/fern", { names: [{ familyName: "Fictional Fern" }] });
	const { previewId } = await preview();
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [create, { ...create, position: 2 }],
	});
	const complete = queue.completeJob;
	using ack = vi.spyOn(queue, "completeJob").mockImplementationOnce(async (...args) => {
		const { person_id: personId } = await ctx.db
			.selectFrom("google_link")
			.select("person_id")
			.where("resource_name", "=", "people/orchid")
			.executeTakeFirstOrThrow();
		await mergePeople(ctx, original.id, personId, actor);
		await erase(original.id);
		return complete(...args);
	});
	await work();
	expect(ack).toHaveBeenCalledOnce();
	expect(await report(id)).toMatchObject({
		status: "done",
		report: {
			created: [gone, { position: 2, personId: expect.any(String) }],
			merged: [],
			skipped: [],
			failed: [],
		},
	});
});

it.each(["new", "merge"])(
	"retries a committed Google %s checkpoint after deletion without recreating the contact",
	async (action) => {
		const { ctx, advance } = fixture();
		const { original, previewId } = await setup();
		const { id } = await queueGoogleImport(ctx, {
			previewId,
			decisions: [action === "merge" ? merge(original.id) : create],
		});
		using save = vi
			.spyOn(imports, "reportSave")
			.mockRejectedValueOnce(new Error("Interrupted after saving"));
		await work();
		expect(save).toHaveBeenCalledOnce();
		expect((await queue.getJob(ctx.db, id)).status).toBe("queued");
		const saved = async () =>
			JSON.parse(
				(await ctx.db.selectFrom("google_import").select("saved_json").executeTakeFirstOrThrow())
					.saved_json ?? "null",
			);
		const { personId } = await saved();
		await erase(personId);
		expect(await saved()).toEqual({
			applyId: id,
			personId: null,
			reason: "deleted",
			notice: null,
			created: action === "new",
		});
		advance(5001);
		await work();
		expect(await report(id)).toMatchObject({
			status: "done",
			report: {
				created: action === "new" ? [gone] : [],
				merged: action === "merge" ? [gone] : [],
				skipped: [],
				failed: [],
			},
		});
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
	},
);

it("counts cancelled merges after erasure and keeps the link notice without restoring deleted IDs", async () => {
	const { ctx, control, advance } = fixture();
	const { original } = await setup();
	control.google.edit("people/second", { emailAddresses: [{ value: address }] });
	control.google.edit("people/fern", { names: [{ familyName: "Fictional Fern" }] });
	const { previewId } = await preview();
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [
			merge(original.id),
			{ ...merge(original.id), position: 2 },
			{ ...create, position: 3 },
		],
	});
	const record = imports.reportSave;
	using save = vi
		.spyOn(imports, "reportSave")
		.mockImplementationOnce(record)
		.mockRejectedValueOnce(new Error("Interrupted after second merge"));
	await work();
	expect(save).toHaveBeenCalledTimes(2);
	expect((await queue.getJob(ctx.db, id)).status).toBe("queued");
	const start = control.requests.length;
	await cancelSend(ctx);
	await erase(original.id);
	// Losing the acknowledgement after the preview is consumed must replay
	// the same redacted report, even though the payload still says "cancel".
	using ack = vi
		.spyOn(queue, "completeJob")
		.mockRejectedValueOnce(new Error("Lost acknowledgement"));
	advance(5001);
	await work();
	expect(await report(id)).toEqual({ status: "queued" });
	advance(20001);
	await work();
	expect(ack).toHaveBeenCalledTimes(2);
	expect(ack.mock.calls[1]?.[4]).toEqual(ack.mock.calls[0]?.[4]);
	expect(control.requests.slice(start)).toEqual([]);
	expect(await report(id)).toEqual({
		status: "done",
		cancelled: true,
		saved: 2,
		report: {
			created: [],
			merged: [gone, { ...gone, position: 2 }],
			notices: [{ position: 2, reason: "person_linked" }],
			skipped: [3],
			failed: [],
		},
	});
	expect(JSON.stringify(await queue.getJob(ctx.db, id))).not.toContain(original.id);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
});

async function mergeFiles(personId: string) {
	const { ctx, runtime } = fixture();
	const decisions = [merge(personId)];
	for (const text of [
		"Name,Email\r\nOrchid Fiction,orchid@example.test",
		"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Orchid Fiction\r\nEMAIL:orchid@example.test\r\nEND:VCARD\r\n",
	]) {
		const bytes = Buffer.from(text);
		const { fileSha256 } = await imports.previewImport(ctx, bytes);
		const report = await imports.applyImport(ctx, bytes, { fileSha256, decisions }, actor);
		expect(report.merged).toEqual([{ position: 1, personId }]);
	}
	const path = join(runtime.dataDir, "orchid.json");
	await writeFile(path, JSON.stringify([{ fn: "Orchid Fiction" }]));
	const { signal } = new AbortController();
	const file = await previewWallet(ctx, path, "orchid.json", {}, signal);
	try {
		const status = walletStatus(1, "running");
		await applyWallet(
			ctx,
			file,
			checkWalletRequest(file, { rest: "skip", decisions }),
			actor,
			signal,
			status,
		);
		expect(status.counts.contactsMerged).toBe(1);
	} finally {
		await file.close();
	}
}

// Inspect the live database catalog so adding a column or table cannot silently
// shorten the audit. Only the deletion event's entity_id may match.
async function references(id: string) {
	const {
		ctx: { db },
	} = fixture();
	const found: string[] = [];
	for (const table of await db.introspection.getTables({ withInternalKyselyTables: true })) {
		const columns = table.columns.filter((c) => /text|char/i.test(c.dataType));
		if (!columns.length) continue;
		const name = table.schema ? sql.id(table.schema, table.name) : sql.id(table.name);
		const { rows } = await sql<Record<string, string | null>>`select * from ${name}`.execute(db);
		for (const row of rows)
			for (const column of columns) {
				if (!row[column.name]?.includes(id)) continue;
				if (
					table.name === "change_log" &&
					column.name === "entity_id" &&
					row.entity_type === "person" &&
					row.action === "delete"
				)
					found.push("change_log.person.delete.entity_id");
				else found.push(`${table.name}.${column.name}`);
			}
	}
	return found;
}

it("searches every table's text columns after a finished merge, preview, jobs and shared history", async () => {
	const { ctx, control } = fixture();
	const { original, previewId } = await setup();
	const { id: personId } = original;
	const { id } = await queueGoogleImport(ctx, { previewId, decisions: [merge(personId)] });
	await work();
	expect((await report(id)).report?.merged).toEqual([{ position: 1, personId }]);
	await mergeFiles(personId);
	const other = await savePerson(
		ctx,
		null,
		{
			baseUpdatedAt: null,
			edit: person(
				{ latin: "Fictional Iris" },
				{
					identities: [identity({ latin: "Fictional Quasar" }, [{ latin: "Artist" }])],
					contacts: [contact("email", address)],
				},
			),
		},
		actor,
	);
	await mergePeople(ctx, other.id, personId, actor);
	await undoMergePeople(ctx, personId, actor);
	const org = original.identities[0]?.organization?.id;
	const keeper = other.identities[0]?.organization?.id;
	expect.assert(org && keeper);
	await mergeOrganizations(ctx, keeper, org, actor);
	const card = await createCard(ctx, { front: await renderTestCard() });
	await saveCardRelationship(ctx, card.id, relationship({ introducerPersonId: personId }), actor);
	await saveCardRelationship(ctx, card.id, relationship(), actor);
	await confirmCard(
		ctx,
		card.id,
		{
			draft: draft({ latin: "Orchid Fiction" }, []),
			personId,
			isSelf: false,
			faceIds: [],
			baseUpdatedAt: null,
			relationship: relationship(),
		},
		actor,
	);
	const introduced = await createCard(ctx, { front: await renderTestCard() });
	await saveCardRelationship(
		ctx,
		introduced.id,
		relationship({ introducerPersonId: personId }),
		actor,
	);
	await insertFace(ctx, embedding({ 1: 1 }), { personId });
	const face = await insertFace(ctx, embedding({ 1: 1 }));
	await applyFaceDecision(ctx, face, { action: "assign", personId }, actor);
	const rejected = await insertFace(ctx, embedding({ 1: 1 }));
	await applyFaceDecision(
		ctx,
		rejected,
		{ action: "reject", personIds: [personId, other.id] },
		actor,
	);
	const tag = original.tags[0];
	expect.assert(tag);
	await deleteTag(ctx, tag.id, actor);
	await bulkTag(ctx, [personId], { name: "Fictional orbit", category: "custom" }, "add", actor);
	const at = ctx.now().toISOString();
	await askReviewItem(ctx.db, at, {
		kind: "duplicate_person",
		subjectKey: reviewSubject.duplicatePair(personId, other.id),
		personId,
		payload: {
			scope: "pair",
			personIds: [personId, other.id],
			reasons: ["email"],
			faceSimilarity: null,
		},
	});
	await queue.enqueueJob(ctx.db, at, {
		kind: TAG_JOBS.suggest,
		payload: { personId },
		dedupeKey: tagJobKey(personId),
	});
	const legacy = await queue.enqueueJob(ctx.db, at, {
		kind: TAG_JOBS.suggest,
		payload: { personId: other.id },
		dedupeKey: tagJobKey(other.id),
	});
	await ctx.db
		.updateTable("job")
		.set({ status: "done", result_json: JSON.stringify({ personId, suggested: 1 }) })
		.where("id", "=", legacy.id)
		.execute();
	control.google.edit("people/again", { emailAddresses: [{ value: address }] });
	const pending = await preview();
	expect(pending.contacts[0]?.candidates.map((c) => c.personId).sort()).toEqual(
		[other.id, personId].sort(),
	);
	// Retain both an older completed report and a fresh partial checkpoint.
	await queueGoogleImport(ctx, { previewId: pending.previewId, decisions: [merge(personId)] });
	using interrupted = vi
		.spyOn(imports, "reportSave")
		.mockRejectedValueOnce(new Error("Interrupted after saving"));
	await work();
	expect(interrupted).toHaveBeenCalledOnce();
	expect(await references(personId)).toEqual(
		expect.arrayContaining([
			"job.payload_json",
			"job.result_json",
			"job.dedupe_key",
			"google_import.summary_json",
			"google_import.saved_json",
			"change_log.before_json",
			"change_log.after_json",
			"face.person_id",
			"person_photo.person_id",
			"face_rejection.person_id",
			"person_tag.person_id",
			"review_item.person_id",
			"review_item.subject_key",
			"review_item.payload_json",
			"identity.person_id",
			"contact_point.person_id",
			"card.person_id",
			"card.introducer_person_id",
			"google_link.person_id",
		]),
	);
	await erase(personId);
	expect(await references(personId)).toEqual(["change_log.person.delete.entity_id"]);
	await expect(queue.getJob(ctx.db, legacy.id)).resolves.toMatchObject({
		status: "done",
		payload: { personId: other.id },
		dedupeKey: tagJobKey(other.id),
		result: { suggested: 1 },
	});
	expect((await readGooglePreview(ctx.db)).contacts[0]?.candidates.map((c) => c.personId)).toEqual([
		other.id,
	]);
	expect((await queue.getJob(ctx.db, id)).payload).toEqual({
		previewId,
		decisions: [{ ...gone, action: "merge" }],
	});
	expect((await report(id)).report).toMatchObject({
		merged: [gone],
		created: [],
		failed: [],
		skipped: [],
	});
	await expect(undoMergeOrganizations(ctx, org, actor)).rejects.toMatchObject({
		details: { reason: "organization_role_changed" },
	});
});
