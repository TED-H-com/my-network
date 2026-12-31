import {
	type Bilingual,
	bilingual,
	hasLatinLetters,
	hasNonLatinScript,
	normalizeBilingualPlacement,
} from "../../shared/bilingual.ts";
import { type DraftIdentity, type ExtractedContact, emptyDraft } from "../../shared/extraction.ts";
import { splitExtension } from "../../shared/phone.ts";
import { type ContactKind, ORG_KINDS, PHONE_KINDS } from "../../shared/vocab.ts";
import { parseTelUri, splitDialString } from "../export/content-line.ts";
import type { ImportedContact, ImportedRole } from "./types.ts";

export function newContact(position: number): ImportedContact {
	return {
		position,
		draft: emptyDraft(),
		familyName: bilingual(),
		givenName: bilingual(),
		note: "",
		tags: [],
		photo: null,
		lastContactedDate: null,
		nextFollowupDate: null,
		nextFollowupNote: "",
		roles: [],
		extras: [],
		skipped: [],
	};
}

export function roleHistory(): ImportedRole {
	return { isCurrent: true, startDate: null, endDate: null, note: "", pastTitles: [] };
}

export function newRole(primary: boolean, kind = ""): DraftIdentity {
	return {
		organization: bilingual(),
		organizationKind: ORG_KINDS.find((k) => k === kind.toLowerCase()) ?? "company",
		department: bilingual(),
		titles: [],
		contacts: [],
		isPrimary: primary,
		identityId: null,
		organizationId: null,
		historyDecision: null,
	};
}

/** Whether text holds a script other than Latin, including ones the shared helper does not list. */
export function hasLocalScript(text: string): boolean {
	return (
		hasNonLatinScript(text) ||
		/(?!(?:\p{Script=Latin}|\p{Script=Common}|\p{Script=Inherited}))\p{Letter}/u.test(text)
	);
}

export function byScript(raw: string): Bilingual {
	const text = raw.trim();
	if (!hasLocalScript(text)) return normalizeBilingualPlacement(bilingual("", text));
	const whole = bilingual(text);
	if (!hasLatinLetters(text)) return whole;

	// Only a single change between whole words is unambiguous. Preserve internal spacing.
	let firstLocal: boolean | undefined;
	let cut = -1;
	for (const word of text.matchAll(/\S+/gu)) {
		const nonLatin = hasLocalScript(word[0]);
		const latin = hasLatinLetters(word[0]);
		// "台灣IBM股份有限公司" is one local word. "業務部Sales" may be two words run together:
		// where one ends and the other begins cannot be told, so nothing is split.
		if (nonLatin && latin && !hasLocalScript(word[0].match(/\p{Letter}/gu)?.at(-1) ?? ""))
			return whole;
		if (!nonLatin && !latin) continue;
		firstLocal ??= nonLatin;
		if (firstLocal !== nonLatin && cut < 0) cut = word.index;
		else if (firstLocal === nonLatin && cut >= 0) return whole;
	}
	if (cut < 0) return whole;
	const before = text.slice(0, cut).trimEnd();
	const after = text.slice(cut);
	return firstLocal ? bilingual(before, after) : bilingual(after, before);
}

export function fill(target: Bilingual, source: Bilingual) {
	target.local ||= source.local;
	target.latin ||= source.latin;
}

const honorific = /^(?:dr|mr|mrs|ms|miss|prof|sir|jr|sr|phd|md|mba|cpa|esq|ii|iii|iv)$/i;

export function fullName(raw: string) {
	const name = byScript(raw);
	if (!name.local || !name.latin) return name;
	if (
		name.latin
			.replaceAll(".", "")
			.split(/\s+/)
			.every((word) => honorific.test(word))
	)
		return bilingual(raw.trim());
	return name;
}

/**
 * The titles one cell or property holds. This product joins titles with " / " when a format has
 * room for one, so in its own files that is always a list. In anyone else's it is read as a list
 * only when the text holds non-Latin script: "董事長 / 總經理" names two positions, while
 * "Sales / Marketing Manager" is usually one.
 */
export function titleParts(raw: string, ownFile = false): string[] {
	return (ownFile || hasLocalScript(raw) ? raw.split(" / ") : [raw]).filter((part) => part.trim());
}

