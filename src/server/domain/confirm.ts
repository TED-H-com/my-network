import assert from "node:assert/strict";
import type { CountryCode } from "libphonenumber-js/max";
import {
	type Bilingual,
	isEmptyBilingual,
	joinBilingual,
	matchKey,
	organizationKey,
} from "../../shared/bilingual.ts";
import type {
	ConfirmChange,
	ConfirmChangeKind,
	ConfirmPreview,
	ConfirmRequest,
	ConfirmResult,
	PreviewRequest,
} from "../../shared/confirm.ts";
import {
	type ContactEdit,
	emptyPersonEdit,
	type IdentityEdit,
	PERSON_LIMITS,
	type PersonEdit,
	type TitleEdit,
} from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import {
	type CardDraft,
	cardExtractionSchema,
	type DraftIdentity,
	type ExtractedContact,
	type HistoryDecision,
	readFieldPath,
} from "../../shared/extraction.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject, type TitleHistoryPayload } from "../../shared/review.ts";
import { isTaxId } from "../../shared/tax-id.ts";
import type { AppContext } from "../context.ts";
import type { CardTable, Queryable, ReviewItemTable, Tx } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";
import { cardSearchText, meetingColumns } from "./card-search.ts";
import { checkedDraft } from "./cards.ts";
import { recordChange } from "./changelog.ts";
import { loadCardAdditions, personAfterDetach } from "./detach.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { assignFace, faceIdsOfCard, refreshFaceQuestions } from "./faces.ts";
import { purgeDetachedPerson, settleCardReading } from "./lifecycle.ts";
import { currentPersonId, currentTitleHistory } from "./merge.ts";
import { normalizeContact } from "./normalize.ts";
import {
	chosenOrganization,
	organizationSearchText,
	organizationTargets,
	refreshOrganizationMembers,
} from "./organizations.ts";
import { refreshPersonSearch, snapshotPersonEdit } from "./people-read.ts";
import { applyPersonEdit } from "./person-edit.ts";
import {
	checkReviewRevision,
	closeReviewItems,
	closeReviewRow,
	getReviewRow,
	openReviewItem,
	reviewChanged,
	reviewPayload,
	updateReviewRow,
} from "./review.ts";
import { defaultRegion } from "./settings.ts";
import { tagLimitError } from "./tags.ts";
import {
	agrees,
	bilingualClashes,
	bilingualMatches,
	otherCardDate,
	printedTitles,
	titleComparison,
	trimmed,
} from "./title-history.ts";

// ---------------------------------------------------------------------------------------------
// Merging a card into a person (pure)
// ---------------------------------------------------------------------------------------------

export interface MergeOptions {
	/** A native file already distinguishes separate lines, even for identical numbers. */
	importedPoints?:
		| ReadonlyMap<ExtractedContact, Pick<ContactEdit, "status" | "isPrimary">>
		| undefined;
	cardId: string | null;
	isSelf: boolean;
	defaultRegion: CountryCode;
	/** `tagKey` of every tag the AI suggested for this card. */
	aiTagKeys: ReadonlySet<string>;
}

/** A disagreement between the card and a stored role, with the ids needed to act on the answer. */
export interface PendingQuestion {
	identityIndex: number;
	identityId: string;
	organization: Bilingual;
	department: { stored: Bilingual; card: Bilingual } | null;
	notOnCard: Array<{ id: string; title: Bilingual }>;
	added: Array<{ id: string; title: Bilingual }>;
}

export interface MergeOutcome {
	edit: PersonEdit;
	changes: ConfirmChange[];
	questions: PendingQuestion[];
	/** For each draft role, its index in `edit.identities`, or -1 when the block was empty. */
	identityIndexes: number[];
}

export const tagKey = (category: string, name: string): string => `${category}\n${matchKey(name)}`;

/** Takes the card's text for each script the stored value lacks. Filled sides are never replaced. */
function fillSides(stored: Bilingual, card: Bilingual): { value: Bilingual; filled: string } {
	const local = stored.local.trim() === "" ? card.local.trim() : stored.local;
	const latin = stored.latin.trim() === "" ? card.latin.trim() : stored.latin;
	const filled = [local !== stored.local ? local : "", latin !== stored.latin ? latin : ""].filter(
		(part) => part !== "",
	);
	return { value: { local, latin }, filled: filled.join(" ") };
}

function toContactEdit(contact: ExtractedContact): ContactEdit {
	return {
		id: null,
		kind: contact.kind,
		label: contact.label.trim(),
		value: contact.value.trim(),
		valueLatin: contact.valueLatin.trim(),
		extension: contact.extension.trim(),
		isPrimary: false,
		status: "active",
	};
}

const isVoiceLine = (kind: ContactEdit["kind"]) => kind === "mobile" || kind === "phone";

/**
 * Whether a contact detail on the card is one that is already stored. A number filed once as
 * "phone" and once as "mobile" is still the same number; the same number with another extension
 * is another desk.
 */
