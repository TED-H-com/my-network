import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { matchKey, organizationKey } from "../../shared/bilingual.ts";
import { importOrMergeEditSchema, type PersonEdit, ROLE_LIMITS } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { hasContactDetail, hasTitleDetail, mergeNote } from "../../shared/merge-preview.ts";
import { planRoleMoves, reviewSubject, type TitleHistoryPayload } from "../../shared/review.ts";
import {
	GOOGLE_CONTACT_REVIEW_KINDS,
	GOOGLE_REVIEW_KINDS,
	isGoogleReview,
} from "../../shared/vocab.ts";
import { DEFAULT_TIMEOUT_MS } from "../ai/retry.ts";
import type { AppContext } from "../context.ts";
import type {
	IdentityTable,
	IdentityTitleTable,
	OrganizationTable,
	PersonTable,
	Queryable,
	ReviewItemTable,
	Tx,
} from "../db/schema.ts";
import { chunk, groupBy, inChunks, writeTransaction } from "../db/util.ts";
import { mergedWrites } from "../google/erasure.ts";
import { type Field, fieldNames } from "../google/fields.ts";
import { reserveGoogleUntilCommit } from "../google/lease.ts";
import { restoreSharedLink } from "../google/links.ts";
import {
	combinedReviewHash,
	conflictHash,
	contributedLink,
	googlePerson,
	identifyLink,
	linkIdentity,
	mergedHash,
	pendingMergedSend,
	readAgreement,
	readBaseline,
	returnedContacts,
} from "../google/mapping.ts";
import { currentMerge, currentRoleMerges, recordChange } from "./changelog.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { faceIdsOfCard, refreshFaceQuestions } from "./faces.ts";
import {
	foldRole,
	type IdentityMergeRecord,
	readRole,
	restoreRoles,
	sameTitle,
} from "./identity-merge.ts";
import type {
	ContactFields,
	DismissedGoogleReview,
	FieldChange,
	IdentityFields,
	NoteSequence,
	OrganizationFields,
	OrganizationMergeRecord,
	OriginalDetails,
	PersonFields,
	PersonMergeRecord,
	RoleChildren,
	TitleFields,
} from "./merge-record.ts";
import { projectedValues, transferred, transferredRows } from "./merge-values.ts";
import { fillNameParts } from "./name-parts.ts";
import { organizationSearchText, refreshOrganizationMembers } from "./organizations.ts";
import {
	loadConfirmedAvatar,
	loadPersonDetails,
	refreshPeople,
	refreshPersonSearch,
	snapshotPersonEdit,
	storedNameParts,
	toTitle,
} from "./people-read.ts";
import { contactValues, titleValues } from "./person-edit.ts";
import {
	closeReviewItems,
	closeReviewRow,
	contactsChanged,
	currentReview,
	mapTitleHistory,
	moveReviews,
	openReviewItem,
	type ReviewChange,
	type ReviewMapping,
	restoreReviews,
	reviewPayload,
	updateReviewRow,
} from "./review.ts";
import { reconcilePairs } from "./review-pairs.ts";
import { defaultRegion, readSetting, writeSetting } from "./settings.ts";

/**
 * Merging two records of the same person, and taking a merge back.
 *
 * A merge moves rows; it does not rewrite them. Everything the merged record has that the kept
 * record lacks changes owner: roles, titles, contact details, cards, photos, faces, tags. What the
 * kept record already has stays behind with the merged record, which is hidden, not deleted.
 * Every moved row is written down, so undoing the merge hands each one back and both records are
 * whole again, including whatever was edited in between.
 */

type Ctx = Pick<AppContext, "db" | "now">;

const titleFields = ({ title_local, title_latin, is_current }: TitleFields): TitleFields => ({
	title_local,
	title_latin,
	is_current,
});
const contactFields = ({
	kind,
	label,
	value,
	value_latin,
	extension,
	is_primary,
	status,
}: ContactFields): ContactFields => ({
	kind,
	label,
	value,
	value_latin,
	extension,
	is_primary,
	status,
});

export function visitMergePerson(path: Set<string>, id: string) {
	if (path.has(id))
		throw new AppError("bad_request", `Person merge cycle: ${[...path, id].join(" → ")}`);
	path.add(id);
}

/** The record a person id stands for today: follows merges to the one that was kept. */
export async function currentPersonId(db: Queryable, personId: string): Promise<string> {
	let id = personId;
	const path = new Set<string>();
	for (;;) {
		visitMergePerson(path, id);
		const row = await db
			.selectFrom("person")
			.select(["status", "merged_into"])
			.where("id", "=", id)
			.executeTakeFirst();
		if (row === undefined) throw new AppError("not_found", "Person not found");
		if (row.status !== "merged" || row.merged_into === null) return id;
		id = row.merged_into;
	}
}

export function currentPairIds(db: Queryable, [first, second]: [string, string]) {
	return Promise.all([currentPersonId(db, first), currentPersonId(db, second)]);
}

async function loadPerson(db: Queryable, id: string): Promise<PersonTable> {
	const row = await db.selectFrom("person").selectAll().where("id", "=", id).executeTakeFirst();
	// The database adapter strips NULs from text parameters. Merge history and Review must use the same id.
	if (row === undefined || row.id !== id)
		throw new AppError("not_found", "Person not found", { details: { reason: "person_missing" } });
	return row;
}

function fill<T extends object, K extends keyof T>(
	change: FieldChange<T>,
	kept: T,
	key: K,
	value: T[K],
): void {
	if (kept[key] === value) return;
	change.before[key] = kept[key];
	change.after[key] = value;
}

const later = (a: string | null, b: string | null) => (a !== null && (b === null || a > b) ? a : b);

const joinNotes = (parts: string[]) => parts.filter((part) => part.trim() !== "").join("\n\n");

/** The hidden rows retain the exact contributed text. Only include merges still in effect,
 * in the keeper's strictly increasing edit order, even after an out-of-order undo. */
async function combinedNote(tx: Tx, kept: PersonTable) {
	const sources = await tx
		.selectFrom("person")
		.select(["id", "note"])
		.where("merged_into", "=", kept.id)
		.where("note", "!=", "")
		.execute();
	const parts: Array<NoteSequence & { mergeId: string; text: string }> = [];
	for (const source of sources) {
		const row = await currentMerge(tx, source.id, "merge");
		if (!row?.after_json) continue;
		const { noteSequence } = JSON.parse(row.after_json) as PersonMergeRecord;
		if (noteSequence) parts.push({ ...noteSequence, mergeId: row.group_id, text: source.note });
	}
	parts.sort((a, b) => a.version.localeCompare(b.version));
	const latest = parts.at(-1);
	if (!latest) return;
	const sequence = parts.filter((part) => part.groupId === latest.groupId);
	const without = (mergeId?: string) => {
		const remaining = sequence.filter((part) => part.mergeId !== mergeId);
		return remaining.length
			? joinNotes([latest.base, ...remaining.map((part) => part.text)])
			: latest.base;
	};
	if (without() === kept.note) return { groupId: latest.groupId, base: latest.base, without };
	return undefined;
}

function personFill(kept: PersonTable, merged: PersonTable): FieldChange<PersonFields> {
	const change: FieldChange<PersonFields> = { before: {}, after: {} };
	const text = ["name_local", "name_latin", "name_reading", "nickname"] as const;
	for (const key of text)
		if (kept[key] === "" && merged[key] !== "") fill(change, kept, key, merged[key]);
	const result = { ...kept, ...change.after };
	const parts = storedNameParts(kept);
	fillNameParts(
		{ name: { local: result.name_local, latin: result.name_latin }, ...parts },
		storedNameParts(merged),
	);
	for (const script of ["local", "latin"] as const) {
		fill(change, kept, `family_${script}`, parts.familyName[script]);
		fill(change, kept, `given_${script}`, parts.givenName[script]);
	}
	// Both notes are kept: the owner wrote each of them.
	fill(change, kept, "note", mergeNote(kept.note, merged.note));
	fill(
		change,
		kept,
		"last_contacted_date",
		later(kept.last_contacted_date, merged.last_contacted_date),
	);
	if (kept.next_followup_date === null && merged.next_followup_date !== null) {
		fill(change, kept, "next_followup_date", merged.next_followup_date);
		if (kept.next_followup_note === "") {
			fill(change, kept, "next_followup_note", merged.next_followup_note);
		}
	}
	if (merged.is_self === 1) fill(change, kept, "is_self", 1);
	if (kept.avatar_face_id === null && merged.avatar_face_id !== null) {
		fill(change, kept, "avatar_face_id", merged.avatar_face_id);
	}
	return change;
}

function identityFill(kept: IdentityTable, merged: IdentityTable): FieldChange<IdentityFields> {
	const change: FieldChange<IdentityFields> = { before: {}, after: {} };
	for (const key of ["department_local", "department_latin", "note"] as const) {
		if (kept[key] === "" && merged[key] !== "") fill(change, kept, key, merged[key]);
	}
	for (const key of ["start_date", "end_date"] as const) {
		if (kept[key] === null && merged[key] !== null) fill(change, kept, key, merged[key]);
	}
	return change;
}

const nameKeys = (fields: Partial<PersonFields>) => ({
	...(fields.name_local === undefined ? {} : { name_key_local: matchKey(fields.name_local) }),
	...(fields.name_latin === undefined ? {} : { name_key_latin: matchKey(fields.name_latin) }),
});

const isEmpty = (object: object) => Object.keys(object).length === 0;

interface MergePair {
	keptId: string;
	mergedId: string;
}

async function loadMergePeople(tx: Tx, { keptId, mergedId }: MergePair) {
	const kept = await loadPerson(tx, keptId);
	const merged = await loadPerson(tx, mergedId);
	if (kept.status === "merged" || merged.status === "merged") {
		throw new AppError("conflict", "One of these records was already merged into another");
	}
	kept.avatar_face_id = await loadConfirmedAvatar(tx, keptId, kept.avatar_face_id);
	merged.avatar_face_id = await loadConfirmedAvatar(tx, mergedId, merged.avatar_face_id);
	return { kept, merged, mergedStatus: merged.status, fields: personFill(kept, merged) };
}

async function loadMergeRoles(tx: Tx, { keptId, mergedId }: MergePair) {
	const identitiesOf = (personId: string) =>
		tx
			.selectFrom("identity")
			.selectAll()
			.where("person_id", "=", personId)
			.orderBy("sort_order")
			.execute();
	const keptIdentities = await identitiesOf(keptId);
	const mergedIdentities = await identitiesOf(mergedId);
	const keptContacts = await tx
		.selectFrom("contact_point")
		.selectAll()
		.where("person_id", "=", keptId)
		.execute();
	const mergedContacts = await tx
		.selectFrom("contact_point")
		.selectAll()
		.where("person_id", "=", mergedId)
		.orderBy("sort_order")
		.orderBy("id")
		.execute();
	const titlesOf = async (identityIds: string[]) =>
		identityIds.length === 0
			? []
			: tx
					.selectFrom("identity_title")
					.selectAll()
					.where("identity_id", "in", identityIds)
					.orderBy("sort_order")
					.orderBy("id")
					.execute();
	const keptTitles = await titlesOf(keptIdentities.map((identity) => identity.id));
	const mergedTitles = await titlesOf(mergedIdentities.map((identity) => identity.id));
	return {
		keptIdentities,
		mergedIdentities,
		keptContacts,
		mergedContacts,
		keptTitles,
		mergedTitles,
	};
}

type MergeRoles = Awaited<ReturnType<typeof loadMergeRoles>>;
type RoleMoves = Pick<
	PersonMergeRecord,
	"identities" | "identityFields" | "titles" | "contacts" | "cardLinks"
>;

