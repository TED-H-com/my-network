import { bilingual } from "../../shared/bilingual.ts";
import { CONTACT_KINDS } from "../../shared/vocab.ts";
import { CSV_HEADERS, neutralizeFormulaInjection } from "../export/csv.ts";
import { dateValue, detail, newContact, newRole } from "./draft.ts";
import type { ImportedContact } from "./types.ts";

export function undoPrefix(cell: string) {
	return cell.startsWith("'") && neutralizeFormulaInjection(cell.slice(1)) === cell
		? cell.slice(1)
		: cell;
}

function pairs(local: string, latin: string, delimiter: string) {
	const split = (cell: string) =>
		cell.split(delimiter).map((value) => (value === "—" ? "" : value));
	const left = split(local);
	const right = split(latin);
	return Array.from({ length: Math.max(left.length, right.length) }, (_, i) =>
		bilingual(left[i], right[i]),
	).filter((v) => v.local || v.latin);
}

export function readNetworkRows(
	rows: Iterable<string[]>,
	accept: (value: ImportedContact) => void,
) {
	const people = new Map<string, ImportedContact>();
	let position = 0;
	for (const row of rows) {
		position++;
		const fields = new Map(CSV_HEADERS.map((key, i) => [key, undoPrefix(row[i] ?? "")]));
		const get = (key: string) => fields.get(key) ?? "";
		const key = get("person_id") ? `id:${get("person_id")}` : `row:${position}`;
		let contact = people.get(key);
		if (!contact) {
			contact = newContact(position);
			contact.draft.person = {
				name: bilingual(get("name_local"), get("name_latin")),
				reading: get("reading"),
				nickname: get("nickname"),
			};
			contact.tags = get("tags").split("; ").filter(Boolean);
			contact.lastContactedDate = dateValue(get("last_contacted"));
			contact.nextFollowupDate = dateValue(get("next_followup"));
			contact.nextFollowupNote = get("followup_note");
			contact.note = get("note");
			people.set(key, contact);
		}
		const { identities, sharedContacts } = contact.draft;
		const role = newRole(
			get("is_primary") ? get("is_primary") === "true" : !identities.length,
			get("organization_kind"),
		);
		role.organization = bilingual(get("organization_local"), get("organization_latin"));
		role.department = bilingual(get("department_local"), get("department_latin"));
		role.titles = pairs(get("titles_local"), get("titles_latin"), " / ");
		const past = pairs(get("past_titles_local"), get("past_titles_latin"), " / ");
		// Blank role columns distinguish the personal row even when there are work rows.
		const hasRole =
			get("is_primary") ||
			get("is_current") ||
			role.organization.local ||
			role.organization.latin ||
			role.department.local ||
			role.department.latin ||
			role.titles.length ||
			past.length;
		if (hasRole) {
			identities.push(role);
			contact.roles.push({
				isCurrent: get("is_current") !== "false",
				startDate: dateValue(get("start_date")),
				endDate: dateValue(get("end_date")),
				note: get("role_note"),
				pastTitles: past.map((_, i) => i + role.titles.length),
			});
			role.titles.push(...past);
		}
		const target = hasRole ? role.contacts : sharedContacts;
		for (const [column, kind] of [
			["mobile_phones", "mobile"],
			["office_phones", "phone"],
			["fax", "fax"],
			["emails", "email"],
			["websites", "website"],
		] as const) {
			for (const value of get(column).split("; "))
				if (value.trim()) target.push(detail(kind, value));
		}
		for (const address of pairs(get("address_local"), get("address_latin"), " ::: ")) {
			target.push({
				kind: "address",
				value: address.local,
				valueLatin: address.latin,
				extension: "",
				label: "",
			});
		}
		for (const other of get("other_contacts").split("; ")) {
			const colon = other.indexOf(":");
			const kind = CONTACT_KINDS.find((k) => k === other.slice(0, colon));
			if (other && kind && colon >= 0) target.push(detail(kind, other.slice(colon + 1)));
			else if (other) contact.skipped.push(`Other contact ${other}`);
		}
	}
	for (const contact of people.values()) accept(contact);
}
