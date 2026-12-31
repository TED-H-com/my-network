import type { ExpressionBuilder } from "kysely";
import type { CountryCode } from "libphonenumber-js/max";
import { type Bilingual, EMPTY_BILINGUAL, isEmptyBilingual } from "../../shared/bilingual.ts";
import type { ContactEdit, PersonEdit } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { reviewPayloadSchemas, type TitleHistoryPayload } from "../../shared/review.ts";
import { type ExtractionStatus, GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import { blobTransaction } from "../blobs/blobs.ts";
import { blobIsReferenced } from "../blobs/references.ts";
import type { AppContext } from "../context.ts";
import type { Database, Queryable, ReviewItemTable } from "../db/schema.ts";
import { chunk, containsPattern, groupBy, inChunks, likeEscaped } from "../db/util.ts";
import { erasureIndex, mergedWrites, selectWrites } from "../google/erasure.ts";
import { fieldNames, reviewKeys } from "../google/fields.ts";
import { reserveGoogleUntilCommit } from "../google/lease.ts";
import { detachSharedLink } from "../google/links.ts";
import {
	eraseBaseline,
	googlePerson,
	linkIdentity,
	readAgreement,
	readBaseline,
	reclaimReturned,
} from "../google/mapping.ts";
import { currentRoleMerges, mergeHistory, recordChange } from "./changelog.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { erasePersonReferences } from "./erase-references.ts";
import { clearAvatarsForRemovedFaces, refreshFaceQuestions } from "./faces.ts";
import { type IdentityMergeRecord, sameTitle } from "./identity-merge.ts";
import { checkGoogleDelete, type ReturnedGoogleLink } from "./merge.ts";
import type { PersonMergeRecord } from "./merge-record.ts";
import {
	contributedNote,
	contributionIndex,
	copiedInReview,
	googleOwnership,
	indexedContribution,
	type ProjectedValues,
	projectedValues,
	type Transfer,
	transferred,
	transferredRows,
} from "./merge-values.ts";
import { normalizeContact } from "./normalize.ts";
import { loadPersonDetails, refreshPersonSearch } from "./people-read.ts";
import {
	closeReviewItems,
	compareFaceMatches,
	reviewPayload,
	shortlistEntries,
	updateReviewRow,
} from "./review.ts";
import { defaultRegion, readSetting, writeSetting } from "./settings.ts";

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
		await refreshFaceQuestions(tx, at);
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

// The untouched contact goes away, but the detached card stays in drafts.
// Other people's questions and merge snapshots can also name this contact.
export async function purgeDetachedPerson(db: Queryable, personId: string, at: string) {
	await reserveGoogleUntilCommit(db, new Date(at));
	const erased = new Set([personId]);
	// An untouched contact has no temporary edits to returned roles or titles.
	await eraseSharedReviews(db, erased, erased, new Set(), at, new Map());
	await purgePersonRows(db, personId);
}

/**
 * Removes a person and every row that exists only because of them. Their cards and photos are
 * not touched here; the caller decides what happens to those first.
 */
async function purgePersonRows(db: Queryable, personId: string): Promise<void> {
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
	await erasePersonReferences(db, personId);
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

type PersonValues = PersonMergeRecord["fields"]["after"];
type RoleValues = PersonMergeRecord["identityFields"][number]["after"];

const personPaths = {
	name_local: "name.local",
	name_latin: "name.latin",
	family_local: "familyName.local",
	given_local: "givenName.local",
	family_latin: "familyName.latin",
	given_latin: "givenName.latin",
	name_reading: "reading",
	nickname: "nickname",
	last_contacted_date: "lastContactedDate",
	next_followup_date: "nextFollowupDate",
	next_followup_note: "nextFollowupNote",
	avatar_face_id: "avatarFaceId",
	is_self: "isSelf",
	note: "note",
} satisfies Record<keyof PersonValues, string>;
const rolePaths = {
	department_local: "department.local",
	department_latin: "department.latin",
	note: "note",
	start_date: "startDate",
	end_date: "endDate",
} satisfies Record<keyof RoleValues, string>;

/** Only compare a filled column with the corresponding field on the same row.
 * An edit of that field belongs to the keeper. */
function redactFields(snapshot: object, values: object, paths: Record<string, string> = {}) {
	let removed = false;
	for (const [column, value] of Object.entries(values)) {
		const path = paths[column] ?? column;
		const dot = path.indexOf(".");
		const row = snapshot as Record<string, unknown>;
		const parent = dot < 0 ? row : (row[path.slice(0, dot)] as Record<string, unknown> | undefined);
		const key = path.slice(dot + 1);
		if (parent && parent[key] === (path === "isSelf" ? !!value : value)) {
			delete parent[key];
			removed = true;
		}
	}
	return removed;
}

function hasNote(note: string | undefined, data: Transfer) {
	return !!(data.note && note && contributionIndex(note, data.note) >= 0);
}

function withoutContribution(note: string, part: string) {
	const index = contributionIndex(note, part);
	if (index < 0) return note;
	const paragraphs = note.split("\n\n");
	paragraphs.splice(index, part.split("\n\n").length);
	return paragraphs.join("\n\n");
}

function cleanEdit(edit: PersonEdit, data: Transfer) {
	const keep = (row: { id: string | null }) => !row.id || !data.ids.has(row.id);
	redactFields(edit, data.fields, personPaths);
	if (edit.note && data.note) edit.note = withoutContribution(edit.note, data.note);
	if (edit.avatarFaceId && data.ids.has(edit.avatarFaceId)) edit.avatarFaceId = null;
	if (edit.contacts) edit.contacts = edit.contacts.filter(keep);
	if (!edit.identities) return;
	edit.identities = edit.identities.filter(keep);
	for (const role of edit.identities) {
		const fields = role.id && data.roleFields.get(role.id);
		if (fields) redactFields(role, fields, rolePaths);
		role.titles = role.titles.filter(keep);
		role.contacts = role.contacts.filter(keep);
		role.cardIds = role.cardIds.filter((id) => !data.ids.has(id));
	}
}

/** A dependent fold must already have been undone before the source could be
 * separated. Preserve the keeper's own roles even in these historical folds. */
function cleanRoleMerge(record: IdentityMergeRecord, data: Transfer, cardIds: Set<string>) {
	const { kept, merged, after } = record;
	// Folding can fill a translation on a different id. Only remove a script
	// supplied by a moved title, leaving unrelated translations intact.
	const movedTitles = merged.titles.filter((row) => data.ids.has(row.id));
	for (const title of after.titles) {
		const original = kept.titles.find((row) => row.id === title.id);
		if (!original) continue;
		for (const key of ["title_local", "title_latin"] as const) {
			if (
				!original[key] &&
				title[key] &&
				movedTitles.some((row) => sameTitle(row, original) && row[key] === title[key])
			)
				title[key] = "";
		}
	}
	for (const role of [kept, merged, after]) {
		const id = role.identity.id;
		const fields = data.roleFields.get(id);
		if (fields) redactFields(role.identity, fields);
		role.titles = role.titles.filter((row) => !data.ids.has(row.id));
		role.contacts = role.contacts.filter((row) => !data.ids.has(row.id));
		role.cardIds = role.cardIds.filter((cardId) => !cardIds.has(cardId));
	}
	if (data.ids.has(merged.identity.id) || data.roleFields.has(merged.identity.id)) {
		// Folding may also have filled the kept role or a translation of a kept title.
		for (const key of Object.keys(rolePaths) as (keyof RoleValues)[]) {
			if (
				after.identity[key] !== kept.identity[key] &&
				(data.ids.has(merged.identity.id) ||
					data.roleFields.get(merged.identity.id)?.[key] !== undefined)
			)
				Reflect.deleteProperty(after.identity, key);
		}
	}
	for (const key of ["kept", "merged", "after"] as const)
		if (data.ids.has(record[key].identity.id)) {
			const identity = record[key].identity;
			for (const column of Object.keys(identity))
				if (column !== "id") Reflect.deleteProperty(identity, column);
		}
}

/** A later source added to the same keeper owns its after-values. Keep these
 * keys, moved ids and its own contribution as the index for a future erasure. */
function cleanKeeper(record: PersonMergeRecord, data: Transfer) {
	const before = record.fields.before;
	if (redactFields(before, data.fields)) record.fieldsErased = true;
	for (const change of record.identityFields) {
		const fields = data.roleFields.get(change.id);
		if (fields && redactFields(change.before, fields)) record.fieldsErased = true;
	}
	// A shared sequence starts before the erased contribution. Its base is safe
	// and can still be used to remove the surviving source's note exactly.
	const erasedBase =
		record.noteSequence &&
		record.noteSequence.groupId !== data.sequence &&
		hasNote(record.noteSequence.base, data);
	if (!hasNote(before.note, data) && !erasedBase) return;
	const contribution = contributedNote(record);
	if (contribution) record.noteContribution = contribution;
	delete before.note;
	delete record.fields.after.note;
	if (erasedBase) delete record.noteSequence;
	if (!record.noteSequence) record.fieldsErased = true;
}

/** The keeper itself moved on. Trace only the subset carried into the next
 * keeper, and remove that subset from the historical instructions for undo. */
function cleanOnward(
	record: PersonMergeRecord,
	data: Transfer,
	references: Set<string>,
	cardIds: Set<string>,
) {
	const onward = transferred(record);
	const keep = (id: string) => !data.ids.has(id);
	const keepRow = (row: { id: string }) => keep(row.id);
	const keepMedia = (id: string) => !references.has(id);
	const keepCard = (id: string) => !cardIds.has(id);
	for (const id of onward.ids) if (keep(id)) onward.ids.delete(id);
	// The historical question may contain private text even when the same
	// card has since been read again for someone else. Drop only that copy.
	if (record.reviewChanges)
		record.reviewChanges = record.reviewChanges.filter(({ before }) => {
			if (data.copiedQuestions.get(before.id) === before.payload_json) return false;
			onward.copiedQuestions.delete(before.id);
			return true;
		});
	for (const key of Object.keys(onward.fields) as (keyof PersonValues)[]) {
		if (onward.fields[key] !== data.fields[key]) delete onward.fields[key];
		else {
			delete record.fields.after[key];
			delete record.fields.before[key];
			record.fieldsErased = true;
		}
	}
	if (data.note && onward.note && hasNote(onward.note, data)) {
		const own = withoutContribution(onward.note, data.note);
		if (own) record.noteContribution = own;
		else delete record.noteContribution;
		onward.note = data.note;
		delete record.fields.after.note;
		delete record.fields.before.note;
		delete record.noteSequence;
		record.fieldsErased = true;
	} else onward.note = undefined;

	for (const change of record.identityFields) {
		const moved = onward.roleFields.get(change.id);
		if (!moved) continue;
		const from = change.sourceId;
		for (const key of Object.keys(moved) as (keyof RoleValues)[]) {
			if (from && (data.ids.has(from) || data.roleFields.get(from)?.[key] === moved[key])) {
				delete change.before[key];
				delete change.after[key];
				record.fieldsErased = true;
			} else delete moved[key];
		}
		if (!Object.keys(moved).length) onward.roleFields.delete(change.id);
	}
	for (const role of record.identities) {
		const fields = data.roleFields.get(role.id);
		if (fields) onward.roleFields.set(role.id, fields);
		if (!role.children) continue;
		role.children.titleIds = role.children.titleIds.filter(keep);
		role.children.contactIds = role.children.contactIds.filter(keep);
		role.children.cardIds = role.children.cardIds.filter(keepCard);
	}
	record.identityFields = record.identityFields.filter(
		(row) => !row.sourceId || keep(row.sourceId),
	);
	record.identities = record.identities.filter(keepRow);
	record.contacts = record.contacts.filter(keepRow);
	record.titles = record.titles.filter(keepRow);
	if (record.originals) {
		if (record.originals.roles)
			record.originals.roles = record.originals.roles.filter(keepRow).map((role) => {
				const fields = data.roleFields.get(role.id);
				const saved = { ...role };
				if (fields) redactFields(saved, fields);
				return saved;
			});
		record.originals.contacts = record.originals.contacts.filter(keepRow);
		record.originals.titles = record.originals.titles.filter(keepRow);
	}
	record.cardLinks = record.cardLinks.filter(
		(link) => keepCard(link.cardId) && keep(link.fromIdentityId),
	);
	record.cardIds = record.cardIds.filter(keepCard);
	record.faceIds = record.faceIds.filter(keepMedia);
	record.photoIds = record.photoIds.filter(keepMedia);
	if (record.mergedAvatarFaceId && !keepMedia(record.mergedAvatarFaceId))
		delete record.mergedAvatarFaceId;
	return onward;
}

type MergeWindow = {
	values: ProjectedValues;
	start: string;
	end: string | undefined;
	data?: Transfer;
	cleanBaseline: (json: string) => string;
};

/** Detachment drops the owner of a comparison, but the editor retains the
 * role and title IDs even after removal. A role can also have disappeared
 * while it was on another contact, leaving only the original creation edit. */
async function historicalRoles(db: Queryable, ids: string[]) {
	const historical = new Set<string>();
	const firstTitles = new Map<string, string[]>();
	const windows = new Map<string, Array<{ start: string; end: string | undefined }>>();
	const versions = new Map<string, { first: Bilingual; local: Set<string>; latin: Set<string> }>();
	function remember(id: string, text: Bilingual) {
		historical.add(id);
		const seen = versions.get(id) ?? {
			first: text,
			local: new Set<string>(),
			latin: new Set<string>(),
		};
		if (text.local) seen.local.add(text.local);
		if (text.latin) seen.latin.add(text.latin);
		versions.set(id, seen);
	}
	for (const part of chunk(ids)) {
		const edits = await db
			.selectFrom("change_log")
			.select(["before_json", "after_json"])
			.where("entity_type", "=", "person")
			.where("entity_id", "in", part)
			.where("action", "not in", ["merge", "unmerge", "merge_identity", "unmerge_identity"])
			.orderBy("id")
			.execute();
		for (const row of edits) {
			for (const json of [row.before_json, row.after_json]) {
				if (!json) continue;
				const edit = JSON.parse(json) as Partial<PersonEdit>;
				for (const role of edit.identities ?? []) {
					if (!role.id) continue;
					remember(role.id, role.department);
					const titles = role.titles.flatMap(({ id }) => id ?? []);
					for (const title of role.titles) if (title.id) remember(title.id, title.title);
					if (!firstTitles.has(role.id)) firstTitles.set(role.id, titles);
				}
			}
		}
	}
	// A returned ID survives. Exempt the scripts it brought and those its
	// owner still holds, leaving only versions seen on the erased keeper.
	function release(
		window: { start: string; end: string | undefined },
		id: string,
		original: { local: string | undefined; latin: string | undefined } | undefined,
		current?: Bilingual,
	) {
		historical.delete(id);
		const seen = versions.get(id);
		if (!seen) return;
		const history = windows.get(id) ?? [];
		history.push(window);
		windows.set(id, history);
		for (const side of ["local", "latin"] as const) {
			seen[side].delete(original?.[side] ?? seen.first[side]);
			if (current) seen[side].delete(current[side]);
		}
	}
	function returned(
		record: PersonMergeRecord,
		survivor: PersonDetail | undefined,
		start: string,
		end: string | undefined,
	) {
		const window = { start, end };
		const roles = new Map(survivor?.identities.map((role) => [role.id, role]));
		const titles = new Map(
			survivor?.identities.flatMap((r) => r.titles.map((t) => [t.id, t.title] as const)),
		);
		const { titleIds } = transferredRows(record);
		for (const role of record.identities) {
			const old = record.originals?.roles?.find((r) => r.id === role.id);
			release(
				window,
				role.id,
				old && { local: old.department_local, latin: old.department_latin },
				roles.get(role.id)?.department,
			);
			// Before child snapshots, the first edit identifies the original titles.
			if (!role.children) for (const id of firstTitles.get(role.id) ?? []) titleIds.add(id);
		}
		const originals = new Map(record.originals?.titles.map((t) => [t.id, t.fields]));
		for (const id of titleIds) {
			const old = originals.get(id);
			release(
				window,
				id,
				old && { local: old.title_local, latin: old.title_latin },
				titles.get(id),
			);
		}
	}
	function redact(id: string, text: Bilingual, revision: string) {
		const seen = versions.get(id);
		if (
			!seen ||
			!windows.get(id)?.some(({ start, end }) => start < revision && (!end || revision < end))
		)
			return;
		for (const side of ["local", "latin"] as const) if (seen[side].has(text[side])) text[side] = "";
	}
	return { historical, returned, redact };
}

/** Take ownership before the cards become drafts or disappear. A photo can
 * have a different owner from its card, and a face from its photo. Include
 * unassigned children only when their backing image will also be deleted. */
async function erasureReferences(db: Queryable, ids: string[], deleteCards: boolean) {
	const references = new Set(ids);
	const cardIds = new Set<string>();
	// A released comparison is no longer remapped if its role is folded later.
	for (const id of ids) {
		for (const fold of await currentRoleMerges(db, id)) {
			references.add(fold.entity_id);
			if (!fold.after_json) continue;
			const { merged } = JSON.parse(fold.after_json) as IdentityMergeRecord;
			for (const title of merged.titles) references.add(title.id);
		}
	}
	for (const part of chunk(ids)) {
		const cards = db.selectFrom("card").select("id").where("person_id", "in", part);
		// A kept card loses its assignment, but is still a valid Review subject.
		for (const row of await cards.execute()) {
			cardIds.add(row.id);
			if (deleteCards) references.add(row.id);
		}
		const roles = db.selectFrom("identity").select("id").where("person_id", "in", part);
		const titles = db.selectFrom("identity_title").select("id").where("identity_id", "in", roles);
		const photos = db
			.selectFrom("person_photo")
			.select("id")
			.where((eb) =>
				deleteCards
					? eb.or([
							eb("person_id", "in", part),
							eb.and([eb("person_id", "is", null), eb("card_id", "in", cards)]),
						])
					: eb("person_id", "in", part),
			);
		const images = db.selectFrom("card_image").select("id").where("card_id", "in", cards);
		const faces = db
			.selectFrom("face")
			.select("id")
			.where((eb) =>
				deleteCards
					? eb.or([
							eb("person_id", "in", part),
							eb("person_photo_id", "in", photos),
							eb("card_image_id", "in", images),
						])
					: eb("person_id", "in", part),
			);
		for (const query of [roles, titles, photos, faces])
			for (const row of await query.execute()) references.add(row.id);
	}
	return { references, cardIds };
}

async function loadRelatedMerges(db: Queryable, ids: string[]) {
	const links = await db
		.selectFrom("change_log as source")
		.innerJoin("change_log as keeper", "keeper.group_id", "source.group_id")
		.select([
			"source.id",
			"source.group_id",
			"source.entity_id",
			"source.action",
			"keeper.entity_id as keeper",
			"keeper.id as summary",
		])
		.where("source.entity_type", "=", "merge")
		.where("source.action", "in", ["merge", "unmerge"])
		.where("keeper.entity_type", "=", "person")
		.whereRef("keeper.action", "=", "source.action")
		.orderBy("source.id")
		.execute();
	const erased = new Set(ids);
	const affected = new Set(ids);
	for (const link of links)
		if (link.action === "merge") {
			if (affected.has(link.entity_id)) affected.add(link.keeper);
			if (erased.has(link.keeper)) affected.add(link.entity_id);
		}
	const related = links.filter((row) => affected.has(row.keeper));
	const snapshots = await inChunks(
		related.flatMap((row) => [row.id, row.summary]),
		(part) =>
			db.selectFrom("change_log").select(["id", "after_json"]).where("id", "in", part).execute(),
	);
	const json = new Map(snapshots.map((row) => [row.id, row.after_json]));
	const ends = new Map<string, string>();
	for (const history of groupBy(related, (row) => row.entity_id).values()) {
		const { reverted } = mergeHistory(
			history.map((row) => ({ ...row, after_json: json.get(row.id) ?? null })),
		);
		for (const [group, undo] of reverted) ends.set(group, undo.id);
	}
	return { related, json, ends };
}

// If a correction advanced an agreement, the first subsequent edit's
// before-image still has the keeper's values at that field's write.
async function keeperProjections(
	db: Queryable,
	keeper: PersonDetail,
	writes: Set<string>,
	region: CountryCode,
) {
	const projections = new Map<string, ReturnType<typeof googlePerson>>();
	const first = [...writes].sort()[0];
	if (!first) return projections;
	const edits = await db
		.selectFrom("change_log")
		.select(["id", "before_json"])
		.where("entity_type", "=", "person")
		.where("entity_id", "=", keeper.id)
		.where("id", ">", first)
		.where("before_json", "is not", null)
		.orderBy("id")
		.execute();
	function saved<T extends { id: string | null }>(row: T): row is T & { id: string } {
		return !!row.id;
	}
	function contacts(rows: ContactEdit[], identityId: string | null) {
		return rows.filter(saved).map((row) => ({
			...row,
			identityId,
			normalized: normalizeContact(row.kind, row.value, region).normalized,
			sourceCardId: null,
		}));
	}
	for (const row of edits) {
		if (!row.before_json) continue;
		const pending = [...writes].filter((id) => id < row.id && !projections.has(id));
		if (!pending.length) continue;
		const edit = JSON.parse(row.before_json) as PersonEdit;
		if (!edit.identities || !edit.name) continue;
		const identities = edit.identities.filter(saved).map((role) => ({
			...role,
			department: { ...EMPTY_BILINGUAL, ...role.department },
			organization: role.organizationId
				? { id: role.organizationId, name: role.organization, kind: role.organizationKind }
				: null,
			contacts: contacts(role.contacts, role.id),
			titles: role.titles.filter(saved).map((t) => ({ ...t, sourceCardId: null })),
		}));
		const projection = googlePerson(
			{
				...keeper,
				...edit,
				name: { ...keeper.name, ...edit.name },
				note: edit.note ?? keeper.note,
				tags: keeper.tags,
				contacts: contacts(edit.contacts, null),
				identities,
			},
			"en",
		);
		for (const id of pending) projections.set(id, projection);
		if (projections.size === writes.size) break;
	}
	return projections;
}

// Only links without write evidence need to reconstruct superseded
// fields. The original agreement also exempts values shared at hand-back.
async function legacyReturnedValues(
	db: Queryable,
	region: CountryCode,
	returned: ReturnedGoogleLink,
	keeper: PersonDetail,
	current: ReturnType<typeof readBaseline>,
	own: Set<string>,
	keeperNotes: Set<string>,
) {
	const notes = new Set<string>();
	const phones = new Set<string>();
	const values = new Set<string>();
	const ids = new Set(returned.contactIds);
	const missing = new Set<string>();
	for (const key of fieldNames) {
		const written = returned.writes[key];
		if (written && readAgreement(key, current[key])?.written !== written) missing.add(written);
	}
	const projections = await keeperProjections(db, keeper, missing, region);
	const fallback = googlePerson(keeper, "en");
	const ownNotes = [...keeperNotes].join("\n\n");
	for (const key of fieldNames) {
		const written = returned.writes[key];
		if (!written || key === "memberships") continue;
		const prior = readAgreement(key, current[key]);
		const merged = prior?.written === written;
		const erased = projections.get(written) ?? fallback;
		const rows = merged
			? prior.mine
			: returned.localFirst.includes(key)
				? erased.render("zh-TW")[key]
				: erased.fields[key];
		const contacts = merged ? prior.contactIds : erased.contactIds[key];
		for (const [i, row] of rows.entries()) {
			if (contacts && !ids.has(contacts[i] ?? "")) continue;
			for (const [column, value] of Object.entries(row)) {
				if (
					!value ||
					typeof value !== "string" ||
					(key !== "biographies" && own.has(value)) ||
					column === "contentType" ||
					column === "type"
				)
					continue;
				if (key === "biographies") {
					for (const part of value.split("\n\n"))
						if (part && contributionIndex(ownNotes, part) < 0) notes.add(part);
				} else {
					values.add(value);
					if (key === "phoneNumbers") phones.add(value);
				}
			}
		}
	}
	return indexedContribution({
		values,
		text: [...notes].join("\n\n"),
		phones,
		own,
		keeperNotes,
		ownNotes,
		region,
	});
}

// Only the agreement crossed back to the source, never the keeper's local edits.
// The original projection protects shared values, even if the source changed
// them again. A later correction can already have replaced a merged field.
async function returnedValues(
	db: Queryable,
	region: CountryCode,
	returned: ReturnedGoogleLink,
	original: string | undefined,
	survivor: PersonDetail,
	keeper: PersonDetail,
	masterKey: Buffer,
	erased: Set<string>,
	evidence: string | undefined,
	window: { start: string; end: string },
	live: { baseline_json: string; resource_name: string } | undefined,
): Promise<ProjectedValues> {
	const before = readBaseline(original);
	const replaced = live && linkIdentity(live.baseline_json) !== returned.id;
	const current = readBaseline(replaced ? undefined : live?.baseline_json);
	const { own, keeperNotes } = googleOwnership(survivor);
	const ids = new Set(returned.contactIds);
	const writes = new Set(Object.values(returned.writes));
	const restored = googlePerson(survivor, "en");
	const local = restored.render("zh-TW");
	for (const key of fieldNames) {
		if (key === "memberships") continue;
		const prior = readAgreement(key, before[key]);
		for (const row of [
			...(prior?.mine ?? []),
			...(prior?.google ?? []),
			...restored.fields[key],
			...local[key],
		]) {
			if (key === "biographies") {
				if ("value" in row && typeof row.value === "string") keeperNotes.add(row.value);
			} else {
				for (const value of Object.values(row))
					if (typeof value === "string" && value) own.add(value);
			}
		}
	}
	const saved = readBaseline(evidence);
	// Reclaiming all the sent values can leave no markers. Falling
	// back to the keeper here would re-introduce unsent edits.
	const recorded = returned.evidenced && saved.linkId === returned.id && !!saved.erased;
	const during = (revision: string) => window.start < revision && revision < window.end;
	const selected = recorded
		? selectWrites(masterKey, saved.erased, erased, own, keeperNotes, during)
		: undefined;
	const copied = recorded
		? {
				own,
				keeperNotes,
				region,
				filter: selected?.filter ?? erasureIndex(masterKey, undefined, own, keeperNotes),
				hasContent: !!selected,
			}
		: await legacyReturnedValues(db, region, returned, keeper, current, own, keeperNotes);
	if (selected)
		for (const w of mergedWrites(saved))
			if (erased.has(w.owner) && (during(w.first) || during(w.last))) {
				writes.add(w.first);
				writes.add(w.last);
			}
	return returnedComparison(copied, writes, ids, replaced ? live : undefined);
}

function returnedComparison(
	copied: ProjectedValues["copied"],
	writes: Set<string>,
	ids: Set<string>,
	replacement?: { resource_name: string },
): ProjectedValues {
	const first = [...writes].sort()[0];
	const { filter } = copied;
	return {
		inWindow: (written) => !!written && writes.has(written),
		sinceMerge: (written) => !written || (!!first && first <= written),
		copied,
		owns: (id) => ids.has(id),
		wholeEmployer: (row) => filter.hidden(row.name),
		columns: (key, row) => filter.columns(reviewKeys[key], row),
		matches: (key, row) => filter.contains(row, reviewKeys[key]),
		overlapsNote: (value) => filter.contains(value, "notes"),
		inReview(row, payload) {
			if (replacement && payload.resourceName === replacement.resource_name) return false;
			return copiedInReview(copied, row, payload, true);
		},
	};
}

function activeTransfers(history: MergeWindow[] | undefined, at: string) {
	return (history ?? []).filter(
		(w): w is MergeWindow & { data: Transfer } =>
			!!w.data && w.start < at && (!w.end || at < w.end),
	);
}

// A link can have returned through another undo, even after deletion of
// the intervening keeper removed that merge log. Use IDs only to narrow
// the query. The parsed contributor and link identity remain authoritative.
async function contributedLinks(db: Queryable, ids: string[]) {
	const candidates = await inChunks(ids, (part) =>
		db
			.selectFrom("google_link")
			.select(["person_id", "baseline_json"])
			.where((eb) => eb.or(part.map((id) => likeEscaped("baseline_json", containsPattern(id)))))
			.execute(),
	);
	const links = new Map<string, (typeof candidates)[number]>();
	for (const link of candidates) {
		const saved = readBaseline(link.baseline_json);
		if (
			typeof saved.linkId === "string" &&
			!ids.includes(link.person_id) &&
			mergedWrites(saved).some((w) => ids.includes(w.owner))
		)
			links.set(saved.linkId, link);
	}
	return links;
}

/** Both halves of a merge share one group. Visit them in change-log order so a
 * transfer is visible only between its own merge and the matching undo. */
async function eraseSharedSnapshots(
	db: Queryable,
	ids: string[],
	deleteCards: boolean,
	masterKey: Buffer,
	at: string,
) {
	const erased = new Set(ids);
	const { references, cardIds } = await erasureReferences(db, ids, deleteCards);
	const roles = await historicalRoles(db, ids);
	const windows = new Map<string, MergeWindow[]>();
	const { related, json, ends } = await loadRelatedMerges(db, ids);
	const region = await defaultRegion(db);
	const contributed = await contributedLinks(db, ids);
	const keeperIds = new Set(related.map((row) => row.keeper).filter((id) => !erased.has(id)));
	for (const link of contributed.values()) keeperIds.add(link.person_id);
	for (const row of related)
		if (erased.has(row.keeper) && !erased.has(row.entity_id)) keeperIds.add(row.entity_id);
	const keepers = new Map(
		(await loadPersonDetails(db, [...keeperIds, ...ids])).map((p) => [p.id, p]),
	);
	const update = async (id: string, after: unknown) => {
		const after_json = JSON.stringify(after);
		if (after_json !== json.get(id))
			await db.updateTable("change_log").set({ after_json }).where("id", "=", id).execute();
	};
	for (const row of related) {
		if (row.action !== "merge") continue;
		const source = row.entity_id;
		const keeper = row.keeper;
		const raw = json.get(row.id);
		const direct = erased.has(source) || erased.has(keeper);
		if (direct) {
			references.add(row.group_id);
			if (!erased.has(keeper)) await update(row.summary, { mergedId: source });
			if (!erased.has(source)) await update(row.id, { keptId: keeper, mergedId: source });
		}
		if (!raw) continue;
		const record = JSON.parse(raw) as PersonMergeRecord;
		// The path replaces the original person ID with the keeper. Collect
		// its question-specific markers before discarding this merge history.
		if (direct) {
			for (const change of record.reviewChanges ?? [])
				if (change.candidateMove) references.add(change.candidateMove);
		}
		const end = ends.get(row.group_id);
		const rawUndo = end && json.get(end);
		const undo = rawUndo
			? (JSON.parse(rawUndo) as { googleLinkId?: string; returnedGoogleLink?: ReturnedGoogleLink })
			: undefined;
		if (erased.has(keeper) && !erased.has(source)) {
			const survivor = keepers.get(source);
			roles.returned(record, survivor, row.summary, end);
			const returned = undo?.returnedGoogleLink;
			const deleted = keepers.get(keeper);
			if (returned && survivor && deleted && end) {
				const live = await db
					.selectFrom("google_link")
					.select(["baseline_json", "resource_name"])
					.where("person_id", "=", source)
					.executeTakeFirst();
				const holder = contributed.get(returned.id);
				const values = await returnedValues(
					db,
					region,
					returned,
					record.googleLinkBeforeMerge?.baseline_json,
					survivor,
					deleted,
					masterKey,
					erased,
					holder?.baseline_json ?? live?.baseline_json,
					{ start: row.group_id, end },
					live,
				);
				const history = windows.get(source) ?? [];
				const window: MergeWindow = {
					start: end,
					end,
					values,
					cleanBaseline: (json) =>
						linkIdentity(json) === returned.id
							? eraseBaseline(
									masterKey,
									json,
									values,
									returned.id,
									returned.evidenced ? erased : undefined,
								)
							: json,
				};
				history.push(window);
				windows.set(source, history);
			}
			continue;
		}
		const track = (data: Transfer, originals: PersonMergeRecord["originals"]) => {
			const list = windows.get(keeper) ?? [];
			const values = projectedValues(
				originals,
				data,
				row.summary,
				end,
				keepers.get(keeper),
				keepers.get(source),
				region,
			);
			list.push({
				start: row.summary,
				end,
				data,
				values,
				cleanBaseline: (json) => eraseBaseline(masterKey, json, values, undo?.googleLinkId, erased),
			});
			windows.set(keeper, list);
		};
		if (erased.has(source)) {
			// The historical transfer still identifies private values in snapshots.
			// Its media and question IDs say nothing about ownership today.
			const data = transferred(record);
			for (const id of data.detailIds) references.add(id);
			if (!erased.has(keeper)) track(data, record.originals);
			continue;
		}
		const incoming = activeTransfers(windows.get(source), row.id);
		const current = activeTransfers(windows.get(keeper), row.id);
		// A later merge can inherit a link still carrying fields sent before
		// an earlier undo. Each field has its own revision.
		const link = record.googleLinkBeforeMerge;
		if (link) {
			const linkId = linkIdentity(link.baseline_json);
			for (const window of windows.get(source) ?? []) {
				const cleaned = window.cleanBaseline(link.baseline_json);
				if (cleaned === link.baseline_json) continue;
				link.baseline_json = cleaned;
				// Only the agreement crossed over at this point. A closed
				// window excludes local edits and still covers Google previews.
				const history = windows.get(keeper) ?? [];
				history.push({
					...window,
					start: row.summary,
					end: row.summary,
					cleanBaseline: (json) =>
						linkIdentity(json) === linkId ? window.cleanBaseline(json) : json,
				});
				windows.set(keeper, history);
			}
		}
		if (!incoming.length && !current.length && !link) continue;
		for (const { data } of current) cleanKeeper(record, data);
		const summary = JSON.parse(json.get(row.summary) ?? "{}") as Pick<PersonEdit, "name">;
		for (const { data } of incoming) {
			if (summary.name) redactFields(summary, data.fields, personPaths);
			const originals = record.originals && { ...record.originals };
			const onward = cleanOnward(record, data, references, cardIds);
			track(onward, originals);
		}
		await update(row.id, record);
		await update(row.summary, summary);
	}
	// Where the intervening merge is gone, compare on the actual
	// surviving owner. This window never applies to their local edits.
	for (const [id, link] of contributed) {
		const keeper = keepers.get(link.person_id);
		if (!keeper || windows.has(link.person_id)) continue;
		const saved = readBaseline(link.baseline_json);
		const { own, keeperNotes } = googleOwnership(keeper);
		const selected = selectWrites(masterKey, saved.erased, erased, own, keeperNotes);
		if (!selected) continue;
		const writes = new Set(
			mergedWrites(saved)
				.filter((w) => erased.has(w.owner))
				.flatMap((w) => [w.first, w.last]),
		);
		const start = [...writes].sort()[0];
		if (!start) continue;
		const copied = { own, keeperNotes, region, filter: selected.filter, hasContent: true };
		const contacts = new Set<string>();
		for (const key of fieldNames) {
			const prior = readAgreement(key, saved[key]);
			if (!prior?.written || !writes.has(prior.written)) continue;
			for (const [i, contact] of (prior.contactIds ?? []).entries())
				if (selected.filter.contains(prior.mine[i], reviewKeys[key])) contacts.add(contact);
		}
		const values = returnedComparison(copied, writes, contacts);
		windows.set(link.person_id, [
			{
				start,
				end: start,
				values,
				cleanBaseline: (json) =>
					linkIdentity(json) === id ? eraseBaseline(masterKey, json, values, id, erased) : json,
			},
		]);
	}
	await eraseKeeperSnapshots(db, windows, cardIds, keepers);
	for (const id of roles.historical) references.add(id);
	// An onward transfer can list originals that later undos returned to a
	// survivor. Use current ownership for those IDs and redact only the
	// erased keeper's versions of their text.
	for (const id of keeperIds) {
		for (const role of keepers.get(id)?.identities ?? []) {
			references.delete(role.id);
			for (const title of role.titles) references.delete(title.id);
		}
	}
	await eraseSharedReviews(db, erased, references, cardIds, at, windows, roles.redact);
	return cardIds;
}

async function eraseKeeperSnapshots(
	db: Queryable,
	windows: Map<string, MergeWindow[]>,
	cardIds: Set<string>,
	keepers: Map<string, PersonDetail>,
) {
	for (const [id, history] of windows) {
		const link = await db
			.selectFrom("google_link")
			.select("baseline_json")
			.where("person_id", "=", id)
			.executeTakeFirst();
		if (link) {
			const keeper = keepers.get(id);
			const live = keeper
				? reclaimReturned(link.baseline_json, keeper, await defaultRegion(db))
				: link.baseline_json;
			const baseline_json = history.reduce((json, w) => w.cleanBaseline(json), live);
			if (baseline_json !== link.baseline_json)
				await db
					.updateTable("google_link")
					.set({ baseline_json })
					.where("person_id", "=", id)
					.execute();
		}
		if (!history.some((w) => w.data)) continue;
		const edits = await db
			.selectFrom("change_log")
			.select(["id", "action", "before_json", "after_json"])
			.where("entity_type", "=", "person")
			.where("entity_id", "=", id)
			.where("action", "not in", ["merge", "unmerge", "unmerge_identity"])
			.where("id", ">", history[0]?.start ?? "")
			.execute();
		for (const row of edits) {
			const transfers = activeTransfers(history, row.id);
			if (!transfers.length) continue;
			// When the entire previous note was the copied paragraph, an
			// append in this very edit still has that known prefix.
			const previous = row.before_json && JSON.parse(row.before_json).note;
			function clean(json: string | null) {
				if (!json) return json;
				const snapshot = JSON.parse(json);
				for (const { data } of transfers) {
					if (row.action === "merge_identity") cleanRoleMerge(snapshot, data, cardIds);
					else {
						if (
							data.note &&
							previous === data.note &&
							snapshot.note?.startsWith(previous) &&
							!hasNote(snapshot.note, data)
						)
							snapshot.note = snapshot.note.slice(previous.length);
						cleanEdit(snapshot, data);
					}
				}
				return JSON.stringify(snapshot);
			}
			const before_json = clean(row.before_json),
				after_json = clean(row.after_json);
			if (before_json !== row.before_json || after_json !== row.after_json)
				await db
					.updateTable("change_log")
					.set({ before_json, after_json })
					.where("id", "=", row.id)
					.execute();
		}
	}
}

function reviewCleaner(
	faces: Set<string>,
	erased: Set<string>,
	cardIds: Set<string>,
	references: Set<string>,
	windows: Map<string, MergeWindow[]>,
	redactVersion?: Awaited<ReturnType<typeof historicalRoles>>["redact"],
) {
	// Detaching a card can clear person_id. A question brought over from
	// the source predates the merge, so match the exact transferred version.
	const transfers = [...windows.values()].flat();
	const copies = groupBy(
		transfers.flatMap(({ data }) => [...(data?.copiedQuestions ?? [])]),
		([id]) => id,
	);
	const byRole = groupBy(
		transfers.flatMap(({ start, end, data }) =>
			[...(data?.roleFields ?? [])].map(([id, fields]) => ({ id, fields, start, end })),
		),
		(entry) => entry.id,
	);
	function redactDepartment(payload: TitleHistoryPayload, revision: string) {
		const stored = payload.department?.stored;
		if (!stored) return;
		for (const { fields, start, end } of byRole.get(payload.identityId) ?? []) {
			if (revision <= start || (end && end <= revision)) continue;
			for (const side of ["local", "latin"] as const) {
				if (stored[side] && stored[side] === fields[`department_${side}`]) {
					stored[side] = "";
				}
			}
		}
	}
	function named(value: unknown, key = ""): boolean {
		if (typeof value === "string") {
			if (key === "evidenceFaceId" && !faces.has(value)) return true;
			return (key === "moves" || /ids?$/i.test(key)) && references.has(value);
		}
		if (Array.isArray(value)) return value.some((item) => named(item, key));
		return (
			!!value &&
			typeof value === "object" &&
			Object.entries(value).some(([key, item]) => named(item, key))
		);
	}
	function cleanTitle(row: ReviewItemTable, payload: TitleHistoryPayload) {
		const lostRole = references.has(payload.identityId);
		// An open question needs a target for the answer. A closed one can
		// keep the printed side and the decision after its role disappears.
		if (lostRole && row.status === "open") return null;
		const copied = copies.get(row.id)?.some(([, value]) => value === row.payload_json);
		if (payload.blockIdentityId && references.has(payload.blockIdentityId))
			delete payload.blockIdentityId;
		// Kept cards go back to drafts. Their dates still belonged to the erased
		// contact, even when the comparison was saved again during a merge.
		if (lostRole || (payload.otherCardId ? cardIds.has(payload.otherCardId) : copied)) {
			payload.otherCardsLatestDate = null;
			delete payload.otherCardId;
		}
		if (lostRole || copied) {
			if (lostRole) payload.identityId = "";
			payload.organization = EMPTY_BILINGUAL;
			payload.notOnCard = [];
			if (payload.department) payload.department.stored = EMPTY_BILINGUAL;
		} else {
			const revision = payload.revision ?? row.id;
			redactDepartment(payload, revision);
			if (payload.department)
				redactVersion?.(payload.identityId, payload.department.stored, revision);
			payload.notOnCard = payload.notOnCard.filter(({ id, sourceId, title }) => {
				// A title without a write target still names the row it was read from.
				const source = sourceId ?? id;
				if (references.has(source)) return false;
				redactVersion?.(source, title, revision);
				return !isEmptyBilingual(title);
			});
		}
		// The printed text came from the card. Its database id can belong to
		// the erased role even when the card and answer belong to someone else.
		for (const title of payload.added) if (references.has(title.id)) title.id = "";
		return JSON.stringify(payload);
	}
	return (row: ReviewItemTable) => {
		if (
			(row.person_id && erased.has(row.person_id)) ||
			(row.card_id && references.has(row.card_id)) ||
			(row.kind !== "title_history" &&
				row.subject_key.split(":").some((id) => references.has(id))) ||
			(row.resolution_json && named(JSON.parse(row.resolution_json)))
		)
			return null;
		// A dismissed suggestion can still display the source's tags on the keeper.
		const history =
			row.kind === "google_merged"
				? windows.get(reviewPayload(row, "google_merged").mergedId)
				: row.person_id
					? windows.get(row.person_id)
					: undefined;
		if (
			row.kind === "tag_suggestion" &&
			history?.some(({ data }) => data?.copiedQuestions.get(row.id) === row.payload_json)
		)
			return null;
		const payload = JSON.parse(row.payload_json);
		if (row.kind === "title_history") return cleanTitle(row, payload);
		const revision = payload.revision ?? row.id;
		// A preview binds both sides of an answer. Removing individual parts would
		// leave an inaccurate question or an invalid answer hash.
		if (
			history?.some(
				(w) => w.start < revision && w.values.inReview(row, payload, !!w.end && w.end <= revision),
			)
		)
			return null;
		if (!named(payload)) return row.payload_json;
		if (Array.isArray(payload.candidates)) {
			payload.candidates = payload.candidates.filter(
				(candidate: { personId: string }) => !erased.has(candidate.personId),
			);
			if (Array.isArray(payload.candidateSources)) {
				const sources = payload.candidateSources.filter((source: unknown) => !named(source));
				delete payload.candidateSources;
				// A keeper's next best recorded face can rank below another person.
				if (row.kind === "face_match") sources.sort(compareFaceMatches);
				Object.assign(payload, shortlistEntries(sources));
			}
			if ((payload.candidates.length || row.kind === "face_match") && !named(payload))
				return JSON.stringify(payload);
		}
		if (row.kind === "google_deleted" && erased.has(payload.mergedWith?.personId))
			return JSON.stringify({ resourceName: payload.resourceName });
		return null;
	};
}

// Undo can leave a merge link on a returned or retired question. For an old
// duplicate pair we need both the original and current endpoints to check ownership.
function canUnlinkMerge(row: ReviewItemTable) {
	if (row.kind === "duplicate_person") {
		const { data } = reviewPayloadSchemas.duplicate_person.safeParse(JSON.parse(row.payload_json));
		return data?.scope === "pair" && !!data.originalPersonIds;
	}
	return (
		row.kind === "tag_suggestion" || row.kind === "duplicate_role" || row.kind === "title_history"
	);
}

async function eraseSharedReviews(
	db: Queryable,
	erased: Set<string>,
	references: Set<string>,
	cardIds: Set<string>,
	at: string,
	windows: Map<string, MergeWindow[]>,
	redactVersion?: Awaited<ReturnType<typeof historicalRoles>>["redact"],
) {
	const rows = await db.selectFrom("review_item").selectAll().execute();
	const faces = new Set(
		(await db.selectFrom("face").select("id").execute()).map((face) => face.id),
	);
	const clean = reviewCleaner(faces, erased, cardIds, references, windows, redactVersion);
	let reread = false;
	const removed = new Set<string>();
	for (const row of rows) {
		const originalResolution = row.resolution_json;
		if (row.resolution_json?.includes('"mergeId"')) {
			const resolution = JSON.parse(row.resolution_json);
			if (references.has(resolution?.mergeId) && canUnlinkMerge(row)) {
				delete resolution.mergeId;
				row.resolution_json = JSON.stringify(resolution);
			}
		}
		const unlinked = row.resolution_json !== originalResolution;
		let payload_json = clean(row);
		// A title comparison that needs redaction still contains the erased
		// contact's data. Keep it only when the merge link was the sole reference.
		if (payload_json === row.payload_json) {
			if (!unlinked) continue;
		} else if (unlinked) payload_json = null;
		if (
			payload_json &&
			row.kind === "google_deleted" &&
			row.person_id &&
			(row.status === "open" ||
				(row.status === "resolved" &&
					JSON.parse(row.resolution_json ?? "null")?.decision === "stop"))
		) {
			const original = reviewPayload(row, "google_deleted");
			if (original.mergedWith) {
				const resourceName = await detachSharedLink(
					db,
					row.person_id,
					original.resourceName,
					original.mergedWith.resourceName,
					row.status === "resolved",
				);
				// A later Send again can replace or resume the stopped link.
				// Its answer still belongs to this person, with mergedWith removed.
				if (resourceName) payload_json = JSON.stringify({ resourceName });
				else if (row.status === "open") payload_json = null;
			}
		}
		if (payload_json === null) {
			removed.add(row.id);
			if (
				row.status === "open" &&
				(row.kind === "google_update" || row.kind === "google_conflict") &&
				JSON.parse(row.payload_json).received
			)
				reread = true;
		} else {
			const lostRole = row.kind === "title_history" && !JSON.parse(payload_json).identityId;
			const changes = {
				payload_json,
				...(unlinked && { resolution_json: row.resolution_json }),
				...(lostRole && { subject_key: `replaced:${row.id}` }),
			};
			await updateReviewRow(db, { ...row, resolution_json: originalResolution }, changes);
			Object.assign(row, changes);
		}
	}
	await cleanReviewResolutions(db, rows, removed, erased);
	if (reread) {
		const run = await readSetting(db, "googleRun");
		if (run.syncToken)
			await writeSetting(db, at, "googleRun", {
				...run,
				syncToken: undefined,
				syncParams: undefined,
			});
	}
	for (const part of chunk([...removed]))
		await db.deleteFrom("review_item").where("id", "in", part).execute();
	await eraseMergeReviews(db, clean, removed, cardIds, erased);
}

async function cleanReviewResolutions(
	db: Queryable,
	rows: ReviewItemTable[],
	removed: Set<string>,
	erased: Set<string>,
) {
	// A collision can point to a question that has since gone back to
	// another owner. Drop the pointer and keep the surviving question.
	for (const row of rows) {
		if (!row.resolution_json || removed.has(row.id)) continue;
		const resolution = JSON.parse(row.resolution_json);
		if (removed.has(resolution?.replacementId)) delete resolution.replacementId;
		else if (row.kind === "face_match" && Array.isArray(resolution?.rejected)) {
			const kept = resolution.rejected.filter((id: string) => !erased.has(id));
			if (kept.length === resolution.rejected.length) continue;
			resolution.rejected = kept;
		} else continue;
		await updateReviewRow(db, row, { resolution_json: JSON.stringify(resolution) });
	}
}

async function eraseMergeReviews(
	db: Queryable,
	clean: ReturnType<typeof reviewCleaner>,
	removed: Set<string>,
	cardIds: Set<string>,
	erased: Set<string>,
) {
	// A shortlist can name a third person even when neither endpoint of the
	// merge is affected. Re-read after provenance cleanup, including summaries
	// and role folds. Never restore half of a removed question on undo.
	const keep = (id: string) => !removed.has(id);
	const merges = await db
		.selectFrom("change_log")
		.select("id")
		.where("entity_type", "in", ["merge", "person"])
		.where("action", "in", ["merge", "merge_identity"])
		.where("after_json", "is not", null)
		.execute();
	for (const ids of chunk(merges.map((row) => row.id))) {
		const rows = await db
			.selectFrom("change_log")
			.select(["id", "after_json"])
			.where("id", "in", ids)
			.execute();
		for (const row of rows) {
			if (!row.after_json) continue;
			const record = JSON.parse(row.after_json) as Partial<PersonMergeRecord>;
			if (record.reviewChanges)
				record.reviewChanges = record.reviewChanges.filter((change) => {
					const { before, after, candidateMove } = change;
					if (!keep(before.id)) return false;
					const original = clean(before);
					if (original === null) return false;
					if (after) {
						const moved = clean({ ...before, ...after });
						if (moved === null) return false;
						// An onward merge may have moved only the erased contribution.
						if (candidateMove && !moved.includes(`"${candidateMove}"`)) delete change.candidateMove;
						after.payload_json = moved;
					}
					before.payload_json = original;
					return true;
				});
			if (record.reviewItemIds) record.reviewItemIds = record.reviewItemIds.filter(keep);
			if (record.roleReviewIds) record.roleReviewIds = record.roleReviewIds.filter(keep);
			if (record.clearedIntroductions)
				record.clearedIntroductions = record.clearedIntroductions.filter(
					({ cardId, introducerId }) => !cardIds.has(cardId) && !erased.has(introducerId),
				);
			const after_json = JSON.stringify(record);
			if (after_json !== row.after_json)
				await db.updateTable("change_log").set({ after_json }).where("id", "=", row.id).execute();
		}
	}
}

/** Erases a person for good. People merged into them are erased too. */
export async function deletePerson(
	ctx: Ctx & Pick<AppContext, "masterKey">,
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
		// SQL strips NULs. Erasure must use the exact same key in history and in the database.
		if (person === undefined || person.id !== personId)
			throw new AppError("not_found", "Person not found");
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
		await reserveGoogleUntilCommit(tx, ctx.now());
		const cards = await eraseSharedSnapshots(
			tx,
			[personId, ...absorbed],
			options.deleteCards,
			ctx.masterKey,
			at,
		);
		if (options.deleteCards) {
			const photos = tx.selectFrom("person_photo").select("id").where("person_id", "=", personId);
			const faces = await tx
				.selectFrom("face")
				.select(["id", "person_id"])
				.where("person_photo_id", "in", photos)
				.execute();
			await clearAvatarsForRemovedFaces(tx, at, faces);
			await tx.deleteFrom("person_photo").where("id", "in", photos).execute();
			for (const card of cards) await purgeCardRows(tx, card, at);
		} else {
			// A reassigned card can also hold versions made before the reassignment.
			for (const part of chunk([...cards])) {
				await tx.deleteFrom("card_research").where("card_id", "in", part).execute();
			}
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
		await refreshFaceQuestions(tx, at);
		// The log keeps the fact of the deletion, not the data.
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "person",
			entityId: personId,
			action: "delete",
			after: { cards: cards.size, cardsDeleted: options.deleteCards },
		});
	});
}

export const UNFINISHED_READINGS: readonly ExtractionStatus[] = ["pending", "running"];

/** Use the reading state at the instant the card leaves drafts, including any last worker update. */
export function settleCardReading(eb: ExpressionBuilder<Database, "card">) {
	const unfinished = eb("extraction_status", "in", UNFINISHED_READINGS);
	return {
		replace_draft_hash: null,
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
		await refreshFaceQuestions(tx, at);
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
		.where((eb) => eb.not(blobIsReferenced(ctx.db, eb)))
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
				.where((eb) => eb.not(blobIsReferenced(ctx.db, eb)))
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
