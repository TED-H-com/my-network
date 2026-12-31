import { bilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import type { ContactKind } from "../../shared/vocab.ts";
import { CSV_HEADERS, LEGACY_CSV_HEADERS } from "../export/csv.ts";
import { googleRow, outlookRow } from "./address-books.ts";
import {
	addDetail,
	byScript,
	detail,
	fill,
	fullName,
	newContact,
	newRole,
	roleHistory,
	splitTitles,
	structuredName,
} from "./draft.ts";
import { readNetworkRows, undoPrefix } from "./network-csv.ts";
import type { ImportedContact, ImportFormat } from "./types.ts";

export const GENERIC_CSV_ALIASES = {
	name: ["姓名", "名字", "name", "full name", "聯絡人", "联系人"],
	givenName: ["名", "first name", "firstname", "first"],
	familyName: ["姓", "姓氏", "last name", "lastname", "surname", "last"],
	middle: ["middle name", "additional name"],
	prefix: ["name prefix", "prefix"],
	suffix: ["name suffix", "suffix"],
	company: [
		"公司",
		"公司名稱",
		"單位",
		"組織",
		"company",
		"organization",
		"organisation",
		"公司名称",
		"单位",
		"组织",
		"company name",
	],
	department: ["部門", "department", "部门", "dept"],
	title: ["職稱", "職位", "抬頭", "title", "job title", "position", "职称", "职位"],
	mobile: ["手機", "行動電話", "mobile", "cell", "手机", "手機號碼", "cell phone", "mobile phone"],
	phone: ["電話", "公司電話", "tel", "phone", "电话", "telephone", "office phone"],
	fax: ["傳真", "fax", "传真"],
	email: [
		"電子郵件",
		"信箱",
		"email",
		"e-mail",
		"電子信箱",
		"電郵",
		"邮箱",
		"电子邮件",
		"email address",
	],
	address: ["地址", "公司地址", "address", "street address"],
	website: ["網址", "網站", "website", "url", "网址", "网站"],
	note: ["備註", "附註", "note", "notes", "备注"],
	tags: ["標籤", "分類", "群組", "tags", "labels", "categories", "标签", "分类", "群组"],
} as const;

type Field = keyof typeof GENERIC_CSV_ALIASES;
const aliases = new Map<string, Field>();
for (const key of Object.keys(GENERIC_CSV_ALIASES) as Field[]) {
	for (const alias of GENERIC_CSV_ALIASES[key]) aliases.set(alias, key);
}

function delimiter(text: string) {
	const counts = new Map([
		[",", 0],
		[";", 0],
		["\t", 0],
	]);
	let quoted = false;
	for (const ch of text) {
		if (ch === '"') quoted = !quoted;
		if (quoted) continue;
		if (ch === "\r" || ch === "\n") break;
		if (counts.has(ch)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
	}
	return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ",";
}

function* records(text: string): Generator<string[]> {
	const sep = delimiter(text);
	let row: string[] = [];
	let headings = "";
	function malformed(reason: string) {
		return new AppError(
			"unsupported_media",
			`Expected a vCard or a valid CSV. ${reason} Columns found ${headings || row.slice(0, 5).join(", ").slice(0, 400)}`,
		);
	}
	let start = 0;
	let quoted = false;
	let closed = false;
	let field = "";
	for (let i = 0; i <= text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === undefined) throw malformed("Missing closing quote.");
			if (ch !== '"') continue;
			field += text.slice(start, i);
			if (text[i + 1] === '"') {
				field += '"';
				i++;
			} else {
				quoted = false;
				closed = true;
			}
			start = i + 1;
		} else if (ch === '"' && i === start && !closed) {
			quoted = true;
			start = i + 1;
		} else if (ch === sep || ch === "\r" || ch === "\n" || ch === undefined) {
			row.push(closed ? field : text.slice(start, i));
			field = "";
			closed = false;
			if (ch !== sep) {
				if (row.length > 1 || row[0] || ch !== undefined) {
					headings ||= row
						.slice(0, 5)
						.map((h) => h.slice(0, 80))
						.join(", ");
					yield row;
				}
				row = [];
				if (ch === "\r" && text[i + 1] === "\n") i++;
			}
			start = i + 1;
		} else if (closed && ch !== " " && ch !== "\t") {
			throw malformed("Expected a separator after the closing quote.");
		}
	}
}

const googleGroup =
	/^(?:e-?mail|phone|address|website|organization|event|relation|custom field) \d+ - /;

function identify(keys: string[], headers: string[]): ImportFormat {
	if (
		[CSV_HEADERS, LEGACY_CSV_HEADERS].some(
			(columns) => keys.length === columns.length && columns.every((k, i) => k === keys[i]),
		)
	)
		return "my-network-csv";
	if (
		keys.some(
			(k) =>
				googleGroup.test(k) ||
				/^(?:organization (?:name|department|title)|given name|family name|group membership|phonetic (?:first|last) name)$/.test(
					k,
				),
		)
	)
		return "google-csv";
	if (
		keys.some((k) =>
			/^(?:business (?:phone|street|fax)|home (?:phone|street)|e-mail(?: \d+)? address|web page)$/.test(
				k,
			),
		)
	)
		return "outlook-csv";
	if (
		keys.some((k) => ["name", "givenName", "familyName", "company"].includes(aliases.get(k) ?? ""))
	)
		return "generic-csv";
	throw new AppError(
		"unsupported_media",
		"Expected a vCard or contact CSV with a name or company column. Found " +
			headers
				.slice(0, 5)
				.map((h) => h.slice(0, 80))
				.join(", "),
	);
}

