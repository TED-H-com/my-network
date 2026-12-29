import { Buffer } from "node:buffer";
import { decodeUriPart, parseTelUri, splitDialString, splitEscaped } from "./content-line.ts";

interface Property {
	group: string;
	params: Record<string, string>;
}
interface Representation extends Property {
	language: string;
	altId: string;
}
export interface ParsedVCardText extends Representation {
	value: string;
}

export interface ParsedStructuredName extends Representation {
	family: string;
	given: string;
	additional: string;
	prefix: string;
	suffix: string;
}

export interface ParsedVCardOrg extends Representation {
	name: string;
	department: string;
	isCurrent: boolean;
}

export interface ParsedVCardTitle extends ParsedVCardText {
	isCurrent: boolean;
}

export interface ParsedVCardContact extends Property {
	value: string;
	types: string[];
	label: string;
}

export interface ParsedVCardPhone extends ParsedVCardContact {
	extension: string;
	/** Do not retry a malformed extension as another kind of dial string. */
	literal?: boolean;
}

export interface ParsedVCardAddress extends Representation {
	poBox: string;
	extended: string;
	street: string;
	locality: string;
	region: string;
	postalCode: string;
	country: string;
	formattedLabel: string;
	types: string[];
	label: string;
}

export interface ParsedVCardSocial extends ParsedVCardContact {
	service: string;
	uri: string;
}

export type ParsedVCardPhoto = Uint8Array | "link" | "invalid" | "too-large";

export interface ParsedVCard {
	photos: ParsedVCardPhoto[];
	version: string;
	uid: string;
	rev: string;
	formattedName: string;
	formattedNames: ParsedVCardText[];
	structuredName: ParsedStructuredName | null;
	structuredNames: ParsedStructuredName[];
	reading: string;
	nickname: string;
	orgs: ParsedVCardOrg[];
	titles: ParsedVCardTitle[];
	phones: ParsedVCardPhone[];
	emails: ParsedVCardContact[];
	urls: ParsedVCardContact[];
	addresses: ParsedVCardAddress[];
	taxIds: ParsedVCardContact[];
	socials: ParsedVCardSocial[];
	categories: string[];
	note: string;
	notes: string[];
	noteEntries: ParsedVCardText[];
}

function unescapeText(value: string): string {
	return value.replace(/\\([nN\\,;:])/g, (_, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));
}

