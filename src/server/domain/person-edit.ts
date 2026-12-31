import type { CountryCode } from "libphonenumber-js/max";
import { matchKey } from "../../shared/bilingual.ts";
import {
	type ContactEdit,
	completeNameParts,
	type IdentityEdit,
	PERSON_LIMITS,
	type PersonEdit,
	type PersonSave,
	type TagEdit,
	type TitleEdit,
} from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type {
	ContactPointTable,
	IdentityTable,
	IdentityTitleTable,
	Queryable,
} from "../db/schema.ts";
import { chunk, flag, inChunks } from "../db/util.ts";
import { recordChange } from "./changelog.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { normalizeContact } from "./normalize.ts";
import { chosenOrganization, organizationTargets, resolveOrganization } from "./organizations.ts";
import { refreshPersonSearch, snapshotPersonEdit } from "./people-read.ts";
import { checkTagSelections, ensureTag, tagLimitError } from "./tags.ts";

export interface ApplyOptions {
	creation?: { key: string; hash: string } | null;
	nativeImport?: boolean;
	actor: string;
	/** What the owner did, for the change log: create, update, confirm_card, restore, import, merge. */
	action: string;
	groupId?: string;
	/** Card that new titles and contact details were read from. */
	sourceCardId?: string | null;
	/** Country assumed for phone numbers written without a country code. */
	defaultRegion: CountryCode;
	/**
	 * `updated_at` the edit was based on. When given and stale, the save is refused, so an edit made
	 * on an old copy cannot undo what was added in the meantime.
	 */
	baseUpdatedAt?: string | null;
}

export interface ApplyResult {
	personId: string;
	/** Ids of the identities, in the order of `edit.identities` after cleaning. */
	identityIds: string[];
	groupId: string;
	changeId: string;
	created: boolean;
}

const trimBilingual = (value: { local: string; latin: string }) => ({
	local: value.local.trim(),
	latin: value.latin.trim(),
});

function cleanContact(contact: ContactEdit): ContactEdit | null {
	const value = contact.value.trim();
	const valueLatin = contact.valueLatin.trim();
	if (value === "" && valueLatin === "") return null;
	return {
		...contact,
		label: contact.label.trim(),
		value,
		valueLatin,
		extension: contact.extension.trim(),
	};
}

function cleanTitle(title: TitleEdit): TitleEdit | null {
	const cleaned = trimBilingual(title.title);
	if (cleaned.local === "" && cleaned.latin === "") return null;
	return { ...title, title: cleaned };
}

const present = <T>(value: T | null): value is T => value !== null;

/** Trims text and drops rows that carry nothing, without touching what the owner typed. */
function cleanPersonEdit(edit: PersonEdit, keepEmptyRoles = false): PersonEdit {
	const identities = edit.identities
		.map(
			(identity): IdentityEdit => ({
				...identity,
				organization: trimBilingual(identity.organization),
				department: trimBilingual(identity.department),
				note: identity.note.trim(),
				titles: identity.titles.map(cleanTitle).filter(present),
				contacts: identity.contacts.map(cleanContact).filter(present),
				cardIds: [...new Set(identity.cardIds)],
			}),
		)
		.filter(
			(identity) =>
				keepEmptyRoles ||
				identity.id !== null ||
				identity.organizationId !== null ||
				identity.organization.local !== "" ||
				identity.organization.latin !== "" ||
				identity.department.local !== "" ||
				identity.department.latin !== "" ||
				identity.titles.length > 0 ||
				identity.contacts.length > 0 ||
				identity.cardIds.length > 0,
		);

	// Exactly one identity is the main one whenever there is any.
	const primaryIndex = (() => {
		const marked = identities.findIndex((identity) => identity.isPrimary);
		if (marked >= 0) return marked;
		return Math.max(
			identities.findIndex((identity) => identity.isCurrent),
			0,
		);
	})();

	const seenTags = new Set<string>();
	const tags: TagEdit[] = [];
	for (const tag of edit.tags) {
		const name = tag.name.trim();
		// Legacy script variants can be distinct tags. Resolve equivalent names by id below.
		const key = tag.selectedId ?? `${tag.category}\n${name}`;
		if (name === "" || seenTags.has(key)) continue;
		seenTags.add(key);
		tags.push({ ...tag, name });
	}

	return {
		...edit,
		name: trimBilingual(edit.name),
		familyName: trimBilingual(edit.familyName),
		givenName: trimBilingual(edit.givenName),
		reading: edit.reading.trim(),
		nickname: edit.nickname.trim(),
		note: edit.note.trim(),
		nextFollowupNote: edit.nextFollowupNote.trim(),
		identities: identities.map((identity, index) => ({
			...identity,
			isPrimary: index === primaryIndex,
		})),
		contacts: edit.contacts.map(cleanContact).filter(present),
		tags,
	};
}

