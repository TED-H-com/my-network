import { isEmptyBilingual } from "../../shared/bilingual.ts";
import type { ContactKind } from "../../shared/vocab.ts";
import {
	addDetail,
	addressText,
	byScript,
	detail,
	fill,
	fullName,
	newRole,
	splitTitles,
	structuredName,
} from "./draft.ts";
import type { ImportedContact } from "./types.ts";

type Cell = (key: string) => string;

/** Outlook exports a date nobody entered as `0/0/00`. */
function entered(value: string): string {
	return /^0+[/.-]0+[/.-]0+$/.test(value.trim()) ? "" : value;
}

export function addRole(
	contact: ImportedContact,
	company: string,
	department: string,
	title: string,
	ownFile = false,
) {
	const role = newRole(!contact.draft.identities.length);
	role.organization = byScript(company);
	role.department = byScript(department);
	role.titles = splitTitles(title, ownFile);
	if (
		!isEmptyBilingual(role.organization) ||
		!isEmptyBilingual(role.department) ||
		role.titles.length
	)
		contact.draft.identities.push(role);
}

function readNames(contact: ImportedContact, get: Cell, google: boolean) {
	const { person } = contact.draft;
	const name = get("name") || get("full name");
	const first = get("first name") || get("given name");
	const last = get("last name") || get("family name");
	const middle = get("middle name") || get("additional name");
	const prefix = (google ? get("name prefix") : get("title")) || get("prefix");
	const suffix = (google && get("name suffix")) || get("suffix");
	person.name = fullName(name);
	if (first || last || middle)
		fill(person.name, structuredName(contact, last, first, middle, prefix, suffix));
	person.nickname = get("nickname");
	contact.note = get("notes");
	const birthday = entered(get("birthday"));
	if (birthday) contact.extras.push({ label: "Birthday", value: birthday });
	const photo = get("photo");
	if (photo) contact.skipped.push("Photo is a link and was not fetched");
}

function googleDetail(contact: ImportedContact, kind: ContactKind, raw: string, type: string) {
	const label = type.replace(/^\*\s*/, "").trim();
	const standard =
		/^(?:(?:home|work|other) )?(?:home|work|main|other|personal|mobile|cell|fax|pager|business|office|website|homepage|blog)$/i.test(
			label,
		);
	if (kind === "phone") {
		if (/\bfax\b/i.test(label)) kind = "fax";
		else if (/\b(?:mobile|cell)\b/i.test(label)) kind = "mobile";
	}
	addDetail(contact, detail(kind, raw, standard ? "" : label), /^home\b/i.test(label));
}

export function googleRow(
	contact: ImportedContact,
	get: Cell,
	groups: ReadonlySet<string>,
	ownFile: boolean,
) {
	readNames(contact, get, true);
	const { person } = contact.draft;
	const fileAs = get("file as");
	if (isEmptyBilingual(person.name)) person.name = fullName(fileAs);
	else if (fileAs && person.name.local === fileAs.replace(/\s/g, "")) person.name.local = fileAs;
	person.reading =
		get("phonetic name") ||
		[
			get("phonetic last name") || get("family name yomi"),
			get("phonetic first name") || get("given name yomi"),
			get("phonetic middle name") || get("additional name yomi"),
		]
			.filter(Boolean)
			.join(" ");
	contact.tags = [get("labels"), get("group membership")]
		.flatMap((v) => v.split(" ::: "))
		.map((label) => label.trim())
		.filter((label) => label && !label.startsWith("* "));

	addRole(
		contact,
		get("organization name"),
		get("organization department"),
		get("organization title"),
		ownFile,
	);
	for (const group of groups) {
		if (group.startsWith("organization"))
			addRole(contact, get(`${group}name`), get(`${group}department`), get(`${group}title`));
	}
	for (const group of groups) {
		if (group.startsWith("organization")) continue;
		const type = get(`${group}label`) || get(`${group}type`);
		if (/^(event|relation|custom field) /.test(group)) {
			const fallback = group.startsWith("event")
				? "Date"
				: group.startsWith("relation")
					? "Related person"
					: "Custom Field";
			const label = type.replace(/^_\$!<(.+)>!\$_$/, "$1") || fallback;
			for (const value of get(`${group}value`).split(" ::: "))
				if (value) contact.extras.push({ label, value });
		} else if (group.startsWith("address")) {
			const formatted = get(`${group}formatted`);
			const components = {
				street: get(`${group}street`),
				extended: get(`${group}extended address`),
				locality: get(`${group}city`),
				region: get(`${group}region`),
				postalCode: get(`${group}postal code`),
				country: get(`${group}country`),
				poBox: get(`${group}po box`),
			};
			googleDetail(contact, "address", addressText(contact, components, formatted), type);
		} else {
			const kind = group.startsWith("phone")
				? "phone"
				: group.startsWith("website")
					? "website"
					: "email";
			for (const value of get(`${group}value`).split(" ::: "))
				googleDetail(contact, kind, value, type);
		}
	}
}

export function outlookRow(contact: ImportedContact, get: Cell) {
	readNames(contact, get, false);
	addRole(contact, get("company"), get("department"), get("job title"));
	contact.tags = get("categories")
		.split(/[,;、]/)
		.map((t) => t.trim())
		.filter(Boolean);
	for (const label of ["Anniversary", "Spouse", "Children", "Assistant's Name", "Manager's Name"]) {
		const value = entered(get(label.toLowerCase()));
		if (value) contact.extras.push({ label, value });
	}
	for (const [column, kind] of [
		["e-mail address", "email"],
		["e-mail 2 address", "email"],
		["e-mail 3 address", "email"],
		["mobile phone", "mobile"],
		["business phone", "phone"],
		["business phone 2", "phone"],
		["business fax", "fax"],
		["home phone", "phone"],
		["home phone 2", "phone"],
		["home fax", "fax"],
		["other phone", "phone"],
		["other fax", "fax"],
		["company main phone", "phone"],
		["web page", "website"],
	] as const)
		addDetail(contact, detail(kind, get(column)), column.startsWith("home "));
	for (const area of ["business", "home", "other"]) {
		const field = (part: string) => get(`${area} ${part}`);
		const address = addressText(contact, {
			street: field("street"),
			extended: [field("street 2"), field("street 3")].filter(Boolean).join("\n"),
			locality: field("city"),
			region: field("state"),
			postalCode: field("postal code"),
			country: field("country/region") || field("country"),
			poBox: field("po box"),
		});
		addDetail(contact, detail("address", address), area === "home");
	}
}