async function originalDetails(
	tx: Tx,
	moves: RoleMoves,
	rows: MergeRoles,
): Promise<OriginalDetails> {
	const { titleIds, contactIds } = transferredRows(moves);
	const whole = new Set(moves.identities.map(({ id }) => id));
	const involved = new Set([
		...whole,
		...moves.identityFields.map(({ id }) => id),
		...moves.titles.map((t) => t.fromIdentityId),
	]);
	const roles = [...rows.keptIdentities, ...rows.mergedIdentities].filter((r) =>
		involved.has(r.id),
	);
	const employers = await inChunks(
		roles.flatMap((r) => r.organization_id ?? []),
		(part) =>
			tx
				.selectFrom("organization")
				.select(["id", "name_local", "name_latin"])
				.where("id", "in", part)
				.execute(),
	);
	const names = new Map(employers.map((o) => [o.id, o]));
	return {
		roles: roles.map(({ id, organization_id, department_local, department_latin }) => {
			const name = names.get(organization_id ?? "");
			return {
				id,
				name_local: name?.name_local ?? "",
				name_latin: name?.name_latin ?? "",
				...(whole.has(id) && { department_local, department_latin }),
			};
		}),
		titles: rows.mergedTitles
			.filter((row) => titleIds.has(row.id))
			.map((row) => ({ id: row.id, fields: titleFields(row) })),
		contacts: rows.mergedContacts
			.filter((row) => contactIds.has(row.id))
			.map((row) => ({ id: row.id, fields: contactFields(row), normalized: row.normalized })),
	};
}

async function moveWholeRole(
	tx: Tx,
	keptId: string,
	identity: IdentityTable,
	primary: boolean,
	nextSort: number,
	at: string,
) {
	await tx
		.updateTable("identity")
		.set({
			person_id: keptId,
			is_primary: primary ? 1 : 0,
			sort_order: nextSort,
			updated_at: at,
		})
		.where("id", "=", identity.id)
		.execute();
	await tx
		.updateTable("contact_point")
		.set({ person_id: keptId })
		.where("identity_id", "=", identity.id)
		.execute();
	return {
		id: identity.id,
		wasPrimary: identity.is_primary === 1,
		sortOrder: identity.sort_order,
	};
}

async function moveRoleTitles(
	tx: Tx,
	{ keptTitles, mergedTitles }: MergeRoles,
	twin: IdentityTable,
	identity: IdentityTable,
	at: string,
	mapping: ReviewMapping,
) {
	const titles: RoleMoves["titles"] = [];
	mapping.roles.set(identity.id, twin.id);
	const twinTitles = keptTitles.filter((title) => title.identity_id === twin.id);
	let titleSort = twinTitles.reduce((max, title) => Math.max(max, title.sort_order), -1);
	for (const title of mergedTitles.filter((row) => row.identity_id === identity.id)) {
		const incoming = toTitle(title);
		const existing = twinTitles.find((row) => hasTitleDetail(toTitle(row), incoming));
		if (existing) {
			mapping.titles.set(title.id, existing.id);
			continue;
		}
		titleSort += 1;
		await tx
			.updateTable("identity_title")
			.set({ identity_id: twin.id, sort_order: titleSort, updated_at: at })
			.where("id", "=", title.id)
			.execute();
		titles.push({
			id: title.id,
			fromIdentityId: identity.id,
			sortOrder: title.sort_order,
		});
		twinTitles.push(title);
	}
	return titles;
}

/** Keep the combined contact list current for the personal detail check after all roles move. */
async function moveRoleContacts(
	tx: Tx,
	{ keptContacts, mergedContacts }: MergeRoles,
	keptId: string,
	twin: IdentityTable,
	identity: IdentityTable,
	at: string,
) {
	const contacts: RoleMoves["contacts"] = [];
	const twinContacts = keptContacts.filter((contact) => contact.identity_id === twin.id);
	for (const contact of mergedContacts.filter((row) => row.identity_id === identity.id)) {
		if (twinContacts.some((existing) => hasContactDetail(existing, contact))) continue;
		await tx
			.updateTable("contact_point")
			.set({ person_id: keptId, identity_id: twin.id, updated_at: at })
			.where("id", "=", contact.id)
			.execute();
		contacts.push({
			id: contact.id,
			fromIdentityId: identity.id,
			sortOrder: contact.sort_order,
		});
		twinContacts.push(contact);
		keptContacts.push({ ...contact, identity_id: twin.id });
	}
	return contacts;
}

async function moveRoleCardLinks(tx: Tx, fromIdentityId: string, toIdentityId: string) {
	const cardLinks: RoleMoves["cardLinks"] = [];
	// Cards that showed the merged role now show the kept one.
	const links = await tx
		.selectFrom("card_identity")
		.select("card_id")
		.where("identity_id", "=", fromIdentityId)
		.execute();
	for (const link of links) {
		const present = await tx
			.selectFrom("card_identity")
			.select("card_id")
			.where("card_id", "=", link.card_id)
			.where("identity_id", "=", toIdentityId)
			.executeTakeFirst();
		if (present === undefined) {
			await tx
				.insertInto("card_identity")
				.values({ card_id: link.card_id, identity_id: toIdentityId })
				.execute();
		}
		await tx
			.deleteFrom("card_identity")
			.where("card_id", "=", link.card_id)
			.where("identity_id", "=", fromIdentityId)
			.execute();
		cardLinks.push({
			cardId: link.card_id,
			fromIdentityId,
			toIdentityId,
			added: present === undefined,
		});
	}
	return cardLinks;
}

function rolePlan(rows: MergeRoles) {
	const roles = (items: IdentityTable[], titles: IdentityTitleTable[]) =>
		items.map((row) => ({
			id: row.id,
			organization: row.organization_id ? { id: row.organization_id } : null,
			department: { local: row.department_local, latin: row.department_latin },
			startDate: row.start_date,
			endDate: row.end_date,
			isCurrent: row.is_current === 1,
			note: row.note,
			titles: titles.filter((t) => t.identity_id === row.id).map(toTitle),
		}));
	return planRoleMoves(
		roles(rows.keptIdentities, rows.keptTitles),
		roles(rows.mergedIdentities, rows.mergedTitles),
	);
}

function mapFold(
	mapping: ReviewMapping,
	from: string,
	to: string,
	source: IdentityTitleTable[],
	target: IdentityTitleTable[],
) {
	mapping.roles.set(from, to);
	for (const title of source) {
		const twin = target.find((t) => sameTitle(t, title));
		if (twin) mapping.titles.set(title.id, twin.id);
	}
}

/** Pre-upgrade questions can still name the absorbed role. Only follow a
 * recorded fold or a transferred card link, never an organisation/name guess. */
export async function currentTitleHistory(
	db: Queryable,
	personId: string,
	cardId: string | null,
	payload: TitleHistoryPayload,
) {
	const seen = new Set<string>();
	while (!seen.has(payload.identityId)) {
		seen.add(payload.identityId);
		const role = await db
			.selectFrom("identity")
			.select("person_id")
			.where("id", "=", payload.identityId)
			.executeTakeFirst();
		if (role?.person_id === personId) return payload;
		const mapping: ReviewMapping = { roles: new Map(), titles: new Map() };
		if (role) {
			const merge = await currentMerge(db, role.person_id, "merge");
			if (!merge?.after_json) break;
			const record = JSON.parse(merge.after_json) as PersonMergeRecord;
			const link = record.cardLinks.find(
				(row) => row.fromIdentityId === payload.identityId && row.cardId === cardId,
			);
			if (!link) break;
			const readTitles = (id: string) =>
				db.selectFrom("identity_title").selectAll().where("identity_id", "=", id).execute();
			mapFold(
				mapping,
				payload.identityId,
				link.toIdentityId,
				await readTitles(payload.identityId),
				await readTitles(link.toIdentityId),
			);
		} else {
			const fold = await currentMerge(db, payload.identityId, { personId });
			if (!fold?.after_json) break;
			const { merged, after } = JSON.parse(fold.after_json) as IdentityMergeRecord;
			mapFold(mapping, payload.identityId, after.identity.id, merged.titles, after.titles);
		}
		payload = mapTitleHistory(payload, mapping);
	}
	return payload;
}

async function mergePersonRoles(
	tx: Tx,
	keptId: string,
	rows: MergeRoles,
	at: string,
	plan: ReturnType<typeof rolePlan>,
	mapping: ReviewMapping,
): Promise<RoleMoves> {
	const { keptIdentities, mergedIdentities, keptContacts, mergedContacts } = rows;
	const moves: RoleMoves = {
		identityFields: [],
		identities: [],
		titles: [],
		contacts: [],
		cardLinks: [],
	};
	let nextSort = keptIdentities.reduce((max, identity) => Math.max(max, identity.sort_order), -1);
	let hasPrimary = keptIdentities.some((identity) => identity.is_primary === 1);
	for (const identity of mergedIdentities) {
		const target = plan.find((p) => p.id === identity.id)?.combineWith;
		const twin = keptIdentities.find((candidate) => candidate.id === target);
		if (twin === undefined) {
			const primary = identity.is_primary === 1 && !hasPrimary;
			hasPrimary ||= primary;
			nextSort += 1;
			const links = await tx
				.selectFrom("card_identity")
				.select("card_id")
				.where("identity_id", "=", identity.id)
				.execute();
			moves.identities.push({
				...(await moveWholeRole(tx, keptId, identity, primary, nextSort, at)),
				children: {
					titleIds: rows.mergedTitles
						.filter((row) => row.identity_id === identity.id)
						.map((row) => row.id),
					contactIds: mergedContacts
						.filter((row) => row.identity_id === identity.id)
						.map((row) => row.id),
					cardIds: links.map((row) => row.card_id),
				},
			});
			keptContacts.push(...mergedContacts.filter((contact) => contact.identity_id === identity.id));
			continue;
		}
		const filled = identityFill(twin, identity);
		if (!isEmpty(filled.after)) {
			await tx
				.updateTable("identity")
				.set({ ...filled.after, updated_at: at })
				.where("id", "=", twin.id)
				.execute();
			moves.identityFields.push({ id: twin.id, sourceId: identity.id, ...filled });
		}
		moves.titles.push(...(await moveRoleTitles(tx, rows, twin, identity, at, mapping)));
		moves.contacts.push(...(await moveRoleContacts(tx, rows, keptId, twin, identity, at)));
		moves.cardLinks.push(...(await moveRoleCardLinks(tx, identity.id, twin.id)));
	}
	return moves;
}

async function movePersonalContacts(
	tx: Tx,
	keptId: string,
	{ keptContacts, mergedContacts }: MergeRoles,
	at: string,
) {
	const contacts: RoleMoves["contacts"] = [];
	// Personal details the kept record does not have anywhere yet.
	for (const contact of mergedContacts.filter((row) => row.identity_id === null)) {
		if (keptContacts.some((existing) => hasContactDetail(existing, contact))) continue;
		await tx
			.updateTable("contact_point")
			.set({ person_id: keptId, updated_at: at })
			.where("id", "=", contact.id)
			.execute();
		contacts.push({ id: contact.id, fromIdentityId: null, sortOrder: contact.sort_order });
		keptContacts.push(contact);
	}
	return contacts;
}

async function copyMissingTags(tx: Tx, { keptId, mergedId }: MergePair, mergeId: string) {
	const tagIds: string[] = [];
	const keptTags = new Set(
		(
			await tx.selectFrom("person_tag").select("tag_id").where("person_id", "=", keptId).execute()
		).map((row) => row.tag_id),
	);
	for (const tag of await tx
		.selectFrom("person_tag")
		.selectAll()
		.where("person_id", "=", mergedId)
		.execute()) {
		if (keptTags.has(tag.tag_id)) continue;
		await tx
			.insertInto("person_tag")
			.values({
				person_id: keptId,
				tag_id: tag.tag_id,
				source: tag.source,
				created_at: tag.created_at,
				copied_by_merge: mergeId,
			})
			.execute();
		tagIds.push(tag.tag_id);
	}
	return tagIds;
}

async function moveCardsAndPhotos(tx: Tx, { keptId, mergedId }: MergePair) {
	const idsOf = async (table: "card" | "person_photo" | "face") =>
		(await tx.selectFrom(table).select("id").where("person_id", "=", mergedId).execute()).map(
			(row) => row.id,
		);
	const cardIds = await idsOf("card");
	await tx.deleteFrom("reading_compare").where("person_id", "=", mergedId).execute();
	const clearedIntroductions = (
		await tx
			.updateTable("card")
			.set({ introducer_person_id: null })
			.where((eb) =>
				eb.or([
					eb.and({ person_id: mergedId, introducer_person_id: keptId }),
					eb.and({ person_id: keptId, introducer_person_id: mergedId }),
				]),
			)
			.returning(["id", "person_id"])
			.execute()
	).map((card) => ({
		cardId: card.id,
		introducerId: card.person_id === keptId ? mergedId : keptId,
	}));
	const photoIds = await idsOf("person_photo");
	const faceIds = await idsOf("face");
	await tx
		.updateTable("card")
		.set({ person_id: keptId })
		.where("person_id", "=", mergedId)
		.execute();
	await tx
		.updateTable("person_photo")
		.set({ person_id: keptId })
		.where("person_id", "=", mergedId)
		.execute();
	await tx
		.updateTable("face")
		.set({ person_id: keptId })
		.where("person_id", "=", mergedId)
		.execute();
	return { cardIds, photoIds, faceIds, clearedIntroductions };
}