/** Preview and save must agree after discarding whitespace-only fields. */
export function personWithSubstance(input: PersonEdit, keepEmptyRoles = false): PersonEdit | null {
	const edit = cleanPersonEdit(input, keepEmptyRoles);
	const named = edit.name.local !== "" || edit.name.latin !== "" || edit.nickname !== "";
	const hasOrg = edit.identities.some(
		(identity) =>
			identity.organizationId !== null ||
			identity.organization.local !== "" ||
			identity.organization.latin !== "",
	);
	const hasContact =
		edit.contacts.length > 0 || edit.identities.some((identity) => identity.contacts.length > 0);
	return named || hasOrg || hasContact ? edit : null;
}

function assertUniqueIds(edit: PersonEdit): void {
	const seen = new Set<string>();
	const check = (id: string | null, what: string) => {
		if (id === null) return;
		if (seen.has(id))
			throw new AppError("bad_request", `The same ${what} appears twice in the document`);
		seen.add(id);
	};
	for (const identity of edit.identities) {
		check(identity.id, "identity");
		for (const title of identity.titles) check(title.id, "title");
		for (const contact of identity.contacts) check(contact.id, "contact detail");
	}
	for (const contact of edit.contacts) check(contact.id, "contact detail");
}

export function personValues(edit: PersonEdit, at: string) {
	return {
		name_local: edit.name.local,
		name_latin: edit.name.latin,
		family_local: edit.familyName.local,
		given_local: edit.givenName.local,
		family_latin: edit.familyName.latin,
		given_latin: edit.givenName.latin,
		name_key_local: matchKey(edit.name.local),
		name_key_latin: matchKey(edit.name.latin),
		name_reading: edit.reading,
		nickname: edit.nickname,
		is_self: flag(edit.isSelf),
		note: edit.note,
		last_contacted_date: edit.lastContactedDate,
		next_followup_date: edit.nextFollowupDate,
		next_followup_note: edit.nextFollowupNote,
		avatar_face_id: edit.avatarFaceId,
		updated_at: at,
	};
}

export function contactValues(
	contact: ContactEdit,
	identityId: string | null,
	order: number,
	at: string,
	defaultRegion: CountryCode,
) {
	const basis = contact.value !== "" ? contact.value : contact.valueLatin;
	const normal = normalizeContact(contact.kind, basis, defaultRegion);
	return {
		identity_id: identityId,
		kind: contact.kind,
		label: contact.label,
		value: contact.value,
		value_latin: contact.valueLatin,
		normalized: normal.normalized,
		extension: contact.extension !== "" ? contact.extension : normal.extension,
		is_primary: flag(contact.isPrimary),
		status: contact.status,
		sort_order: order,
		updated_at: at,
	} satisfies Partial<ContactPointTable>;
}

export function identityValues(
	identity: IdentityEdit,
	organizationId: string | null,
	index: number,
	at: string,
) {
	return {
		organization_id: organizationId,
		department_local: identity.department.local,
		department_latin: identity.department.latin,
		is_primary: flag(identity.isPrimary),
		is_current: flag(identity.isCurrent),
		start_date: identity.startDate,
		end_date: identity.endDate,
		note: identity.note,
		sort_order: index,
		updated_at: at,
	} satisfies Partial<IdentityTable>;
}

