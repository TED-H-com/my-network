import { isEmptyBilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { readCsv } from "./csv.ts";
import {
	IMPORT_ENCODINGS,
	type ImportEncoding,
	type ImportedContact,
	type ImportResult,
} from "./types.ts";
import { readCards } from "./vcard.ts";

export { IGNORED_VCARD_PROPERTIES } from "./card-fields.ts";
export { GENERIC_CSV_ALIASES } from "./csv.ts";
export * from "./types.ts";

function decode(bytes: Uint8Array, override?: ImportEncoding) {
	if (override !== undefined && !IMPORT_ENCODINGS.includes(override))
		throw new AppError("bad_request", "Unknown import encoding.");
	let marked: ImportEncoding | undefined;
	if (bytes[0] === 0xff && bytes[1] === 0xfe) marked = "utf-16le";
	else if (bytes[0] === 0xfe && bytes[1] === 0xff) marked = "utf-16be";
	else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) marked = "utf-8";

	const encoding = override ?? marked;
	if (encoding !== undefined) {
		// The decoder removes a byte-order mark of its own encoding and of no other: bytes that
		// look like another encoding's mark are text in the one the owner chose.
		return { encoding, text: new TextDecoder(encoding).decode(bytes) };
	}
	try {
		return {
			encoding: "utf-8" as const,
			text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		};
	} catch {
		return { encoding: "big5" as const, text: new TextDecoder("big5").decode(bytes) };
	}
}

export function parseImportFile(
	bytes: Uint8Array,
	options?: { encoding?: ImportEncoding },
): ImportResult {
	const { encoding, text } = decode(bytes, options?.encoding);
	const contacts: ImportedContact[] = [];
	function accept(contact: ImportedContact) {
		const { person, identities, sharedContacts } = contact.draft;
		if (
			isEmptyBilingual(person.name) &&
			!(contact.native && person.nickname.trim()) &&
			!sharedContacts.length &&
			!identities.some((i) => !isEmptyBilingual(i.organization) || i.contacts.length)
		)
			return;
		if (contacts.length >= 20_000)
			throw new AppError("payload_too_large", "A file can contain at most 20,000 contacts.");
		contacts.push(contact);
	}

	const result: ImportResult = { format: "vcard", encoding, contacts, unmappedColumns: [] };
	if (/^\s*BEGIN:VCARD[ \t]*(?:[\r\n]|$)/i.test(text)) readCards(text.trimStart(), accept);
	else if (text.trim()) Object.assign(result, readCsv(text, accept));
	if (!contacts.length) throw new AppError("bad_request", "No contacts found in the file.");
	return result;
}
