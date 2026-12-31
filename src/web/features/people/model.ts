import { type PeopleQuery, peopleQueryParams, peopleQuerySchema } from "../../../shared/api.ts";
import { bilingual, isEmptyBilingual, joinBilingual } from "../../../shared/bilingual.ts";
import {
	type ContactEdit,
	editFromDetail,
	emptyPersonEdit,
	type IdentityEdit,
	identityEditSchema,
	PERSON_LIMITS,
	type PersonEdit,
	personEditSchema,
	ROLE_LIMITS,
	type TitleEdit,
} from "../../../shared/edit.ts";
import type {
	Contact,
	Identity,
	PersonCard,
	PersonDetail,
	PersonSummary,
	Tag,
} from "../../../shared/model.ts";
import { splitExtension } from "../../../shared/phone.ts";
import { isTaxId } from "../../../shared/tax-id.ts";
import { parseUrl } from "../../../shared/url.ts";
import { PHONE_KINDS, type UiLanguage } from "../../../shared/vocab.ts";
import { formatDate, type TranslateFn } from "../../i18n/index.tsx";

export function personLabel(person: Pick<PersonSummary, "name" | "nickname">, unnamed: string) {
	return joinBilingual(person.name) || person.nickname || unnamed;
}

// Each nonempty draft block can link a different role. Only a unique link is unambiguous.
export function shareRoles(identities: Identity[], cardId: string) {
	const linked = identities.filter((role) => role.cardIds.includes(cardId));
	return {
		roles: linked.length ? linked : identities,
		direct: linked.length === 1 ? linked[0] : undefined,
	};
}

export function roleLabel(t: TranslateFn, role: Identity, index: number) {
	return [
		t("people.role", { n: index + 1 }),
		role.organization && joinBilingual(role.organization.name),
		joinBilingual(role.department),
		...role.titles.map((row) => joinBilingual(row.title)),
		t(role.isCurrent ? "people.current" : "people.past"),
		role.startDate,
		role.endDate,
	]
		.filter(Boolean)
		.join(" · ");
}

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

// A row object identifies even an unsaved detail whose ID is still null.
// Build the replacement arrays only for the destination the owner chooses.
export function contactMove(
	edit: Pick<PersonEdit, "contacts" | "identities">,
	row: ContactEdit,
	role: IdentityEdit | null,
) {
	const target = role?.contacts ?? edit.contacts;
	if (target.includes(row)) return null;
	if (target.length >= (role ? ROLE_LIMITS : PERSON_LIMITS).contacts) return "people.moveFull";
	for (const other of target) {
		if (other.kind !== row.kind) continue;
		if (isTaxId(row) && isTaxId(other)) return "people.moveTaxId";
		if (
			other.value.trim() === row.value.trim() &&
			other.valueLatin.trim() === row.valueLatin.trim() &&
			other.extension.trim() === row.extension.trim()
		)
			return "people.moveDuplicate";
		if (row.isPrimary && other.isPrimary) return "people.movePrimary";
	}
	return () => {
		const replace = (list: ContactEdit[]) => {
			if (list === target) return [...list, row];
			return list.includes(row) ? list.filter((entry) => entry !== row) : list;
		};
		return {
			contacts: replace(edit.contacts),
			identities: edit.identities.map((item) => {
				const contacts = replace(item.contacts);
				return contacts === item.contacts ? item : { ...item, contacts };
			}),
		};
	};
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

interface ContactActions {
	href: string;
	pause?: string;
	message?: string;
}

/**
 * What to dial for a number without a valid comparison key: its digits behind a printed leading "+".
 * Text with anything else in it (letters, "/", "*", "#") is left for the owner to dial by hand.
 */
function printedNumber(value: string) {
	const { number } = splitExtension(value.normalize("NFKC").replace(/^\s*tel:/i, ""));
	const digits = number.replace(/\D/g, "");
	if (!digits || !/^\+?[\d\s().\p{Pd}]+$/u.test(number)) return "";
	return number.startsWith("+") ? `+${digits}` : digits;
}

function phoneActions(
	{ kind, normalized, extension }: Contact,
	value: string,
): ContactActions | null {
	// Only a valid number has a +E.164 comparison key. Any other is dialed as printed, without an
	// extension that is written inside it.
	const target = /^\+[1-9]\d{1,14}$/.test(normalized) ? normalized : printedNumber(value);
	if (!target) return null;
	const actions: ContactActions = { href: `tel:${target}` };
	const digits = extension.normalize("NFKC").trim();
	if (/^\d+$/.test(digits)) {
		actions.href += `;ext=${digits}`;
		actions.pause = `tel:${target},${digits}`;
	}
	if (kind === "mobile") actions.message = `sms:${target}`;
	return actions;
}

function parses(href: string) {
	return parseUrl(href) !== null;
}

export function contactActions(contact: Contact, value: string): ContactActions | null {
	const { kind, normalized, status } = contact;
	if (status === "retired" || kind === "fax" || kind === "other") return null;
	// A number to dial is digits behind a fixed prefix, and a map search is the encoded text behind a
	// fixed address, so neither can become anything else whatever the text says.
	if (PHONE_KINDS.includes(kind)) return phoneActions(contact, value);
	if (kind === "address")
		return { href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(value)}` };

	// Text that names another scheme is not wrapped into a mail, web or profile link. A bare domain
	// with a numeric port is still a web address.
	const scheme = /^([a-z][a-z\d+.-]*):/i
		.exec(value.trimStart().replace(/[\t\n\r]/g, ""))?.[1]
		?.toLowerCase();
	if (kind === "email") {
		if (scheme && scheme !== "mailto") return null;
		const email = normalized || value.replace(/^mailto:/i, "");
		const separator = email.lastIndexOf("@");
		if (separator === -1) return { href: `mailto:${encodeURIComponent(email)}` };
		const local = encodeURIComponent(email.slice(0, separator));
		const domain = encodeURIComponent(email.slice(separator + 1));
		return { href: `mailto:${local}@${domain}` };
	}
	const explicit = /^https?:\/\//i.test(value);
	if (scheme && !explicit && !/^[\w.-]+\.[a-z]{2,}:\d+(?:[/?#]|$)/i.test(value)) return null;
	if (explicit || kind === "website" || /^[\w.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(value)) {
		const href = explicit ? value : `https://${value}`;
		return parses(href) ? { href } : null;
	}
	if (kind in networks) {
		const prefix = networks[kind as keyof typeof networks];
		const handle = kind === "whatsapp" ? value.replace(/\D/g, "") : value.replace(/^@/, "");
		if (handle) return { href: `https://${prefix}${encodeURIComponent(handle)}` };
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
