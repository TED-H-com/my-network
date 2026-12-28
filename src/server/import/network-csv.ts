import { z } from "zod";
import { bilingual } from "../../shared/bilingual.ts";
import type { ExtractedContact } from "../../shared/extraction.ts";
import { CONTACT_KINDS } from "../../shared/vocab.ts";
import { groupBy } from "../db/util.ts";
import { CSV_HEADERS, neutralizeFormulaInjection } from "../export/csv.ts";
import { dateValue, detail, newContact, newRole } from "./draft.ts";
import { categories, nativeTags, pointState, readJson, restoreTitles } from "./transfer.ts";
import type { ImportedContact } from "./types.ts";

export function undoPrefix(cell: string) {
	return cell.startsWith("'") && neutralizeFormulaInjection(cell.slice(1)) === cell
		? cell.slice(1)
		: cell;
}

const metadata = z
	.array(
		z.object({
			kind: z.enum(CONTACT_KINDS),
			primary: z.boolean().optional(),
			retired: z.boolean().optional(),
			value: z.string().optional(),
			valueLatin: z.string().optional(),
			extension: z.string().optional(),
			label: z.string().optional(),
		}),
	)
	.max(100);

function restoreContacts(contact: ImportedContact, entries: ExtractedContact[], text: string) {
	const order = readJson(text, metadata);
	if (!order) return entries;
	const groups = groupBy(entries, (entry) => entry.kind);
	const result: ExtractedContact[] = [];
	for (const info of order) {
		const entry = info.retired ? undefined : groups.get(info.kind)?.shift();
		if (!entry && info.value === undefined) continue;
		const point = {
			kind: info.kind,
			value: info.value ?? entry?.value ?? "",
			valueLatin: info.valueLatin ?? entry?.valueLatin ?? "",
			label: info.label ?? "",
			extension: info.extension ?? "",
		};
		pointState(contact, point, !!info.primary, !!info.retired);
		result.push(point);
	}
	for (const other of groups.values()) for (const entry of other) result.push(entry);
	return result;
}

function split(cell: string, native: boolean, delimiter = "; ", paired = false) {
	if (native && cell.startsWith("[")) {
		const values = readJson(cell, z.array(z.string()));
		if (values) return values;
	}
	return cell.split(delimiter).map((value) => (paired && value === "—" ? "" : value));
}

function pairs(local: string, latin: string, delimiter: string, native: boolean) {
	const left = split(local, native, delimiter, true);
	const right = split(latin, native, delimiter, true);
	return Array.from({ length: Math.max(left.length, right.length) }, (_, i) =>
		bilingual(left[i], right[i]),
	).filter((v) => v.local || v.latin);
}

export function readNetworkRows(
	rows: Iterable<string[]>,
	native: boolean,
	accept: (value: ImportedContact) => void,
) {
	const people = new Map<string, ImportedContact>();
	let position = 0;
	for (const row of rows) {
		position++;
		const fields = new Map(
			CSV_HEADERS.map((key, i) => {
				const value = row[i] ?? "";
				return [key, native && value.startsWith("''") ? value.slice(1) : undoPrefix(value)];
			}),
		);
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
			contact.tags = split(get("tags"), native).filter(Boolean);
			if (native)
				nativeTags(
					contact,
					categories.safeParse(get("tag_categories").split("; ").filter(Boolean)).data ?? [],
				);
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
		role.titles = pairs(get("titles_local"), get("titles_latin"), " / ", native);
		const past = pairs(get("past_titles_local"), get("past_titles_latin"), " / ", native);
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
			for (const title of past) role.titles.push(title);
			const history = contact.roles.at(-1);
			if (native && history) restoreTitles(role, history, get("title_order"));
		}
		const target: ExtractedContact[] = [];
		for (const [column, kind] of [
			["mobile_phones", "mobile"],
			["office_phones", "phone"],
			["fax", "fax"],
			["emails", "email"],
			["websites", "website"],
		] as const) {
			for (const value of split(get(column), native))
				if (native && (value || get(column)))
					target.push({ kind, value, label: "", extension: "", valueLatin: "" });
				else if (value.trim()) target.push(detail(kind, value));
		}
		for (const address of pairs(get("address_local"), get("address_latin"), " ::: ", native)) {
			target.push({
				kind: "address",
				value: address.local,
				valueLatin: address.latin,
				extension: "",
				label: "",
			});
		}
		for (const other of split(get("other_contacts"), native)) {
			const colon = other.indexOf(":");
			const kind = CONTACT_KINDS.find((k) => k === other.slice(0, colon));
			if (other && kind && colon >= 0)
				target.push(
					native
						? { kind, value: other.slice(colon + 1), label: "", extension: "", valueLatin: "" }
						: detail(kind, other.slice(colon + 1)),
				);
			else if (other) contact.skipped.push(`Other contact ${other}`);
		}
		const points = native ? restoreContacts(contact, target, get("contact_metadata")) : target;
		const destination = hasRole ? role.contacts : sharedContacts;
		for (const point of points) destination.push(point);
	}
	for (const contact of people.values()) accept(contact);
}