export function contactMatches(
	stored: ExtractedContact,
	card: ExtractedContact,
	region: CountryCode,
): boolean {
	const sameKind =
		stored.kind === card.kind || (isVoiceLine(stored.kind) && isVoiceLine(card.kind));
	if (!sameKind || isTaxId(stored) !== isTaxId(card)) return false;
	if (card.kind === "address") {
		return agrees(stored.value, card.value) || agrees(stored.valueLatin, card.valueLatin);
	}
	const basis = (contact: ExtractedContact) =>
		contact.value !== "" ? contact.value : contact.valueLatin;
	const a = normalizeContact(stored.kind, basis(stored), region);
	const b = normalizeContact(card.kind, basis(card), region);
	if (a.normalized !== "" && b.normalized !== "") {
		if (a.normalized !== b.normalized) return false;
		const extA = stored.extension !== "" ? stored.extension : a.extension;
		const extB = card.extension !== "" ? card.extension : b.extension;
		return extA === "" || extB === "" || extA === extB;
	}
	return agrees(basis(stored), basis(card));
}

function describeContact(contact: ContactEdit): string {
	const value = [contact.value, contact.valueLatin].filter((part) => part !== "").join(" / ");
	return contact.extension !== "" ? `${value} #${contact.extension}` : value;
}

/** Adds the card's contact details to a list, filling gaps in the ones that are already there. */
function mergeContacts(
	stored: readonly ContactEdit[],
	fromCard: readonly ExtractedContact[],
	identityIndex: number | null,
	options: MergeOptions,
	changes: ConfirmChange[],
): ContactEdit[] {
	const result = stored.map((contact) => ({ ...contact }));
	for (const raw of fromCard) {
		const card = { ...toContactEdit(raw), ...options.importedPoints?.get(raw) };
		if (card.value === "" && card.valueLatin === "") continue;
		const index =
			options.importedPoints && !stored.length
				? -1
				: result.findIndex(
						(contact) =>
							(!options.importedPoints || card.status === contact.status) &&
							contactMatches(contact, card, options.defaultRegion),
					);
		const match = index < 0 ? undefined : result[index];
		if (match === undefined) {
			result.push(card);
			changes.push({
				kind: "contact_added",
				identityIndex,
				value: describeContact(card),
				stored: "",
			});
			continue;
		}
		const filled: ContactEdit = {
			...match,
			label: match.label !== "" ? match.label : card.label,
			value: match.value !== "" ? match.value : card.value,
			valueLatin: match.valueLatin !== "" ? match.valueLatin : card.valueLatin,
			extension: match.extension !== "" ? match.extension : card.extension,
		};
		if (
			filled.label !== match.label ||
			filled.value !== match.value ||
			filled.valueLatin !== match.valueLatin ||
			filled.extension !== match.extension
		) {
			result[index] = filled;
			changes.push({
				kind: "contact_filled",
				identityIndex,
				value: describeContact(filled),
				stored: describeContact(match),
			});
		}
	}
	return result;
}

function isEmptyDraftIdentity(identity: CardDraft["identities"][number]): boolean {
	return (
		identity.identityId === null &&
		identity.organizationId === null &&
		isEmptyBilingual(identity.organization) &&
		isEmptyBilingual(identity.department) &&
		identity.titles.every(isEmptyBilingual) &&
		identity.contacts.every(
			(contact) => contact.value.trim() === "" && contact.valueLatin.trim() === "",
		)
	);
}

/** All steps append to one list in preview order, including contact merges. */
function draftChanges(options: MergeOptions) {
	const changes: ConfirmChange[] = [];
	const note = (
		kind: ConfirmChangeKind,
		identityIndex: number | null,
		value: string,
		stored = "",
	) => {
		changes.push({ kind, identityIndex, value, stored });
	};

	return { changes, note, options };
}

type DraftMerge = ReturnType<typeof draftChanges>;

function mergePersonFields(
	base: PersonEdit | null,
	draft: CardDraft,
	{ note, options }: DraftMerge,
) {
	const edit: PersonEdit = base === null ? emptyPersonEdit() : structuredClone(base);
	const cardName = trimmed(draft.person.name);
	if (base === null) {
		edit.name = cardName;
		edit.reading = draft.person.reading.trim();
		edit.nickname = draft.person.nickname.trim();
		note("person_created", null, joinBilingual(cardName));
	} else {
		const name = fillSides(edit.name, cardName);
		if (name.filled !== "") note("name_filled", null, name.filled, joinBilingual(edit.name));
		if (bilingualClashes(edit.name, cardName)) {
			note("name_differs", null, joinBilingual(cardName), joinBilingual(edit.name));
		}
		edit.name = name.value;
		if (edit.reading === "" && draft.person.reading.trim() !== "") {
			edit.reading = draft.person.reading.trim();
			note("reading_filled", null, edit.reading);
		}
		if (edit.nickname === "" && draft.person.nickname.trim() !== "") {
			edit.nickname = draft.person.nickname.trim();
		}
	}
	if (options.isSelf) edit.isSelf = true;

	return edit;
}

interface DraftRole {
	index: number;
	block: DraftIdentity;
	cardOrganization: Bilingual;
	cardDepartment: Bilingual;
	cardTitles: Bilingual[];
}

