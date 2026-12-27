import { matchKey } from "./bilingual.ts";
import { PERSON_LIMITS, personEditSchema, ROLE_LIMITS } from "./edit.ts";
import type { Contact, PersonDetail, Title } from "./model.ts";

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

type Detail = Pick<Contact, "kind" | "normalized" | "extension" | "value"> &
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

function sameTitle(a: Title, b: Title) {
	let matches = false;
	for (const script of ["local", "latin"] as const) {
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

type MergeRole = { id: string } & (
	| { organization_id: string | null; is_current: number; sort_order: number }
	| { organization: { id: string } | null; isCurrent: boolean; sortOrder?: number | undefined }
);

/** Display order puts primary roles first. Both sides pair once, in stored order. */
export function pairRoles<T extends MergeRole>(kept: T[], source: T[]) {
	const order = (role: T) => ("sort_order" in role ? role.sort_order : (role.sortOrder ?? 0));
	const org = (role: T) => ("organization" in role ? role.organization?.id : role.organization_id);
	const current = (role: T) => ("isCurrent" in role ? role.isCurrent : !!role.is_current);
	const sorted = (rows: T[]) =>
		rows.toSorted((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
	const available = new Set(sorted(kept));
	return sorted(source).map((identity) => {
		const twin = org(identity)
			? [...available].find(
					(candidate) =>
						org(candidate) === org(identity) && current(candidate) === current(identity),
				)
			: undefined;
		if (twin) available.delete(twin);
		return { identity, twin };
	});
}

/** Count the rows that move, including personal details already present on a role. */
export function previewMergeLimit(kept: PersonDetail, source: PersonDetail): MergeLimit | null {
	if (!personEditSchema.shape.note.safeParse(mergeNote(kept.note, source.note)).success)
		return "note";
	if (new Set([...kept.tags, ...source.tags].map((tag) => tag.id)).size > mergeLimits.tags)
		return "tags";
	const contacts = [...kept.contacts, ...kept.identities.flatMap((role) => role.contacts)];
	let roles = kept.identities.length;
	for (const { identity: role, twin } of pairRoles(kept.identities, source.identities)) {
		if (!twin) {
			if (++roles > mergeLimits.identities) return "identities";
			contacts.push(...role.contacts);
			continue;
		}
		if (combined(twin.titles, role.titles, sameTitle).length > mergeLimits.titles) return "titles";
		if (new Set([...twin.cardIds, ...role.cardIds]).size > mergeLimits.cardIds) return "cardIds";
		const details = combined(twin.contacts, role.contacts, sameContact);
		if (details.length > mergeLimits.roleContacts) return "roleContacts";
		contacts.push(...details.slice(twin.contacts.length));
	}
	const added = combined(contacts, source.contacts, sameContact).length - contacts.length;
	return kept.contacts.length + added > mergeLimits.contacts ? "contacts" : null;
}