/**
 * What one cell of a hand-kept spreadsheet holds: often two numbers or two e-mail addresses. A
 * cell is taken apart only when every part is plainly a value of its kind, so "0223456789;123"
 * (a number and what to dial after it) and "David <d@example.com>" stay whole.
 */
function listed(kind: ContactKind, cell: string): string[] {
	if (kind === "address") return [cell];
	const parts = cell
		// Inside a number a comma is a pause and a space is only spacing. A comma with a space
		// after it, or a stroke, stands between two numbers.
		.split(
			kind === "email" || kind === "website" ? /[\s;,、，；]+/ : /[\r\n;、；，]+|\s*\/\s*|,\s+/,
		)
		.map((part) => part.trim())
		.filter(Boolean);
	const plain =
		kind === "email"
			? (part: string) => /^[^@\s<>]+@[^@\s<>]+$/.test(part)
			: kind === "website"
				? (part: string) => /^[^\s.]+(\.[^\s.]+)+$/.test(part)
				: (part: string) => part.replace(/\D/g, "").length >= 6;
	return parts.length > 1 && parts.every(plain) ? parts : [cell];
}

function genericFields(keys: string[]) {
	const family = keys.some((key) => aliases.get(key) === "familyName");
	const job = keys.some((key) => key !== "title" && aliases.get(key) === "title");
	return keys.map((key) => {
		if (family && key === "名字") return "givenName";
		if (job && key === "title") return "prefix";
		return aliases.get(key);
	});
}

function genericRow(
	contact: ImportedContact,
	fields: ReturnType<typeof genericFields>,
	row: string[],
) {
	const parts = { givenName: bilingual(), familyName: bilingual() };
	let prefix = "";
	let middle = "";
	let suffix = "";
	const role = newRole(true);
	const notes: string[] = [];
	const entries = [];
	for (const [i, key] of fields.entries()) {
		const value = row[i] ?? "";
		if (!value.trim() || !key) continue;
		switch (key) {
			case "name":
				fill(contact.draft.person.name, fullName(value));
				break;
			case "givenName":
			case "familyName":
				fill(parts[key], fullName(value));
				break;
			case "middle":
				middle = value;
				break;
			case "suffix":
				suffix = value;
				break;
			case "prefix":
				prefix = value;
				break;
			case "company":
				fill(role.organization, byScript(value));
				break;
			case "department":
				fill(role.department, byScript(value));
				break;
			case "title":
				for (const title of splitTitles(value)) role.titles.push(title);
				break;
			case "note":
				notes.push(value);
				break;
			case "tags":
				// One cell can hold more names than a call accepts as arguments.
				for (const name of value.split(/[,;、]/)) if (name.trim()) contact.tags.push(name.trim());
				break;
			default:
				for (const part of listed(key, value)) entries.push(detail(key, part));
		}
	}
	contact.draft.person.name = structuredName(
		contact,
		parts.familyName,
		parts.givenName,
		middle,
		prefix,
		suffix,
		contact.draft.person.name,
	);
	if (
		role.organization.local ||
		role.organization.latin ||
		role.department.local ||
		role.department.latin ||
		role.titles.length
	)
		contact.draft.identities.push(role);
	for (const entry of entries) addDetail(contact, entry);
	contact.note = notes.join("\n\n");
}

export function readCsv(text: string, accept: (contact: ImportedContact) => void) {
	const rows = records(text.replace(/^(?:[ ]*[\r\n])+/, ""));
	const first = rows.next();
	const headers = first.done ? [] : first.value;
	const keys = headers.map((h) => h.trim().toLowerCase());
	const format = identify(keys, headers);
	if (format === "my-network-csv") {
		readNetworkRows(rows, keys.length === CSV_HEADERS.length, accept);
		return { format, unmappedColumns: [] };
	}
	const fields = genericFields(keys);
	const columns = new Map(keys.map((key, i) => [key, i]));
	const groups = new Set<string>();
	if (format === "google-csv") {
		for (const key of keys) {
			const group = googleGroup.exec(key)?.[0];
			if (group) groups.add(group);
		}
	}
	// A plain Google export can legitimately contain an initial apostrophe.
	// Only reverse spreadsheet protection on the template our writer uses.
	const googleTemplate =
		format === "google-csv" &&
		keys.slice(0, 4).join(",") === "first name,middle name,last name,phonetic first name" &&
		keys[16] === "labels" &&
		keys[17] === "e-mail 1 - label";
	const mapped = new Set<number>();
	let position = 0;
	for (const row of rows) {
		const contact = newContact(++position);
		if (format === "generic-csv") genericRow(contact, fields, row);
		else {
			const get = (key: string) => {
				const index = columns.get(key);
				if (index === undefined) return "";
				mapped.add(index);
				const value = row[index] ?? "";
				return googleTemplate ? undoPrefix(value) : value;
			};
			if (format === "google-csv") googleRow(contact, get, groups, googleTemplate);
			else outlookRow(contact, get);
		}
		contact.roles = contact.draft.identities.map(roleHistory);
		accept(contact);
	}
	const unused = headers.filter((_, i) => (format === "generic-csv" ? !fields[i] : !mapped.has(i)));
	return { format, unmappedColumns: [...new Set(unused)] };
}