export function titleValues(title: TitleEdit, identityId: string, order: number, at: string) {
	return {
		identity_id: identityId,
		title_local: title.title.local,
		title_latin: title.title.latin,
		is_current: flag(title.isCurrent),
		sort_order: order,
		updated_at: at,
	} satisfies Partial<IdentityTitleTable>;
}

export function preparePersonEdit(input: PersonEdit, keepEmptyRoles = false) {
	const edit = personWithSubstance(input, keepEmptyRoles);
	if (!edit) {
		throw new AppError(
			"bad_request",
			"A person needs at least a name, an organisation or one contact detail",
		);
	}
	assertUniqueIds(edit);

	return edit;
}

interface CardLink {
	cardId: string;
	identityId: string;
}

/**
 * Makes the stored card-to-role links of a person equal to the document. A card can be linked
 * only when it belongs to this person, or is the card being confirmed right now.
 */
async function syncCardLinks(
	db: Queryable,
	personId: string,
	sourceCardId: string | null,
	identityIds: readonly string[],
	wanted: readonly CardLink[],
): Promise<void> {
	const cardIds = [...new Set(wanted.map((link) => link.cardId))];
	const cards = await inChunks(cardIds, (part) =>
		db.selectFrom("card").select(["id", "person_id"]).where("id", "in", part).execute(),
	);
	const owner = new Map(cards.map((card) => [card.id, card.person_id]));
	for (const cardId of cardIds) {
		if (!owner.has(cardId)) throw new AppError("bad_request", "A linked card does not exist");
		if (owner.get(cardId) !== personId && cardId !== sourceCardId) {
			throw new AppError("bad_request", "A linked card belongs to another person");
		}
	}
	const stored = await inChunks(identityIds, (part) =>
		db.selectFrom("card_identity").selectAll().where("identity_id", "in", part).execute(),
	);
	const key = (cardId: string, identityId: string) => `${cardId}\n${identityId}`;
	const wantedKeys = new Set(wanted.map((link) => key(link.cardId, link.identityId)));
	const storedKeys = new Set(stored.map((row) => key(row.card_id, row.identity_id)));
	for (const row of stored) {
		if (wantedKeys.has(key(row.card_id, row.identity_id))) continue;
		await db
			.deleteFrom("card_identity")
			.where("card_id", "=", row.card_id)
			.where("identity_id", "=", row.identity_id)
			.execute();
	}
	for (const link of wanted) {
		if (storedKeys.has(key(link.cardId, link.identityId))) continue;
		storedKeys.add(key(link.cardId, link.identityId));
		await db
			.insertInto("card_identity")
			.values({ card_id: link.cardId, identity_id: link.identityId })
			.execute();
	}
}

async function loadEditBase(
	db: Queryable,
	personId: string,
	baseUpdatedAt: ApplyOptions["baseUpdatedAt"],
) {
	const existing = await db
		.selectFrom("person")
		.selectAll()
		.where("id", "=", personId)
		.executeTakeFirst();
	if (existing === undefined) throw new AppError("not_found", "Person not found");
	if (existing.status === "merged") {
		throw new AppError("conflict", "This person was merged into another one and cannot be edited");
	}
	if (
		baseUpdatedAt !== undefined &&
		baseUpdatedAt !== null &&
		baseUpdatedAt !== existing.updated_at
	) {
		throw new AppError(
			"conflict",
			"This person changed while you were editing. Reload to see the latest version.",
			{ details: { updatedAt: existing.updated_at } },
		);
	}
	return { before: await snapshotPersonEdit(db, personId), updatedAt: existing.updated_at };
}