async function copyFaceRejections(tx: Tx, { keptId, mergedId }: MergePair, mergeId: string) {
	const rejectedFaceIds: string[] = [];
	// "This face is not that person" holds for the kept record as well.
	const keptRejected = new Set(
		(
			await tx
				.selectFrom("face_rejection")
				.select("face_id")
				.where("person_id", "=", keptId)
				.execute()
		).map((row) => row.face_id),
	);
	for (const rejection of await tx
		.selectFrom("face_rejection")
		.selectAll()
		.where("person_id", "=", mergedId)
		.execute()) {
		if (keptRejected.has(rejection.face_id)) continue;
		await tx
			.insertInto("face_rejection")
			.values({
				face_id: rejection.face_id,
				person_id: keptId,
				created_at: rejection.created_at,
				copied_by_merge: mergeId,
			})
			.execute();
		rejectedFaceIds.push(rejection.face_id);
	}
	return rejectedFaceIds;
}

async function inheritGoogleLink(tx: Tx, { keptId, mergedId }: MergePair) {
	const existingLink = await tx
		.selectFrom("google_link")
		.select("person_id")
		.where("person_id", "=", keptId)
		.executeTakeFirst();
	if (existingLink) return;
	return tx
		.updateTable("google_link")
		.set({ person_id: keptId })
		.where("person_id", "=", mergedId)
		.returningAll()
		.executeTakeFirst();
}

// Exclude the decision and edit version from the fingerprint. Both have
// to be restored separately. Never copy Google contact details into history.
async function googleReviewState(
	tx: Tx,
	row: ReviewItemTable,
	personId: string,
	restoring = false,
) {
	if (!isGoogleReview(row.kind)) return null;
	const linkFor = (id: string) =>
		tx.selectFrom("google_link").selectAll().where("person_id", "=", id).executeTakeFirst();
	const link = await linkFor(personId);
	if (!link) return null;
	const hash = createHash("sha256");
	if (row.kind === "google_merged") {
		const payload = reviewPayload(row, "google_merged");
		const extra = await linkFor(payload.mergedId);
		if (
			!extra ||
			extra.deleted_in_google ||
			extra.keep_after_merge ||
			extra.resource_name !== payload.linkedResourceName ||
			(await currentPersonId(tx, payload.mergedId)) !== personId
		)
			return null;
		// A send can reuse the same subject under an outer keeper. Preserve its
		// latest view of Google and bind the answer to the restored keeper.
		hash.update(JSON.stringify([link.resource_name, extra.person_id, extra.resource_name]));
		return {
			fingerprint: hash.digest("hex"),
			payload: { ...payload, hash: mergedHash(personId, payload) },
		};
	}
	if (link.deleted_in_google) return null;
	if (row.kind === "google_deleted") {
		const payload = reviewPayload(row, row.kind);
		if (link.resource_name !== payload.resourceName) return null;
		if (payload.mergedWith) {
			const peer = await linkFor(payload.mergedWith.personId);
			if (!peer) return null;
			hash.update(JSON.stringify([peer.person_id, peer.resource_name]));
		} else hash.update(JSON.stringify(link));
		hash.update(JSON.stringify(payload));
		return { fingerprint: hash.digest("hex"), payload };
	}
	hash.update(JSON.stringify(link));
	const payload = reviewPayload(row, row.kind);
	if (link.resource_name !== payload.resourceName || !payload.proposalHash || !payload.previewHash)
		return null;
	const [person] = await loadPersonDetails(tx, [personId]);
	if (!person) return null;
	const mapped = googlePerson(person, (await readSetting(tx, "preferences")).language);
	const answerHash = combinedReviewHash(
		conflictHash(mapped, payload.proposalHash),
		payload.previewHash,
	);
	if (!restoring && payload.hash !== answerHash) return null;
	hash.update(JSON.stringify({ ...mapped, updatedAt: undefined }));
	hash.update(JSON.stringify({ ...payload, deferred: undefined }));
	return { fingerprint: hash.digest("hex"), payload: { ...payload, hash: answerHash } };
}

async function dismissGoogleReviews(tx: Tx, { keptId, mergedId }: MergePair, at: string) {
	const rows = await tx
		.selectFrom("review_item")
		.selectAll()
		.where("person_id", "=", mergedId)
		.where("status", "=", "open")
		.where("kind", "in", GOOGLE_REVIEW_KINDS)
		.execute();
	const dismissed: DismissedGoogleReview[] = [];
	for (const row of rows) {
		if (!isGoogleReview(row.kind)) continue;
		const payload = reviewPayload(row, row.kind);
		dismissed.push({
			id: row.id,
			kind: row.kind,
			deferred: "deferred" in payload && payload.deferred,
			fingerprint: (await googleReviewState(tx, row, mergedId))?.fingerprint ?? null,
		});
	}
	for (const row of rows) await closeReviewRow(tx, at, row, "dismissed", { keptId });
	return dismissed;
}

async function askAboutRoles(
	tx: Tx,
	at: string,
	keptId: string,
	plan: ReturnType<typeof rolePlan>,
) {
	const ids: string[] = [];
	for (const move of plan) {
		for (const peer of move.askAbout) {
			const id = await openReviewItem(tx, at, {
				kind: "duplicate_role",
				personId: keptId,
				subjectKey: reviewSubject.duplicateRole(peer, move.id),
				payload: { identityIds: [peer, move.id] },
			});
			if (id) ids.push(id);
		}
	}
	return ids;
}

async function writeMergedPeople(
	tx: Tx,
	{ keptId, mergedId, fields }: PersonMergeRecord,
	kept: PersonTable,
	merged: PersonTable,
	at: string,
) {
	await tx
		.updateTable("person")
		.set({
			avatar_face_id: kept.avatar_face_id,
			...fields.after,
			...nameKeys(fields.after),
			updated_at: nextUpdatedAt(at, kept.updated_at),
		})
		.where("id", "=", keptId)
		.execute();
	await tx
		.updateTable("person")
		.set({
			status: "merged",
			merged_into: keptId,
			avatar_face_id: null,
			updated_at: nextUpdatedAt(at, merged.updated_at),
		})
		.where("id", "=", mergedId)
		.execute();
	await refreshPersonSearch(tx, keptId);
}

async function logPersonMerge(
	tx: Tx,
	record: PersonMergeRecord,
	merged: PersonTable,
	actor: string,
	at: string,
	groupId: string,
) {
	const { keptId, mergedId } = record;
	await recordChange(tx, at, {
		groupId,
		actor,
		entityType: "merge",
		entityId: mergedId,
		action: "merge",
		after: record,
	});
	await recordChange(tx, at, {
		groupId,
		actor,
		entityType: "person",
		entityId: keptId,
		action: "merge",
		after: {
			mergedId,
			name: { local: merged.name_local, latin: merged.name_latin },
			inheritedStoppedGoogleLink: record.inheritedStoppedGoogleLink,
			clearedIntroductions: record.clearedIntroductions,
		},
	});
}

/** Validate the real result inside the transaction, after all duplicate checks and fills. */
async function checkMergeLimits(tx: Tx, keptId: string) {
	const result = importOrMergeEditSchema.safeParse(await snapshotPersonEdit(tx, keptId));
	if (result.success) return;
	const issue = result.error.issues[0];
	if (issue?.code === "too_big") {
		const key = issue.path.at(-1);
		const field = key === "contacts" && issue.path.length > 1 ? "roleContacts" : key;
		const limit = Number(issue.maximum);
		const label =
			field === "identities"
				? "roles"
				: field === "roleContacts"
					? "contact details per role"
					: field === "cardIds"
						? "cards per role"
						: String(field);
		throw new AppError(
			"bad_request",
			`The merged contact exceeds the limit for ${label} (${limit}).`,
			{
				details: { reason: "person_merge_limit", field, limit },
			},
		);
	}
	throw new AppError("bad_request", "The merged contact cannot be saved in the editor.");
}

/**
 * Merges `mergedId` into `keptId`. Both must be records the owner can see (not already merged).
 * Returns the record of what moved, which is also what the undo reads.
 */
export async function mergePeople(
	ctx: Ctx | { tx: Tx; at: string },
	keptId: string,
	mergedId: string,
	actor: string,
	question?: ReviewItemTable,
): Promise<PersonMergeRecord & { mergeId: string }> {
	if (keptId === mergedId)
		throw new AppError("bad_request", "A person cannot be merged into itself");
	const at = "tx" in ctx ? ctx.at : ctx.now().toISOString();
	const merge = async (tx: Tx) => {
		const pair = { keptId, mergedId };
		const { kept, merged, mergedStatus, fields } = await loadMergePeople(tx, pair);
		if (question) {
			const current = await currentReview(
				tx,
				question,
				new AppError("conflict", "These contacts changed. Reload before merging."),
			);
			const payload = reviewPayload(current, "duplicate_person");
			if (payload.scope !== "pair")
				throw new AppError("bad_request", "Only a duplicate pair can be merged.");
			const ids = await currentPairIds(tx, payload.personIds);
			if (!ids.includes(keptId) || !ids.includes(mergedId))
				throw new AppError("conflict", "These contacts changed. Reload before merging.");
		}
		// Pre-upgrade links predate the stable identity carried through Google renames.
		const prior = await tx
			.selectFrom("google_link")
			.select("baseline_json")
			.where("person_id", "=", mergedId)
			.executeTakeFirst();
		if (prior && !linkIdentity(prior.baseline_json))
			await tx
				.updateTable("google_link")
				.set({ baseline_json: identifyLink(prior.baseline_json) })
				.where("person_id", "=", mergedId)
				.execute();
		const dismissed = await dismissGoogleReviews(tx, pair, at);
		const rows = await loadMergeRoles(tx, pair);
		const plan = rolePlan(rows);
		const mapping: ReviewMapping = { people: pair, roles: new Map(), titles: new Map() };
		const moves = await mergePersonRoles(tx, keptId, rows, at, plan, mapping);
		moves.contacts.push(...(await movePersonalContacts(tx, keptId, rows, at)));
		const mergeId = newId();
		const tagIds = await copyMissingTags(tx, pair, mergeId);
		const media = await moveCardsAndPhotos(tx, pair);
		const rejectedFaceIds = await copyFaceRejections(tx, pair, mergeId);

		const inheritedGoogleLink = await inheritGoogleLink(tx, pair);
		const reviewChanges = await moveReviews(tx, at, mergeId, mapping, keptId);
		const roleReviewIds = await askAboutRoles(tx, at, keptId, plan);
		const record: PersonMergeRecord = {
			version: 1,
			copyMarkers: true,
			...pair,
			mergedStatus,
			fields,
			...moves,
			originals: await originalDetails(tx, moves, rows),
			...media,
			rejectedFaceIds,
			reviewItemIds: [],
			reviewChanges,
			roleReviewIds,
			tagIds,
		};
		if (fields.after.note !== undefined) {
			const priorNote = await combinedNote(tx, kept);
			record.noteSequence = {
				groupId: priorNote?.groupId ?? mergeId,
				base: priorNote?.base ?? kept.note,
				version: nextUpdatedAt(at, kept.updated_at),
			};
		}
		if (merged.avatar_face_id !== null) record.mergedAvatarFaceId = merged.avatar_face_id;
		if (dismissed.length) record.dismissedGoogleReviews = dismissed;
		if (inheritedGoogleLink) {
			record.inheritedGoogleLink = true;
			record.googleLinkBeforeMerge = { ...inheritedGoogleLink, person_id: mergedId };
		}
		if (prior || dismissed.length) {
			const run = await readSetting(tx, "googleRun");
			record.googleLinkAccount = run.linkEmail;
			record.googleLinkGeneration = run.generation;
		}
		if (inheritedGoogleLink?.deleted_in_google) record.inheritedStoppedGoogleLink = true;
		await writeMergedPeople(tx, record, kept, merged, at);
		await refreshFaceQuestions(tx, at, reviewChanges);
		await checkMergeLimits(tx, keptId);
		for (const change of await reconcilePairs(tx, at, {
			...pair,
			mergeId,
			questionId: question?.id,
		}))
			reviewChanges.push(change);
		// Reconciliation reads the pair again after moving the contacts. If a
		// standalone answer won in between, the entire merge must roll back.
		if (
			question &&
			!reviewChanges.some(
				({ before, after }) => after === null && isDeepStrictEqual(before, question),
			)
		)
			contactsChanged();
		record.reviewItemIds = reviewChanges
			.filter((c) => c.after && c.before.person_id === mergedId)
			.map((c) => c.before.id);
		await logPersonMerge(tx, record, merged, actor, at, mergeId);
		return { ...record, mergeId };
	};
	// A Review answer already holds the writer lock from reading the question.
	return "tx" in ctx ? merge(ctx.tx) : ctx.db.transaction().execute(merge);
}

