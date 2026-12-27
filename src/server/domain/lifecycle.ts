import type { ExpressionBuilder } from "kysely";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { type ExtractionStatus, GOOGLE_REVIEW_KINDS, isGoogleReview } from "../../shared/vocab.ts";
import { blobTransaction } from "../blobs/blobs.ts";
import { blobIsReferenced } from "../blobs/references.ts";
import type { AppContext } from "../context.ts";
import type { Database, Queryable } from "../db/schema.ts";
import { chunk, groupBy, inChunks } from "../db/util.ts";
import { fieldNames } from "../google/fields.ts";
import { readBaseline } from "../google/mapping.ts";
import { recordChange } from "./changelog.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { clearAvatarsForRemovedFaces } from "./faces.ts";
import { checkGoogleDelete, type PersonMergeRecord } from "./merge.ts";
import { refreshPersonSearch } from "./people-read.ts";
import { closeReviewItems } from "./review.ts";

/**
 * Hiding, restoring and permanently deleting people and cards.
 *
 * Archiving hides a record and is undone with one click. Permanent deletion is the owner's
 * explicit request to erase: it removes the record, what hangs off it, and its history, and the
 * image bytes are swept afterwards.
 */

type Ctx = Pick<AppContext, "db" | "now">;

async function setPersonStatus(
	ctx: Ctx,
	personId: string,
	from: "active" | "archived",
	to: "active" | "archived",
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const person = await tx
			.selectFrom("person")
			.select(["status", "updated_at", "is_self"])
			.where("id", "=", personId)
			.executeTakeFirst();
		if (person === undefined) throw new AppError("not_found", "Person not found");
		if (person.status === to) return;
		if (person.status !== from) {
			throw new AppError("conflict", "This person was merged into another one");
		}
		if (
			to === "active" &&
			person.is_self &&
			(await tx
				.selectFrom("person")
				.select("id")
				.where("status", "=", "active")
				.where("is_self", "=", 1)
				.executeTakeFirst())
		)
			throw new AppError("conflict", "Another profile is already marked as your own", {
				details: { reason: "multiple_self_profiles" },
			});
		await tx
			.updateTable("person")
			.set({ status: to, updated_at: nextUpdatedAt(at, person.updated_at) })
			.where("id", "=", personId)
			.execute();
		if (to === "archived")
			await closeReviewItems(tx, at, { personId, kind: GOOGLE_REVIEW_KINDS }, "dismissed", {
				reason: "archived",
			});
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "person",
			entityId: personId,
			action: to === "archived" ? "archive" : "restore",
			before: { status: from },
			after: { status: to },
		});
	});
}

export const archivePerson = (ctx: Ctx, personId: string, actor: string) =>
	setPersonStatus(ctx, personId, "active", "archived", actor);
export const restorePerson = (ctx: Ctx, personId: string, actor: string) =>
	setPersonStatus(ctx, personId, "archived", "active", actor);

/**
 * Removes a person and every row that exists only because of them. Their cards and photos are
 * not touched here; the caller decides what happens to those first.
 */
export async function purgePersonRows(db: Queryable, personId: string): Promise<void> {
	await db
		.updateTable("card")
		.set({ introducer_person_id: null })
		.where("introducer_person_id", "=", personId)
		.execute();
	await db
		.updateTable("face")
		.set({ person_id: null, assigned_at: null })
		.where("person_id", "=", personId)
		.execute();
	await db.deleteFrom("face_rejection").where("person_id", "=", personId).execute();
	await db.deleteFrom("review_item").where("person_id", "=", personId).execute();
	await db.deleteFrom("person_tag").where("person_id", "=", personId).execute();
	await db.deleteFrom("contact_point").where("person_id", "=", personId).execute();
	// Titles and card links go with their identity (cascade).
	await db.deleteFrom("identity").where("person_id", "=", personId).execute();
	await db
		.updateTable("person")
		.set({ merged_into: null })
		.where("merged_into", "=", personId)
		.execute();
	await db
		.deleteFrom("change_log")
		.where("entity_type", "=", "person")
		.where("entity_id", "=", personId)
		.execute();
	await db.deleteFrom("person").where("id", "=", personId).execute();
}