export function splitTitles(raw: string, ownFile = false) {
	return titleParts(raw, ownFile).map(byScript);
}

export function structuredName(
	contact: Pick<ImportedContact, "familyName" | "givenName"> | null,
	family: string | Bilingual,
	given: string | Bilingual,
	middle = "",
	prefix = "",
	suffix = "",
	display?: Bilingual,
) {
	const familyName = typeof family === "string" ? fullName(family) : family;
	const givenName = typeof given === "string" ? fullName(given) : given;
	const additional = byScript(middle);
	const cjk = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(
		familyName.local + givenName.local + additional.local,
	);
	const localParts = cjk
		? [familyName, givenName, additional]
		: [givenName, additional, familyName];
	const name = bilingual(
		localParts
			.map((part) => part.local)
			.filter(Boolean)
			.join(cjk ? "" : " "),
		[givenName.latin, additional.latin, familyName.latin].filter(Boolean).join(" "),
	);
	// Generic CSV applies affixes to the display name even when supplied separately.
	const combined = display ? { ...display } : name;
	if (display) fill(combined, name);
	const formatted = withAffixes({ ...combined }, prefix, suffix);
	if (contact) {
		for (const script of ["local", "latin"] as const) {
			const f = familyName[script].trim();
			const g = givenName[script].trim();
			// Keep a complete source pair together, even if FN supplies a different display name.
			if (!f || !g || formatted[script] !== combined[script] || contact.familyName[script])
				continue;
			contact.familyName[script] = f;
			contact.givenName[script] = [g, additional[script]].filter(Boolean).join(" ");
		}
	}
	return formatted;
}

export function withAffixes(name: Bilingual, prefix: string, suffix = "") {
	if (!name.local && !name.latin) return name;
	for (const [index, affix] of [prefix.trim(), suffix.trim()].entries()) {
		if (!affix) continue;
		const side = name.local && (hasLocalScript(affix) || !name.latin) ? "local" : "latin";
		name[side] = index === 0 ? `${affix} ${name[side]}` : `${name[side]} ${affix}`;
	}
	return name;
}

export function addressText(
	contact: ImportedContact | null,
	parts: {
		street: string;
		extended: string;
		locality: string;
		region: string;
		postalCode: string;
		country: string;
		poBox: string;
	},
	formatted = "",
) {
	const { street, extended, locality, region, postalCode, country, poBox } = parts;
	const latin = [street, extended, locality, region, postalCode, country].filter(Boolean);
	if (poBox && (formatted ? !formatted.includes(poBox) : latin.length))
		contact?.extras.push({ label: "PO box", value: poBox });
	if (formatted) return formatted;
	if (!latin.length) return poBox;
	if (latin.some(hasLocalScript)) {
		return [country, postalCode, region, locality, street, extended]
			.filter(Boolean)
			.reduce((left, right) =>
				/[a-z0-9]$/i.test(left) && /^[a-z0-9]/i.test(right) ? `${left} ${right}` : left + right,
			);
	}
	return latin.join(", ");
}

export function detail(
	kind: ContactKind,
	value: string,
	label = "",
	extension = "",
): ExtractedContact {
	if (kind === "address" && !hasLocalScript(value))
		return { kind, value: "", valueLatin: value, label, extension };
	if (PHONE_KINDS.includes(kind) && !extension) {
		const dial = /^tel:/i.test(value) ? parseTelUri(value) : splitDialString(value);
		const split = dial.extension ? null : splitExtension(dial.value);
		if (split?.extension)
			return { kind, label, value: split.number, extension: split.extension, valueLatin: "" };
		value = dial.value;
		extension = dial.extension;
	}
	return { kind, value, label, extension, valueLatin: "" };
}

export function addDetail(contact: ImportedContact, entry: ExtractedContact, home = false) {
	if (!entry.value.trim() && !entry.valueLatin.trim()) return;
	const { identities, sharedContacts } = contact.draft;
	const role = !home && identities.length === 1 ? identities[0] : undefined;
	(role?.contacts ?? sharedContacts).push(entry);
}

export function dateValue(text: string) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
	const date = new Date(text);
	return Number.isFinite(date.getTime()) && date.toISOString().startsWith(text) ? text : null;
}
