import { type PeopleQuery, peopleQueryParams, peopleQuerySchema } from "../../../shared/api.ts";
import { bilingual, isEmptyBilingual } from "../../../shared/bilingual.ts";
import {
	type ContactEdit,
	editFromDetail,
	emptyPersonEdit,
	type IdentityEdit,
	identityEditSchema,
	PERSON_LIMITS,
	type PersonEdit,
	personEditSchema,
	type TitleEdit,
} from "../../../shared/edit.ts";
import type { Contact, PersonCard, PersonDetail, Tag } from "../../../shared/model.ts";
import { PHONE_KINDS, type UiLanguage } from "../../../shared/vocab.ts";
import { formatDate, type TranslateFn } from "../../i18n/index.tsx";

export const newRole = (isPrimary: boolean): IdentityEdit => ({
	id: null,
	organizationId: null,
	organization: bilingual(),
	organizationKind: "company",
	department: bilingual(),
	isPrimary,
	isCurrent: true,
	startDate: null,
	endDate: null,
	note: "",
	titles: [],
	contacts: [],
	cardIds: [],
});
export const newTitle = (): TitleEdit => ({ id: null, title: bilingual(), isCurrent: true });
export const newContact = (): ContactEdit => ({
	id: null,
	kind: "mobile",
	label: "",
	value: "",
	valueLatin: "",
	extension: "",
	isPrimary: false,
	status: "active",
});

export function implicitPerson(items: readonly { id: string }[], shown: string | undefined) {
	return shown && items.some((item) => item.id === shown) ? shown : items[0]?.id;
}

export function snapshot(person: PersonDetail | null, isSelf = false): PersonEdit {
	if (!person) return { ...emptyPersonEdit(), isSelf, identities: [newRole(true)] };
	return editFromDetail(person);
}

export function replaceAt<T>(values: T[], index: number, value: T | null) {
	return values.flatMap((previous, i) =>
		i === index ? (value === null ? [] : [value]) : [previous],
	);
}

export function updateRole(roles: IdentityEdit[], index: number, value: IdentityEdit | null) {
	if (value === null) return roles.filter((_, i) => i !== index);
	return roles.map((role, i) => {
		if (i === index) return value;
		return value.isPrimary && role.isPrimary ? { ...role, isPrimary: false } : role;
	});
}

// Edits replace changed objects and arrays. Weak keys let superseded drafts be collected.
function byReference<T extends object, R>(compute: (value: T) => R) {
	const cache = new WeakMap<T, R>();
	return (value: T) => {
		const cached = cache.get(value);
		if (cached !== undefined) return cached;
		const result = compute(value);
		cache.set(value, result);
		return result;
	};
}

export const MAX_ROLES = PERSON_LIMITS.identities;
const personFields = personEditSchema.omit({ identities: true, contacts: true, tags: true });
const blankContact = (c: ContactEdit) => !c.value.trim() && !c.valueLatin.trim();

// Keep the original id (and its source card) on the old title when a current title is replaced.
function titleHistory(base: PersonEdit) {
	const originals = new Map(
		base.identities.flatMap((role) => role.titles.map((title) => [title.id, title] as const)),
	);
	return byReference((titles: TitleEdit[]) =>
		titles.flatMap((row) => {
			const original = row.id ? originals.get(row.id) : undefined;
			if (
				!original?.isCurrent ||
				!row.isCurrent ||
				(original.title.local === row.title.local.trim() &&
					original.title.latin === row.title.latin.trim())
			)
				return [row];
			return [
				{ ...row, id: null },
				{ ...original, isCurrent: false },
			];
		}),
	);
}

/** Scope title history and validation to the pinned version, including after a conflict reload. */
export function editorChecks(base: PersonEdit) {
	const history = titleHistory(base);
	const checkRole = byReference((role: IdentityEdit) => {
		const saved = { ...role, titles: history(role.titles) };
		const substance =
			!!role.contacts.length || !!role.organizationId || !isEmptyBilingual(role.organization);
		return {
			saved,
			substance,
			blank:
				role.contacts.some(blankContact) || role.titles.some((row) => isEmptyBilingual(row.title)),
			empty:
				!role.id &&
				!substance &&
				isEmptyBilingual(role.department) &&
				!role.titles.length &&
				!!(role.note.trim() || role.startDate || role.endDate),
			valid: identityEditSchema.safeParse(saved).success,
		};
	});
	const checkRoles = byReference((roles: IdentityEdit[]) => {
		const checks = roles.map(checkRole);
		return {
			blank: checks.some((r) => r.blank),
			substance: checks.some((r) => r.substance),
			empty: checks.some((r) => r.empty),
			valid: roles.length <= MAX_ROLES && checks.every((r) => r.valid),
		};
	});
	const checkContacts = byReference((contacts: ContactEdit[]) => ({
		blank: contacts.some(blankContact),
		valid: personEditSchema.shape.contacts.safeParse(contacts).success,
	}));
	const validTags = byReference(
		(tags: PersonEdit["tags"]) => personEditSchema.shape.tags.safeParse(tags).success,
	);

	function validation(edit: PersonEdit) {
		const roles = checkRoles(edit.identities);
		const contacts = checkContacts(edit.contacts);
		if (contacts.blank || roles.blank) return "people.blank" as const;
		if (
			isEmptyBilingual(edit.name) &&
			!edit.nickname.trim() &&
			!edit.contacts.length &&
			!roles.substance
		)
			return "people.substance" as const;
		if (roles.empty) return "people.emptyRole" as const;
		if (
			!roles.valid ||
			!contacts.valid ||
			!validTags(edit.tags) ||
			!personFields.safeParse(edit).success
		)
			return "people.limits" as const;
		return null;
	}

	function preserveTitles(edit: PersonEdit): PersonEdit {
		return { ...edit, identities: edit.identities.map((role) => checkRole(role).saved) };
	}
	return { validation, preserveTitles };
}