/** Removes a card with its images, codes, faces found on it and questions about it. */
export async function purgeCardRows(db: Queryable, cardId: string, at: string): Promise<void> {
	// The cascade removes cardIds from editable roles, even on an archived card.
	const linked = await db
		.selectFrom("card_identity")
		.innerJoin("identity", "identity.id", "card_identity.identity_id")
		.select("identity.person_id")
		.where("card_identity.card_id", "=", cardId)
		.execute();
	// Portrait photos taken with the card outlive it when they belong to a person.
	const photos = db
		.selectFrom("person_photo")
		.select("id")
		.where("card_id", "=", cardId)
		.where("person_id", "is", null);
	const images = db.selectFrom("card_image").select("id").where("card_id", "=", cardId);
	const faces = await db
		.selectFrom("face")
		.select(["id", "person_id"])
		.where((eb) => eb.or([eb("card_image_id", "in", images), eb("person_photo_id", "in", photos)]))
		.execute();
	await clearAvatarsForRemovedFaces(
		db,
		at,
		faces,
		linked.map((row) => row.person_id),
	);
	await db.deleteFrom("person_photo").where("id", "in", photos).execute();
	await db
		.deleteFrom("change_log")
		.where("entity_type", "=", "card")
		.where("entity_id", "=", cardId)
		.execute();
	// Images, codes, faces on the card, role links and review items cascade; provenance
	// references on titles and contact details are set to null by the schema.
	await db.deleteFrom("card").where("id", "=", cardId).execute();
}

export interface DeletePersonOptions {
	/** Also erase the person's cards and photos. When false, the cards become unassigned drafts. */
	deleteCards: boolean;
}

function contributedNote(record: PersonMergeRecord) {
	if (record.noteContribution !== undefined) return record.noteContribution;
	const { before, after } = record.fields;
	if (!after.note) return undefined;
	return before.note?.trim() ? after.note.slice(before.note.length + 2) : after.note;
}

/** A person's edit history is indexed by their id. The other copies are indexed
 * by the keeper, a role, or a review subject. Track what actually crossed over. */
function transferredPersonData(ids: string[]) {
	const references = new Set(ids);
	const notes = new Set<string>();
	const values = new Set<string>();
	const rendered = new Set<string>();
	const reviewIds = new Set<string>();

	function include(record: PersonMergeRecord) {
		for (const item of [...record.identities, ...record.contacts, ...record.titles])
			references.add(item.id);
		for (const role of record.identities) {
			for (const id of role.children?.contactIds ?? []) references.add(id);
			for (const id of role.children?.titleIds ?? []) references.add(id);
		}
		for (const id of [...record.cardIds, ...record.faceIds]) references.add(id);
		for (const id of record.reviewItemIds) reviewIds.add(id);
		// Google previews contain rendered text without the local contact or title ids.
		for (const { fields, normalized } of record.originals?.contacts ?? [])
			for (const value of [fields.value, fields.value_latin, normalized])
				if (value) rendered.add(value);
		for (const { fields } of record.originals?.titles ?? [])
			for (const value of [fields.title_local, fields.title_latin]) if (value) rendered.add(value);
		for (const change of [record.fields, ...record.identityFields]) {
			for (const value of Object.values(change.after))
				if (typeof value === "string" && value) values.add(value);
		}
		const contribution = contributedNote(record);
		if (contribution) notes.add(contribution);
	}

	// Only note fields contain concatenated text. Never substring-match short notes
	// against ids, dates, names, or the structure of another person's merge.
	function contains(value: unknown, note = false, google = false): boolean {
		if (typeof value === "string")
			return (
				references.has(value) ||
				values.has(value) ||
				(google && rendered.has(value)) ||
				(note && [...notes].some((part) => value.includes(part)))
			);
		return (
			!!value &&
			typeof value === "object" &&
			Object.entries(value).some(([key, item]) =>
				contains(
					item,
					note || ["note", "noteContribution", "base", "notes", "biographies"].includes(key),
					google,
				),
			)
		);
	}
	// Forget only the affected field agreements. Retain link identity and stopped status.
	function redactBaseline(json: string) {
		const baseline = readBaseline(json);
		let changed = false;
		for (const field of fieldNames) {
			if (!contains(baseline[field], field === "biographies", true)) continue;
			delete baseline[field];
			changed = true;
		}
		return changed ? JSON.stringify(baseline) : json;
	}
	return { references, reviewIds, include, contains, redactBaseline };
}

/** A merge writes two entries in the same group, one under each participant.
 * Fetch ids first, so unrelated notes and Google baselines never enter memory. */
