import { isDeepStrictEqual as equal } from "node:util";
import type { Preferences } from "../../shared/api.ts";
import { isEmptyBilingual } from "../../shared/bilingual.ts";
import type { Contact, Identity, PersonDetail } from "../../shared/model.ts";
import { asArray, asRecord, asString } from "../ai/shape.ts";
import { importNote } from "../domain/import.ts";
import { exportLabels } from "../export/labels.ts";
import { needsRolesSummary, rolesSummary } from "../export/vcard-writer.ts";
import { addRole } from "../import/address-books.ts";
import {
	addressText,
	detail,
	fullName,
	newContact,
	roleHistory,
	structuredName,
} from "../import/draft.ts";
import type { ImportedContact } from "../import/index.ts";
import { type Carried, parts, pool, same } from "./entries.ts";
import { type Fields, fieldNames } from "./fields.ts";
import { contactValue, knownTags } from "./incoming.ts";
import type { ManagedGroups } from "./labels.ts";
import {
	type BaselineChange,
	baseline,
	googlePerson,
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

const contactFields = ["emailAddresses", "phoneNumbers", "addresses", "urls"] as const;
type ContactField = (typeof contactFields)[number];
// work selects the draft list. sharedWork marks a Google work value kept on the person.
type Source = { row: number; work: boolean; index: number; sharedWork?: true };
export type GoogleContact = ImportedContact & {
	sources: Record<ContactField, Source[]>;
	sharedWork?: true;
};

export function googleContact(
	remote: Remote,
	position: number,
	groups: ManagedGroups,
	language: Preferences["language"],
) {
	const contact: GoogleContact = {
		...newContact(position),
		sources: { emailAddresses: [], phoneNumbers: [], addresses: [], urls: [] },
	};
	const { draft } = contact;
	const rows = (key: string) => asArray(remote.fields[key]).map((row) => asRecord(row) ?? {});
	const name = rows("names")[0] ?? {};
	// Other entries come from other sources (a profile, for one). Only the entry that names the
	// contact gives its parts, so the parts always describe the stored name.
	draft.person.name = structuredName(
		contact,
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
	const organizations = rows("organizations");
	for (const org of organizations) {
		addRole(contact, value(org, "name"), value(org, "department"), value(org, "title"));
	}
	contact.roles = draft.identities.map(() => roleHistory());
	for (const key of contactFields) {
		for (const [index, row] of rows(key).entries()) {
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
			const sharedWork = work && organizations.length > 1;
			const role = work && !sharedWork && draft.identities[0];
			const list = role ? role.contacts : draft.sharedContacts;
			const source: Source = { row: index, work: !!role, index: list.length };
			if (sharedWork) {
				// A custom work type may have a Google-localized display label.
				// Preserve the supplied type when we have no translation of our own.
				point.label ||= value(row, "type");
				source.sharedWork = true;
				contact.sharedWork = true;
			}
			contact.sources[key].push(source);
			list.push(point);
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

function importedRole(
	role: Identity | undefined,
	source: GoogleContact["draft"]["identities"][number] | undefined,
) {
	if (!role || !source) return !role && !source;
	return (
		equal(role.organization?.name ?? { local: "", latin: "" }, source.organization) &&
		equal(role.department, source.department) &&
		equal(
			role.titles.filter((t) => t.isCurrent).map((t) => t.title),
			source.titles,
		)
	);
}

// The file importer can regroup work details, normalize phones and collapse
// duplicates. Pair the saved details with the original rows via the preview's
// converted points, before comparing anything in Google's representation.
function contactAgreement(
	key: ContactField,
	contact: GoogleContact,
	mine: Fields[],
	current: Fields[],
	ids: string[],
	details: Map<string, Contact>,
	region: Preferences["defaultRegion"],
): BaselineChange {
	const { draft } = contact;
	const remote = pool(key, current, region);
	// Reserve converted points before looking for normalized matches. A
	// retained local number can share a value with an imported work number.
	const sharedWorkIds: string[] = [];
	const paired = mine.map((row, i) => {
		const saved = details.get(ids[i] ?? "");
		if (!saved) return undefined;
		for (const { row: index, work, index: position, sharedWork } of contact.sources[key]) {
			const original = current[index];
			if (!original || !remote.available.has(original) || work !== !!saved.identityId) continue;
			const point = (work ? draft.identities[0]?.contacts : draft.sharedContacts)?.[position];
			if (
				!point ||
				point.kind !== saved.kind ||
				(point.label && point.label.trim() !== saved.label)
			)
				continue;
			const text = key === "addresses" ? row.formattedValue : saved.value;
			if (
				(point.value.trim() || point.valueLatin.trim()) !== text ||
				(point.extension && point.extension !== saved.extension)
			)
				continue;
			if (sharedWork) sharedWorkIds.push(saved.id);
			remote.available.delete(original);
			return original;
		}
		return undefined;
	});
	const carried: Carried = {};
	const agreed: Fields[] = [];
	for (const [i, row] of mine.entries()) {
		const found = paired[i] ?? remote.take(row);
		if (!found) continue;
		carried[i] = parts(key, found);
		agreed.push(paired[i] || same(key, found, row) ? row : carried[i]);
	}
	const change: BaselineChange = { key, carried };
	if (sharedWorkIds.length) change.sharedWorkIds = sharedWorkIds;
	if (!equal(agreed, mine)) change.resend = agreed;
	return change;
}

export function importBaseline(
	person: PersonDetail,
	contact: GoogleContact,
	remote: Remote,
	groups: ManagedGroups,
	{ language, defaultRegion }: Preferences,
) {
	const mapped = knownTags(googlePerson(person, language), groups);
	const mine = projection(mapped, groups);
	const { draft } = contact;
	const primary =
		person.identities.find((r) => r.isPrimary && r.isCurrent) ??
		person.identities.find((r) => r.isCurrent);
	const roles = person.identities;
	const importedRoles =
		roles.length === draft.identities.length &&
		roles.every(
			(r, i) =>
				importedRole(r, draft.identities[i]) &&
				r.isCurrent &&
				!r.note &&
				!r.startDate &&
				!r.endDate &&
				r.titles.every((t) => t.isCurrent),
		);
	const notes = [
		importNote(contact, language).trim(),
		importedRoles && needsRolesSummary(roles) ? rolesSummary(roles, exportLabels(language)) : "",
	]
		.filter(Boolean)
		.join("\n\n");
	const converted = {
		names: equal(person.name, draft.person.name) && person.reading === draft.person.reading.trim(),
		nicknames: person.nickname === draft.person.nickname.trim(),
		organizations: importedRole(primary, draft.identities[0]),
		biographies: (mine.biographies[0]?.value ?? "") === notes,
	};
	const details = new Map(
		[...person.contacts, ...roles.flatMap((r) => r.contacts)].map((c) => [c.id, c]),
	);
	const changes: BaselineChange[] = fieldNames.map((key) => {
		const current = snapshot(remote, key, groups);
		if (key === "memberships") {
			const ids = new Set(current.map(resource));
			return groups.resources(mapped.tagIds).every((id) => ids.has(id))
				? { key }
				: { key, resend: current };
		}
		if (
			key === "organizations" ||
			key === "nicknames" ||
			key === "names" ||
			key === "biographies"
		) {
			const before = current.slice(0, 1).map((row) => parts(key, row));
			if (!converted[key]) return { key, resend: before };
			if ((key === "organizations" || key === "nicknames") && before[0])
				return { key, carried: { 0: before[0] } };
			return { key };
		}
		return contactAgreement(
			key,
			contact,
			mine[key],
			current,
			mapped.contactIds[key] ?? [],
			details,
			defaultRegion,
		);
	});
	return baseline(mapped, remote, groups, undefined, changes);
}