export function changedFields(base: PersonEdit, latest: PersonEdit) {
	return (Object.keys(base) as (keyof PersonEdit)[]).filter(
		(key) => JSON.stringify(base[key]) !== JSON.stringify(latest[key]),
	);
}

export function earliest(cards: PersonCard[]) {
	return cards
		.filter((card) => card.receivedDate)
		.sort(
			(a, b) =>
				(a.receivedDate ?? "").localeCompare(b.receivedDate ?? "") ||
				a.createdAt.localeCompare(b.createdAt),
		)[0];
}

const networks = {
	telegram: "t.me/",
	facebook: "facebook.com/",
	instagram: "instagram.com/",
	linkedin: "linkedin.com/in/",
	x: "x.com/",
	line: "line.me/ti/p/~",
	whatsapp: "wa.me/",
};
export function contactLink(contact: Contact, value: string) {
	const { kind, normalized, extension } = contact;
	if (kind === "address")
		return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(value)}`;
	if (kind === "email") {
		const email = normalized || value;
		const separator = email.lastIndexOf("@");
		if (separator === -1) return `mailto:${encodeURIComponent(email)}`;
		const local = encodeURIComponent(email.slice(0, separator));
		const domain = encodeURIComponent(email.slice(separator + 1));
		return `mailto:${local}@${domain}`;
	}
	if (PHONE_KINDS.includes(kind))
		return `tel:${(normalized || value).replace(/[^+\d*#]/g, "").replaceAll("#", "%23")}${extension ? `;ext=${encodeURIComponent(extension)}` : ""}`;
	if (kind === "other") return null;
	if (/^https?:\/\//i.test(value)) return value;
	if (
		/^[\w.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(value) ||
		(kind === "website" && !/^[a-z]+:/i.test(value))
	)
		return `https://${value}`;
	if (kind in networks) {
		const prefix = networks[kind as keyof typeof networks];
		const handle = kind === "whatsapp" ? value.replace(/\D/g, "") : value.replace(/^@/, "");
		if (handle) return `https://${prefix}${encodeURIComponent(handle)}`;
	}
	return null;
}

export function toggle<T>(values: T[], entry: T) {
	return values.includes(entry) ? values.filter((v) => v !== entry) : [...values, entry];
}

export const dates = [
	"receivedFrom",
	"receivedTo",
	"contactedFrom",
	"contactedTo",
	"notContactedSince",
] as const;
export function filters(
	query: PeopleQuery,
	tags: Tag[],
	organization: string,
	t: TranslateFn,
	language: UiLanguage,
) {
	const chips: { key: string; label: string; next: PeopleQuery }[] = [];
	const params = peopleQueryParams(query);
	function add(key: string, label: string, patch: Partial<PeopleQuery>) {
		chips.push({
			key,
			label,
			next: peopleQuerySchema.parse({ ...query, ...patch, cursor: undefined }),
		});
	}
	if (query.q) add("q", query.q, { q: "" });
	if (query.organizationId)
		add("organizationId", organization || query.organizationId, { organizationId: undefined });
	for (const tag of new Set(query.tagIds))
		add(`tag${tag}`, tags.find((item) => item.id === tag)?.name ?? tag, {
			tagIds: toggle(query.tagIds, tag),
		});
	for (const kind of new Set(query.orgKinds))
		add(kind, t(`people.org.${kind}`), { orgKinds: toggle(query.orgKinds, kind) });
	for (const [index, group] of query.any.entries())
		add(`any${index}`, group.join(" / "), { any: query.any.filter((_, i) => i !== index) });
	for (const key of dates) {
		const value = query[key];
		if (value)
			add(key, `${t(`people.${key}`)} ${formatDate(value, language)}`, { [key]: undefined });
	}
	for (const key of ["self", "followup", "face", "sort", "status"] as const) {
		if (params.has(key)) add(key, t(`people.choice.${query[key]}`), { [key]: undefined });
	}
	return chips;
}