async function eraseSharedSnapshots(db: Queryable, ids: string[]) {
	const erased = new Set(ids);
	const shared = transferredPersonData(ids);
	const links = await db
		.selectFrom("change_log as source")
		.innerJoin("change_log as keeper", "keeper.group_id", "source.group_id")
		.select(["source.group_id", "source.entity_id as sourceId", "keeper.entity_id as keptId"])
		.where("source.entity_type", "=", "merge")
		.where("source.action", "=", "merge")
		.where("keeper.entity_type", "=", "person")
		.where("keeper.action", "=", "merge")
		.execute();
	const outgoing = groupBy(links, (row) => row.sourceId);
	const affected = new Set(ids);
	// A combined contact may itself have moved on before both merges were undone.
	for (const id of affected) for (const link of outgoing.get(id) ?? []) affected.add(link.keptId);

	const groups = links.filter((row) => affected.has(row.keptId)).map((row) => row.group_id);
	const related = await inChunks(groups, (part) =>
		db
			.selectFrom("change_log")
			.select(["id", "after_json"])
			.where("entity_type", "=", "merge")
			.where("group_id", "in", part)
			.execute(),
	);
	const indirect = [];
	for (const row of related) {
		if (!row.after_json) continue;
		const record = JSON.parse(row.after_json) as PersonMergeRecord;
		if (erased.has(record.mergedId)) shared.include(record);
		else if (!erased.has(record.keptId)) indirect.push({ id: row.id, record });
	}
	// Erase both halves, including the keeper's copy of the source name.
	const direct = links.filter((row) => erased.has(row.sourceId) || erased.has(row.keptId));
	for (const part of chunk(direct.map((row) => row.group_id)))
		await db.deleteFrom("change_log").where("group_id", "in", part).execute();

	for (const { id, record } of indirect) {
		// Another source may have appended its note while the erased note was
		// there. The independent sequence base still permits that source's undo.
		const contribution = contributedNote(record);
		let changed = false;
		for (const fields of [record.fields.before, record.fields.after]) {
			if (!shared.contains(fields.note, true)) continue;
			delete fields.note;
			changed = true;
		}
		// Keep the other source's contribution identifiable for a later erasure.
		if (changed && contribution && !shared.contains(contribution, true))
			record.noteContribution = contribution;
		// Never replay a partially erased snapshot of transferred details.
		const link = record.googleLinkBeforeMerge;
		if (link) {
			const clean = shared.redactBaseline(link.baseline_json);
			changed ||= clean !== link.baseline_json;
			link.baseline_json = clean;
		}
		const invalid = shared.contains(record);
		if (!changed && !invalid) continue;
		await db
			.updateTable("change_log")
			.set({ after_json: invalid ? null : JSON.stringify(record) })
			.where("id", "=", id)
			.execute();
	}
	for (const part of chunk([...affected].filter((id) => !erased.has(id)))) {
		const baselines = await db
			.selectFrom("google_link")
			.select(["person_id", "baseline_json"])
			.where("person_id", "in", part)
			.execute();
		for (const link of baselines) {
			const clean = shared.redactBaseline(link.baseline_json);
			if (clean !== link.baseline_json)
				await db
					.updateTable("google_link")
					.set({ baseline_json: clean })
					.where("person_id", "=", link.person_id)
					.execute();
		}
		const edits = await db
			.selectFrom("change_log")
			.select(["id", "before_json", "after_json"])
			.where("entity_type", "=", "person")
			.where("entity_id", "in", part)
			.where("action", "not in", ["unmerge", "unmerge_identity"])
			.execute();
		const redact = edits.filter((row) =>
			[row.before_json, row.after_json].some((json) => json && shared.contains(JSON.parse(json))),
		);
		for (const batch of chunk(redact.map((row) => row.id)))
			await db
				.updateTable("change_log")
				.set({ before_json: null, after_json: null })
				.where("id", "in", batch)
				.execute();
	}
	await eraseSharedReviews(db, erased, affected, shared);
}

/** A closed question may still hold a preview under a card, face or Google link.
 * Keep unrelated candidates when the question can still be answered. */