function newDraftRole(
	{ index, block, cardOrganization, cardDepartment, cardTitles }: DraftRole,
	hadIdentities: boolean,
	{ options, note }: DraftMerge,
): IdentityEdit {
	const role: IdentityEdit = {
		id: null,
		organizationId: block.organizationId,
		organization: cardOrganization,
		organizationKind: block.organizationKind,
		department: cardDepartment,
		isPrimary: !hadIdentities && block.isPrimary,
		isCurrent: true,
		startDate: null,
		endDate: null,
		note: "",
		titles: cardTitles.map((title) => ({ id: null, title, isCurrent: true })),
		contacts: mergeContacts([], block.contacts, index, options, []),
		cardIds: options.cardId === null ? [] : [options.cardId],
	};
	note("identity_added", index, joinBilingual(cardOrganization));
	for (const title of cardTitles) note("title_added", index, joinBilingual(title));
	for (const contact of role.contacts) {
		note("contact_added", index, describeContact(contact));
	}

	return role;
}

/** The organisation record itself is completed by fillOrganizationName at confirm time. */
function noteMatchedOrganization(
	target: IdentityEdit,
	{ index, cardOrganization }: DraftRole,
	{ note }: DraftMerge,
) {
	note(
		"identity_matched",
		index,
		joinBilingual(cardOrganization),
		joinBilingual(target.organization),
	);
	const organization = fillSides(target.organization, cardOrganization);
	if (organization.filled !== "" && !bilingualClashes(target.organization, cardOrganization)) {
		note(
			"organization_name_filled",
			index,
			organization.filled,
			joinBilingual(target.organization),
		);
	}
}

function mergeDepartment(
	merged: IdentityEdit,
	{ index, cardDepartment, block }: DraftRole,
	{ note }: DraftMerge,
): PendingQuestion["department"] {
	const stored = merged.department;
	const decision = block.historyDecision;
	let departmentQuestion: PendingQuestion["department"] = null;
	if (bilingualClashes(stored, cardDepartment)) {
		if (decision === "card_is_newer") {
			merged.department = cardDepartment;
			note("department_replaced", index, joinBilingual(cardDepartment), joinBilingual(stored));
		} else {
			note("department_differs", index, joinBilingual(cardDepartment), joinBilingual(stored));
			if (decision === null) {
				departmentQuestion = { stored: { ...stored }, card: cardDepartment };
			}
		}
	} else {
		const department = fillSides(stored, cardDepartment);
		if (department.filled !== "") {
			merged.department = department.value;
			note("department_filled", index, department.filled, joinBilingual(stored));
		}
	}

	return departmentQuestion;
}

/** Match each stored title at most once, then identify current titles missing from the card. */
function matchDraftTitles(
	target: IdentityEdit,
	{ index, cardTitles }: DraftRole,
	{ note }: DraftMerge,
) {
	const titles: TitleEdit[] = target.titles.map((title) => ({ ...title }));
	const onCard = new Set<number>();
	const added: Array<{ id: string; title: Bilingual }> = [];
	for (const cardTitle of cardTitles) {
		const found = titles.findIndex(
			(title, at) => !onCard.has(at) && bilingualMatches(title.title, cardTitle),
		);
		const existing = found < 0 ? undefined : titles[found];
		if (existing === undefined) {
			const id = newId();
			titles.push({ id, title: cardTitle, isCurrent: true });
			onCard.add(titles.length - 1);
			added.push({ id, title: cardTitle });
			continue;
		}
		onCard.add(found);
		const filled = fillSides(existing.title, cardTitle);
		if (filled.filled !== "") {
			titles[found] = { ...existing, title: filled.value };
			note("title_filled", index, filled.filled, joinBilingual(existing.title));
		}
	}
	const notOnCard =
		cardTitles.length === 0
			? []
			: titles
					.map((title, at) => ({ title, at }))
					.filter(({ title, at }) => !onCard.has(at) && title.isCurrent && title.id !== null);

	return { titles, added, notOnCard };
}

function applyTitleDecision(
	{ titles, added, notOnCard }: ReturnType<typeof matchDraftTitles>,
	{ index, block }: DraftRole,
	{ note }: DraftMerge,
) {
	const decision = block.historyDecision;
	if (decision === "card_is_older") {
		// The card shows an earlier state: what it adds is history, not the present.
		for (const item of added) {
			const at = titles.findIndex((title) => title.id === item.id);
			const title = titles[at];
			if (title !== undefined) titles[at] = { ...title, isCurrent: false };
			note("title_added_as_past", index, joinBilingual(item.title));
		}
	} else {
		for (const item of added) note("title_added", index, joinBilingual(item.title));
	}
	if (decision === "card_is_newer") {
		for (const { title, at } of notOnCard) {
			titles[at] = { ...title, isCurrent: false };
			note("title_marked_past", index, "", joinBilingual(title.title));
		}
	} else {
		for (const { title } of notOnCard) {
			note("title_not_on_card", index, "", joinBilingual(title.title));
		}
	}
}