async function validateProfile(db: Queryable, id: string, edit: PersonEdit, alreadySelf: boolean) {
	// An unchanged legacy mark must not prevent editing either conflicting contact.
	if (edit.isSelf && !alreadySelf) {
		const other = await db
			.selectFrom("person")
			.select("id")
			.where("is_self", "=", 1)
			.where("id", "!=", id)
			.where("status", "!=", "merged")
			.executeTakeFirst();
		if (other !== undefined) {
			throw new AppError("conflict", "Another profile is already marked as your own", {
				details: { personId: other.id },
			});
		}
	}

	if (edit.avatarFaceId !== null) {
		const face = await db
			.selectFrom("face")
			.select("person_id")
			.where("id", "=", edit.avatarFaceId)
			.executeTakeFirst();
		if (face === undefined || face.person_id !== id) {
			throw new AppError("bad_request", "The chosen avatar is not a confirmed face of this person");
		}
	}
}

async function writePerson(
	db: Queryable,
	at: string,
	id: string,
	edit: PersonEdit,
	previous: string | undefined,
	creation: ApplyOptions["creation"],
) {
	const personColumns = personValues(
		edit,
		previous === undefined ? at : nextUpdatedAt(at, previous),
	);
	if (previous === undefined) {
		await db
			.insertInto("person")
			.values({
				id,
				...personColumns,
				client_key: creation?.key ?? null,
				client_key_hash: creation?.hash ?? null,
				status: "active",
				merged_into: null,
				search_text: "",
				created_at: at,
			})
			.execute();
	} else {
		await db.updateTable("person").set(personColumns).where("id", "=", id).execute();
	}
}

async function loadStoredRows(db: Queryable, id: string) {
	const storedIdentities = await db
		.selectFrom("identity")
		.selectAll()
		.where("person_id", "=", id)
		.execute();
	const identityById = new Map(storedIdentities.map((row) => [row.id, row]));
	const identityIds = storedIdentities.map((row) => row.id);
	const titles = await inChunks(identityIds, (part) =>
		db.selectFrom("identity_title").selectAll().where("identity_id", "in", part).execute(),
	);
	const titleById = new Map(titles.map((row) => [row.id, row]));
	const contacts = await db
		.selectFrom("contact_point")
		.selectAll()
		.where("person_id", "=", id)
		.execute();
	const contactById = new Map(contacts.map((row) => [row.id, row]));
	return { identityById, identityIds, titles, titleById, contacts, contactById };
}

type StoredRows = Awaited<ReturnType<typeof loadStoredRows>>;

interface EditWrite {
	id: string;
	at: string;
	sourceCardId: string | null;
	options: ApplyOptions;
	change: { groupId: string; actor: string };
}

async function writeContact(
	db: Queryable,
	{ id, at, sourceCardId, options }: EditWrite,
	{ contactById }: StoredRows,
	contact: ContactEdit,
	identityId: string | null,
	order: number,
) {
	const stored = contact.id === null ? undefined : contactById.get(contact.id);
	if (contact.id !== null && stored === undefined) {
		const elsewhere = await db
			.selectFrom("contact_point")
			.select("person_id")
			.where("id", "=", contact.id)
			.executeTakeFirst();
		if (elsewhere !== undefined) {
			throw new AppError(
				"bad_request",
				"A contact detail in the document belongs to another person",
			);
		}
	}
	const columns = contactValues(contact, identityId, order, at, options.defaultRegion);
	if (stored !== undefined) {
		await db.updateTable("contact_point").set(columns).where("id", "=", stored.id).execute();
		return stored.id;
	}
	const contactId = contact.id ?? newId();
	await db
		.insertInto("contact_point")
		.values({
			id: contactId,
			person_id: id,
			...columns,
			source_card_id: sourceCardId,
			created_at: at,
		})
		.execute();
	return contactId;
}

async function resolveIdentityOrganization(
	db: Queryable,
	{ at, change, options }: EditWrite,
	identity: IdentityEdit,
) {
	const { organizationId } = identity;
	if (organizationId !== null) {
		return chosenOrganization(await organizationTargets(db, [organizationId]), organizationId).id;
	}
	return resolveOrganization(
		db,
		at,
		identity.organization,
		identity.organizationKind,
		change,
		options.nativeImport,
	);
}

