import type { CountryCode } from "libphonenumber-js/max";
import { type CardDetail, importDraftSchema } from "../../../shared/api.ts";
import {
	type Bilingual,
	bilingual,
	isEmptyBilingual,
	joinBilingual,
	matchKey,
	organizationKey,
} from "../../../shared/bilingual.ts";
import {
	type CardDraft,
	type DraftIdentity,
	draftFromExtraction,
	type ExtractedContact,
	type ExtractedIdentity,
} from "../../../shared/extraction.ts";
import { normalizeContact } from "../../../shared/normalize.ts";
import { isTaxId } from "../../../shared/tax-id.ts";

type ReadingCard = Pick<CardDetail, "status" | "draftSource" | "extractionStatus" | "extraction">;

export function availableReading(card: ReadingCard) {
	if (
		card.status !== "draft" ||
		card.draftSource === "ai" ||
		card.extractionStatus === "pending" ||
		card.extractionStatus === "running" ||
		!card.extraction
	)
		return null;
	return draftFromExtraction(card.extraction);
}

const scripts = ["local", "latin"] as const;
type Field =
	| "name"
	| "reading"
	| "nickname"
	| "org"
	| "department"
	| "title"
	| "other"
	| "addRole"
	| "addContact";

export interface ReadingProposal {
	path: string;
	field: Field;
	script?: keyof Bilingual;
	role?: number;
	kind?: ExtractedContact["kind"];
	newRole?: ExtractedIdentity;
	value: string;
	/** Write to a private copy and return the destination path for any review marks. */
	apply: (next: CardDraft) => string;
}

function organizationKeys({ organization }: DraftIdentity) {
	return { local: organizationKey(organization.local), latin: organizationKey(organization.latin) };
}

// As in confirmation, compare phone and mobile together, fax separately, and
// distinguish two explicit extensions. Normalize each row once per edit.
function contactKey(row: ExtractedContact, region: CountryCode) {
	const kind = isTaxId(row) ? "tax" : row.kind === "mobile" ? "phone" : row.kind;
	const value = row.value.trim() || row.valueLatin.trim();
	const { normalized, extension } = normalizeContact(row.kind, value, region);
	return {
		kind,
		normalized,
		extension: row.extension.trim() || extension,
		text: matchKey(row.kind === "address" ? row.value : value),
		latin: matchKey(row.valueLatin),
	};
}

type ContactKey = ReturnType<typeof contactKey>;
function sameContact(a: ContactKey, b: ContactKey) {
	if (a.kind !== b.kind) return false;
	if (a.kind === "address")
		return (!!a.text && a.text === b.text) || (!!a.latin && a.latin === b.latin);
	if (!a.normalized || !b.normalized) return !!a.text && a.text === b.text;
	return (
		a.normalized === b.normalized && (!a.extension || !b.extension || a.extension === b.extension)
	);
}

export function contactText(row: ExtractedContact) {
	return [row.label, row.value, row.valueLatin, row.extension && `#${row.extension}`]
		.filter(Boolean)
		.join(" / ");
}

function contactProposals(
	proposals: ReadingProposal[],
	stored: ExtractedContact[],
	incoming: ExtractedContact[],
	region: CountryCode,
	source: string,
	role?: number,
) {
	const seen = stored.map((row) => contactKey(row, region));
	for (const [i, row] of incoming.entries()) {
		if (!row.value.trim() && !row.valueLatin.trim()) continue;
		const key = contactKey(row, region);
		if (seen.some((existing) => sameContact(existing, key))) continue;
		seen.push(key);
		proposals.push({
			path: `${source}[${i}]`,
			field: "addContact",
			kind: row.kind,
			value: contactText(row),
			...(role === undefined ? {} : { role }),
			apply(next) {
				const list =
					role === undefined
						? next.sharedContacts
						: (next.identities[role] as DraftIdentity).contacts;
				const index = list.push({ ...row }) - 1;
				return role === undefined
					? `sharedContacts[${index}]`
					: `identities[${role}].contacts[${index}]`;
			},
		});
	}
}

