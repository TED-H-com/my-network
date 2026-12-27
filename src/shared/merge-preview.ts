import { matchKey } from "./bilingual.ts";
import { PERSON_LIMITS, personEditSchema, ROLE_LIMITS } from "./edit.ts";
import type { Contact, PersonDetail, Title } from "./model.ts";
import { planRoleMoves } from "./review.ts";

export const mergeLimits = {
	note: personEditSchema.shape.note.maxLength,
	identities: PERSON_LIMITS.identities,
	tags: PERSON_LIMITS.tags,
	contacts: PERSON_LIMITS.contacts,
	roleContacts: ROLE_LIMITS.contacts,
	titles: ROLE_LIMITS.titles,
	cardIds: ROLE_LIMITS.cards,
};
export type MergeLimit = keyof typeof mergeLimits;

export function mergeNote(kept: string, source: string) {
	if (!source.trim() || kept.includes(source.trim())) return kept;
	return kept.trim() ? [kept, source].join("\n\n") : source;
}

type Detail = Pick<Contact, "kind" | "normalized" | "extension" | "value" | "label" | "status"> &
	({ valueLatin: string } | { value_latin: string });

const latin = (detail: Detail) => ("valueLatin" in detail ? detail.valueLatin : detail.value_latin);
const sameText = (a: string, b: string) => matchKey(a) !== "" && matchKey(a) === matchKey(b);
const isVoiceLine = (kind: Detail["kind"]) => kind === "mobile" || kind === "phone";

/** The same detail filed twice. The same number with another extension is another desk. */
export function sameContact(a: Detail, b: Detail): boolean {
	if (a.kind !== b.kind && !(isVoiceLine(a.kind) && isVoiceLine(b.kind))) return false;
	if (a.kind === "address") return sameText(a.value, b.value) || sameText(latin(a), latin(b));
	if (a.normalized !== "" && b.normalized !== "") {
		return (
			a.normalized === b.normalized &&
			(a.extension === "" || b.extension === "" || a.extension === b.extension)
		);
	}
	return sameText(a.value, b.value);
}

/** Kept already holds this part of the incoming detail: the incoming part is empty or the same. */
const covers = (kept: string, incoming: string) => incoming === "" || kept === incoming;

/**
 * A match can suggest a duplicate, but an incoming detail stays hidden only when the kept one already
 * holds all of it: an extension, label, translation or local-script address only the incoming detail
 * has keeps it as its own row.
 */
export function hasContactDetail(existing: Detail, contact: Detail) {
	return (
		existing.kind === contact.kind &&
		existing.status === contact.status &&
		covers(existing.extension, contact.extension) &&
		covers(existing.label, contact.label) &&
		covers(latin(existing), latin(contact)) &&
		(contact.kind !== "address" ||
			contact.value === "" ||
			matchKey(existing.value) === matchKey(contact.value)) &&
		sameContact(existing, contact)
	);
}

/** A kept title must also cover the incoming scripts and current/past status. */
export function hasTitleDetail(a: Title, b: Title) {
	if (a.isCurrent !== b.isCurrent) return false;
	let matches = false;
	for (const script of ["local", "latin"] as const) {
		if (b.title[script] && !a.title[script]) return false;
		const left = matchKey(a.title[script]);
		const right = matchKey(b.title[script]);
		if (!left || !right) continue;
		if (left !== right) return false;
		matches = true;
	}
	return matches;
}

function combined<T>(kept: T[], source: T[], same: (a: T, b: T) => boolean) {
	const result = [...kept];
	for (const row of source) if (!result.some((other) => same(other, row))) result.push(row);
	return result;
}

/** Check limits in editor schema order, including when several would be exceeded. */
export function previewMergeLimit(kept: PersonDetail, source: PersonDetail): MergeLimit | null {
	if (!personEditSchema.shape.note.safeParse(mergeNote(kept.note, source.note)).success)
		return "note";
	const plan = planRoleMoves(kept.identities, source.identities);
	const contacts = [...kept.contacts, ...kept.identities.flatMap((role) => role.contacts)];
	const incoming = new Map<string, PersonDetail["identities"][number]>();
	for (const role of source.identities) {
		const target = plan.find((move) => move.id === role.id)?.combineWith;
		if (target) incoming.set(target, role);
		else contacts.push(...role.contacts);
	}
	if (kept.identities.length + source.identities.length - incoming.size > mergeLimits.identities)
		return "identities";
	// The editor checks roles in stored order, even when a primary role is displayed first.
	const ordered = kept.identities.toSorted(
		(a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id),
	);
	for (const twin of ordered) {
		const role = incoming.get(twin.id);
		if (!role) continue;
		if (combined(twin.titles, role.titles, hasTitleDetail).length > mergeLimits.titles)
			return "titles";
		const details = combined(twin.contacts, role.contacts, hasContactDetail);
		if (details.length > mergeLimits.roleContacts) return "roleContacts";
		if (new Set([...twin.cardIds, ...role.cardIds]).size > mergeLimits.cardIds) return "cardIds";
		contacts.push(...details.slice(twin.contacts.length));
	}
	const added = combined(contacts, source.contacts, hasContactDetail).length - contacts.length;
	if (kept.contacts.length + added > mergeLimits.contacts) return "contacts";
	if (new Set([...kept.tags, ...source.tags].map((tag) => tag.id)).size > mergeLimits.tags)
		return "tags";
	return null;
}
