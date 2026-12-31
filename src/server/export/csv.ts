import type { Bilingual } from "../../shared/bilingual.ts";
import type { Contact, Identity, PersonDetail } from "../../shared/model.ts";
import { PHONE_KINDS } from "../../shared/vocab.ts";
import { dialString } from "./content-line.ts";
import { type ExportLabels, type ExportLanguage, exportLabels } from "./labels.ts";
import { titleOrder } from "./transfer.ts";
import {
	addressBookName,
	heldTitles,
	needsRolesSummary,
	relationshipFacts,
	rolesSummary,
	sideBySide,
} from "./vcard.ts";

const UTF8_BOM = "\uFEFF";
const CRLF = "\r\n";

export const LEGACY_CSV_HEADERS: readonly string[] = [
	"person_id",
	"name_local",
	"name_latin",
	"reading",
	"nickname",
	"organization_local",
	"organization_latin",
	"organization_kind",
	"department_local",
	"department_latin",
	"titles_local",
	"titles_latin",
	"past_titles_local",
	"past_titles_latin",
	"is_primary",
	"is_current",
	"start_date",
	"end_date",
	"role_note",
	"mobile_phones",
	"office_phones",
	"fax",
	"emails",
	"address_local",
	"address_latin",
	"websites",
	"other_contacts",
	"tags",
	"last_contacted",
	"next_followup",
	"followup_note",
	"note",
];

export const CSV_HEADERS: readonly string[] = [
	...LEGACY_CSV_HEADERS,
	"title_order",
	"contact_metadata",
	"tag_categories",
];

// Column names and order of Google Contacts' own CSV export; labels are joined by " ::: ".
// Numbered columns expand to fit the largest contact. Keep the entire template here.
const GOOGLE_HEADERS = {
	fixed: [
		"First Name",
		"Middle Name",
		"Last Name",
		"Phonetic First Name",
		"Phonetic Middle Name",
		"Phonetic Last Name",
		"Name Prefix",
		"Name Suffix",
		"Nickname",
		"File As",
		"Organization Name",
		"Organization Title",
		"Organization Department",
		"Birthday",
		"Notes",
		"Photo",
		"Labels",
	],
	groups: [
		{ key: "E-mail", fields: ["Label", "Value"] },
		{ key: "Phone", fields: ["Label", "Value"] },
		{
			key: "Address",
			fields: [
				"Label",
				"Formatted",
				"Street",
				"City",
				"PO Box",
				"Region",
				"Postal Code",
				"Country",
				"Extended Address",
			],
		},
		{ key: "Website", fields: ["Label", "Value"] },
	],
} as const;

// Allow formatted international numbers and semicolon-separated lists only if
// every token has 7–15 dial digits and, optionally, a numeric extension.
function plainPhone(token: string) {
	const match = /^(\+?\d[\d ().-]{5,26}\d)(?: x\d{1,10}|,\d{1,10})?$/.exec(token.trim());
	if (!match?.[1] || token.includes("--")) return false;
	const digits = match[1].replace(/\D/g, "").length;
	return digits >= 7 && digits <= 15;
}

export function neutralizeFormulaInjection(value: string): string {
	if (value.startsWith("+") && !/[\r\n\t]/.test(value) && value.split(";").every(plainPhone))
		return value;
	return /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
}