function unquote(value: string): string {
	return value
		.replace(/^"|"$/g, "")
		.replace(/\^(['^n])/g, (_, ch: string) => (ch === "n" ? "\n" : ch === "'" ? '"' : "^"));
}

// A quoted LABEL can itself contain colons, commas and semicolons.
function parseHeader(lines: string[], index: number) {
	const tokens: string[] = [];
	let quoted = false;
	const first = index;
	let token = "";
	let raw: string | undefined;
	// Headers can span many folds, especially when LABEL is present.
	while (index < lines.length) {
		const line = lines[index] ?? "";
		for (let i = index === first ? 0 : 1; i < line.length; i++) {
			const ch = line[i];
			if (ch === '"') quoted = !quoted;
			if (!quoted && (ch === ";" || ch === ":")) {
				tokens.push(token.trim());
				token = "";
				if (ch === ":") {
					raw = line.slice(i + 1);
					break;
				}
			} else token += ch;
		}
		if (raw !== undefined || !/^[ \t]/.test(lines[index + 1] ?? "")) break;
		index++;
	}
	const prop = /^(?:([\w-]+)\.)?([\w-]+)$/.exec(tokens.shift() ?? "");
	if (!prop || raw === undefined) return { index };
	const params: Record<string, string> = {};
	const types: string[] = [];
	for (const token of tokens) {
		const eq = token.indexOf("=");
		const bare = /^(?:QUOTED-PRINTABLE|BASE64|B)$/i.test(token) ? "ENCODING" : "TYPE";
		const key = eq < 0 ? bare : token.slice(0, eq).trim().toUpperCase();
		const value = token.slice(eq + 1).trim();
		if (key === "TYPE") {
			for (const type of value.split(",")) {
				const clean = unquote(type.trim());
				if (clean) types.push(clean);
			}
		} else params[key] = unquote(value);
	}
	if (types.length) params.TYPE = types.join(",");
	const encoding = params.ENCODING?.toUpperCase();
	return {
		index,
		field: {
			name: prop[2]?.toUpperCase(),
			group: prop[1] ?? "",
			types,
			params,
			raw,
			qp: encoding === "QUOTED-PRINTABLE",
			base64: encoding === "B" || encoding === "BASE64",
		},
	};
}

function* properties(lines: string[]) {
	for (let i = 0; i < lines.length; i++) {
		const { index, field } = parseHeader(lines, i);
		i = index;
		if (!field) continue;
		const chunks = [field.raw];
		while (i + 1 < lines.length) {
			const next = lines[i + 1] ?? "";
			const folded = /^[ \t]/.test(next);
			const last = chunks.at(-1) ?? "";
			if (field.qp && last.endsWith("=")) {
				chunks[chunks.length - 1] = last.slice(0, -1);
			} else if (!folded && !(field.base64 && /^[a-z0-9+/=]+$/i.test(next))) break;
			chunks.push(folded ? next.slice(1) : next);
			i++;
		}
		if (field.name === "LOGO" || (field.name === "SOUND" && field.base64)) continue;
		const raw = chunks.join("");
		const charset = field.params.CHARSET || "utf-8";
		const content =
			field.base64 && field.name !== "PHOTO" ? decode(Buffer.from(raw, "base64"), charset) : raw;
		// Split structured values before decoding QP so =3B stays inside its component.
		const text = (part = content) => unescapeText(field.qp ? quotedPrintable(part, charset) : part);
		const parts = (delimiter: "," | ";") =>
			splitEscaped(content, delimiter).map((part) => text(part));
		yield { ...field, text, parts };
	}
}

const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_PHOTO_BYTES / 3);

function parsePhoto(value: string, base64: boolean): ParsedVCardPhoto {
	let data = value.trim();
	if (/^data:/i.test(data)) {
		const comma = data.indexOf(",");
		if (comma < 0) return "invalid";
		base64 = /;base64$/i.test(data.slice(0, comma));
		data = data.slice(comma + 1);
		if (data.includes("%") || !base64) {
			// Percent escapes represent octets, including non-UTF-8 bytes. Keep
			// decoding bounded even for a URI made entirely of escapes.
			const limit = base64 ? MAX_BASE64_LENGTH : MAX_PHOTO_BYTES;
			const octets = Buffer.alloc(Math.min(data.length, limit));
			let end = 0;
			for (let i = 0; i < data.length; i++) {
				let byte = data.charCodeAt(i);
				if (byte === 37) {
					const hex = data.slice(i + 1, i + 3);
					if (!/^[\da-f]{2}$/i.test(hex)) return "invalid";
					byte = Number.parseInt(hex, 16);
					i += 2;
				} else if (byte > 127) return "invalid";
				if (base64 && (byte === 32 || byte === 9 || byte === 10 || byte === 13)) continue;
				if (end === limit) return "too-large";
				octets[end++] = byte;
			}
			if (!base64) return octets.subarray(0, end);
			data = octets.toString("latin1", 0, end);
		}
	} else if (!base64) return data ? "link" : "invalid";

	data = data.replace(/\s/g, "");
	// Reject oversized payloads before allocating a second copy as binary.
	if (data.length > MAX_BASE64_LENGTH) return "too-large";
	if (
		!/^[a-z0-9+/]+={0,2}$/i.test(data) ||
		data.length % 4 === 1 ||
		(data.endsWith("=") && data.length % 4 !== 0)
	)
		return "invalid";
	const bytes = Buffer.from(data, "base64");
	return bytes.length <= MAX_PHOTO_BYTES ? bytes : "too-large";
}

function decode(bytes: Uint8Array, charset: string) {
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

function quotedPrintable(raw: string, charset: string) {
	const bytes = Buffer.from(raw);
	let end = 0;
	for (let i = 0; i < bytes.length; i++) {
		const byte = bytes[i] ?? 0;
		if (byte === 61) {
			const hex = bytes.toString("latin1", i + 1, i + 3);
			if (/^[\da-f]{2}$/i.test(hex)) {
				bytes[end++] = Number.parseInt(hex, 16);
				i += 2;
				continue;
			}
		}
		bytes[end++] = byte;
	}
	return decode(bytes.subarray(0, end), charset).replace(/\r\n/g, "\n");
}

function parsePhone(text: string) {
	if (/^tel:/i.test(text)) return parseTelUri(text);
	if (/; *ext=/i.test(text)) {
		const separator = text.indexOf(";");
		const value = text.slice(0, separator).trimEnd();
		const extension = /^; *ext=(\d{1,10})$/i.exec(text.slice(separator))?.[1];
		if (value && extension) return { value, extension };
		return { value: text, extension: "", literal: true };
	}
	return splitDialString(text);
}

type CardField = ReturnType<typeof properties> extends Iterable<infer Field> ? Field : never;

function startBlock() {
	const card: ParsedVCard = {
		version: "3.0",
		photos: [],
		uid: "",
		rev: "",
		formattedName: "",
		formattedNames: [],
		structuredName: null,
		structuredNames: [],
		reading: "",
		nickname: "",
		orgs: [],
		titles: [],
		phones: [],
		emails: [],
		urls: [],
		addresses: [],
		taxIds: [],
		socials: [],
		categories: [],
		note: "",
		notes: [],
		noteEntries: [],
	};
	const exactNames: ParsedVCardText[] = [];
	const targets = new Map<string, { label: string }>();
	const pending = new Map<string, string>();
	const lastAddress = new Map<string, ParsedVCardAddress>();

	return {
		card,
		exactNames,
		targets,
		pending,
		lastAddress,
		sortString: "",
		phoneticFirst: "",
		phoneticLast: "",
	};
}

type BlockState = ReturnType<typeof startBlock>;

function readNameProperty(
	state: BlockState,
	{ name, text, parts, params }: CardField,
	meta: Representation,
) {
	const { card, exactNames } = state;
	switch (name) {
		case "FN":
			card.formattedNames.push({ ...meta, value: text() });
			break;
		case "X-NAME-LOCAL":
		case "X-NAME-LATIN":
			exactNames.push({ ...meta, value: text() });
			break;
		case "N": {
			const [family = "", given = "", additional = "", prefix = "", suffix = ""] = parts(";");
			card.structuredNames.push({ ...meta, family, given, additional, prefix, suffix });
			card.reading ||= params["SORT-AS"] ?? "";
			break;
		}
		case "X-PHONETIC-LAST-NAME":
			state.phoneticLast = text();
			break;
		case "X-PHONETIC-FIRST-NAME":
			state.phoneticFirst = text();
			break;
		case "SOUND": {
			const value = text();
			if ((!params.VALUE || /^text$/i.test(params.VALUE)) && !/^\s*[a-z][a-z0-9+.-]*:/i.test(value))
				card.reading ||= value;
			break;
		}
		case "SORT-STRING":
			state.sortString ||= text();
			break;
		case "NICKNAME":
			card.nickname = text();
			break;

		default:
			return false;
	}
	return true;
}

function readAddress(
	{ card, lastAddress }: BlockState,
	{ parts, params }: CardField,
	meta: Representation,
	contact: Omit<ParsedVCardContact, "value">,
) {
	const key = meta.group.toLowerCase();
	const { language } = meta;
	const [
		poBox = "",
		extended = "",
		street = "",
		locality = "",
		region = "",
		postalCode = "",
		country = "",
	] = parts(";");
	const printed = params["X-ORIGINAL"]
		? Buffer.from(params["X-ORIGINAL"], "base64url").toString()
		: undefined;
	// A private newline hint may restore CRs but must agree with the visible street.
	const original = printed?.replace(/\r\n?/g, "\n") === street ? printed : undefined;
	const address = {
		...contact,
		...meta,
		poBox,
		extended,
		street: original ?? street,
		locality,
		region,
		postalCode,
		country,
		formattedLabel: original ?? params.LABEL ?? "",
	};
	card.addresses.push(address);
	lastAddress.set(key, address);
	lastAddress.set(`${key}.${language}`, address);

	return address;
}

/** A grouped Apple label may precede its contact or follow it. */
function readGroupLabel({ targets, pending }: BlockState, { group, text }: CardField) {
	const key = group.toLowerCase();
	if (!key) return;
	const previous = targets.get(key);
	if (previous && !previous.label) previous.label = text();
	else pending.set(key, text());
}

function readContactProperty(state: BlockState, field: CardField, meta: Representation) {
	const { card, pending, targets, lastAddress } = state;
	const { name, group, params, types, text } = field;
	const { language } = meta;
	const key = group.toLowerCase();
	const contact = { group, params, types, label: pending.get(key) ?? "" };
	let target: { label: string } | undefined;
	switch (name) {
		case "X-TAX-ID": {
			const entry = { ...contact, value: text() };
			card.taxIds.push(entry);
			target = entry;
			break;
		}
		case "TEL": {
			const phone = { ...contact, ...parsePhone(text()) };
			card.phones.push(phone);
			target = phone;
			break;
		}
		case "EMAIL":
		case "URL": {
			let value = params["X-PRINTED"] ?? text();
			if (name === "EMAIL" && /^mailto:/i.test(value)) value = decodeUriPart(value.slice(7));
			const entry = { ...contact, value };
			(name === "EMAIL" ? card.emails : card.urls).push(entry);
			target = entry;
			break;
		}

		case "ADR":
			target = readAddress(state, field, meta, contact);
			break;
		case "LABEL": {
			const address = lastAddress.get(language ? `${key}.${language}` : key);
			if (address && !address.formattedLabel) address.formattedLabel = text();
			break;
		}
		case "IMPP":
		case "X-SOCIALPROFILE":
		case "X-OTHER-CONTACT": {
			const uri = text();
			const service =
				name === "X-OTHER-CONTACT"
					? "other"
					: (params["X-SERVICE-TYPE"] ?? params["SERVICE-TYPE"] ?? types[0] ?? "").toLowerCase();
			const entry = {
				...contact,
				uri,
				service,
				value: params["X-HANDLE"] ?? params["X-USER"] ?? uri,
			};
			card.socials.push(entry);
			target = entry;
			break;
		}

		default:
			return false;
	}
	if (target && key) {
		pending.delete(key);
		targets.set(key, target);
	}

	return true;
}

/** VERSION and group labels update the block but cannot establish a card on their own. */
function readProperty(state: BlockState, field: CardField): boolean {
	const { card } = state;
	const { name, group, params, text, parts, base64 } = field;
	const language = params.LANGUAGE ?? "";
	const meta = { group, params, language, altId: params.ALTID ?? "" };
	const isCurrent = params["X-CURRENT"]?.toUpperCase() !== "FALSE";
	switch (name) {
		case "PHOTO":
			card.photos.push(parsePhoto(text(), base64));
			break;
		case "VERSION":
			card.version = text().trim();
			return false;
		case "UID":
			card.uid = text();
			break;
		case "REV":
			card.rev = text();
			break;
		case "ORG": {
			const [org = "", ...units] = parts(";");
			card.orgs.push({ ...meta, name: org, department: units.join(";"), isCurrent });
			break;
		}
		case "TITLE":
			card.titles.push({ ...meta, value: text(), isCurrent });
			break;

		case "X-ABLABEL":
			readGroupLabel(state, field);
			return false;
		case "CATEGORIES":
			for (const category of parts(",")) if (category) card.categories.push(category);
			break;
		case "NOTE":
			card.noteEntries.push({ ...meta, value: text() });
			break;
		default:
			return readNameProperty(state, field, meta) || readContactProperty(state, field, meta);
	}
	return true;
}

/** A phone extension may be written at the end of a label that follows the number. */
function readLabelExtensions(card: ParsedVCard) {
	for (const phone of card.phones) {
		const noted =
			phone.extension === "" ? /^(.*?)\s*(?:分機|ext\.?)\s*(\d+)$/i.exec(phone.label) : null;
		if (noted) {
			phone.label = noted[1] ?? "";
			phone.extension = noted[2] ?? "";
		}
	}
}

function finishBlock({ card, exactNames, phoneticLast, phoneticFirst, sortString }: BlockState) {
	readLabelExtensions(card);
	const n = card.structuredNames[0];
	card.structuredName = n ?? null;
	card.formattedName =
		card.formattedNames[0]?.value ??
		(n ? [n.prefix, n.given, n.additional, n.family, n.suffix].filter(Boolean).join(" ") : "");
	if (exactNames.length) card.formattedNames = exactNames;
	card.reading =
		[phoneticLast, phoneticFirst].filter(Boolean).join(" ") || card.reading || sortString;
	card.notes = card.noteEntries.map((entry) => entry.value);
	card.note = card.notes.join("\n");
	return card;
}

function parseBlock(lines: string[]): ParsedVCard | null {
	const state = startBlock();
	let recognized = false;
	for (const field of properties(lines)) {
		if (readProperty(state, field)) recognized = true;
	}
	return recognized ? finishBlock(state) : null;
}

export function parseVCards(text: string): ParsedVCard[] {
	if (typeof text !== "string") return [];
	const cards: ParsedVCard[] = [];
	let block: string[] | undefined;
	for (const line of text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
		// A space-prefixed marker can be the literal continuation of a long value.
		if (/^BEGIN:VCARD\s*$/i.test(line)) block = [];
		else if (block && /^END:VCARD\s*$/i.test(line)) {
			const card = parseBlock(block);
			if (card) cards.push(card);
			block = undefined;
		} else block?.push(line);
	}
	return cards;
}