function mergeMatchedRole(
	target: IdentityEdit,
	role: DraftRole,
	identityId: string,
	questions: PendingQuestion[],
	merge: DraftMerge,
): IdentityEdit {
	const { index, block } = role;
	const { options, changes } = merge;
	noteMatchedOrganization(target, role, merge);
	const decision = block.historyDecision;
	const merged: IdentityEdit = { ...target };

	const departmentQuestion = mergeDepartment(merged, role, merge);
	const matched = matchDraftTitles(target, role, merge);
	applyTitleDecision(matched, role, merge);
	const { titles, added, notOnCard } = matched;
	merged.titles = titles;

	if (decision === null && (departmentQuestion !== null || notOnCard.length > 0)) {
		questions.push({
			identityIndex: index,
			identityId,
			organization: { ...target.organization },
			department: departmentQuestion,
			notOnCard: notOnCard.map(({ title }) => ({
				id: title.id ?? "",
				title: { ...title.title },
			})),
			added,
		});
	}

	merged.contacts = mergeContacts(target.contacts, block.contacts, index, options, changes);
	merged.cardIds =
		options.cardId === null || target.cardIds.includes(options.cardId)
			? target.cardIds
			: [...target.cardIds, options.cardId];

	return merged;
}

function mergeDraftRoles(edit: PersonEdit, draft: CardDraft, isNew: boolean, merge: DraftMerge) {
	const { options } = merge;
	const questions: PendingQuestion[] = [];
	const hadIdentities = edit.identities.length > 0;
	const identityIndexes: number[] = [];
	const claimed = new Set<string>();

	for (const [index, block] of draft.identities.entries()) {
		if (!options.importedPoints && isEmptyDraftIdentity(block)) {
			identityIndexes.push(-1);
			continue;
		}
		const cardTitles = printedTitles(block);
		const cardDepartment = trimmed(block.department);
		const cardOrganization = trimmed(block.organization);

		const role = { index, block, cardTitles, cardDepartment, cardOrganization };
		if (block.identityId === null) {
			edit.identities.push(newDraftRole(role, hadIdentities, merge));
			identityIndexes.push(edit.identities.length - 1);
			continue;
		}

		const position = edit.identities.findIndex((identity) => identity.id === block.identityId);
		const target = position < 0 ? undefined : edit.identities[position];
		if (target === undefined || isNew) {
			throw new AppError(
				"bad_request",
				"A role in the draft is linked to a role this person does not have",
			);
		}
		if (claimed.has(block.identityId)) {
			throw new AppError(
				"bad_request",
				"Two roles in the draft are linked to the same stored role",
			);
		}
		claimed.add(block.identityId);
		identityIndexes.push(position);

		edit.identities[position] = mergeMatchedRole(target, role, block.identityId, questions, merge);
	}
	return { questions, identityIndexes };
}

function mergeDraftTags(edit: PersonEdit, draft: CardDraft, { options, note }: DraftMerge) {
	const known = new Set(edit.tags.map((tag) => tagKey(tag.category, tag.name)));
	for (const tag of draft.tags) {
		const name = tag.name.trim();
		const key = tagKey(tag.category, name);
		if (name === "" || known.has(key)) continue;
		known.add(key);
		edit.tags.push({
			name,
			category: tag.category,
			source: options.aiTagKeys.has(key) ? "ai" : "user",
		});
		note("tag_added", null, name);
	}
}

/**
 * Works out the person document that results from adding a reviewed card to a person.
 *
 * `base` is the stored person, or null for a new one. The merge only adds: new roles, new titles
 * and new contact details are appended, and empty fields are filled. Where the card contradicts a
 * stored role (a current title it does not print, another department) nothing is changed unless
 * the draft carries the owner's `historyDecision`; otherwise the contradiction is returned as a
 * question.
 */
export function mergeDraftIntoPerson(
	base: PersonEdit | null,
	draft: CardDraft,
	options: MergeOptions,
): MergeOutcome {
	const merge = draftChanges(options);
	const { changes } = merge;
	const edit = mergePersonFields(base, draft, merge);
	const { questions, identityIndexes } = mergeDraftRoles(edit, draft, base === null, merge);
	edit.contacts = mergeContacts(edit.contacts, draft.sharedContacts, null, options, changes);
	mergeDraftTags(edit, draft, merge);
	return { edit, changes, questions, identityIndexes };
}

/**
 * Links draft roles to the stored roles they most plainly continue: same organisation record, or
 * an organisation name that agrees once the legal form is set aside. A stored role is offered to
 * at most one draft role, and links the owner already chose are kept.
 */
export function linkDraftToPerson(base: PersonEdit, draft: CardDraft): CardDraft {
	const taken = new Set(
		draft.identities.map((block) => block.identityId).filter((id): id is string => id !== null),
	);
	const orgKeys = (name: Bilingual) =>
		[name.local, name.latin].map((side) => (side.trim() === "" ? "" : organizationKey(side)));
	const identities = draft.identities.map((block) => {
		if (block.identityId !== null || isEmptyDraftIdentity(block)) return block;
		const [local, latin] = orgKeys(block.organization);
		const match = base.identities.find((stored) => {
			if (stored.id === null || taken.has(stored.id)) return false;
			if (block.organizationId !== null) return stored.organizationId === block.organizationId;
			const [storedLocal, storedLatin] = orgKeys(stored.organization);
			return (local !== "" && local === storedLocal) || (latin !== "" && latin === storedLatin);
		});
		if (match?.id == null) return block;
		taken.add(match.id);
		return { ...block, identityId: match.id };
	});
	return { ...draft, identities };
}

