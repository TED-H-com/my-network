import type { Bilingual } from "../../shared/bilingual.ts";
import type { ContactEdit } from "../../shared/edit.ts";
import type { CardDraft, ExtractedContact } from "../../shared/extraction.ts";

export const IMPORT_FORMATS = [
	"vcard",
	"google-csv",
	"outlook-csv",
	"my-network-csv",
	"generic-csv",
] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

export const IMPORT_ENCODINGS = [
	"utf-8",
	"big5",
	"gb18030",
	"shift_jis",
	"euc-kr",
	"utf-16le",
	"utf-16be",
] as const;
export type ImportEncoding = (typeof IMPORT_ENCODINGS)[number];

export const IMPORT_EXTRA_LABELS = [
	"Birthday",
	"Anniversary",
	"Date",
	"Related person",
	"Gender",
	"Language",
	"Time zone",
	"Location",
	"Role",
	"PO box",
	"Maiden name",
] as const;

export interface ImportedRole {
	isCurrent: boolean;
	/** YYYY-MM-DD or null. */
	startDate: string | null;
	endDate: string | null;
	note: string;
	/** Indexes into the corresponding draft role's titles. */
	pastTitles: number[];
}

export interface ImportedContact {
	familyName: Bilingual;
	givenName: Bilingual;
	/** Present only on complete My Network transfers. The scan draft has no contact history. */
	native?: Map<ExtractedContact, Pick<ContactEdit, "isPrimary" | "status">>;
	/** Position in the file, counted from 1, for messages to the owner. */
	position: number;
	/** Names, roles (organisation + department + titles + their contact details) and personal contact details. */
	draft: CardDraft;
	/** Free text the file carried for this contact, verbatim. Empty when none. */
	note: string;
	/** Group / label / category names from the file, without the address book's own system groups. */
	tags: string[];
	/** An embedded portrait. Null when there is none, when it is only a link, or when it is not an image. */
	photo: { bytes: Uint8Array; mime: string } | null;
	/** `YYYY-MM-DD`, only from files this product wrote. */
	lastContactedDate: string | null;
	nextFollowupDate: string | null;
	/** Follow-up remark from this product's exports. */
	nextFollowupNote: string;
	/** One entry per draft identity in the same order. */
	roles: ImportedRole[];
	/** Facts for the caller to preserve as text, with a standard label or the file's own label. */
	extras: { label: string; value: string }[];
	/** What was omitted entirely, in plain English. */
	skipped: string[];
}

export interface ImportResult {
	format: ImportFormat;
	/** The text encoding the file was read with, e.g. "utf-8", "utf-16le", "big5". */
	encoding: ImportEncoding;
	contacts: ImportedContact[];
	/** CSV only: column names nothing was read from. Empty for vCard. */
	unmappedColumns: string[];
}