function matchedRole(
	proposals: ReadingProposal[],
	stored: DraftIdentity,
	incoming: DraftIdentity,
	source: string,
	role: number,
	region: CountryCode,
) {
	const destination = `identities[${role}]`;
	const target = (next: CardDraft) => next.identities[role] as DraftIdentity;
	for (const key of ["organization", "department"] as const) {
		for (const script of scripts) {
			const value = incoming[key][script];
			if (stored[key][script].trim() || !value.trim()) continue;
			proposals.push({
				path: `${source}.${key}.${script}`,
				field: key === "organization" ? "org" : key,
				role,
				script,
				value,
				apply(next) {
					target(next)[key][script] = value;
					return `${destination}.${key}.${script}`;
				},
			});
		}
	}
	if (stored.titles.every(isEmptyBilingual)) {
		for (const [i, title] of incoming.titles.entries()) {
			for (const script of scripts) {
				const value = title[script];
				if (!value.trim()) continue;
				proposals.push({
					path: `${source}.titles[${i}].${script}`,
					field: "title",
					role,
					script,
					value,
					apply(next) {
						const titles = target(next).titles;
						while (titles.length <= i) titles.push(bilingual());
						(titles[i] as Bilingual)[script] = value;
						return `${destination}.titles[${i}].${script}`;
					},
				});
			}
		}
	}
	contactProposals(
		proposals,
		stored.contacts,
		incoming.contacts,
		region,
		`${source}.contacts`,
		role,
	);
}

/** Plan against the visible draft, including unsaved text. Inputs stay untouched. */
export function readingProposals(draft: CardDraft, reading: CardDraft, region: CountryCode) {
	const proposals: ReadingProposal[] = [];
	for (const script of scripts) {
		const value = reading.person.name[script];
		if (draft.person.name[script].trim() || !value.trim()) continue;
		const path = `person.name.${script}`;
		proposals.push({
			path,
			field: "name",
			script,
			value,
			apply(next) {
				next.person.name[script] = value;
				return path;
			},
		});
	}
	for (const field of ["reading", "nickname"] as const) {
		const value = reading.person[field];
		if (draft.person[field].trim() || !value.trim()) continue;
		const path = `person.${field}`;
		proposals.push({
			path,
			field,
			value,
			apply(next) {
				next.person[field] = value;
				return path;
			},
		});
	}

	const keys = draft.identities.map(organizationKeys);
	const matches = reading.identities
		.map(organizationKeys)
		.map((org) =>
			keys.flatMap((key, i) =>
				scripts.some((side) => org[side] && org[side] === key[side]) ? [i] : [],
			),
		);
	for (const [i, candidates] of matches.entries()) {
		const incoming = reading.identities[i] as DraftIdentity;
		const path = `identities[${i}]`;
		const role = candidates[0];
		if (role === undefined) {
			const org = joinBilingual(incoming.organization);
			const titles = incoming.titles.map((title) => joinBilingual(title)).filter(Boolean);
			// Without an organisation we can only identify a new role by its title.
			if (
				!org &&
				(!titles.length ||
					draft.identities.some(
						(row) =>
							isEmptyBilingual(row.organization) &&
							row.titles.some((title) => titles.includes(joinBilingual(title))),
					))
			)
				continue;
			proposals.push({
				path,
				field: "addRole",
				newRole: incoming,
				value: [org, ...titles].filter(Boolean).join(" / "),
				apply(next) {
					const index = next.identities.length;
					next.identities.push({ ...structuredClone(incoming), isPrimary: index === 0 });
					return `identities[${index}]`;
				},
			});
		} else if (
			candidates.length === 1 &&
			!matches.some((other, j) => j !== i && other.includes(role))
		) {
			matchedRole(proposals, draft.identities[role] as DraftIdentity, incoming, path, role, region);
		}
	}
	contactProposals(
		proposals,
		draft.sharedContacts,
		reading.sharedContacts,
		region,
		"sharedContacts",
	);
	for (const [i, value] of reading.otherText.entries()) {
		if (draft.otherText[i]?.trim() || !value.trim()) continue;
		const path = `otherText[${i}]`;
		proposals.push({
			path,
			field: "other",
			value,
			apply(next) {
				while (next.otherText.length < i) next.otherText.push("");
				next.otherText[i] = value;
				return path;
			},
		});
	}
	return proposals;
}

/** Accept the selection atomically. Keep uncertainty attached even when a list index changes. */
export function fillReading(draft: CardDraft, reading: CardDraft, selected: ReadingProposal[]) {
	const next = structuredClone(draft);
	for (const proposal of selected) {
		const to = proposal.apply(next);
		for (const mark of reading.uncertain) {
			const suffix = mark.path.slice(proposal.path.length);
			if (!mark.path.startsWith(proposal.path) || (suffix && !/^[.[]/.test(suffix))) continue;
			const path = to + suffix;
			if (!next.uncertain.some((item) => item.path === path && item.reason === mark.reason))
				next.uncertain.push({ path, reason: mark.reason });
		}
	}
	return importDraftSchema.safeParse(next).success ? next : null;
}