// ---------------------------------------------------------------------------------------------
// Preview and confirm
// ---------------------------------------------------------------------------------------------

async function loadCard(db: Queryable, cardId: string): Promise<CardTable> {
	const card = await db.selectFrom("card").selectAll().where("id", "=", cardId).executeTakeFirst();
	if (card === undefined) throw new AppError("not_found", "Card not found");
	return card;
}

function aiTagKeysOf(card: CardTable): Set<string> {
	if (card.extraction_json === null) return new Set();
	try {
		const parsed = cardExtractionSchema.safeParse(JSON.parse(card.extraction_json));
		if (!parsed.success) return new Set();
		return new Set(parsed.data.suggestedTags.map((tag) => tagKey(tag.category, tag.name)));
	} catch {
		return new Set();
	}
}

async function loadBase(
	db: Queryable,
	personId: string | null,
): Promise<{ base: PersonEdit | null; updatedAt: string | null }> {
	if (personId === null) return { base: null, updatedAt: null };
	const person = await db
		.selectFrom("person")
		.select(["status", "updated_at"])
		.where("id", "=", personId)
		.executeTakeFirst();
	if (person === undefined) throw new AppError("not_found", "Person not found");
	if (person.status === "merged") {
		throw new AppError("conflict", "This person was merged into another one");
	}
	return { base: await snapshotPersonEdit(db, personId), updatedAt: person.updated_at };
}

/** What confirming would do, without doing it. */
export async function previewConfirm(
	ctx: Pick<AppContext, "db">,
	cardId: string,
	request: PreviewRequest,
): Promise<ConfirmPreview> {
	const card = await loadCard(ctx.db, cardId);
	const { base, updatedAt } = await loadBase(ctx.db, request.personId);
	const targets = await organizationTargets(
		ctx.db,
		request.draft.identities.flatMap((role) => role.organizationId ?? []),
	);
	const current = {
		...request.draft,
		identities: request.draft.identities.map((role) => {
			if (role.organizationId === null) return role;
			return { ...role, organizationId: chosenOrganization(targets, role.organizationId).id };
		}),
	};
	const draft = request.autoLink && base !== null ? linkDraftToPerson(base, current) : current;
	const outcome = mergeDraftIntoPerson(base, draft, {
		cardId,
		isSelf: request.isSelf,
		defaultRegion: await defaultRegion(ctx.db),
		aiTagKeys: aiTagKeysOf(card),
	});
	// mergeDraftTags only appends distinct additions. Never reject the stored links themselves.
	const count = outcome.edit.tags.length;
	if (count > PERSON_LIMITS.tags && count > (base?.tags.length ?? 0)) throw tagLimitError(1);
	return {
		draft,
		personId: request.personId,
		baseUpdatedAt: updatedAt,
		edit: outcome.edit,
		changes: outcome.changes,
		questions: outcome.questions.map((question) => ({
			identityIndex: question.identityIndex,
			identityId: question.identityId,
			organization: question.organization,
			department: question.department,
			notOnCard: question.notOnCard.map((item) => item.title),
			added: question.added.map((item) => item.title),
		})),
	};
}

/** Completes the organisation record of a matched role with a script of its name it lacks. */
async function fillOrganizationName(
	db: Queryable,
	at: string,
	organizationId: string,
	name: Bilingual,
	change: { groupId: string; actor: string },
): Promise<void> {
	const org = await db
		.selectFrom("organization")
		.selectAll()
		.where("id", "=", organizationId)
		.executeTakeFirst();
	if (org === undefined) return;
	const stored = { local: org.name_local, latin: org.name_latin };
	if (bilingualClashes(stored, name)) return;
	const next = fillSides(stored, name);
	if (next.filled === "") return;
	await db
		.updateTable("organization")
		.set({
			name_local: next.value.local,
			name_latin: next.value.latin,
			name_key_local: next.value.local === "" ? "" : organizationKey(next.value.local),
			name_key_latin: next.value.latin === "" ? "" : organizationKey(next.value.latin),
			search_text: organizationSearchText(next.value, org.website, org.note),
			updated_at: nextUpdatedAt(at, org.updated_at),
		})
		.where("id", "=", organizationId)
		.execute();
	await refreshOrganizationMembers(db, at, [organizationId]);
	await recordChange(db, at, {
		...change,
		entityType: "organization",
		entityId: organizationId,
		action: "fill",
		before: { name: stored },
		after: { name: next.value },
	});
}

