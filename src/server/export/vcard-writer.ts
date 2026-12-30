import {
	type Bilingual,
	displayText,
	hasLatinLetters,
	hasNonLatinScript,
} from "../../shared/bilingual.ts";
import { bytesToBase64, textToBase64Url } from "../../shared/encoding.ts";
import { notFound } from "../../shared/errors.ts";
import type { Contact, Identity, PersonDetail } from "../../shared/model.ts";
import { usableNameParts } from "../../shared/name-parts.ts";
import { isTaxId, TAX_ID_LABEL, taxIdDigits } from "../../shared/tax-id.ts";
import { PHONE_KINDS } from "../../shared/vocab.ts";
import { escapeText, foldLine, splitDialString } from "./content-line.ts";
import { type ExportLabels, type ExportLanguage, exportLabels } from "./labels.ts";
import { type PointCorrections, transferMetadata } from "./transfer.ts";

// The vCard writer. It runs in the browser as well as on the server (the project site renders
// digital cards with it), so it must not import Node modules. The parser, which needs Node
// buffers, lives in parse-vcard.ts and is re-exported by vcard.ts for server code.
/**
 * How a phone extension is written.
 *
 * - "label": the number alone; the extension goes in the label and the note. Every importer dials
 *   the right number and the extension is keyed by hand.
 * - "pause": `number,123` in 3.0 (the comma is the dialler's pause) and `tel:number;ext=123` in
 *   4.0 (RFC 3966). For address books that keep the value as written.
 * - "android": `numberp123`. Android's vCard importer (AOSP `VCardEntry.addPhone`) keeps only
 *   digits, `*`, `#` and a leading `+`, turns `p` into a pause and `w` into a wait, and drops
 *   everything else, so `,123`, `x123` and `;ext=123` would all run the extension digits into
 *   the number. It reads 2.1 and 3.0 only.
 */
export type ExtensionStyle = "label" | "pause" | "android";

interface SharedOptions {
	/** Which script goes first where both are written side by side. */
	prefer: "local" | "latin";
	/** Embedded photo (JPEG bytes), optional, per person id. */
	photos?: ReadonlyMap<string, Uint8Array>;
	/** `PRODID` value, e.g. "-//My Network//0.1.0//EN". */
	productId: string;
	/** Language of the labels added in notes. The data itself is never translated. */
	language?: ExportLanguage;
	/** Default "label". */
	extension?: ExtensionStyle;
}

/**
 * Two forms, for two kinds of reader.
 *
 * "3.0" is written for address books (iOS, Android, Google Contacts, Outlook). They differ in how
 * many names, organisations and titles they keep per contact and in which one they show, so the
 * card carries one of each, holding both scripts side by side, and spells every further role out
 * in the note. That reads the same everywhere. "public" leaves out everything the owner wrote
 * about the person (notes, tags, history, private numbers): the form to hand to others.
 *
 * "4.0" is the complete structure: every role, title, script and past entry as its own property.
 */
export type CardOptions = SharedOptions &
	(
		| { version: "3.0"; audience?: "owner" | "public" }
		| { version: "4.0"; includeMetadata?: boolean }
	);

export type VCardOptions = CardOptions & {
	/** "person": one vCard per person. "identity": one vCard per role. */
	layout: "person" | "identity";
};

export { escapeText as escapeVCardValue, foldLine as foldVCardLine };

const KANA_PATTERN = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL_PATTERN = /\p{Script=Hangul}/u;
const HAN_OR_BOPOMOFO_PATTERN = /[\p{Script=Han}\p{Script=Bopomofo}]/u;
const THAI_PATTERN = /\p{Script=Thai}/u;
const ARABIC_PATTERN = /\p{Script=Arabic}/u;
const CYRILLIC_PATTERN = /\p{Script=Cyrillic}/u;