function checkMergeId(actual: string, expected?: string) {
	if (expected !== undefined && actual !== expected) {
		throw new AppError("conflict", "This undo was offered for a different merge.", {
			details: { reason: "stale_merge" },
		});
	}
}

async function latestRecord<T>(
	db: Queryable,
	entityId: string,
	action: "merge" | "merge_organization",
	mergeId?: string,
): Promise<T & { mergeId: string; mergedAt: string }> {
	const row = await currentMerge(db, entityId, action);
	if (row?.after_json == null) {
		throw new AppError("conflict", "The record of this merge is gone, so it cannot be undone", {
			details: { reason: "missing_merge" },
		});
	}
	checkMergeId(row.group_id, mergeId);
	return { ...(JSON.parse(row.after_json) as T), mergeId: row.group_id, mergedAt: row.created_at };
}

/** Puts back each field the merge filled in, unless it was changed again since. */
function restored<T extends object>(current: T, change: FieldChange<T>): Partial<T> {
	const back: Partial<T> = {};
	for (const key of Object.keys(change.after) as Array<keyof T>) {
		if (current[key] === change.after[key] && key in change.before) {
			back[key] = change.before[key] as T[keyof T];
		}
	}
	return back;
}

async function loadPersonMerge(tx: Tx, mergedId: string, mergeId?: string) {
	const merged = await loadPerson(tx, mergedId);
	if (merged.status !== "merged" || merged.merged_into === null) {
		throw new AppError("conflict", "This record is not merged into another one", {
			details: { reason: "not_merged" },
		});
	}
	const keptId = merged.merged_into;
	const kept = await loadPerson(tx, keptId);
	if (kept.status === "merged") {
		const prerequisite = await currentMerge(tx, keptId, "merge");
		throw new AppError(
			"conflict",
			"The record this was merged into was itself merged later; undo that merge first",
			{
				details: {
					reason: "later_person_merge",
					mergedId: keptId,
					mergeId: prerequisite?.group_id,
				},
			},
		);
	}
	const record = await latestRecord<PersonMergeRecord>(tx, mergedId, "merge", mergeId);
	if (record.keptId !== keptId) {
		throw new AppError("conflict", "The record of this merge does not match its current state", {
			details: { reason: "merge_mismatch" },
		});
	}
	return { kept, merged, keptId, record };
}

// Like the Google lease, a pending external write is installation-local. A
// second merge can dismiss or retarget its question while DELETE is outstanding.
export const googleDeleteKey = (mergedId: string) => `google_delete:${mergedId}`;
const googleDeleteReservationMs = DEFAULT_TIMEOUT_MS + 10_000;
export const googleDeleteCutoff = (now: Date) =>
	new Date(now.getTime() - googleDeleteReservationMs).toISOString();

export const pendingDeleteKey = (mergedId: string) => `google-delete-pending:${mergedId}`;

export async function checkGoogleDelete(db: Queryable, mergedId: string, now: Date, own?: string) {
	const key = googleDeleteKey(mergedId);
	const rows = await db
		.selectFrom("auth_secret")
		.selectAll()
		.where("key", "in", [key, pendingDeleteKey(mergedId)])
		.execute();
	for (const row of rows) {
		if (row.value_json === own) continue;
		if (row.key !== key)
			throw new AppError(
				"conflict",
				"Send to Google again to confirm whether the contact was deleted.",
				{ details: { reason: "google_delete_unconfirmed" } },
			);
		if (row.updated_at > googleDeleteCutoff(now))
			throw new AppError(
				"conflict",
				"Google is deleting this contact. Try again when deletion finishes.",
				{ details: { reason: "google_delete_in_progress" } },
			);
		await db
			.deleteFrom("auth_secret")
			.where("key", "=", key)
			.where("updated_at", "<=", googleDeleteCutoff(now))
			.execute();
	}
}

export interface ReturnedGoogleLink {
	evidenced?: boolean;
	id: string;
	writes: Partial<Record<Field, string>>;
	localFirst: Field[];
	contactIds: string[];
}

// The restored person owns the link again, but a merged write may still
// need correcting. Keep only its revisions and row IDs in undo history.
async function returnedWrites(tx: Tx, record: UndoRecord, json: string, changes: UndoChanges) {
	const saved = readBaseline(json);
	const id = linkIdentity(json);
	if (!id) return json;
	const writes: ReturnedGoogleLink["writes"] = {};
	const contacts = new Set<string>();
	const localFirst: Field[] = [];
	const evidenced = mergedWrites(saved).some((w) => w.last > record.mergeId);
	// Field revisions and row IDs still control correction. Only older
	// outstanding requests need their field values reconstructed.
	const pending = !evidenced && pendingMergedSend(saved);
	const sending = pending && pending.written > record.mergeId ? pending : undefined;
	const people = await loadPersonDetails(
		tx,
		sending ? [record.mergedId, record.keptId] : [record.mergedId],
	);
	const source = people.find((person) => person.id === record.mergedId);
	const keeper = people.find((person) => person.id === record.keptId);
	if (!source) return json;
	const restored = googlePerson(source, "en");
	const translated = restored.render("zh-TW");
	for (const field of fieldNames) {
		const prior = readAgreement(field, saved[field]);
		if (
			field === "memberships" ||
			!prior?.written ||
			prior.written <= record.mergeId ||
			!prior.mine.length
		)
			continue;
		const rows = prior.language === "zh-TW" ? translated[field] : restored.fields[field];
		if (isDeepStrictEqual(prior.mine, rows)) continue;
		writes[field] = prior.written;
		if (prior.language === "zh-TW") localFirst.push(field);
		if (!prior.contactIds) continue;
		const owned = groupBy([...(restored.contactIds[field] ?? []).entries()], ([, id]) => id);
		for (const [i, id] of prior.contactIds.entries()) {
			if (!owned.get(id)?.some(([j]) => isDeepStrictEqual(rows[j], prior.mine[i])))
				contacts.add(id);
		}
	}
	// The outstanding request has no agreed rows yet. As with a superseded
	// agreement, deletion can reconstruct these fields from the keeper's edits.
	if (sending && keeper) {
		const mapped = googlePerson(keeper, sending.language);
		for (const field of sending.fields) {
			if (field === "memberships" || writes[field]) continue;
			writes[field] = sending.written;
			if (sending.language === "zh-TW") localFirst.push(field);
			for (const id of mapped.contactIds[field] ?? []) contacts.add(id);
		}
	}
	if (!evidenced && !Object.keys(writes).length) return json;
	changes.returnedGoogleLink = {
		id,
		writes,
		contactIds: [...contacts],
		localFirst,
		...(evidenced && { evidenced }),
	};
	return contacts.size ? returnedContacts(json, contacts) : json;
}

async function returnGoogleLink(tx: Tx, record: UndoRecord, at: string, changes: UndoChanges) {
	const { keptId, mergedId, googleLinkBeforeMerge: original } = record;
	const current = await tx
		.selectFrom("google_link")
		.select(["resource_name", "baseline_json"])
		.where("person_id", "=", keptId)
		.executeTakeFirst();
	const id = original && linkIdentity(original.baseline_json);
	// Pre-upgrade records recorded a resource name or only a boolean.
	const returned =
		current &&
		(!original ||
			(id
				? id === linkIdentity(current.baseline_json)
				: current.resource_name === original.resource_name));
	if (returned)
		await tx
			.updateTable("google_link")
			.set({
				person_id: mergedId,
				baseline_json: await returnedWrites(tx, record, current.baseline_json, changes),
			})
			.where("person_id", "=", keptId)
			.execute();
	if (original && !returned) {
		// A replacement belongs to the keeper. Restore the missing name so the
		// next lookup asks the owner before creating anything for the other person.
		const owner = await tx
			.selectFrom("google_link")
			.select("person_id")
			.where("resource_name", "=", original.resource_name)
			.executeTakeFirst();
		if (owner) await restoreSharedLink(tx, at, original, owner.person_id);
		else await tx.insertInto("google_link").values(original).execute();
		return false;
	}
	await closeReviewItems(
		tx,
		at,
		{ personId: keptId, kind: GOOGLE_CONTACT_REVIEW_KINDS },
		"dismissed",
		{ mergedId },
	);
	return true;
}

async function restoreGoogleReviews(tx: Tx, record: PersonMergeRecord) {
	const { keptId, mergedId } = record;
	for (const saved of record.dismissedGoogleReviews ?? []) {
		if (!saved.fingerprint) continue;
		const row = await tx
			.selectFrom("review_item")
			.selectAll()
			.where("id", "=", saved.id)
			.where("kind", "=", saved.kind)
			.executeTakeFirst();
		if (!row) continue;
		const dismissed =
			row.status === "dismissed" &&
			row.person_id === mergedId &&
			row.resolution_json === JSON.stringify({ keptId });
		const reused =
			row.kind === "google_merged" && row.status === "open" && row.person_id === keptId;
		if (!dismissed && !reused) continue;
		const state = await googleReviewState(tx, row, mergedId, true);
		if (state?.fingerprint !== saved.fingerprint) continue;
		const { payload } = state;
		if ("deferred" in payload) payload.deferred = saved.deferred || (reused && payload.deferred);
		await updateReviewRow(tx, row, {
			person_id: mergedId,
			payload_json: JSON.stringify(payload),
			status: "open",
			resolution_json: null,
			resolved_at: null,
		});
	}
}

async function undoMergedGoogleContact(
	tx: Tx,
	record: UndoRecord,
	at: string,
	changes: UndoChanges,
) {
	const { keptId, mergedId } = record;
	const run = await readSetting(tx, "googleRun");
	const sameAccount =
		(record.googleLinkGeneration ?? 0) === run.generation &&
		(record.googleLinkAccount === undefined || record.googleLinkAccount === run.linkEmail);
	const unchanged =
		sameAccount &&
		(!record.inheritedGoogleLink || (await returnGoogleLink(tx, record, at, changes)));
	if (unchanged) await restoreGoogleReviews(tx, record);
	const link = await tx
		.selectFrom("google_link")
		.select("baseline_json")
		.where("person_id", "=", keptId)
		.executeTakeFirst();
	const data = transferred(record);
	const values = projectedValues(record.originals, data, record.mergeId);
	if (link) {
		// A corrective send can clear every copied value before deletion.
		// Remember only which link had them, so a new link stays independent.
		const id = contributedLink(link.baseline_json, values, mergedId);
		if (id) changes.googleLinkId = id;
		if (data.contactIds.size) {
			const baseline_json = returnedContacts(link.baseline_json, data.contactIds);
			if (baseline_json !== link.baseline_json)
				await tx
					.updateTable("google_link")
					.set({ baseline_json })
					.where("person_id", "=", keptId)
					.execute();
		}
	}
	// These previews bind the merged values. A new comparison needs the
	// current Google copy. Re-read even unchanged contacts on the next receive.
	const previews = await tx
		.selectFrom("review_item")
		.selectAll()
		.where("person_id", "=", keptId)
		.where("status", "=", "open")
		.where("kind", "in", ["google_conflict", "google_update"])
		.execute();
	if (previews.length) {
		for (const item of previews) {
			if (item.kind !== "google_update" && item.kind !== "google_conflict") continue;
			const payload = reviewPayload(item, item.kind);
			if ((payload.revision ?? item.id) <= record.mergeId || !values.inReview(item, payload))
				continue;
			await closeReviewRow(tx, at, item, "dismissed", { reason: "unmerge" });
			if (payload.received && run.syncToken)
				await writeSetting(tx, at, "googleRun", {
					...run,
					syncToken: undefined,
					syncParams: undefined,
				});
		}
	}
	// An outer undo can also move earlier merges back under their original person.
	const open = await tx
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_merged")
		.where("person_id", "=", keptId)
		.where("status", "=", "open")
		.execute();
	for (const item of open) {
		const source = reviewPayload(item, "google_merged").mergedId;
		if ((await currentPersonId(tx, source)) !== keptId)
			await closeReviewRow(tx, at, item, "dismissed", { reason: "unmerge" });
	}
	const restored = await tx
		.updateTable("google_link")
		.set({ keep_after_merge: 0 })
		.where("person_id", "=", mergedId)
		.returning("person_id")
		.executeTakeFirst();
	if (restored || !sameAccount) return false;
	const question = await tx
		.selectFrom("review_item")
		.select("resolution_json")
		.where("subject_key", "=", reviewSubject.googleMerged(mergedId))
		.where("status", "=", "resolved")
		.executeTakeFirst();
	return !!question?.resolution_json && JSON.parse(question.resolution_json)?.decision === "delete";
}