async function loadConfirmation(tx: Tx, cardId: string, request: ConfirmRequest) {
	const card = await loadCard(tx, cardId);
	if (card.status === "confirmed") {
		throw new AppError("conflict", "This card is already confirmed", {
			details: { personId: card.person_id },
		});
	}
	if (card.status === "archived") {
		throw new AppError("conflict", "This card is archived. Restore it before confirming.");
	}
	const { base, updatedAt } = await loadBase(tx, request.personId);
	if (
		request.personId !== null &&
		request.baseUpdatedAt !== null &&
		request.baseUpdatedAt !== updatedAt
	) {
		throw new AppError(
			"conflict",
			"This person changed since the preview. Review the card again.",
			{ details: { updatedAt } },
		);
	}

	return { card, base };
}

async function validateIntroducer(tx: Tx, request: ConfirmRequest) {
	const relationship = request.relationship;
	if (relationship.introducerPersonId !== null) {
		const introducer = await tx
			.selectFrom("person")
			.select("id")
			.where("id", "=", relationship.introducerPersonId)
			.executeTakeFirst();
		if (introducer === undefined)
			throw new AppError("bad_request", "The introducer does not exist");
		if (introducer.id === request.personId) {
			throw new AppError("bad_request", "A person cannot be their own introducer");
		}
	}
}

type InitialNameParts = Pick<PersonEdit, "familyName" | "givenName">;

async function applyCardDraft(
	tx: Tx,
	at: string,
	cardId: string,
	request: ConfirmRequest,
	actor: string,
	{ card, base }: Awaited<ReturnType<typeof loadConfirmation>>,
	initialNameParts?: InitialNameParts,
) {
	const region = await defaultRegion(tx);
	const outcome = mergeDraftIntoPerson(base, request.draft, {
		cardId,
		isSelf: request.isSelf,
		defaultRegion: region,
		aiTagKeys: aiTagKeysOf(card),
	});
	// A second edit would make an untouched import look owner-edited on detach.
	if (request.personId === null && initialNameParts) {
		outcome.edit.familyName = initialNameParts.familyName;
		outcome.edit.givenName = initialNameParts.givenName;
	}
	const groupId = newId();
	const applied = await applyPersonEdit(tx, at, request.personId, outcome.edit, {
		actor,
		action: "confirm_card",
		groupId,
		sourceCardId: cardId,
		defaultRegion: region,
	});

	return { outcome, groupId, applied };
}

interface Confirmation {
	at: string;
	cardId: string;
	personId: string;
	actor: string;
	groupId: string;
}

async function fillMatchedOrganizations(
	tx: Tx,
	{ at, groupId, actor }: Confirmation,
	draft: CardDraft,
	outcome: MergeOutcome,
) {
	for (const [index, block] of draft.identities.entries()) {
		const position = outcome.identityIndexes[index] ?? -1;
		const stored = position < 0 ? undefined : outcome.edit.identities[position];
		if (block.identityId !== null && stored?.organizationId != null) {
			await fillOrganizationName(tx, at, stored.organizationId, block.organization, {
				groupId,
				actor,
			});
		}
	}
}

async function writeConfirmedCard(
	tx: Tx,
	{ at, cardId, personId }: Confirmation,
	request: ConfirmRequest,
) {
	const fields = {
		...meetingColumns(request.relationship),
		draft_json: JSON.stringify(request.draft),
	};
	await tx.deleteFrom("reading_compare").where("card_id", "=", cardId).execute();
	await tx
		.updateTable("card")
		.set({
			person_id: personId,
			status: "confirmed",
			confirmed_at: at,
			...fields,
			search_text: cardSearchText(fields, await defaultRegion(tx)),
			updated_at: at,
		})
		.set(settleCardReading)
		.where("id", "=", cardId)
		.execute();
}

async function linkCardPhotos(
	tx: Tx,
	{ at, cardId, personId, actor, groupId }: Confirmation,
	faceIds: string[],
) {
	// The portrait taken with this card is a photo of this person; which face in it is theirs
	// is the owner's call.
	await tx
		.updateTable("person_photo")
		.set({ person_id: personId })
		.where("card_id", "=", cardId)
		.execute();
	const ownFaces = await faceIdsOfCard(tx, cardId);
	for (const faceId of new Set(faceIds)) {
		if (!ownFaces.has(faceId)) {
			throw new AppError("bad_request", "A chosen face does not come from this card's photos");
		}
		// Also asks about other unclaimed faces that resemble this one.
		// applyCardDraft already wrote the person in this transaction. A new person must
		// still be identifiable as untouched when the owner detaches this card.
		await assignFace(tx, at, faceId, personId, { actor, groupId, personAlreadyUpdated: true });
	}
}

/** Unreadable fields left flagged stay open, now attached to the person. */
async function reviewUncertainFields(
	tx: Tx,
	{ at, cardId, personId }: Confirmation,
	draft: CardDraft,
) {
	const uncertain = draft.uncertain.map((field) => ({
		path: field.path,
		reason: field.reason,
		value: readFieldPath(draft, field.path) ?? "",
	}));
	if (uncertain.length === 0) {
		await closeReviewItems(
			tx,
			at,
			{ subjectKey: reviewSubject.fieldUncertain(cardId) },
			"resolved",
			{ by: "confirm_card" },
		);

		return null;
	}
	return openReviewItem(
		tx,
		at,
		{
			kind: "field_uncertain",
			subjectKey: reviewSubject.fieldUncertain(cardId),
			cardId,
			personId,
			payload: { fields: uncertain },
		},
		{ reopen: true },
	);
}

