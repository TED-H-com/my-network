import type { Preferences } from "../../shared/api.ts";
import { isEmptyBilingual } from "../../shared/bilingual.ts";
import { asArray, asRecord, asString } from "../ai/shape.ts";
import { addRole } from "../import/address-books.ts";
import {
	addressText,
	detail,
	fullName,
	newContact,
	roleHistory,
	structuredName,
} from "../import/draft.ts";
import { parts, pool, same } from "./entries.ts";
import { type Fields, fieldNames } from "./fields.ts";
import { contactValue, knownTags } from "./incoming.ts";
import type { ManagedGroups } from "./labels.ts";
import {
	type BaselineChange,
	baseline,
	type Mapped,
	projection,
	resource,
	snapshot,
} from "./mapping.ts";
import type { Remote } from "./people.ts";

function value(row: Fields, key: string) {
	return asString(row[key]) ?? "";
}

function birthday(row: Fields) {
	const date = asRecord(row.date);
	if (!date) return value(row, "text");
	const part = (v: unknown, size = 2) =>
		typeof v === "number" && v > 0 ? String(v).padStart(size, "0") : "";
	const year = part(date.year, 4);
	const month = part(date.month);
	const day = part(date.day);
	if (!month) return value(row, "text") || year;
	return [year || "-", month, day].filter(Boolean).join("-");
}

export function googleContact(
	remote: Remote,
	position: number,
	groups: ManagedGroups,
	language: Preferences["language"],
) {
	const contact = newContact(position);
	const { draft } = contact;
	const rows = (key: string) => asArray(remote.fields[key]).map((row) => asRecord(row) ?? {});
	const name = rows("names")[0] ?? {};
	draft.person.name = structuredName(
		value(name, "familyName"),
		value(name, "givenName"),
		value(name, "middleName"),
		value(name, "honorificPrefix"),
		value(name, "honorificSuffix"),
	);
	if (isEmptyBilingual(draft.person.name))
		draft.person.name = fullName(value(name, "unstructuredName") || value(name, "displayName"));
	draft.person.reading = value(name, "phoneticFamilyName");
	draft.person.nickname = value(rows("nicknames")[0] ?? {}, "value");
	for (const org of rows("organizations")) {
		addRole(contact, value(org, "name"), value(org, "department"), value(org, "title"));
	}
	contact.roles = draft.identities.map(() => roleHistory());
	for (const key of ["emailAddresses", "phoneNumbers", "addresses", "urls"] as const) {
		for (const row of rows(key)) {
			const { work, detail: item } = contactValue(key, row, language);
			const point =
				key === "addresses"
					? detail(
							"address",
							addressText(
								contact,
								{
									street: value(row, "streetAddress"),
									extended: value(row, "extendedAddress"),
									locality: value(row, "city"),
									region: value(row, "region"),
									postalCode: value(row, "postalCode"),
									country: value(row, "country"),
									poBox: value(row, "poBox"),
								},
								value(row, "formattedValue"),
							),
							item.label,
						)
					: detail(item.kind, item.value, item.label, item.extension);
			if (!point.value.trim() && !point.valueLatin.trim()) continue;
			const role = work && draft.identities[0];
			(role ? role.contacts : draft.sharedContacts).push(point);
		}
	}
	contact.note = rows("biographies")
		.map((row) => value(row, "value"))
		.filter(Boolean)
		.join("\n");
	for (const row of rows("birthdays")) {
		const text = birthday(row);
		if (text) contact.extras.push({ label: "Birthday", value: text });
	}
	const memberships = new Set(rows("memberships").map(resource));
	for (const tag of groups.tags) {
		const group = groups.byTag.get(tag.id);
		if (group && memberships.has(group)) {
			draft.tags.push({ name: tag.name, category: tag.category });
			contact.tags.push(tag.name);
		}
	}
	return contact;
}

// Receive starts from the exact Google snapshot. For fields that still need a
// send, use the same resend mechanism as a manual edit accepted in Review.
// Only claim the primary role/nickname and matching contact values.
export function importBaseline(
	person: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	region: Preferences["defaultRegion"],
) {
	const mapped = knownTags(person, groups);
	const mine = projection(mapped, groups);
	const changes: BaselineChange[] = fieldNames.map((key) => {
		const current = snapshot(remote, key, groups);
		if (key === "memberships") {
			const ids = new Set(current.map(resource));
			return mine[key].length === current.length && mine[key].every((row) => ids.has(resource(row)))
				? { key }
				: { key, resend: current };
		}
		let before: Fields[];
		if (
			key === "organizations" ||
			key === "nicknames" ||
			key === "names" ||
			key === "biographies"
		) {
			before = current.slice(0, 1);
		} else {
			const available = pool(key, current, region);
			before = mine[key].map((row) => available.take(row)).filter((row) => row !== undefined);
		}
		if (
			before.length === mine[key].length &&
			before.every((row, i) => same(key, row, mine[key][i] ?? {}))
		)
			return { key };
		return { key, resend: before.map((row) => parts(key, row)) };
	});
	return baseline(mapped, remote, groups, undefined, changes);
}