async function writeIdentity(
	db: Queryable,
	write: EditWrite,
	{ identityById }: StoredRows,
	identity: IdentityEdit,
	index: number,
) {
	const { at, id, sourceCardId } = write;
	const stored = identity.id === null ? undefined : identityById.get(identity.id);
	if (identity.id !== null && stored === undefined) {
		const elsewhere = await db
			.selectFrom("identity")
			.select("person_id")
			.where("id", "=", identity.id)
			.executeTakeFirst();
		if (elsewhere !== undefined) {
			throw new AppError("bad_request", "An identity in the document belongs to another person");
		}
	}
	const organizationId = await resolveIdentityOrganization(db, write, identity);
	const columns = identityValues(identity, organizationId, index, at);
	// A client may still have a deleted id. Never give a new role that history.
	const identityId = stored?.id ?? newId();
	if (stored !== undefined) {
		await db.updateTable("identity").set(columns).where("id", "=", identityId).execute();
		if (stored.organization_id !== organizationId) {
			// Index just the reassignment by role. The person log holds the private details.
			await recordChange(db, at, {
				...write.change,
				entityType: "merge",
				entityId: identityId,
				action: "reassign_organization",
			});
		}
	} else {
		await db
			.insertInto("identity")
			.values({
				id: identityId,
				person_id: id,
				...columns,
				source_card_id: sourceCardId,
				created_at: at,
			})
			.execute();
	}
	return identityId;
}

async function writeTitle(
	db: Queryable,
	{ at, sourceCardId }: EditWrite,
	{ titleById }: StoredRows,
	title: TitleEdit,
	identityId: string,
	order: number,
) {
	const storedTitle = title.id === null ? undefined : titleById.get(title.id);
	const titleColumns = titleValues(title, identityId, order, at);
	if (storedTitle !== undefined) {
		await db
			.updateTable("identity_title")
			.set(titleColumns)
			.where("id", "=", storedTitle.id)
			.execute();
		return storedTitle.id;
	}
	if (title.id !== null) {
		const elsewhere = await db
			.selectFrom("identity_title")
			.select("id")
			.where("id", "=", title.id)
			.executeTakeFirst();
		if (elsewhere !== undefined) {
			throw new AppError("bad_request", "A title in the document belongs to another person");
		}
	}
	const titleId = title.id ?? newId();
	await db
		.insertInto("identity_title")
		.values({ id: titleId, ...titleColumns, source_card_id: sourceCardId, created_at: at })
		.execute();
	return titleId;
}

async function writeEditRows(
	db: Queryable,
	write: EditWrite,
	stored: StoredRows,
	edit: PersonEdit,
) {
	const keptTitleIds = new Set<string>();
	const keptContactIds = new Set<string>();
	const identityIds: string[] = [];
	const cardLinks: CardLink[] = [];
	for (const [index, identity] of edit.identities.entries()) {
		const identityId = await writeIdentity(db, write, stored, identity, index);
		identityIds.push(identityId);
		for (const [order, title] of identity.titles.entries()) {
			keptTitleIds.add(await writeTitle(db, write, stored, title, identityId, order));
		}
		for (const [order, contact] of identity.contacts.entries()) {
			keptContactIds.add(await writeContact(db, write, stored, contact, identityId, order));
		}
		cardLinks.push(...identity.cardIds.map((cardId) => ({ cardId, identityId })));
	}
	for (const [order, contact] of edit.contacts.entries()) {
		keptContactIds.add(await writeContact(db, write, stored, contact, null, order));
	}
	return { identityIds, cardLinks, keptTitleIds, keptContactIds };
}

async function removeOmittedRows(
	db: Queryable,
	{ titles, contacts, identityIds: storedIdentityIds }: StoredRows,
	{ keptTitleIds, keptContactIds, identityIds }: Awaited<ReturnType<typeof writeEditRows>>,
) {
	const removedTitles = titles.filter((row) => !keptTitleIds.has(row.id)).map((row) => row.id);
	const removedContacts = contacts
		.filter((row) => !keptContactIds.has(row.id))
		.map((row) => row.id);
	const keptIdentityIds = new Set(identityIds);
	const removedIdentities = storedIdentityIds.filter((rowId) => !keptIdentityIds.has(rowId));
	if (removedTitles.length > 0) {
		await db.deleteFrom("identity_title").where("id", "in", removedTitles).execute();
	}
	if (removedContacts.length > 0) {
		await db.deleteFrom("contact_point").where("id", "in", removedContacts).execute();
	}
	if (removedIdentities.length > 0) {
		await db.deleteFrom("identity").where("id", "in", removedIdentities).execute();
	}
}