type UndoRecord = PersonMergeRecord & { mergeId: string; mergedAt: string };

interface UndoNotices {
	selfNotRestored?: true;
	noteNeedsReview?: true;
	fieldsErased?: true;
	keptTags?: string[];
	keptRejections?: string[];
}

interface UndoMedia {
	skippedCardIds: string[];
	stayedMedia?: Pick<PersonMergeRecord, "photoIds" | "faceIds" | "reviewItemIds">;
}

interface UndoChanges extends UndoNotices, UndoMedia {
	googleLinkId?: string;
	returnedGoogleLink?: ReturnedGoogleLink;
	returnedIdentityIds: string[];
	restoredFields: Array<{ identityId: string; personId: string }>;
	titleCopies: Array<{ originalId: string; copyId: string }>;
	mergeId: string;
	keptAdditions: Array<
		RoleChildren & { fromIdentityId: string | null; toIdentityId: string | null; created: boolean }
	>;
	primaryRoles: Array<{ personId: string; identityId: string | null }>;
}

/** Replay outstanding folds in order. Even a collapsed duplicate in the pre-fold
 * snapshot will be recreated on role undo, so it is a dependency too. */
async function checkLaterRoleMerges(tx: Tx, record: UndoRecord) {
	const involved = new Set([...record.identities, ...record.identityFields].map((role) => role.id));
	const { titleIds, contactIds } = transferredRows(record);
	const cards = new Set(record.cardIds);
	const depends = (role: Role) =>
		involved.has(role.identity.id) ||
		role.titles.some((row) => titleIds.has(row.id)) ||
		role.contacts.some((row) => contactIds.has(row.id)) ||
		role.cardIds.some((id) => cards.has(id));
	let latest: (MergePair & { mergeId: string }) | undefined;
	for (const change of await currentRoleMerges(tx, record.keptId)) {
		if (change.id <= record.mergeId || !change.after_json) continue;
		const { kept, merged, after } = JSON.parse(change.after_json) as IdentityMergeRecord;
		if (![kept, merged, after].some(depends)) continue;
		involved.add(kept.identity.id);
		latest = { mergeId: change.group_id, mergedId: change.entity_id, keptId: kept.identity.id };
	}
	if (latest)
		throw new AppError(
			"conflict",
			`A transferred role or detail was merged later. Undo role merge ${latest.mergeId} first.`,
			{ details: { reason: "later_role_merge", ...latest } },
		);
}

/** Pre-snapshot merges can recover their originals from the first editor or card write. */
async function recoverOriginals(tx: Tx, record: UndoRecord, before: PersonEdit) {
	for (const role of record.identities) {
		const original = before.identities.find((item) => item.id === role.id);
		if (!original) continue;
		role.children ??= {
			titleIds: original.titles.flatMap((title) => title.id ?? []),
			contactIds: original.contacts.flatMap((contact) => contact.id ?? []),
			cardIds: original.cardIds,
		};
	}
	if (record.originals) return;
	const { titleIds, contactIds } = transferredRows(record);
	const region = await defaultRegion(tx);
	const originals: OriginalDetails = { titles: [], contacts: [] };
	for (const role of before.identities) {
		for (const title of role.titles) {
			if (title.id && titleIds.has(title.id))
				originals.titles.push({
					id: title.id,
					fields: titleFields(titleValues(title, role.id ?? "", 0, "")),
				});
		}
	}
	for (const contact of [
		...before.contacts,
		...before.identities.flatMap((role) => role.contacts),
	]) {
		if (!contact.id || !contactIds.has(contact.id)) continue;
		const fields = contactValues(contact, null, 0, "", region);
		originals.contacts.push({
			id: contact.id,
			fields: contactFields(fields),
			normalized: fields.normalized,
		});
	}
	record.originals = originals;
}

/** A previous split can move a link without revoking it. Only follow explicit moves of
 * this card. An editor removal breaks continuity even if the same pair reappears. */
async function followPersonChanges(tx: Tx, record: UndoRecord) {
	const owners = new Map<string, string>();
	const revoked = new Set<string>();
	const linksByCard = groupBy(record.cardLinks, (link) => link.cardId);
	const wholeRoles = new Map(record.identities.map((role) => [role.id, role]));
	const cards = new Set(record.cardIds);
	let recover = !record.originals || record.identities.some((role) => !role.children);
	if (!recover && !cards.size && !record.identityFields.length) return { owners, revoked };
	const changes = await tx
		.selectFrom("change_log")
		.select(["action", "before_json", "after_json"])
		.where("entity_type", "=", "person")
		.where("entity_id", "=", record.keptId)
		.where("id", ">", record.mergeId)
		.where((eb) => eb.or([eb("action", "=", "unmerge"), eb("before_json", "is not", null)]))
		.orderBy("id")
		.execute();
	for (const row of changes) {
		if (row.action === "unmerge" && row.after_json) {
			const undo = JSON.parse(row.after_json) as Partial<UndoChanges> & { mergedId: string };
			for (const id of undo.returnedIdentityIds ?? []) owners.set(id, undo.mergedId);
			for (const move of undo.keptAdditions ?? []) {
				if (!move.fromIdentityId || !move.toIdentityId || move.fromIdentityId === move.toIdentityId)
					continue;
				owners.set(move.fromIdentityId, undo.mergedId);
				for (const cardId of move.cardIds) {
					for (const link of linksByCard.get(cardId) ?? []) {
						if (link.toIdentityId === move.fromIdentityId) link.toIdentityId = move.toIdentityId;
					}
				}
			}
			continue;
		}
		if (!row.before_json || (!recover && !cards.size)) continue;
		const before = JSON.parse(row.before_json) as PersonEdit;
		if (!Array.isArray(before.identities)) continue;
		if (recover) {
			await recoverOriginals(tx, record, before);
			recover = false;
		}
		if (!cards.size || !row.after_json) continue;
		const after = JSON.parse(row.after_json) as PersonEdit;
		if (!Array.isArray(after.identities)) continue;
		const remaining = new Map(after.identities.map((role) => [role.id, new Set(role.cardIds)]));
		for (const role of before.identities) {
			for (const id of role.cardIds) {
				if (!role.id || !cards.has(id) || remaining.get(role.id)?.has(id)) continue;
				const original =
					wholeRoles.get(role.id)?.children?.cardIds.includes(id) ||
					linksByCard.get(id)?.some((link) => link.toIdentityId === role.id);
				if (original) revoked.add(id);
			}
		}
	}
	return { owners, revoked };
}

/** A card moves as a unit. A missing or new link, or detaching and confirming again
 * (even to the same person and role), supersedes the merge's ownership decision. */
async function cardsToReturn(tx: Tx, record: UndoRecord, revoked: Set<string>) {
	const expected = new Map(record.cardIds.map((id) => [id, new Set<string>()]));
	for (const role of record.identities) {
		for (const id of role.children?.cardIds ?? []) expected.get(id)?.add(role.id);
	}
	// Check every destination before changing any of a multi-role card's links.
	if (record.cardLinks.length) {
		const homes = await tx
			.selectFrom("identity")
			.select("id")
			.where("person_id", "=", record.mergedId)
			.execute();
		const available = new Set(homes.map((row) => row.id));
		for (const link of record.cardLinks) {
			if (!available.has(link.fromIdentityId) || !link.added) expected.delete(link.cardId);
			else expected.get(link.cardId)?.add(link.toIdentityId);
		}
	}
	const detached = await inChunks(record.cardIds, (ids) =>
		tx
			.selectFrom("change_log")
			.select("entity_id")
			.where("entity_type", "=", "card")
			.where("entity_id", "in", ids)
			.where("action", "=", "detach")
			.where("id", ">", record.mergeId)
			.execute(),
	);
	for (const row of detached) expected.delete(row.entity_id);
	for (const id of revoked) expected.delete(id);
	const owned = await inChunks([...expected.keys()], (ids) =>
		tx
			.selectFrom("card")
			.leftJoin("card_identity", "card_identity.card_id", "card.id")
			.select(["card.id", "card_identity.identity_id"])
			.where("card.person_id", "=", record.keptId)
			.where("card.id", "in", ids)
			.execute(),
	);
	const legacy = new Set(record.identities.filter((role) => !role.children).map((role) => role.id));
	const returning = new Set<string>();
	for (const [id, links] of groupBy(owned, (row) => row.id)) {
		const wanted = expected.get(id);
		if (!wanted) continue;
		const current = new Set(links.flatMap((row) => row.identity_id ?? []));
		if (
			[...wanted].every((role) => current.has(role)) &&
			[...current].every((role) => wanted.has(role) || legacy.has(role))
		)
			returning.add(id);
	}
	return returning;
}

async function restoreCardLinks(tx: Tx, record: PersonMergeRecord, returning: ReadonlySet<string>) {
	for (const link of record.cardLinks) {
		if (!returning.has(link.cardId)) continue;
		// Several original links can share one replacement after a previous split.
		await tx
			.insertInto("card_identity")
			.values({ card_id: link.cardId, identity_id: link.fromIdentityId })
			.execute();
		await tx
			.deleteFrom("card_identity")
			.where("card_id", "=", link.cardId)
			.where("identity_id", "=", link.toIdentityId)
			.execute();
	}
}

type Role = Awaited<ReturnType<typeof readRole>>;

/** Reuse only an unambiguous match with room for every row. A new role shares the
 * organization and department, never the other person's notes, dates or source card. */
async function keeperRole(
	tx: Tx,
	source: IdentityTable,
	transferring: Set<string>,
	additions: RoleChildren,
	at: string,
) {
	const roles = await tx
		.selectFrom("identity")
		.selectAll()
		.where("person_id", "=", source.person_id)
		.orderBy("sort_order", "desc")
		.execute();
	const matches = roles.filter(
		(role) =>
			!transferring.has(role.id) &&
			role.organization_id === source.organization_id &&
			role.department_local === source.department_local &&
			role.department_latin === source.department_latin &&
			role.is_current === source.is_current,
	);
	const match = matches[0];
	if (match && matches.length === 1) {
		const role = await readRole(tx, source.person_id, match.id);
		if (
			role.titles.length + additions.titleIds.length <= ROLE_LIMITS.titles &&
			role.contacts.length + additions.contactIds.length <= ROLE_LIMITS.contacts &&
			new Set([...role.cardIds, ...additions.cardIds]).size <= ROLE_LIMITS.cards
		) {
			return { role, created: false };
		}
	}
	const identity: IdentityTable = {
		id: newId(),
		person_id: source.person_id,
		organization_id: source.organization_id,
		department_local: source.department_local,
		department_latin: source.department_latin,
		is_primary: 0,
		is_current: source.is_current,
		start_date: null,
		end_date: null,
		note: "",
		sort_order: (roles[0]?.sort_order ?? -1) + 1,
		source_card_id: null,
		created_at: at,
		updated_at: at,
	};
	await tx.insertInto("identity").values(identity).execute();
	const role: Role = { identity, titles: [], contacts: [], cardIds: [] };
	return { role, created: true };
}