async function eraseSharedReviews(
	db: Queryable,
	erased: Set<string>,
	affected: Set<string>,
	shared: ReturnType<typeof transferredPersonData>,
) {
	const { references, reviewIds } = shared;
	const personKeys = [...erased].map((id) => JSON.stringify(id));
	const reviews = await db.selectFrom("review_item").selectAll().execute();
	for (const row of reviews) {
		if (row.person_id && erased.has(row.person_id)) continue; // purgePersonRows
		const subject = row.subject_key.split(":").some((id) => references.has(id));
		const related = row.person_id && affected.has(row.person_id);
		if (
			!subject &&
			!related &&
			![row.payload_json, row.resolution_json].some(
				(json) => json && personKeys.some((key) => json.includes(key)),
			)
		)
			continue;
		const payload = JSON.parse(row.payload_json);
		const resolution = row.resolution_json && JSON.parse(row.resolution_json);
		if (!subject && !shared.contains(resolution) && Array.isArray(payload?.candidates)) {
			const candidates = payload.candidates.filter(
				(candidate: { personId: string }) => !erased.has(candidate.personId),
			);
			if (candidates.length) {
				if (candidates.length !== payload.candidates.length)
					await db
						.updateTable("review_item")
						.set({ payload_json: JSON.stringify({ ...payload, candidates }) })
						.where("id", "=", row.id)
						.execute();
				continue;
			}
		}
		if (
			subject ||
			shared.contains(payload, false, isGoogleReview(row.kind)) ||
			shared.contains(resolution)
		)
			reviewIds.add(row.id);
	}
	for (const part of chunk([...reviewIds]))
		await db.deleteFrom("review_item").where("id", "in", part).execute();
}

/** Erases a person for good. People merged into them are erased too. */
export async function deletePerson(
	ctx: Ctx,
	personId: string,
	options: DeletePersonOptions,
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const person = await tx
			.selectFrom("person")
			.select(["id", "status"])
			.where("id", "=", personId)
			.executeTakeFirst();
		if (person === undefined) throw new AppError("not_found", "Person not found");
		if (person.status === "merged") {
			throw new AppError("conflict", "This person was merged into another one; delete that one");
		}
		// Records merged into this one, and records merged into those, are part of the same person.
		const absorbed: string[] = [];
		for (let frontier = [personId]; frontier.length > 0; ) {
			const rows = await tx
				.selectFrom("person")
				.select("id")
				.where("merged_into", "in", frontier)
				.execute();
			frontier = rows.map((row) => row.id).filter((id) => !absorbed.includes(id));
			absorbed.push(...frontier);
		}
		for (const id of absorbed) await checkGoogleDelete(tx, id, ctx.now());
		await eraseSharedSnapshots(tx, [personId, ...absorbed]);
		const cards = await tx
			.selectFrom("card")
			.select("id")
			.where("person_id", "=", personId)
			.execute();
		if (options.deleteCards) {
			const photos = tx.selectFrom("person_photo").select("id").where("person_id", "=", personId);
			const faces = await tx
				.selectFrom("face")
				.select(["id", "person_id"])
				.where("person_photo_id", "in", photos)
				.execute();
			await clearAvatarsForRemovedFaces(tx, at, faces);
			await tx.deleteFrom("person_photo").where("id", "in", photos).execute();
			for (const card of cards) await purgeCardRows(tx, card.id, at);
		} else {
			await tx
				.updateTable("card")
				.set({ person_id: null, status: "draft", confirmed_at: null, updated_at: at })
				.where("person_id", "=", personId)
				.execute();
			await tx
				.updateTable("person_photo")
				.set({ person_id: null })
				.where("person_id", "=", personId)
				.execute();
		}
		await tx
			.deleteFrom("change_log")
			.where("entity_type", "=", "merge")
			.where("entity_id", "in", [personId, ...absorbed])
			.execute();
		for (const other of absorbed) await purgePersonRows(tx, other);
		await purgePersonRows(tx, personId);
		// The log keeps the fact of the deletion, not the data.
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "person",
			entityId: personId,
			action: "delete",
			after: { cards: cards.length, cardsDeleted: options.deleteCards },
		});
	});
}

export const UNFINISHED_READINGS: readonly ExtractionStatus[] = ["pending", "running"];

/** Use the reading state at the instant the card leaves drafts, including any last worker update. */
export function settleCardReading(eb: ExpressionBuilder<Database, "card">) {
	const unfinished = eb("extraction_status", "in", UNFINISHED_READINGS);
	return {
		extraction_status: eb
			.case()
			.when(unfinished)
			.then("skipped" as const)
			.else(eb.ref("extraction_status"))
			.end(),
		extraction_error: eb.case().when(unfinished).then("").else(eb.ref("extraction_error")).end(),
	};
}

