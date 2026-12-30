import type { CountryCode } from "libphonenumber-js/max";
import type { ReadingDifference } from "../../shared/api.ts";
import type { Bilingual } from "../../shared/bilingual.ts";
import type { CardDraft, ExtractedContact } from "../../shared/extraction.ts";
import { contactMatches } from "./confirm.ts";
import { normalizeContact } from "./normalize.ts";

type Field = (path: string, saved?: string, read?: string) => void;

/** Reserve duplicates first so a reordered or inserted line never displaces a match.
 * Remaining edits of the same kind use saved slots. Additions follow the last saved slot. */
function contacts(
	path: string,
	saved: ExtractedContact[],
	read: ExtractedContact[],
	region: CountryCode,
	field: Field,
) {
	const unused = new Set(read);
	const pairs = saved.map((a) => {
		const match = read.find((b) => unused.has(b) && contactMatches(a, b, region));
		if (match) unused.delete(match);
		return match;
	});
	for (const [i, a] of saved.entries()) {
		if (pairs[i]) continue;
		const next = read.find((b) => unused.has(b) && a.kind === b.kind);
		if (next) unused.delete(next);
		pairs[i] = next;
	}
	pairs.push(...unused);
	for (const [i, b] of pairs.entries()) {
		const a = saved[i];
		const prefix = `${path}[${i}]`;
		field(`${prefix}.kind`, a?.kind, b?.kind);
		field(`${prefix}.label`, a?.label, b?.label);
		// Keep verbatim strings for display. Compare each script and extension independently,
		// including missing details that a duplicate check would simply fill in.
		const key = (contact: ExtractedContact | undefined, value: string | undefined) =>
			contact && value ? normalizeContact(contact.kind, value, region) : undefined;
		const x = key(a, a?.value);
		const y = key(b, b?.value);
		if (!x?.normalized || x.normalized !== y?.normalized)
			field(`${prefix}.value`, a?.value, b?.value);
		const latin = key(a, a?.valueLatin)?.normalized;
		if (!latin || latin !== key(b, b?.valueLatin)?.normalized)
			field(`${prefix}.valueLatin`, a?.valueLatin, b?.valueLatin);
		field(`${prefix}.extension`, a?.extension || x?.extension, b?.extension || y?.extension);
	}
}

export function readingDifferences(saved: CardDraft, read: CardDraft, region: CountryCode) {
	const differences: ReadingDifference[] = [];
	const field: Field = (path, saved = "", read = "") => {
		if (saved !== read) differences.push({ path, saved, read });
	};
	function both(path: string, a?: Bilingual, b?: Bilingual) {
		field(`${path}.local`, a?.local, b?.local);
		field(`${path}.latin`, a?.latin, b?.latin);
	}
	both("person.name", saved.person.name, read.person.name);
	field("person.reading", saved.person.reading, read.person.reading);
	field("person.nickname", saved.person.nickname, read.person.nickname);
	for (let i = 0; i < Math.max(saved.identities.length, read.identities.length); i++) {
		const a = saved.identities[i],
			b = read.identities[i];
		const path = `identities[${i}]`;
		both(`${path}.organization`, a?.organization, b?.organization);
		field(`${path}.organizationKind`, a?.organizationKind, b?.organizationKind);
		both(`${path}.department`, a?.department, b?.department);
		for (let j = 0; j < Math.max(a?.titles.length ?? 0, b?.titles.length ?? 0); j++) {
			both(`${path}.titles[${j}]`, a?.titles[j], b?.titles[j]);
		}
		contacts(`${path}.contacts`, a?.contacts ?? [], b?.contacts ?? [], region, field);
	}
	contacts("sharedContacts", saved.sharedContacts, read.sharedContacts, region, field);
	for (let i = 0; i < Math.max(saved.tags.length, read.tags.length); i++) {
		field(`tags[${i}].name`, saved.tags[i]?.name, read.tags[i]?.name);
		field(`tags[${i}].category`, saved.tags[i]?.category, read.tags[i]?.category);
	}
	for (let i = 0; i < Math.max(saved.otherText.length, read.otherText.length); i++)
		field(`otherText[${i}]`, saved.otherText[i], read.otherText[i]);
	return differences;
}
