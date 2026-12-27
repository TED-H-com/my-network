import { type PeopleQuery, peopleQueryParams, peopleQuerySchema } from "../../../shared/api.ts";
import { bilingual, isEmptyBilingual } from "../../../shared/bilingual.ts";
import {
	type ContactEdit,
	editFromDetail,
	emptyPersonEdit,
	type IdentityEdit,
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
	return replaceAt(
		roles.map((role, i) =>
			i !== index && value?.isPrimary ? { ...role, isPrimary: false } : role,
		),
		index,
		value,
	);
}

// Keep the original id (and its source card) on the old title when a current title is replaced.
export function preserveTitles(base: PersonEdit, edit: PersonEdit): PersonEdit {
	const originals = new Map(
		base.identities.flatMap((role) => role.titles.map((title) => [title.id, title] as const)),
	);
	return {
		...edit,
		identities: edit.identities.map((role) => ({
			...role,
			titles: role.titles.flatMap((row) => {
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
		})),
	};
}

export function validation(base: PersonEdit, edit: PersonEdit) {
	const contacts = edit.contacts.concat(edit.identities.flatMap((role) => role.contacts));
	if (
		contacts.some((c) => !c.value.trim() && !c.valueLatin.trim()) ||
		edit.identities.some((r) => r.titles.some((row) => isEmptyBilingual(row.title)))
	)
		return "people.blank" as const;
	if (
		isEmptyBilingual(edit.name) &&
		!edit.nickname.trim() &&
		!contacts.length &&
		!edit.identities.some((r) => r.organizationId || !isEmptyBilingual(r.organization))
	)
		return "people.substance" as const;
	if (
		edit.identities.some(
			(r) =>
				!r.id &&
				!r.organizationId &&
				isEmptyBilingual(r.organization) &&
				isEmptyBilingual(r.department) &&
				!r.contacts.length &&
				!r.titles.length &&
				(r.note.trim() || r.startDate || r.endDate),
		)
	)
		return "people.emptyRole" as const;
	if (!personEditSchema.safeParse(preserveTitles(base, edit)).success)
		return "people.limits" as const;
	return null;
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