const CJK_TWO_TOKEN_NAME =
	/^([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)[ 　]+([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)$/u;

/**
 * Picks a BCP 47 language tag from the characters actually present in a local-script field,
 * without guessing Traditional vs Simplified Chinese when only Han characters appear.
 */
export function detectLocalLanguage(text: string): string {
	if (KANA_PATTERN.test(text)) return "ja";
	if (HANGUL_PATTERN.test(text)) return "ko";
	if (HAN_OR_BOPOMOFO_PATTERN.test(text)) return "zh";
	if (THAI_PATTERN.test(text)) return "th";
	if (ARABIC_PATTERN.test(text)) return "ar";
	if (CYRILLIC_PATTERN.test(text)) return "und-Cyrl";
	if (hasLatinLetters(text)) return "en";
	return "und";
}

type NameParts = [
	family: string,
	given: string,
	additional: string,
	prefix: string,
	suffix: string,
];

/**
 * Splits a full name into vCard `N` components (`[family, given, additional, prefix, suffix]`).
 *
 * Rule:
 * - Single-line pure Latin names containing whitespace split at the last space (`Given ... Family`),
 *   so `"Mary Jane Watson"` -> `family = "Watson", given = "Mary Jane"`.
 * - CJK names split ONLY when the card itself separates exactly two CJK tokens with space or
 *   ideographic space (e.g. Japanese `"山田 太郎"` -> `family = "山田", given = "太郎"`).
 * - Unspaced CJK names (`"王大明"`, `"歐陽修"`) and mixed/multi-line names are never guessed:
 *   the whole string goes into the `family` slot so nothing is mangled or reordered.
 */
export function splitStructuredName(fullName: string): NameParts {
	if (fullName === "") return ["", "", "", "", ""];
	if (/[\r\n]/.test(fullName)) return [fullName, "", "", "", ""];

	const trimmed = fullName.trim();
	if (trimmed === "") return [fullName, "", "", "", ""];

	if (hasNonLatinScript(trimmed)) {
		if (!hasLatinLetters(trimmed)) {
			const cjkMatch = CJK_TWO_TOKEN_NAME.exec(trimmed);
			if (cjkMatch?.[1] !== undefined && cjkMatch[2] !== undefined) {
				return [cjkMatch[1], cjkMatch[2], "", "", ""];
			}
		}
		return [fullName, "", "", "", ""];
	}

	const lastSpace = trimmed.lastIndexOf(" ");
	if (lastSpace > 0 && lastSpace < trimmed.length - 1) {
		const given = trimmed.slice(0, lastSpace).trim();
		const family = trimmed.slice(lastSpace + 1).trim();
		if (given !== "" && family !== "") {
			return [family, given, "", "", ""];
		}
	}
	return [fullName, "", "", "", ""];
}

type Script = keyof Bilingual;

const scriptOrder = (prefer: Script): Script[] =>
	prefer === "local" ? ["local", "latin"] : ["latin", "local"];

/** Both scripts on one line, the preferred one first. */
export function sideBySide(value: Bilingual, prefer: Script): string {
	return scriptOrder(prefer)
		.map((script) => value[script])
		.filter(Boolean)
		.join(" ");
}

function scriptName({ name, familyName, givenName }: PersonDetail, script: Script): NameParts {
	const parts = usableNameParts(name, familyName, givenName)[script];
	return parts ? [parts.family, parts.given, "", "", ""] : splitStructuredName(name[script]);
}

/**
 * Name components for an address book that shows one name. A name printed in two scripts goes in
 * whole, both scripts side by side, so neither is hidden and either one finds the contact.
 */
export function addressBookName(person: PersonDetail, prefer: Script): NameParts {
	const { name } = person;
	if (name.local && name.latin) return [sideBySide(name, prefer), "", "", "", ""];
	return scriptName(person, name.local ? "local" : "latin");
}

/**
 * The titles of a role, each in both scripts, for a single title field: the ones held now, or
 * for a role that has ended, the ones it had.
 */
export function heldTitles(identity: Identity, prefer: Script): string {
	const held = identity.titles.filter((t) => t.isCurrent);
	return (held.length || identity.isCurrent ? held : identity.titles)
		.map((t) => sideBySide(t.title, prefer))
		.filter(Boolean)
		.join(" / ");
}

// RFC 6868 keeps quotes and literal carets unambiguous in quoted parameters.
function quoted(value: string): string {
	return `"${value
		.replaceAll("^", "^^")
		.replaceAll('"', "^'")
		.replace(/\r\n?|\n/g, "^n")}"`;
}

function ordered(identities: readonly Identity[]) {
	const rank = (id: Identity) => (id.isCurrent ? (id.isPrimary ? 0 : 1) : 2);
	return identities.toSorted((a, b) => rank(a) - rank(b));
}

type AccountKind =
	"line" | "wechat" | "whatsapp" | "telegram" | "facebook" | "instagram" | "linkedin" | "x";

const SERVICE_NAMES: Record<Exclude<AccountKind, "wechat">, string> = {
	line: "LINE",
	whatsapp: "WhatsApp",
	telegram: "Telegram",
	facebook: "Facebook",
	instagram: "Instagram",
	linkedin: "LinkedIn",
	x: "X",
};

function accountUri(kind: AccountKind, raw: string) {
	const value = raw.trim();
	if (/^https?:\/\//i.test(value)) return value.replace(/\s/g, encodeURIComponent);
	const sound = value.replace(/\p{Surrogate}/gu, "�");
	const handle = encodeURIComponent(sound.replace(/^@/, ""));
	switch (kind) {
		case "line":
			// An ID that begins with "@" is an official account's. LINE documents this form for
			// one, the ID percent-encoded with its "@"; without it the link leads nowhere.
			return sound.startsWith("@")
				? `https://line.me/R/ti/p/${encodeURIComponent(sound)}`
				: `https://line.me/ti/p/~${handle}`;
		case "wechat":
			return `weixin://dl/chat?${handle}`;
		case "whatsapp":
			return `https://wa.me/${value.replace(/\D/g, "") || handle}`;
		case "telegram":
			return `https://t.me/${handle}`;
		case "facebook":
			return `https://www.facebook.com/${handle}`;
		case "instagram":
			return `https://www.instagram.com/${handle}`;
		case "linkedin":
			return `https://www.linkedin.com/in/${handle}`;
		case "x":
			return `https://x.com/${handle}`;
	}
}

export function relationshipFacts(person: PersonDetail, labels: ExportLabels): string[] {
	const facts: string[] = [];
	if (person.lastContactedDate) facts.push(`${labels.lastContacted}: ${person.lastContactedDate}`);
	if (person.nextFollowupDate) facts.push(`${labels.nextFollowup}: ${person.nextFollowupDate}`);
	if (person.nextFollowupNote) facts.push(`${labels.followupNote}: ${person.nextFollowupNote}`);
	for (const card of person.cards) {
		if (card.receivedDate) facts.push(`${labels.received}: ${card.receivedDate}`);
		if (card.occasion) facts.push(`${labels.occasion}: ${card.occasion}`);
		if (card.introducerText) facts.push(`${labels.introducer}: ${card.introducerText}`);
		if (card.note) facts.push(`${labels.cardNote}: ${card.note}`);
	}
	return facts;
}

const bothScripts = (value: Bilingual) => [value.local, value.latin].filter(Boolean).join(" / ");

/**
 * True when an address book that keeps one organisation and one title would lose something:
 * a second role, a past role or title, a period or a remark on a role.
 */
export function needsRolesSummary(identities: readonly Identity[]): boolean {
	return (
		identities.length > 1 ||
		identities.some(
			(id) =>
				!id.isCurrent ||
				id.titles.some((t) => !t.isCurrent) ||
				id.startDate !== null ||
				id.endDate !== null ||
				id.note !== "",
		)
	);
}

/**
 * Every role with its department and titles, in both scripts, as readable text.
 *
 * Address books that import a vCard or CSV usually keep one organisation and one title per
 * contact and silently drop the rest. Written into the note, the complete picture survives any
 * importer.
 */
export function rolesSummary(identities: readonly Identity[], labels: ExportLabels): string {
	const primary =
		identities.find((id) => id.isPrimary && id.isCurrent) ?? identities.find((id) => id.isCurrent);
	const blocks: string[] = [];
	for (const id of identities) {
		const role =
			id === primary ? labels.primaryRole : id.isCurrent ? labels.otherRole : labels.pastRole;
		const org = id.organization ? bothScripts(id.organization.name) : "";
		const department = bothScripts(id.department);
		const lines = [`${role}: ${org && department ? `${org} — ${department}` : org}`];
		if (!org && department) lines.push(`  ${labels.department}: ${department}`);
		for (const t of id.titles) {
			if (!t.title.local && !t.title.latin) continue;
			lines.push(
				`  ${t.isCurrent && id.isCurrent ? labels.title : labels.pastTitle}: ${bothScripts(t.title)}`,
			);
		}
		if (id.startDate || id.endDate) {
			lines.push(
				`  ${labels.period}: ${id.startDate ?? "?"} ${labels.to} ${id.endDate ?? (id.isCurrent ? labels.present : "?")}`,
			);
		}
		if (id.note) lines.push(`  ${labels.note}: ${id.note.replace(/\r\n?|\n/g, "\n    ")}`);
		blocks.push(lines.join("\n"));
	}
	return blocks.join("\n");
}

function extensionParts(extension: string, style: ExtensionStyle, labels: ExportLabels) {
	const ext = extension.trim();
	if (ext === "") return { dial: "", label: "" };
	// Only digits can be dialled after a pause; anything else stays readable in the label.
	if (style !== "label" && /^\d+$/.test(ext)) {
		return { dial: `${style === "pause" ? "," : "p"}${ext}`, label: "" };
	}
	return { dial: "", label: `${labels.extension} ${ext}` };
}

function header(person: PersonDetail, options: CardOptions, only: Identity | undefined) {
	const lines = [
		`PRODID:${escapeText(options.productId)}`,
		`UID:urn:uuid:${escapeText(only ? `${person.id}:${only.id}` : person.id)}`,
	];
	const updated = new Date(person.updatedAt);
	if (Number.isFinite(updated.getTime())) {
		const iso = updated.toISOString().replace(/\.\d{3}Z$/, "Z");
		lines.push(`REV:${options.version === "4.0" ? iso.replace(/[-:]/g, "") : iso}`);
	}
	return lines;
}

function photoLine(person: PersonDetail, options: CardOptions): string[] {
	const photo = options.photos?.get(person.id);
	if (!photo?.length) return [];
	const head =
		options.version === "4.0" ? "PHOTO:data:image/jpeg;base64," : "PHOTO;ENCODING=b;TYPE=JPEG:";
	return [head + bytesToBase64(photo)];
}

function finish(lines: string[]): string {
	lines.push("END:VCARD");
	return `${lines.map(foldLine).join("\r\n")}\r\n`;
}

function roleName(identity: Identity, prefer: Script): string {
	return (
		(identity.organization && displayText(identity.organization.name, prefer)) ||
		displayText(identity.department, prefer) ||
		heldTitles(identity, prefer)
	);
}

/** Only active details from the selected role belong on a public card. */
export function isActiveContact(contact: Contact): boolean {
	return contact.status !== "retired";
}

type AddressBookOptions = Extract<CardOptions, { version: "3.0" }>;

/** All roles and personal details share one set of property keys and group numbers. */
function startAddressBookCard(person: PersonDetail, options: AddressBookOptions, only?: Identity) {
	const labels = exportLabels(options.language);
	const style = options.extension ?? "label";
	const owner = options.audience !== "public";
	// A past role stays in the note: its numbers should not sit one tap away from a call.
	const roles = only ? [only] : ordered(person.identities).filter((id) => id.isCurrent);

	const lines = ["BEGIN:VCARD", "VERSION:3.0"];
	if (owner) lines.push(...header(person, options, only));

	let groups = 0;
	const groupAddresses =
		owner &&
		[...roles.flatMap((r) => r.contacts), ...person.contacts].filter(
			(c) => c.kind === "address" && isActiveContact(c),
		).length > 1;
	const written = new Set<string>();
	const asides = new Set<string>();
	function add(
		key: string,
		property: string,
		value: string,
		label: string,
		addressGroup = "",
	): boolean {
		if (written.has(key)) return false;
		written.add(key);
		if (label === "") {
			lines.push(`${addressGroup ? `${addressGroup}.` : ""}${property}:${value}`);
			return true;
		}
		// X-ABLabel labels everything in its group, so each labelled property gets its own group.
		// Android's importer ignores the label: nothing may be told by the label alone.
		const group = addressGroup || `item${++groups}`;
		lines.push(`${group}.${property}:${value}`, `${group}.X-ABLabel:${escapeText(label)}`);
		return true;
	}
	return {
		lines,
		roles,
		singleRole: roles.length === 1,
		owner,
		add,
		asides,
		groupAddresses,
		addressIndex: 0,
		labels,
		style,
		prefer: options.prefer,
	};
}

type AddressBookCard = ReturnType<typeof startAddressBookCard>;

/** Address books show a single name, organisation and title. */
function writeAddressBookName(
	{ lines, roles, prefer, owner }: AddressBookCard,
	person: PersonDetail,
) {
	const main = roles[0];
	const both = (value: Bilingual) => sideBySide(value, prefer);
	lines.push(
		`N:${addressBookName(person, prefer).map(escapeText).join(";")}`,
		`FN:${escapeText(both(person.name))}`,
	);
	if (person.reading) lines.push(`X-PHONETIC-LAST-NAME:${escapeText(person.reading)}`);
	if (owner && person.nickname) lines.push(`NICKNAME:${escapeText(person.nickname)}`);
	if (main) {
		const org = main.organization ? both(main.organization.name) : "";
		const unit = both(main.department);
		if (org || unit) lines.push(`ORG:${escapeText(org)}${unit ? `;${escapeText(unit)}` : ""}`);
		const titles = heldTitles(main, prefer);
		if (titles) lines.push(`TITLE:${escapeText(titles)}`);
	}
}

function writeAddressBookContact(
	card: AddressBookCard,
	c: Contact,
	scope: "WORK" | "HOME",
	roleLabel: string,
) {
	const { add, asides, groupAddresses, labels, style, prefer } = card;
	if (!isActiveContact(c)) return;
	const raw = c.value || c.normalized;
	const digits = scope === "WORK" && card.singleRole && isTaxId(c) && taxIdDigits(raw);
	if (digits) {
		// A phone shows the note and not this property, so the number is written both ways.
		card.lines.push(`X-TAX-ID:${digits}`);
		asides.add(`${TAX_ID_LABEL}: ${digits}`);
		return;
	}
	const pref = c.isPrimary ? ",PREF" : "";
	const label = c.label || roleLabel;
	switch (c.kind) {
		case "mobile":
		case "phone":
		case "fax": {
			// A dial string is not free text: its separators mean something and stay unescaped.
			const base = (c.normalized.trim() || raw).replace(/[\\\r\n]+/g, " ");
			const ext = extensionParts(c.extension, style, labels);
			const type = c.kind === "mobile" ? "CELL" : `${scope},${c.kind === "fax" ? "FAX" : "VOICE"}`;
			const text = [label, ext.label].filter(Boolean).join(" ");
			const added = add(`TEL:${base}${ext.dial}`, `TEL;TYPE=${type}${pref}`, base + ext.dial, text);
			if (added && ext.label) asides.add(`${base} ${ext.label}`);
			break;
		}
		case "email":
			add(
				`EMAIL:${raw.toLowerCase()}`,
				`EMAIL;TYPE=INTERNET,${scope}${pref}`,
				escapeText(raw),
				label,
			);
			break;
		case "website": {
			const uri = raw.replace(/[\s\\"]/g, encodeURIComponent);
			add(`URL:${uri}`, `URL;TYPE=${scope}`, uri, label);
			break;
		}
		case "address": {
			// A vCard property group can tie the two streets of one address together.
			const group = groupAddresses ? `adr${++card.addressIndex}` : "";
			// The whole address, exactly as printed, in the street component. Nothing is split,
			// reordered or translated, so an importer has nothing to rearrange.
			for (const script of scriptOrder(prefer)) {
				const street = script === "local" ? c.value : c.valueLatin;
				if (street) {
					add(
						`ADR:${street}`,
						`ADR;TYPE=${scope}${pref}`,
						`;;${escapeText(street)};;;;`,
						label,
						group,
					);
				}
			}
			break;
		}
		case "wechat":
		case "other":
			// No web address opens these, so they are kept as readable text.
			asides.add(`${c.kind === "wechat" ? "WeChat" : c.label || labels.otherContact}: ${raw}`);
			break;
		default: {
			const uri = accountUri(c.kind, raw);
			add(`URL:${uri}`, "URL", uri, c.label || SERVICE_NAMES[c.kind]);
		}
	}
}

function writeAddressBookNote(
	{ lines, asides, labels, owner }: AddressBookCard,
	person: PersonDetail,
	only?: Identity,
) {
	const scope = only ? [only] : ordered(person.identities);
	const notes = owner
		? [
				person.note,
				needsRolesSummary(scope) ? rolesSummary(scope, labels) : "",
				[...asides].join("\n"),
				relationshipFacts(person, labels).join("\n"),
			]
		: [[...asides].join("\n")];
	const note = notes.filter(Boolean).join("\n\n");
	if (note) lines.push(`NOTE:${escapeText(note)}`);
}

/** The 3.0 card: what a phone's address book can show, dial and search. */
function addressBookCard(
	person: PersonDetail,
	options: AddressBookOptions,
	only?: Identity,
): string {
	const card = startAddressBookCard(person, options, only);
	const { lines, roles, owner } = card;
	writeAddressBookName(card, person);
	for (const id of roles) {
		const roleLabel = id === roles[0] ? "" : roleName(id, options.prefer);
		for (const c of id.contacts) writeAddressBookContact(card, c, "WORK", roleLabel);
	}
	if (owner) for (const c of person.contacts) writeAddressBookContact(card, c, "HOME", "");

	if (owner && person.tags.length) {
		lines.push(`CATEGORIES:${person.tags.map((t) => escapeText(t.name)).join(",")}`);
	}
	lines.push(...photoLine(person, options));
	writeAddressBookNote(card, person, only);
	return finish(lines);
}

/** All property groups share the card's ALTID sequence and contact metadata indices. */
function startCompleteCard(person: PersonDetail, options: CardOptions, only?: Identity) {
	const labels = exportLabels(options.language);
	const style = options.extension ?? "label";
	const identities = only ? [only] : ordered(person.identities);
	const lines = ["BEGIN:VCARD", "VERSION:4.0", ...header(person, options, only)];

	let altId = 0;
	const order = scriptOrder(options.prefer);
	function variants(value: Bilingual, dept?: Bilingual) {
		const scripts = order.filter((script) => value[script] || dept?.[script]);
		const alt = scripts.length > 1 ? `;ALTID=${++altId}` : "";
		return scripts.map((script) => {
			const raw = value[script];
			const unit = dept?.[script] ?? "";
			const detected = detectLocalLanguage(raw + unit);
			const language = script === "latin" ? "en" : detected === "en" ? "und" : detected;
			return { script, raw, unit, params: `${alt};LANGUAGE=${language}` };
		});
	}
	const asides: string[] = [];
	const points: PointCorrections = {};
	return { labels, style, identities, lines, variants, asides, points, pointIndex: 0 };
}

type CompleteCard = ReturnType<typeof startCompleteCard>;

function writeNames({ lines, variants }: CompleteCard, person: PersonDetail) {
	const names = variants(person.name);
	for (const { params, raw } of names) lines.push(`FN${params}:${escapeText(raw)}`);
	if (!names.length) lines.push("FN:");
	const sort = person.reading ? `;SORT-AS=${quoted(person.reading)}` : "";
	for (const { script, params } of variants(person.name)) {
		lines.push(`N${params}${sort}:${scriptName(person, script).map(escapeText).join(";")}`);
	}
	if (!names.length) lines.push(`N${sort}:;;;;`);
	if (person.reading) lines.push(`X-PHONETIC-LAST-NAME:${escapeText(person.reading)}`);
	if (person.nickname) lines.push(`NICKNAME:${escapeText(person.nickname)}`);
}

/** Keep original values that the standard contact properties cannot reproduce on import. */
function startContact(card: CompleteCard, c: Contact, group: string) {
	const status = c.status === "retired" ? ";X-STATUS=RETIRED" : "";
	const preferred = c.isPrimary && !status;
	const index = card.pointIndex++;
	const extra: PointCorrections[string] = {};
	if (c.isPrimary && status) extra.primary = true;
	if (c.label.includes("\r")) extra.label = c.label;
	if (c.kind !== "address") {
		if (c.valueLatin) extra.valueLatin = c.valueLatin;
		if (!c.value || c.value.includes("\r") || (c.kind === "email" && /^mailto:/i.test(c.value)))
			extra.value = c.value;
	}
	if (c.extension && !PHONE_KINDS.includes(c.kind)) extra.extension = c.extension;
	if (Object.keys(extra).length) card.points[index] = extra;
	const type = (name: string) => `;TYPE=${name}${preferred ? ";PREF=1" : ""}${status}`;
	const raw = c.value || c.normalized;
	return { contact: c, group, status, preferred, index, extra, type, raw };
}

function writePhone(
	{ lines, style, labels, points, asides }: CompleteCard,
	{ contact: c, group, index, extra, raw, type }: ReturnType<typeof startContact>,
	kind: string,
) {
	const base = c.normalized.trim() ? c.normalized : raw;
	const ext = extensionParts(c.extension, style, labels);
	// Text numbers and labels may themselves end in what looks like an extension.
	const ambiguous =
		splitDialString(base).extension || /^tel:/i.test(base) || (ext.dial && !/\d$/.test(base));
	if (ext.label || ambiguous || /(?:分機|ext\.?)\s*\d+$/i.test(c.label)) {
		extra.extension = c.extension;
		extra.label = c.label;
		if (ambiguous) extra.value = c.value;
		points[index] = extra;
	}
	const printed = raw !== base ? `;X-PRINTED=${quoted(raw)}` : "";
	const params = type(kind) + printed;
	if (/^[+\d().*-]+$/.test(base) && (ext.dial === "" || style === "pause")) {
		const parameter = ext.dial ? `;ext=${c.extension.trim()}` : "";
		lines.push(`${group}.TEL;VALUE=uri${params}:tel:${base}${parameter}`);
	} else {
		lines.push(`${group}.TEL;VALUE=text${params}:${escapeText(base + ext.dial)}`);
	}
	if (!ext.label) return c.label;
	asides.push(`${base} ${ext.label}`);
	return [c.label, ext.label].filter(Boolean).join(" ");
}

function writeContact(card: CompleteCard, c: Contact, group: string, role: "HOME" | "WORK") {
	const { lines, variants } = card;
	const point = startContact(card, c, group);
	const { status, preferred, type, raw } = point;
	const digits = role === "WORK" && card.identities.length === 1 && isTaxId(c) && taxIdDigits(raw);
	if (digits) {
		lines.push(`X-TAX-ID${preferred ? ";PREF=1" : ""}${status}:${digits}`);
		return;
	}
	let labelText = c.label;
	const label = () => {
		if (labelText) lines.push(`${group}.X-ABLabel:${escapeText(labelText)}`);
	};
	switch (c.kind) {
		case "mobile":
		case "phone":
		case "fax": {
			const kind = { mobile: "CELL", phone: `${role},VOICE`, fax: `${role},FAX` }[c.kind];
			labelText = writePhone(card, point, kind);
			break;
		}
		case "email":
			lines.push(`${group}.EMAIL${type(role)}:${escapeText(raw)}`);
			break;
		case "website": {
			const uri = raw.replace(/[\s\\"]/g, encodeURIComponent);
			const printed = uri !== raw ? `;X-PRINTED=${quoted(raw)}` : "";
			lines.push(`${group}.URL${type(role)}${printed}:${uri}`);
			break;
		}
		case "address":
			for (const { params, raw: street } of variants({ local: c.value, latin: c.valueLatin })) {
				// Standard text has one newline escape. Retain CR vs LF for exact reimport.
				const original = street.includes("\r") ? `;X-ORIGINAL=${textToBase64Url(street)}` : "";
				lines.push(
					`${group}.ADR${type(role)}${params};LABEL=${quoted(street)}${original}:;;${escapeText(street)};;;;`,
				);
				label();
			}
			return;
		case "other":
			lines.push(
				`${group}.X-OTHER-CONTACT${preferred ? ";PREF=1" : ""}${status}:${escapeText(raw)}`,
			);
			break;
		default: {
			const im = ["line", "wechat", "whatsapp", "telegram"].includes(c.kind);
			const key = im
				? `IMPP;X-SERVICE-TYPE=${c.kind};X-HANDLE`
				: `X-SOCIALPROFILE;TYPE=${c.kind};X-USER`;
			lines.push(
				`${group}.${key}=${quoted(raw)}${preferred ? ";PREF=1" : ""}${status}:${accountUri(c.kind, raw)}`,
			);
		}
	}
	label();
}

function writeRoles(card: CompleteCard) {
	const { lines, variants, identities } = card;
	// Importers often take the first ORG and TITLE independently. Defer *all*
	// historical titles, including those on a current primary identity.
	const history: string[] = [];
	let firstOrg = true;
	let firstTitle = true;
	identities.forEach((id, index) => {
		const group = `item${index + 1}`;
		const orgs = variants(id.organization?.name ?? { local: "", latin: "" }, id.department);
		const titled = id.titles.some((t) => t.title.local || t.title.latin);
		// With no ORG line nothing else says that a role exists, when it has no title either, or
		// that it has ended, when it has one: a former TITLE may belong to a role still held.
		if (!orgs.length && (!titled || !id.isCurrent)) {
			lines.push(
				`${group}.X-IDENTITY${id.isCurrent ? "" : ";X-CURRENT=FALSE"}:${escapeText(id.id)}`,
			);
		}
		const prefOrg = id.isCurrent ? (firstOrg ? ";PREF=1" : "") : ";X-CURRENT=FALSE";
		for (const { params, raw, unit } of orgs) {
			lines.push(
				`${group}.ORG${params}${prefOrg}:${escapeText(raw)}${unit ? `;${escapeText(unit)}` : ""}`,
			);
		}
		if (orgs.length) firstOrg = false;
		for (const title of id.titles) {
			const current = id.isCurrent && title.isCurrent;
			const pref = current ? (firstTitle ? ";PREF=1" : "") : ";X-CURRENT=FALSE";
			for (const { raw, params } of variants(title.title)) {
				(current ? lines : history).push(`${group}.TITLE${params}${pref}:${escapeText(raw)}`);
				if (current) firstTitle = false;
			}
		}
		for (const c of id.contacts) writeContact(card, c, group, "WORK");
	});
	for (const line of history) lines.push(line);
}

function writeNotes(
	{ lines, asides, identities, labels }: CompleteCard,
	person: PersonDetail,
	prefer: Script,
) {
	const facts = relationshipFacts(person, labels);
	for (const identity of identities) {
		const org = roleName(identity, prefer) || identity.id;
		if (identity.startDate || identity.endDate) {
			facts.push(
				`${labels.rolePeriod} (${org}): ${identity.startDate ?? "?"} ${labels.to} ${identity.endDate ?? (identity.isCurrent ? labels.present : "?")}`,
			);
		}
		if (identity.note) facts.push(`${labels.roleNote} (${org}): ${identity.note}`);
	}
	if (person.note) lines.push(`NOTE:${escapeText(person.note)}`);
	const summary = [asides.join("\n"), facts.join("\n")].filter(Boolean).join("\n\n");
	if (summary) lines.push(`summary.NOTE:${escapeText(summary)}`);
}

/** The 4.0 card: the complete record, one property per role, title, script and past entry. */
function completeCard(person: PersonDetail, options: CardOptions, only?: Identity): string {
	const card = startCompleteCard(person, options, only);
	const { lines, identities, points } = card;
	writeNames(card, person);
	writeRoles(card);
	person.contacts.forEach((c, i) => {
		writeContact(card, c, `personal${i + 1}`, "HOME");
	});
	if (person.tags.length) {
		lines.push(`CATEGORIES:${person.tags.map((t) => escapeText(t.name)).join(",")}`);
	}
	lines.push(...photoLine(person, options));

	writeNotes(card, person, options.prefer);
	if (options.version === "4.0" && options.includeMetadata !== false) {
		const metadata = transferMetadata(person, identities, points);
		lines.push(`X-MYNETWORK-METADATA:${escapeText(JSON.stringify(metadata))}`);
	}
	return finish(lines);
}

function buildCard(person: PersonDetail, options: CardOptions, only?: Identity): string {
	return options.version === "3.0"
		? addressBookCard(person, options, only)
		: completeCard(person, options, only);
}

export function identityVCard(
	person: PersonDetail,
	identityId: string,
	options: CardOptions,
): string {
	const identity = person.identities.find((id) => id.id === identityId);
	if (!identity) throw notFound("Identity", identityId);
	return buildCard(person, options, identity);
}

export function toVCards(people: readonly PersonDetail[], options: VCardOptions): string {
	return people
		.flatMap((person) =>
			options.layout === "identity" && person.identities.length
				? ordered(person.identities).map((id) => buildCard(person, options, id))
				: [buildCard(person, options)],
		)
		.join("");
}