async function syncPersonTags(db: Queryable, at: string, id: string, tags: TagEdit[]) {
	const storedTags = await db
		.selectFrom("person_tag")
		.select("tag_id")
		.where("person_id", "=", id)
		.execute();
	const storedTagIds = new Set(storedTags.map((row) => row.tag_id));
	// Resolve distinct IDs under the writer lock. Stop as soon as a new link and an
	// over-limit result are both certain, even if the new link came first.
	const wanted = new Set<string>();
	const additions = new Map<string, TagEdit["source"]>();
	for (const tag of tags) {
		const tagId = tag.selectedId ?? (await ensureTag(db, at, tag)).id;
		if (wanted.has(tagId)) continue;
		wanted.add(tagId);
		if (!storedTagIds.has(tagId)) additions.set(tagId, tag.source);
		if (wanted.size > PERSON_LIMITS.tags && additions.size > 0) throw tagLimitError(1);
	}
	const removedTags = [...storedTagIds].filter((tagId) => !wanted.has(tagId));
	for (const part of chunk(removedTags)) {
		await db
			.deleteFrom("person_tag")
			.where("person_id", "=", id)
			.where("tag_id", "in", part)
			.execute();
	}
	for (const [tagId, source] of additions) {
		await db
			.insertInto("person_tag")
			.values({
				person_id: id,
				tag_id: tagId,
				source,
				created_at: at,
			})
			.execute();
	}
}

async function logPersonEdit(
	db: Queryable,
	{ at, id, change, options }: EditWrite,
	before: PersonEdit | null,
) {
	const after = await snapshotPersonEdit(db, id);
	return recordChange(db, at, {
		...change,
		entityType: "person",
		entityId: id,
		action: options.action,
		...(before === null ? {} : { before }),
		after,
	});
}

/**
 * Makes the stored state of a person equal to an edit document, inside the caller's transaction.
 *
 * Rows with an id are updated; rows without one are created; stored identities, titles and contact
 * details that the document no longer lists are removed. The state before and after goes to the
 * change log as two complete documents, so any version can be put back with the same function.
 */
export async function applyPersonEdit(
	db: Queryable,
	at: string,
	personId: string | null,
	input: PersonSave["edit"],
	options: ApplyOptions,
): Promise<ApplyResult> {
	await checkTagSelections(db, input.tags);
	const edit = preparePersonEdit(completeNameParts(input), options.nativeImport);
	const groupId = options.groupId ?? newId();
	const change = { groupId, actor: options.actor };
	const sourceCardId = options.sourceCardId ?? null;
	const created = personId === null;
	const base = created ? null : await loadEditBase(db, personId, options.baseUpdatedAt);
	// Copy after cleaning so even whitespace in a stored part survives an unrelated edit.
	if (base?.before) {
		if (input.familyName === undefined) edit.familyName = base.before.familyName;
		if (input.givenName === undefined) edit.givenName = base.before.givenName;
	}
	const id = personId ?? newId();
	const write = { id, at, sourceCardId, options, change };
	await validateProfile(db, id, edit, base?.before?.isSelf === true);
	await writePerson(db, at, id, edit, base?.updatedAt, options.creation);

	const stored = await loadStoredRows(db, id);
	const kept = await writeEditRows(db, write, stored, edit);
	await syncCardLinks(db, id, sourceCardId, kept.identityIds, kept.cardLinks);
	await removeOmittedRows(db, stored, kept);
	await syncPersonTags(db, at, id, edit.tags);
	await refreshPersonSearch(db, id);
	const changeId = await logPersonEdit(db, write, base?.before ?? null);
	return { personId: id, identityIds: kept.identityIds, groupId, changeId, created };
}