async function keepAdditions(
	tx: Tx,
	source: Role,
	transferring: Set<string>,
	additions: RoleChildren,
	at: string,
) {
	const { role, created } = await keeperRole(tx, source.identity, transferring, additions, at);
	const toIdentityId = role.identity.id;
	for (const [table, existing, ids] of [
		["identity_title", role.titles, additions.titleIds],
		["contact_point", role.contacts, additions.contactIds],
	] as const) {
		let order = Math.max(-1, ...existing.map((item) => item.sort_order));
		for (const id of ids) {
			await tx
				.updateTable(table)
				.set({ identity_id: toIdentityId, sort_order: ++order, updated_at: at })
				.where("id", "=", id)
				.execute();
		}
	}
	for (const id of additions.cardIds) {
		await tx
			.insertInto("card_identity")
			.values({ card_id: id, identity_id: toIdentityId })
			.onConflict((conflict) => conflict.doNothing())
			.execute();
		await tx
			.deleteFrom("card_identity")
			.where("identity_id", "=", source.identity.id)
			.where("card_id", "=", id)
			.execute();
	}
	return { fromIdentityId: source.identity.id, toIdentityId, created, ...additions };
}

/** Keep the edited version under a fresh id. Whole roles will route those new rows
 * through the same split as other additions. Shared roles already belong to the keeper. */
async function splitEditedDetails(tx: Tx, record: UndoRecord, changes: UndoChanges, at: string) {
	if (!record.originals) return;
	const { titles, contacts } = record.originals;
	const transferring = new Set(record.identities.map((role) => role.id));
	const additions = new Map<string | null, RoleChildren>();
	function copyId(identityId: string | null, kind: "titleIds" | "contactIds") {
		const id = newId();
		if (identityId === null || !transferring.has(identityId)) {
			const rows = additions.get(identityId) ?? { titleIds: [], contactIds: [], cardIds: [] };
			rows[kind].push(id);
			additions.set(identityId, rows);
		}
		return id;
	}
	const currentTitles = await inChunks(
		titles.map((row) => row.id),
		(ids) =>
			tx
				.selectFrom("identity_title")
				.innerJoin("identity", "identity.id", "identity_title.identity_id")
				.selectAll("identity_title")
				.where("identity.person_id", "=", record.keptId)
				.where("identity_title.id", "in", ids)
				.execute(),
	);
	const byTitle = new Map(currentTitles.map((row) => [row.id, row]));
	for (const { id, fields } of titles) {
		const row = byTitle.get(id);
		if (!row || isDeepStrictEqual(titleFields(row), fields)) continue;
		const copy = copyId(row.identity_id, "titleIds");
		await tx
			.insertInto("identity_title")
			.values({ ...row, id: copy, source_card_id: null, created_at: at, updated_at: at })
			.execute();
		await tx
			.updateTable("identity_title")
			.set({ ...fields, updated_at: at })
			.where("id", "=", id)
			.execute();
		changes.titleCopies.push({ originalId: id, copyId: copy });
	}
	const currentContacts = await inChunks(
		contacts.map((row) => row.id),
		(ids) =>
			tx
				.selectFrom("contact_point")
				.selectAll()
				.where("person_id", "=", record.keptId)
				.where("id", "in", ids)
				.execute(),
	);
	const byContact = new Map(currentContacts.map((row) => [row.id, row]));
	for (const { id, fields, normalized } of contacts) {
		const row = byContact.get(id);
		if (!row || isDeepStrictEqual(contactFields(row), fields)) continue;
		const copy = copyId(row.identity_id, "contactIds");
		await tx
			.insertInto("contact_point")
			.values({ ...row, id: copy, source_card_id: null, created_at: at, updated_at: at })
			.execute();
		await tx
			.updateTable("contact_point")
			.set({ ...fields, normalized, updated_at: at })
			.where("id", "=", id)
			.execute();
	}
	for (const [id, rows] of additions)
		changes.keptAdditions.push({ ...rows, fromIdentityId: id, toIdentityId: id, created: false });
}

async function returnWholeRoles(
	tx: Tx,
	record: PersonMergeRecord,
	returning: Set<string>,
	changes: UndoChanges,
	at: string,
) {
	const { keptId, mergedId, identities } = record;
	if (!identities.length) return;
	const transferring = new Set(identities.map((role) => role.id));
	const originals = transferredRows(record);
	const current = await tx
		.selectFrom("identity")
		.select("id")
		.where("person_id", "=", keptId)
		.execute();
	const present = new Set(current.map((role) => role.id));
	let preferred: string | undefined;
	for (const identity of identities) {
		if (!present.has(identity.id)) continue;
		changes.returnedIdentityIds.push(identity.id);
		const source = await readRole(tx, keptId, identity.id);
		if (source.identity.is_primary) preferred = identity.id;
		const { children } = identity;
		const later: RoleChildren = {
			titleIds: source.titles
				.filter((row) => children && !originals.titleIds.has(row.id))
				.map((row) => row.id),
			contactIds: source.contacts
				.filter((row) => children && !originals.contactIds.has(row.id))
				.map((row) => row.id),
			cardIds: source.cardIds.filter((id) => !returning.has(id)),
		};
		if (later.titleIds.length || later.contactIds.length || later.cardIds.length) {
			changes.keptAdditions.push(await keepAdditions(tx, source, transferring, later, at));
		}
		await tx
			.updateTable("identity")
			.set({
				person_id: mergedId,
				is_primary: identity.wasPrimary ? 1 : 0,
				sort_order: identity.sortOrder,
				updated_at: at,
			})
			.where("id", "=", identity.id)
			.execute();
		await tx
			.updateTable("contact_point")
			.set({ person_id: mergedId })
			.where("identity_id", "=", identity.id)
			.where("person_id", "=", keptId)
			.execute();
	}
	return preferred;
}

/** Same fallback as the editor, after preserving any surviving explicit choice. */
async function ensurePrimary(tx: Tx, personId: string, at: string, preferred?: string) {
	const roles = await tx
		.selectFrom("identity")
		.select(["id", "is_primary"])
		.where("person_id", "=", personId)
		.orderBy("is_primary", "desc")
		.orderBy("is_current", "desc")
		.orderBy("sort_order")
		.orderBy("id")
		.execute();
	const primary = preferred ?? roles[0]?.id;
	for (const role of roles) {
		const is_primary = role.id === primary ? 1 : 0;
		if (is_primary !== role.is_primary)
			await tx
				.updateTable("identity")
				.set({ is_primary, updated_at: at })
				.where("id", "=", role.id)
				.execute();
	}
	return { personId, identityId: primary ?? null };
}

async function returnTitles(tx: Tx, { titles, mergedId, keptId }: PersonMergeRecord, at: string) {
	for (const title of titles) {
		const home = await tx
			.selectFrom("identity")
			.select("id")
			.where("id", "=", title.fromIdentityId)
			.where("person_id", "=", mergedId)
			.executeTakeFirst();
		if (home === undefined) continue;
		await tx
			.updateTable("identity_title")
			.set({ identity_id: title.fromIdentityId, sort_order: title.sortOrder, updated_at: at })
			.where("id", "=", title.id)
			.where(
				"identity_id",
				"in",
				tx.selectFrom("identity").select("id").where("person_id", "=", keptId),
			)
			.execute();
	}
}

async function returnContacts(
	tx: Tx,
	{ keptId, mergedId }: MergePair,
	contacts: PersonMergeRecord["contacts"],
	at: string,
) {
	for (const contact of contacts) {
		await tx
			.updateTable("contact_point")
			.set({
				person_id: mergedId,
				identity_id: contact.fromIdentityId,
				sort_order: contact.sortOrder,
				updated_at: at,
			})
			.where("id", "=", contact.id)
			.where("person_id", "=", keptId)
			.execute();
	}
}

async function restoreIdentityFields(
	tx: Tx,
	record: UndoRecord,
	owners: Map<string, string>,
	changes: UndoChanges,
	at: string,
) {
	const affected = new Set<string>();
	for (const change of record.identityFields) {
		// Only an earlier person undo can authorize restoring a field on a third person's role.
		const personId = owners.get(change.id) ?? record.keptId;
		const current = await tx
			.selectFrom("identity")
			.selectAll()
			.where("id", "=", change.id)
			.where("person_id", "=", personId)
			.executeTakeFirst();
		if (!current) continue;
		const back = restored<IdentityFields>(current, change);
		if (isEmpty(back)) continue;
		await tx
			.updateTable("identity")
			.set({ ...back, updated_at: at })
			.where("id", "=", change.id)
			.where("person_id", "=", personId)
			.execute();
		changes.restoredFields.push({ identityId: change.id, personId });
		if (personId !== record.keptId) affected.add(personId);
	}
	await refreshPeople(tx, at, [...affected]);
}

/** A vocabulary merge may have replaced the tag id. The marker follows the link.
 * For pre-upgrade links compare both surviving rows at undo, including restores
 * of old backups. A same-tick recreation is indistinguishable, so keep and report it. */
async function removeMergeCopies(tx: Tx, record: UndoRecord): Promise<UndoNotices> {
	const { keptId, mergedId, mergeId, mergedAt } = record;
	for (const table of ["person_tag", "face_rejection"] as const)
		await tx
			.deleteFrom(table)
			.where("person_id", "=", keptId)
			.where("copied_by_merge", "=", mergeId)
			.execute();

	// A null marker now belongs to the keeper, even if both links came from one import.
	if (record.copyMarkers === true) return {};

	const people = [keptId, mergedId];
	const tags = await inChunks(record.tagIds, (ids) =>
		tx
			.selectFrom("person_tag")
			.innerJoin("tag", "tag.id", "person_tag.tag_id")
			.select([
				"person_id",
				"tag_id as id",
				"tag.name",
				"source",
				"person_tag.created_at",
				"copied_by_merge",
			])
			.where("person_id", "in", people)
			.where("tag_id", "in", ids)
			.execute(),
	);
	const faces = await inChunks(record.rejectedFaceIds, (ids) =>
		tx
			.selectFrom("face_rejection")
			.select(["person_id", "face_id as id", "face_id as name", "created_at", "copied_by_merge"])
			.where("person_id", "in", people)
			.where("face_id", "in", ids)
			.execute(),
	);

	function classify(
		rows: Array<{
			id: string;
			name: string;
			person_id: string;
			created_at: string;
			copied_by_merge: string | null;
			source?: string;
		}>,
	) {
		const remove: string[] = [],
			keep: string[] = [];
		for (const [id, pair] of groupBy(rows, (row) => row.id)) {
			const kept = pair.find((row) => row.person_id === keptId);
			if (!kept || kept.copied_by_merge !== null) continue;
			const source = pair.find((row) => row.person_id === mergedId);
			if (
				source &&
				kept.created_at < mergedAt &&
				source.created_at === kept.created_at &&
				source.source === kept.source
			)
				remove.push(id);
			else keep.push(kept.name);
		}
		return { remove, keep };
	}
	const tagLinks = classify(tags),
		rejections = classify(faces);
	for (const ids of chunk(tagLinks.remove))
		await tx
			.deleteFrom("person_tag")
			.where("person_id", "=", keptId)
			.where("tag_id", "in", ids)
			.execute();
	for (const ids of chunk(rejections.remove))
		await tx
			.deleteFrom("face_rejection")
			.where("person_id", "=", keptId)
			.where("face_id", "in", ids)
			.execute();
	return {
		...(tagLinks.keep.length && { keptTags: tagLinks.keep }),
		...(rejections.keep.length && { keptRejections: rejections.keep }),
	};
}

function without(ids: string[], excluded: string[]) {
	const skip = new Set(excluded);
	return ids.filter((id) => !skip.has(id));
}

// Record the partition at undo, while photos and questions still have their card links.
async function stayedMedia(tx: Queryable, record: PersonMergeRecord, skippedCardIds: string[]) {
	const skipped = new Set(skippedCardIds);
	const faces = new Set<string>();
	for (const id of skipped) {
		for (const faceId of await faceIdsOfCard(tx, id)) faces.add(faceId);
	}
	const attached = async (table: "person_photo" | "review_item", ids: string[]) => {
		if (!skipped.size) return [];
		const rows = await inChunks(ids, (part) =>
			tx.selectFrom(table).select(["id", "card_id"]).where("id", "in", part).execute(),
		);
		return rows.filter((row) => row.card_id && skipped.has(row.card_id)).map((row) => row.id);
	};
	return {
		photoIds: await attached("person_photo", record.photoIds),
		faceIds: record.faceIds.filter((id) => faces.has(id)),
		reviewItemIds: await attached("review_item", record.reviewItemIds),
	};
}