function cell(value: string) {
	const safe = neutralizeFormulaInjection(value);
	return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function encode(headers: readonly string[], rows: string[][]) {
	return UTF8_BOM + [headers, ...rows].map((row) => row.map(cell).join(",")).join(CRLF) + CRLF;
}

function phone(c: Contact) {
	const number = c.normalized.trim() ? c.normalized : c.value;
	return c.extension.trim() ? `${number} x${c.extension.trim()}` : number;
}

// Keep ordinary cells readable. Use a JSON list only if joining would lose a
// boundary, a literal missing-side marker or a leading bracket.
function list(values: string[], separator = "; ", paired = false) {
	if (!values.length) return "";
	const parts = values.map((value) => (paired && !value ? "—" : value));
	const joined = parts.join(separator);
	const split = joined.split(separator);
	const ambiguous = parts.length !== split.length || parts.some((part, i) => part !== split[i]);
	return ambiguous || joined.startsWith("[") || (paired && values.includes("—"))
		? JSON.stringify(values)
		: joined;
}

// Missing sides occupy a slot only when the column also has real values.
function paired(values: readonly Bilingual[], separator: string) {
	return (["local", "latin"] as const).map((side) =>
		values.some((v) => v[side])
			? list(
					values.map((v) => v[side]),
					separator,
					true,
				)
			: "",
	);
}

function buildIdentityRow(person: PersonDetail, id: Identity | null) {
	const all = id?.contacts ?? person.contacts;
	const contacts = all.filter((c) => c.status !== "retired");
	const values = (
		kind: Contact["kind"],
		read: (c: Contact) => string = (c) => c.value || c.normalized,
	) => list(contacts.filter((c) => c.kind === kind).map(read));
	const titles = (current: boolean) =>
		paired(
			(id?.titles ?? []).filter((t) => t.isCurrent === current).map((t) => t.title),
			" / ",
		);
	const addresses = contacts
		.filter((c) => c.kind === "address")
		.map((c) => ({ local: c.value, latin: c.valueLatin }));
	const other = list(
		contacts
			.filter((c) => !["phone", "mobile", "fax", "address", "email", "website"].includes(c.kind))
			.map((c) => `${c.kind}:${c.value || c.normalized}`),
	);
	// Active values stay in their spreadsheet columns. Record their order, labels
	// and any text that differs from the dial string. Retired values stay off
	// the active lists so they cannot be mistaken for current numbers.
	const metadata = all.map((c) => ({
		kind: c.kind,
		label: c.label || undefined,
		extension: c.extension || undefined,
		primary: c.isPrimary || undefined,
		retired: c.status === "retired" || undefined,
		value:
			c.status === "retired" || (PHONE_KINDS.includes(c.kind) && phone(c) !== c.value) || !c.value
				? c.value
				: undefined,
		valueLatin:
			c.kind !== "address" || c.status === "retired" ? c.valueLatin || undefined : undefined,
	}));
	return [
		person.id,
		person.name.local,
		person.name.latin,
		person.reading,
		person.nickname,
		id?.organization?.name.local ?? "",
		id?.organization?.name.latin ?? "",
		id?.organization?.kind ?? "",
		id?.department.local ?? "",
		id?.department.latin ?? "",
		...titles(true),
		...titles(false),
		id ? String(id.isPrimary) : "",
		id ? String(id.isCurrent) : "",
		id?.startDate ?? "",
		id?.endDate ?? "",
		id?.note ?? "",
		values("mobile", phone),
		values("phone", phone),
		values("fax", phone),
		values("email"),
		...paired(addresses, " ::: "),
		values("website"),
		other,
		list(person.tags.map((t) => t.name)),
		person.lastContactedDate ?? "",
		person.nextFollowupDate ?? "",
		person.nextFollowupNote,
		person.note,
		id ? titleOrder(id) : "",
		JSON.stringify(metadata),
		person.tags.map((t) => t.category).join("; "),
	].map((value) => (value.startsWith("'") ? `'${value}` : value));
}

export function toCsv(people: readonly PersonDetail[]): string {
	const rows = people.flatMap((person) => {
		const rows = person.identities.map((id) => buildIdentityRow(person, id));
		if (!rows.length || person.contacts.length) rows.push(buildIdentityRow(person, null));
		return rows;
	});
	return encode(CSV_HEADERS, rows);
}

function googleNotes(person: PersonDetail, labels: ExportLabels) {
	return [
		person.note,
		needsRolesSummary(person.identities) ? rolesSummary(person.identities, labels) : "",
		relationshipFacts(person, labels).join("\n"),
	]
		.filter(Boolean)
		.join("\n\n");
}

type GoogleGroup = (typeof GOOGLE_HEADERS.groups)[number]["key"];
type Entry = { contactId: string; label: string; value: string };

export function googleAccountPrefix({ kind, label }: Pick<Contact, "kind" | "label">) {
	return `${kind}${label ? ` (${label})` : ""}:`;
}

export function googleFields(person: PersonDetail, prefer: keyof Bilingual, labels: ExportLabels) {
	// Google shows one name, one organisation and one title: each holds both scripts side by side.
	const [family, given, middle, prefix, suffix] = addressBookName(person, prefer);
	const primary =
		person.identities.find((id) => id.isPrimary && id.isCurrent) ??
		person.identities.find((id) => id.isCurrent);
	const groups: Record<GoogleGroup, Entry[]> = {
		"E-mail": [],
		Phone: [],
		Address: [],
		Website: [],
	};
	const accounts: string[] = [];
	const identities = primary
		? [primary, ...person.identities.filter((id) => id !== primary)]
		: person.identities;
	const work = identities.filter((id) => id.isCurrent).flatMap((id) => id.contacts);
	for (const c of [...work, ...person.contacts]) {
		if (c.status === "retired") continue;
		const role = c.identityId === null ? "Home" : "Work";
		const label = c.label || role;
		const value = c.value || c.normalized;
		switch (c.kind) {
			case "email":
				groups["E-mail"].push({ contactId: c.id, label, value });
				break;
			case "phone":
			case "mobile":
			case "fax": {
				const fallback = c.kind === "mobile" ? "Mobile" : c.kind === "fax" ? `${role} Fax` : role;
				// The value is dialled as written, so the extension follows a pause.
				groups.Phone.push({
					contactId: c.id,
					label: c.label || fallback,
					value: dialString(c.normalized.trim() ? c.normalized : c.value, c.extension),
				});
				break;
			}
			case "address": {
				const addresses = prefer === "local" ? [c.value, c.valueLatin] : [c.valueLatin, c.value];
				for (const street of addresses)
					if (street) groups.Address.push({ contactId: c.id, label, value: street });
				break;
			}
			case "website":
				groups.Website.push({ contactId: c.id, label, value });
				break;
			default:
				accounts.push(`${googleAccountPrefix(c)} ${value}`);
		}
	}
	const notes = [googleNotes(person, labels), accounts.join("\n")].filter(Boolean).join("\n\n");
	return {
		// A lone first N component is the whole name. Google displays it in First Name.
		given: given || family,
		middle,
		family: given ? family : "",
		reading: person.reading,
		prefix,
		suffix,
		nickname: person.nickname,
		fileAs: sideBySide(person.name, prefer),
		organization: primary?.organization ? sideBySide(primary.organization.name, prefer) : "",
		title: primary ? heldTitles(primary, prefer) : "",
		department: primary ? sideBySide(primary.department, prefer) : "",
		notes,
		accounts,
		tags: person.tags.map((t) => t.name),
		groups,
	};
}

function googleRow(person: PersonDetail, prefer: keyof Bilingual, labels: ExportLabels) {
	const f = googleFields(person, prefer, labels);
	return {
		fixed: [
			f.given,
			f.middle,
			f.family,
			"",
			"",
			f.reading,
			f.prefix,
			f.suffix,
			f.nickname,
			f.fileAs,
			f.organization,
			f.title,
			f.department,
			"",
			f.notes,
			"",
			f.tags.join(" ::: "),
		],
		groups: f.groups,
	};
}

export function toGoogleCsv(
	people: readonly PersonDetail[],
	options: { prefer: "local" | "latin"; language?: ExportLanguage },
): string {
	const labels = exportLabels(options.language);
	const rows = people.map((p) => googleRow(p, options.prefer, labels));
	const headers: string[] = [...GOOGLE_HEADERS.fixed];
	for (const { key, fields } of GOOGLE_HEADERS.groups) {
		const count = rows.reduce((n, row) => Math.max(n, row.groups[key].length), 1);
		for (let i = 0; i < count; i++) {
			for (const field of fields) headers.push(`${key} ${i + 1} - ${field}`);
			for (const row of rows) {
				const entry = row.groups[key][i];
				// Only Formatted and Street contain address data. Never infer components.
				for (const field of fields) {
					if (field === "Label") row.fixed.push(entry?.label ?? "");
					else if (field === "Value" || field === "Formatted" || field === "Street")
						row.fixed.push(entry?.value ?? "");
					else row.fixed.push("");
				}
			}
		}
	}
	return encode(
		headers,
		rows.map((row) => row.fixed),
	);
}