async function reviewTitleHistory(
	tx: Tx,
	{ at, cardId, personId }: Confirmation,
	question: PendingQuestion,
	receivedDate: string | null,
) {
	const payload: TitleHistoryPayload = {
		identityId: question.identityId,
		organization: question.organization,
		department: question.department,
		notOnCard: question.notOnCard,
		added: question.added,
		cardReceivedDate: receivedDate,
		blockIdentityId: question.identityId,
		...(await otherCardDate(tx, question.identityId, cardId)),
	};

	return openReviewItem(
		tx,
		at,
		{
			kind: "title_history",
			subjectKey: reviewSubject.titleHistory(cardId, question.identityId),
			cardId,
			personId,
			payload,
		},
		{ reopen: true },
	);
}

async function updateConfirmationReviews(
	tx: Tx,
	confirmation: Confirmation,
	request: ConfirmRequest,
	created: boolean,
	questions: PendingQuestion[],
) {
	const { at, cardId, personId } = confirmation;
	await closeReviewItems(tx, at, { subjectKey: reviewSubject.duplicateCard(cardId) }, "resolved", {
		personId,
		created,
	});
	const reviewItemIds: string[] = [];

	const fieldsId = await reviewUncertainFields(tx, confirmation, request.draft);
	if (fieldsId !== null) reviewItemIds.push(fieldsId);
	for (const question of questions) {
		const id = await reviewTitleHistory(
			tx,
			confirmation,
			question,
			request.relationship.receivedDate,
		);
		if (id !== null) reviewItemIds.push(id);
	}

	return reviewItemIds;
}

async function logConfirmation(
	tx: Tx,
	{ at, groupId, actor, cardId, personId }: Confirmation,
	card: CardTable,
	faceIds: string[],
) {
	await recordChange(tx, at, {
		groupId,
		actor,
		entityType: "card",
		entityId: cardId,
		action: "confirm",
		before: { status: card.status, personId: card.person_id },
		after: { status: "confirmed", personId, faceIds: [...new Set(faceIds)] },
	});
}

/**
 * Confirms a reviewed card: writes the person, links the card and its faces to them, and turns
 * what the owner left undecided into review items. One transaction; all or nothing.
 */
export async function confirmCard(
	ctx: Pick<AppContext, "db" | "now">,
	cardId: string,
	request: ConfirmRequest,
	actor: string,
	initialNameParts?: InitialNameParts,
): Promise<ConfirmResult> {
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		const loaded = await loadConfirmation(tx, cardId, request);
		checkedDraft(request.draft);
		await validateIntroducer(tx, request);
		const { outcome, groupId, applied } = await applyCardDraft(
			tx,
			at,
			cardId,
			request,
			actor,
			loaded,
			initialNameParts,
		);
		const { personId } = applied;
		const confirmation = { at, cardId, personId, groupId, actor };
		await fillMatchedOrganizations(tx, confirmation, request.draft, outcome);
		await writeConfirmedCard(tx, confirmation, request);
		await linkCardPhotos(tx, confirmation, request.faceIds);
		const reviewItemIds = await updateConfirmationReviews(
			tx,
			confirmation,
			request,
			applied.created,
			outcome.questions,
		);
		await logConfirmation(tx, confirmation, loaded.card, request.faceIds);
		// The card's occasion and notes are searchable through the person.
		await refreshPersonSearch(tx, personId);

		return {
			cardId,
			personId,
			created: applied.created,
			identityIds: applied.identityIds,
			reviewItemIds,
		};
	});
}

// ---------------------------------------------------------------------------------------------
// Answering a role-history question, and undoing a confirmation
// ---------------------------------------------------------------------------------------------

/**
 * Applies the owner's answer to a `title_history` question: which of the card and the stored role
 * is the newer one. Marks titles as past accordingly; nothing is deleted.
 */
export async function resolveTitleHistory(
	ctx: Pick<AppContext, "db" | "now">,
	itemId: string,
	decision: HistoryDecision,
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await writeTransaction(ctx.db, async (tx) => {
		const row = await getReviewRow(tx, itemId);
		if (row.status !== "open") throw new AppError("conflict", "This question is already answered");
		await applyTitleAnswer(tx, at, row, decision, actor);
	});
}