async function returnMediaAndReviews(
	tx: Tx,
	{ keptId, mergedId }: MergePair,
	record: PersonMergeRecord,
	undo: UndoMedia,
) {
	const stayed = await stayedMedia(tx, record, undo.skippedCardIds);
	undo.stayedMedia = stayed;
	const back = [
		["card", without(record.cardIds, undo.skippedCardIds)],
		["person_photo", without(record.photoIds, stayed.photoIds)],
		["face", without(record.faceIds, stayed.faceIds)],
	] as const;
	for (const [table, ids] of back) {
		for (const part of chunk(ids)) {
			if (table === "card")
				await tx.deleteFrom("reading_compare").where("card_id", "in", part).execute();
			await tx
				.updateTable(table)
				.set({ person_id: mergedId })
				.where("id", "in", part)
				.where("person_id", "=", keptId)
				.execute();
		}
	}
	// v0.1.0 moved only person_id. Pair questions that can still move are
	// reconciled after this. An answer stays with the contacts it names.
	if (record.reviewChanges) return;
	for (const part of chunk(without(record.reviewItemIds, stayed.reviewItemIds))) {
		const rows = await tx
			.selectFrom("review_item")
			.selectAll()
			.where("id", "in", part)
			.where("person_id", "=", keptId)
			.where((eb) =>
				eb.or([
					eb("subject_key", "not like", "duplicate_person:pair:%"),
					eb("payload_json", "like", `%"${mergedId}"%`),
				]),
			)
			.execute();
		for (const row of rows) await updateReviewRow(tx, row, { person_id: mergedId });
	}
}

async function restoreIntroductions(tx: Tx, record: UndoRecord, returning: Set<string>) {
	for (const { cardId, introducerId } of record.clearedIntroductions ?? []) {
		const stayed = introducerId === record.mergedId;
		if (!stayed && !returning.has(cardId)) continue;
		// The owner may have chosen another introducer and then removed the link.
		const later = await tx
			.selectFrom("change_log")
			.select(["before_json", "after_json"])
			.where("entity_type", "=", "card")
			.where("entity_id", "=", cardId)
			.where("action", "=", "relationship")
			.where("id", ">", record.mergeId)
			.execute();
		if (
			later.some(
				(row) =>
					JSON.parse(row.before_json ?? "{}")?.introducerPersonId !==
					JSON.parse(row.after_json ?? "{}")?.introducerPersonId,
			)
		)
			continue;
		await tx
			.updateTable("card")
			.set({ introducer_person_id: introducerId })
			.where("person_id", "=", stayed ? record.keptId : record.mergedId)
			.where("id", "=", cardId)
			.where("introducer_person_id", "is", null)
			.execute();
	}
}

/** Two transfers into the same person can be undone in either order.
 * Close later role comparisons as soon as one of their roles goes home. */
async function retireRoleQuestions(tx: Tx, at: string, record: UndoRecord) {
	const ids = new Set(record.roleReviewIds);
	if (!ids.size && !record.identities.length) return;
	const transferred = new Set(record.identities.map((row) => row.id));
	const pending = await tx
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "duplicate_role")
		.where("status", "=", "open")
		.where("person_id", "=", record.keptId)
		.execute();
	for (const row of pending) {
		if (
			ids.has(row.id) ||
			reviewPayload(row, "duplicate_role").identityIds.some((id) => transferred.has(id))
		)
			await closeReviewRow(tx, at, row, "dismissed", {
				reason: "person_unmerge",
				mergeId: record.mergeId,
			});
	}
}

/** Keep each open question with its card and only offer decisions about titles
 * still on that role. A filled row may now have a different id on the keeper. */
async function reconcileTitleHistory(tx: Tx, record: UndoRecord, changes: UndoChanges, at: string) {
	const questions = await tx
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "title_history")
		.where("status", "=", "open")
		.where("person_id", "in", [record.keptId, record.mergedId])
		.execute();
	const transferred = new Set(record.identities.map((role) => role.id));
	const departments = new Set(
		record.identityFields
			.filter(
				({ after }) => after.department_latin !== undefined || after.department_local !== undefined,
			)
			.map(({ id }) => id),
	);
	const { titleIds } = transferredRows(record);
	const copies = new Map(changes.titleCopies.map((copy) => [copy.originalId, copy.copyId]));
	for (const item of questions) {
		const { card_id: cardId, person_id: personId } = item;
		if (!cardId || !personId) continue;
		let payload = reviewPayload(item, "title_history");
		if (
			!transferred.has(payload.identityId) &&
			!(payload.department && departments.has(payload.identityId)) &&
			![...payload.added, ...payload.notOnCard].some((row) => titleIds.has(row.id))
		)
			continue;
		const move = changes.keptAdditions.find(
			(row) => row.fromIdentityId === payload.identityId && row.cardIds.includes(cardId),
		);
		const identityId = move?.toIdentityId ?? payload.identityId;
		const role = await tx
			.selectFrom("identity")
			.select(["id", "department_local", "department_latin"])
			.where("id", "=", identityId)
			.where("person_id", "=", personId)
			.executeTakeFirst();
		const titles = role
			? await tx
					.selectFrom("identity_title")
					.selectAll()
					.where("identity_id", "=", identityId)
					.execute()
			: [];
		const byId = new Map(titles.map((title) => [title.id, title]));
		const target = (id: string) => byId.get(id) ?? byId.get(copies.get(id) ?? "");
		// A correction to an added row must not become its printed wording.
		const added = payload.added.flatMap((ref) => {
			const title = target(ref.id);
			return title ? [{ ...ref, id: title.id }] : [];
		});
		const notOnCard = payload.notOnCard.flatMap((ref) => {
			const title = target(ref.id);
			return title
				? [{ id: title.id, title: { local: title.title_local, latin: title.title_latin } }]
				: [];
		});
		if (!role || (!added.length && !notOnCard.length && !payload.department)) {
			await closeReviewRow(tx, at, item, "dismissed", {
				reason: "person_unmerge",
				mergeId: record.mergeId,
			});
			continue;
		}
		const subject = reviewSubject.titleHistory(cardId, identityId);
		const existing =
			subject === item.subject_key
				? undefined
				: await tx
						.selectFrom("review_item")
						.selectAll()
						.where("subject_key", "=", subject)
						.executeTakeFirst();
		if (existing?.status === "open") {
			const other = reviewPayload(existing, "title_history");
			for (const [target, refs] of [
				[added, other.added],
				[notOnCard, other.notOnCard],
			] as const) {
				for (const ref of refs) if (!target.some((row) => row.id === ref.id)) target.push(ref);
			}
			// The surviving question still belongs to its own printed block.
			payload = other;
		}
		if (payload.department)
			payload.department.stored = { local: role.department_local, latin: role.department_latin };
		if (existing)
			await closeReviewRow(tx, at, item, "dismissed", {
				reason: "replaced",
				replacementId: existing.id,
			});
		if (existing && existing.status !== "open") continue;
		await updateReviewRow(tx, existing ?? item, {
			subject_key: subject,
			person_id: personId,
			status: "open",
			resolution_json: null,
			resolved_at: null,
			payload_json: JSON.stringify({ ...payload, identityId, added, notOnCard }),
		});
	}
}

async function writeUnmergedPeople(
	tx: Tx,
	{ keptId, mergedId }: MergePair,
	kept: PersonTable,
	merged: PersonTable,
	record: UndoRecord,
	at: string,
) {
	const fields = restored<PersonFields>(kept, record.fields);
	const notices: UndoNotices = {};
	if (record.fieldsErased) notices.fieldsErased = true;
	if (record.noteSequence) {
		const sequence = await combinedNote(tx, kept);
		if (sequence?.groupId === record.noteSequence.groupId)
			fields.note = sequence.without(record.mergeId);
		else delete fields.note;
	}
	if ((record.noteSequence || record.fields.after.note !== undefined) && fields.note === undefined)
		notices.noteNeedsReview = true;
	// A choice made after the merge may return to the other person. Older merge
	// records left the original choice on the hidden row. Check both after moving faces.
	fields.avatar_face_id =
		(await loadConfirmedAvatar(tx, keptId, kept.avatar_face_id)) ??
		(await loadConfirmedAvatar(tx, keptId, fields.avatar_face_id ?? null));
	const mergedChoice = record.mergedAvatarFaceId ?? merged.avatar_face_id;
	await tx
		.updateTable("person")
		.set({ ...fields, ...nameKeys(fields), updated_at: nextUpdatedAt(at, kept.updated_at) })
		.where("id", "=", keptId)
		.execute();
	// Check after restoring the keeper, since that write may release the self mark.
	if (
		merged.is_self &&
		(await tx
			.selectFrom("person")
			.select("id")
			.where("is_self", "=", 1)
			.where("status", "!=", "merged")
			.executeTakeFirst())
	)
		notices.selfNotRestored = true;
	await tx
		.updateTable("person")
		.set({
			is_self: notices.selfNotRestored ? 0 : merged.is_self,
			status: record.mergedStatus,
			merged_into: null,
			avatar_face_id: await loadConfirmedAvatar(tx, mergedId, mergedChoice),
			updated_at: nextUpdatedAt(at, merged.updated_at),
		})
		.where("id", "=", mergedId)
		.execute();
	await refreshPersonSearch(tx, keptId);
	await refreshPersonSearch(tx, mergedId);
	return notices;
}

async function logPersonUnmerge(
	tx: Tx,
	{ keptId, mergedId }: MergePair,
	actor: string,
	at: string,
	changes: UndoChanges,
) {
	const groupId = newId();
	await recordChange(tx, at, {
		groupId,
		actor,
		entityType: "merge",
		entityId: mergedId,
		action: "unmerge",
		before: { keptId },
		after: changes,
	});
	await recordChange(tx, at, {
		groupId,
		actor,
		entityType: "person",
		entityId: keptId,
		action: "unmerge",
		after: { mergedId, ...changes },
	});
}

/** Takes a merge back: the merged record becomes its own person again with everything it had. */
export async function undoMergePeople(
	ctx: Ctx,
	mergedId: string,
	actor: string,
	mergeId?: string,
): Promise<
	UndoNotices & {
		keptId: string;
		googleContactDeleted?: true;
		keptLaterAdditions?: true;
		skippedCardLinks?: true;
	}
> {
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		await checkGoogleDelete(tx, mergedId, ctx.now());
		await reserveGoogleUntilCommit(tx, ctx.now());
		const { kept, merged, keptId, record } = await loadPersonMerge(tx, mergedId, mergeId);
		const { owners, revoked } = await followPersonChanges(tx, record);
		await checkLaterRoleMerges(tx, record);
		const pair = { keptId, mergedId };
		const returning = await cardsToReturn(tx, record, revoked);
		await restoreCardLinks(tx, record, returning);
		const changes: UndoChanges = {
			returnedIdentityIds: [],
			restoredFields: [],
			titleCopies: [],
			mergeId: record.mergeId,
			keptAdditions: [],
			primaryRoles: [],
			skippedCardIds: record.cardIds.filter((id) => !returning.has(id)),
		};
		await splitEditedDetails(tx, record, changes, at);
		await returnTitles(tx, record, at);
		await returnContacts(tx, pair, record.contacts, at);
		await restoreIdentityFields(tx, record, owners, changes, at);
		const preferred = await returnWholeRoles(tx, record, returning, changes, at);
		changes.primaryRoles.push(
			await ensurePrimary(tx, mergedId, at, preferred),
			await ensurePrimary(tx, keptId, at),
		);
		const associations = await removeMergeCopies(tx, record);
		await returnMediaAndReviews(tx, pair, record, changes);
		await restoreIntroductions(tx, record, returning);
		await restoreReviews(
			tx,
			at,
			record.reviewChanges ?? [],
			record.mergeId,
			changes.skippedCardIds,
			pair,
		);
		await retireRoleQuestions(tx, at, record);
		await reconcileTitleHistory(tx, record, changes, at);
		const notices = await writeUnmergedPeople(tx, pair, kept, merged, record, at);
		await refreshFaceQuestions(tx, at);
		await reconcilePairs(tx, at, { ...pair, mergeId: record.mergeId, undo: true });
		const deleted = await undoMergedGoogleContact(tx, record, at, changes);
		await logPersonUnmerge(tx, pair, actor, at, { ...changes, ...notices });
		return {
			...notices,
			...associations,
			keptId,
			...(deleted && { googleContactDeleted: true as const }),
			...(changes.keptAdditions.length > 0 && { keptLaterAdditions: true as const }),
			...(changes.skippedCardIds.length > 0 && { skippedCardLinks: true as const }),
		};
	});
}