async function setCardArchived(
	ctx: Ctx,
	cardId: string,
	archived: boolean,
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const card = await tx
			.selectFrom("card")
			.select(["status", "person_id"])
			.where("id", "=", cardId)
			.executeTakeFirst();
		if (card === undefined) throw new AppError("not_found", "Card not found");
		const next = archived ? "archived" : card.person_id === null ? "draft" : "confirmed";
		if ((card.status === "archived") === archived) return;
		await tx
			.updateTable("card")
			.set({ status: next, updated_at: at })
			.$if(archived, (query) => query.set(settleCardReading))
			.where("id", "=", cardId)
			.execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: archived ? "archive" : "restore",
			before: { status: card.status },
			after: { status: next },
		});
		if (card.person_id !== null) await refreshPersonSearch(tx, card.person_id);
	});
}

export const archiveCard = (ctx: Ctx, cardId: string, actor: string) =>
	setCardArchived(ctx, cardId, true, actor);
export const restoreCard = (ctx: Ctx, cardId: string, actor: string) =>
	setCardArchived(ctx, cardId, false, actor);

/** Erases a card for good. What it taught about its person stays with the person. */
export async function deleteCard(ctx: Ctx, cardId: string, actor: string): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const card = await tx
			.selectFrom("card")
			.select(["status", "person_id"])
			.where("id", "=", cardId)
			.executeTakeFirst();
		if (card === undefined) throw new AppError("not_found", "Card not found");
		await purgeCardRows(tx, cardId, at);
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: "delete",
			after: { personId: card.person_id },
		});
		if (card.person_id !== null) await refreshPersonSearch(tx, card.person_id);
	});
}

/** How long an unreferenced blob is left alone, so uploads in flight are never swept. */
const SWEEP_GRACE_MS = 60 * 60 * 1000;
type SweepResult = { blobs: number; bytes: number };
type SweepContext = Pick<AppContext, "db" | "blobs" | "now">;
/** The sweep in progress per blob store, so callers holding different context objects still queue. */
const pendingSweeps = new WeakMap<object, Promise<SweepResult>>();

/**
 * Deletes image bytes that no record refers to any more (after a permanent deletion, a replaced
 * crop, or an upload that failed half-way). Returns what was freed.
 */
export async function sweepUnreferencedBlobs(
	ctx: SweepContext,
	options: { graceMs?: number } = {},
): Promise<SweepResult> {
	// A backup can start during a scheduled sweep. Wait for it to finish, even on failure,
	// then select fresh candidates using this caller's grace period.
	const previous = pendingSweeps.get(ctx.blobs);
	const run = () => removeUnreferencedBlobs(ctx, options.graceMs ?? SWEEP_GRACE_MS);
	const sweep = previous ? previous.then(run, run) : run();
	pendingSweeps.set(ctx.blobs, sweep);
	try {
		return await sweep;
	} finally {
		if (pendingSweeps.get(ctx.blobs) === sweep) pendingSweeps.delete(ctx.blobs);
	}
}

async function removeUnreferencedBlobs(ctx: SweepContext, graceMs: number): Promise<SweepResult> {
	const before = new Date(ctx.now().getTime() - graceMs).toISOString();
	const candidates = await ctx.db
		.selectFrom("blob")
		.select(["sha256", "size"])
		.where("created_at", "<", before)
		.where((eb) => eb.not(blobIsReferenced(eb)))
		.execute();
	let blobs = 0;
	let bytes = 0;
	for (const candidate of candidates) {
		// The scan is only a hint. Recheck both conditions in the DELETE so a refresh,
		// a new reference or another sweep wins even across processes.
		const removed = await blobTransaction(ctx, async (tx) => {
			const result = await tx
				.deleteFrom("blob")
				.where("sha256", "=", candidate.sha256)
				.where("created_at", "<", before)
				.where((eb) => eb.not(blobIsReferenced(eb)))
				.executeTakeFirst();
			if (result.numDeletedRows !== 1n) return false;

			// Keep the SQLite writer or Postgres row lock through the store delete. A
			// same-key upsert must wait until saveBlob can see that the bytes are gone.
			// Commit per object to release the installation's transaction lock promptly.
			await ctx.blobs.delete(candidate.sha256);
			return true;
		});
		if (!removed) continue;
		blobs += 1;
		bytes += Number(candidate.size);
	}
	return { blobs, bytes };
}