export async function applyTitleAnswer(
	tx: Queryable,
	at: string,
	row: ReviewItemTable,
	decision: HistoryDecision | "dismiss",
	actor: string,
	revision?: string,
): Promise<"answered" | "changed"> {
	if (row.status !== "open") reviewChanged();
	let payload = reviewPayload(row, "title_history");
	let target = await titleComparison(tx, row.person_id, row.card_id, payload);
	// Unversioned clients can still send a pre-upgrade question whose role
	// was absorbed before merges began remapping the stored references.
	if (revision === undefined && target === "role_gone") {
		assert(row.person_id);
		const personId = await currentPersonId(tx, row.person_id);
		payload = await currentTitleHistory(tx, personId, row.card_id, payload);
		target = await titleComparison(tx, personId, row.card_id, payload);
	}
	if (typeof target === "string") {
		await closeReviewRow(tx, at, row, "dismissed", { reason: target });
		return revision === undefined ? "answered" : "changed";
	}
	if (revision !== undefined) {
		payload = target.comparison;
		checkReviewRevision(row, revision, payload);
	}
	const newer = decision === "card_is_newer";
	const rows = newer ? payload.notOnCard : decision === "card_is_older" ? payload.added : [];
	const past = new Set(rows.map((item) => item.id).filter(Boolean));
	const department = newer && payload.department?.card;
	if (past.size || department) {
		const snapshot = await snapshotPersonEdit(tx, target.personId);
		const identity = snapshot?.identities.find((role) => role.id === payload.identityId);
		// The joined read above established both under this same writer lock.
		assert(snapshot && identity);
		for (const title of identity.titles) {
			if (past.has(title.id ?? "")) title.isCurrent = false;
		}
		if (department) identity.department = department;
		await applyPersonEdit(tx, at, target.personId, snapshot, {
			actor,
			action: "title_history",
			defaultRegion: await defaultRegion(tx),
		});
	}
	// Date the snapshot of the decision for erasure inside a merge window.
	await updateReviewRow(tx, row, {
		status: decision === "dismiss" ? "dismissed" : "resolved",
		resolved_at: at,
		resolution_json: JSON.stringify(decision === "dismiss" ? { by: actor } : { decision }),
		...(revision !== undefined && {
			payload_json: JSON.stringify({ ...payload, revision: newId() }),
		}),
	});
	return "answered";
}

export interface DetachOptions {
	/**
	 * Also take back the roles, titles and contact details that this card added. Use it when the
	 * card was attached to the wrong person.
	 */
	removeAdded: boolean;
}

async function loadDetachment(tx: Tx, cardId: string) {
	const card = await loadCard(tx, cardId);
	const personId = card.person_id;
	if (card.status !== "confirmed" || personId === null) {
		throw new AppError("conflict", "Only a confirmed card can be detached");
	}
	const person = await tx
		.selectFrom("person")
		.selectAll()
		.where("id", "=", personId)
		.executeTakeFirstOrThrow();
	const snapshot = await snapshotPersonEdit(tx, personId);
	if (snapshot === null) throw new AppError("not_found", "Person not found");
	return { card, personId, person, snapshot };
}

/** Release the faces, photos and reviews along with the card. */
async function releaseCard(
	tx: Tx,
	at: string,
	cardId: string,
	personId: string,
	ownFaces: ReadonlySet<string>,
) {
	await tx
		.updateTable("face")
		.set({ person_id: null, assigned_at: null })
		.where("person_id", "=", personId)
		.where("id", "in", [...ownFaces, ""])
		.execute();
	await tx
		.updateTable("person_photo")
		.set({ person_id: null })
		.where("card_id", "=", cardId)
		.execute();
	// Detaching and confirming again can reproduce the same person, timestamp and links.
	await tx.deleteFrom("reading_compare").where("card_id", "=", cardId).execute();
	await tx
		.updateTable("card")
		.set({ person_id: null, status: "draft", confirmed_at: null, updated_at: at })
		.where("id", "=", cardId)
		.execute();
	await closeReviewItems(tx, at, { cardId, kind: "title_history" }, "dismissed", {
		reason: "card_detached",
	});
	await tx
		.updateTable("review_item")
		.set({ person_id: null })
		.where("card_id", "=", cardId)
		.where("person_id", "=", personId)
		.execute();
}

/**
 * Undoes a confirmation: the card becomes an unassigned draft again and can be confirmed for
 * someone else. A person who existed only because of this card is removed with it.
 */
export async function detachCard(
	ctx: Pick<AppContext, "db" | "now">,
	cardId: string,
	options: DetachOptions,
	actor: string,
): Promise<{ personId: string; personRemoved: boolean }> {
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		const loaded = await loadDetachment(tx, cardId);
		const { personId } = loaded;
		const groupId = newId();
		const added = await loadCardAdditions(tx, personId, cardId, options.removeAdded);
		const ownFaces = await faceIdsOfCard(tx, cardId);
		const { edit, onlyFromThisCard } = await personAfterDetach(tx, cardId, loaded, added, ownFaces);

		await releaseCard(tx, at, cardId, personId, ownFaces);
		await refreshFaceQuestions(tx, at);
		if (onlyFromThisCard) {
			await purgeDetachedPerson(tx, personId, at);
		} else {
			await applyPersonEdit(tx, at, personId, edit, {
				actor,
				action: "detach_card",
				groupId,
				defaultRegion: await defaultRegion(tx),
			});
		}
		await recordChange(tx, at, {
			groupId,
			actor,
			entityType: "card",
			entityId: cardId,
			action: "detach",
			before: { status: "confirmed", personId: onlyFromThisCard ? null : personId },
			after: { status: "draft", personId: null, personRemoved: onlyFromThisCard },
		});
		return { personId, personRemoved: onlyFromThisCard };
	});
}