async function loadOrganization(db: Queryable, id: string): Promise<OrganizationTable> {
	const row = await db
		.selectFrom("organization")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirst();
	if (row === undefined) throw new AppError("not_found", "Organisation not found");
	return row;
}

async function writeOrganizationFields(
	db: Queryable,
	at: string,
	organization: OrganizationTable,
	fields: Partial<OrganizationFields>,
): Promise<void> {
	const next = { ...organization, ...fields };
	await db
		.updateTable("organization")
		.set({
			...fields,
			name_key_local: next.name_local === "" ? "" : organizationKey(next.name_local),
			name_key_latin: next.name_latin === "" ? "" : organizationKey(next.name_latin),
			search_text: organizationSearchText(
				{ local: next.name_local, latin: next.name_latin },
				next.website,
				next.note,
			),
			updated_at: nextUpdatedAt(at, organization.updated_at),
		})
		.where("id", "=", organization.id)
		.execute();
}

// A name change affects every member's edit document. Otherwise only moved roles changed.
function changedMembers(fields: Partial<OrganizationFields>, moved: string[]) {
	return fields.name_local !== undefined || fields.name_latin !== undefined
		? undefined
		: new Set(moved);
}

// Role timestamps also change on ordinary edits and person merges. Count only explicit
// reassignments. A nested organisation merge and its undo leave this count unchanged.
async function assignmentVersions(db: Queryable, ids: string[]) {
	const rows = await inChunks(ids, (part) =>
		db
			.selectFrom("change_log")
			.select(["entity_id", (eb) => eb.fn.countAll().as("count")])
			.where("entity_type", "=", "merge")
			.where("entity_id", "in", part)
			.where("action", "=", "reassign_organization")
			.groupBy("entity_id")
			.execute(),
	);
	return new Map(rows.map((row) => [row.entity_id, Number(row.count)]));
}

function changedAssignment() {
	return new AppError(
		"conflict",
		"A role moved by this merge was removed or reassigned. The merge cannot be undone.",
		{ details: { reason: "organization_role_changed" } },
	);
}

async function checkAssignments(tx: Tx, record: OrganizationMergeRecord) {
	const { identityIds, keptId, assignments } = record;
	if (identityIds.length && !assignments) {
		throw new AppError("conflict", "This older merge has no record of the role assignments.", {
			details: { reason: "organization_assignments_unknown" },
		});
	}
	const original = new Map(assignments?.map((row) => [row.id, row]));
	const versions = await assignmentVersions(tx, identityIds);
	const moved: string[] = [];
	for (const part of chunk(identityIds)) {
		const roles = await tx
			.selectFrom("identity")
			.select(["id", "person_id", "created_at"])
			.where("id", "in", part)
			.where("organization_id", "=", keptId)
			.execute();
		if (roles.length !== part.length) throw changedAssignment();
		for (const role of roles) {
			const saved = original.get(role.id);
			if (
				!saved ||
				saved.created_at !== role.created_at ||
				saved.reassignments !== (versions.get(role.id) ?? 0)
			)
				throw changedAssignment();
			if (
				saved.person_id !== role.person_id &&
				(await currentPersonId(tx, saved.person_id)) !== role.person_id
			)
				throw changedAssignment();
			moved.push(role.person_id);
		}
	}
	return moved;
}

/**
 * Two organisation records that are one organisation: every role at the merged one now points at
 * the kept one, and the kept one takes whatever name script, website or note it lacked.
 */
export async function mergeOrganizations(
	ctx: Ctx,
	keptId: string,
	mergedId: string,
	actor: string,
): Promise<OrganizationMergeRecord & { mergeId: string }> {
	if (keptId === mergedId) {
		throw new AppError("bad_request", "An organisation cannot be merged into itself");
	}
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		const kept = await loadOrganization(tx, keptId);
		const merged = await loadOrganization(tx, mergedId);
		if (kept.status === "merged" || merged.status === "merged") {
			throw new AppError("conflict", "One of these organisations was already merged into another");
		}
		const fields: FieldChange<OrganizationFields> = { before: {}, after: {} };
		for (const key of ["name_local", "name_latin", "website", "note"] as const) {
			if (kept[key] === "" && merged[key] !== "") fill(fields, kept, key, merged[key]);
		}
		const moved = await tx
			.updateTable("identity")
			.set({ organization_id: keptId, updated_at: at })
			.where("organization_id", "=", mergedId)
			.returning(["id", "person_id", "created_at"])
			.execute();
		const identityIds = moved.map((row) => row.id);
		const versions = await assignmentVersions(tx, identityIds);
		const assignments = moved.map((row) => ({ ...row, reassignments: versions.get(row.id) ?? 0 }));
		await writeOrganizationFields(tx, at, kept, fields.after);
		await tx
			.updateTable("organization")
			.set({
				status: "merged",
				merged_into: keptId,
				updated_at: nextUpdatedAt(at, merged.updated_at),
			})
			.where("id", "=", mergedId)
			.execute();
		await refreshOrganizationMembers(
			tx,
			at,
			[keptId, mergedId],
			changedMembers(
				fields.after,
				moved.map((row) => row.person_id),
			),
		);

		const record: OrganizationMergeRecord = {
			version: 1,
			keptId,
			mergedId,
			fields,
			identityIds,
			assignments,
		};
		const groupId = newId();
		await recordChange(tx, at, {
			groupId,
			actor,
			entityType: "merge",
			entityId: mergedId,
			action: "merge_organization",
			after: record,
		});
		await recordChange(tx, at, {
			groupId,
			actor,
			entityType: "organization",
			entityId: keptId,
			action: "merge",
			after: { mergedId, name: { local: merged.name_local, latin: merged.name_latin } },
		});
		return { ...record, mergeId: groupId };
	});
}

export async function undoMergeOrganizations(
	ctx: Ctx,
	mergedId: string,
	actor: string,
	mergeId?: string,
): Promise<{ keptId: string }> {
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		const merged = await loadOrganization(tx, mergedId);
		if (merged.status !== "merged" || merged.merged_into === null) {
			throw new AppError("conflict", "This organisation is not merged into another one");
		}
		const keptId = merged.merged_into;
		const kept = await loadOrganization(tx, keptId);
		if (kept.status === "merged") {
			throw new AppError(
				"conflict",
				"The kept organisation was itself merged later. Please undo that merge first.",
				{ details: { reason: "organization_merged_again" } },
			);
		}
		const record = await latestRecord<OrganizationMergeRecord>(
			tx,
			mergedId,
			"merge_organization",
			mergeId,
		);
		if (record.version !== 1 || record.mergedId !== mergedId || record.keptId !== keptId) {
			throw new AppError("conflict", "The record of this merge does not match its current state");
		}
		// Validate the resulting name and every batch before moving even the first role.
		const fields = restored<OrganizationFields>(kept, record.fields);
		if (
			!(fields.name_local ?? kept.name_local).trim() &&
			!(fields.name_latin ?? kept.name_latin).trim()
		) {
			throw new AppError("conflict", "Undo would leave the kept organisation without a name.", {
				details: { reason: "organization_name_required" },
			});
		}
		const moved = await checkAssignments(tx, record);
		for (const part of chunk(record.identityIds)) {
			await tx
				.updateTable("identity")
				.set({ organization_id: mergedId, updated_at: at })
				.where("id", "in", part)
				.execute();
		}
		await writeOrganizationFields(tx, at, kept, fields);
		await tx
			.updateTable("organization")
			.set({
				status: "active",
				merged_into: null,
				updated_at: nextUpdatedAt(at, merged.updated_at),
			})
			.where("id", "=", mergedId)
			.execute();
		await refreshOrganizationMembers(tx, at, [keptId, mergedId], changedMembers(fields, moved));

		const groupId = newId();
		await recordChange(tx, at, {
			groupId,
			actor,
			entityType: "merge",
			entityId: mergedId,
			action: "unmerge_organization",
			before: { keptId },
			after: { mergeId: record.mergeId },
		});
		await recordChange(tx, at, {
			groupId,
			actor,
			entityType: "organization",
			entityId: keptId,
			action: "unmerge",
			after: { mergedId },
		});
		return { keptId };
	});
}

type RoleContext = Pick<AppContext, "db" | "now" | "events">;

async function changeRoles(
	ctx: RoleContext,
	personId: string,
	mergedId: string,
	actor: string,
	baseUpdatedAt: string | undefined,
	keptId?: string,
	mergeId?: string,
) {
	const result = await writeTransaction(ctx.db, async (tx) => {
		if (keptId === undefined) await reserveGoogleUntilCommit(tx, ctx.now());
		const person = await loadPerson(tx, personId);
		if (
			person.status === "merged" ||
			(baseUpdatedAt !== undefined && person.updated_at !== baseUpdatedAt)
		) {
			throw new AppError("conflict", "This person changed. Reload before merging or undoing.", {
				details: { updatedAt: person.updated_at },
			});
		}
		const at = nextUpdatedAt(ctx.now().toISOString(), person.updated_at);
		const action = keptId === undefined ? "unmerge_identity" : "merge_identity";
		const groupId = newId();
		let record: IdentityMergeRecord & { reviewChanges?: ReviewChange[] };
		let revertedMergeId: string | undefined;
		if (keptId !== undefined) {
			const kept = await readRole(tx, personId, keptId);
			const merged = await readRole(tx, personId, mergedId);
			await foldRole(tx, kept, merged, at);
			const after = await readRole(tx, personId, keptId);
			const mapping: ReviewMapping = { roles: new Map(), titles: new Map() };
			mapFold(
				mapping,
				mergedId,
				keptId,
				merged.titles.filter((t) => !after.titles.some((other) => other.id === t.id)),
				after.titles,
			);
			const reviewChanges = await moveReviews(tx, at, groupId, mapping, personId);
			record = { version: 1, kept, merged, after, reviewChanges };
		} else {
			const last = await currentMerge(tx, mergedId, { personId });
			if (last?.after_json == null) {
				throw new AppError("conflict", "There is no role merge to undo for this person.");
			}
			checkMergeId(last.group_id, mergeId);
			revertedMergeId = last.group_id;
			record = JSON.parse(last.after_json) as IdentityMergeRecord;
			await restoreRoles(tx, personId, mergedId, record);
			await restoreReviews(tx, at, record.reviewChanges ?? [], last.group_id);
		}
		await tx
			.updateTable("person")
			.set({ ...nameKeys(person), updated_at: at })
			.where("id", "=", personId)
			.execute();
		await refreshPersonSearch(tx, personId);
		const change = { actor, groupId, action };
		await recordChange(tx, at, { ...change, entityType: "merge", entityId: mergedId });
		const pair = { keptId: record.kept.identity.id, mergedId };
		await recordChange(tx, at, {
			...change,
			entityType: "person",
			entityId: personId,
			after: keptId === undefined ? { ...pair, mergeId: revertedMergeId } : record,
		});
		// A kept role without an organisation takes the other one's, so only two set and
		// different organisations differ.
		const keptOrg = record.kept.identity.organization_id;
		const otherOrg = record.merged.identity.organization_id;
		const organizations =
			keptOrg !== null && otherOrg !== null && keptOrg !== otherOrg
				? { keptId: keptOrg, mergedId: otherOrg }
				: null;
		return {
			...pair,
			...(keptId !== undefined && { mergeId: change.groupId }),
			updatedAt: at,
			organizationsDiffer: organizations !== null,
			organizationMerge: keptId !== undefined ? organizations : null,
		};
	});
	ctx.events.publish({ type: "person", personId });
	return result;
}

export async function mergeIdentities(
	ctx: RoleContext,
	personId: string,
	keptId: string,
	mergedId: string,
	actor: string,
	baseUpdatedAt?: string,
) {
	if (keptId === mergedId) throw new AppError("bad_request", "A role cannot be merged into itself");
	return changeRoles(ctx, personId, mergedId, actor, baseUpdatedAt, keptId);
}

export async function undoMergeIdentities(
	ctx: RoleContext,
	personId: string,
	mergedId: string,
	actor: string,
	baseUpdatedAt?: string,
	mergeId?: string,
) {
	return changeRoles(ctx, personId, mergedId, actor, baseUpdatedAt, undefined, mergeId);
}
