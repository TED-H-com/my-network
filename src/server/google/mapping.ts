import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { CountryCode } from "libphonenumber-js/max";
import type { GoogleValues } from "../../shared/google.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { asArray, asRecord } from "../ai/shape.ts";
import { groupBy } from "../db/util.ts";
import { normalizeContact } from "../domain/normalize.ts";
import { googleFields } from "../export/csv.ts";
import { type ExportLanguage, exportLabels } from "../export/labels.ts";
import type { ManagedGroups } from "./labels.ts";
import type { Remote } from "./people.ts";

export type Fields = Record<string, unknown>;
const reviewKeys = {
	names: "name",
	nicknames: "nickname",
	organizations: "organization",
	emailAddresses: "emails",
	phoneNumbers: "phones",
	addresses: "addresses",
	urls: "websites",
	biographies: "notes",
	memberships: "labels",
} as const;
export type Field = keyof typeof reviewKeys;
const fieldNames = Object.keys(reviewKeys) as Field[];
export const mask = fieldNames.join(",");
export const myContacts = "contactGroups/myContacts";

export function googlePerson(person: PersonDetail, language: ExportLanguage) {
	const f = googleFields(person, language === "en" ? "latin" : "local", exportLabels(language));
	const entry = ({ label, value }: { label: string; value: string }) => ({ type: label, value });
	const fields = {
		names: [
			{
				givenName: f.given,
				middleName: f.middle,
				familyName: f.family,
				phoneticFamilyName: f.reading,
				honorificPrefix: f.prefix,
				honorificSuffix: f.suffix,
			},
		],
		nicknames: f.nickname ? [{ value: f.nickname }] : [],
		organizations:
			f.organization || f.title || f.department
				? [{ name: f.organization, title: f.title, department: f.department }]
				: [],
		emailAddresses: f.groups["E-mail"].map(entry),
		phoneNumbers: f.groups.Phone.map(entry),
		urls: f.groups.Website.map(entry),
		addresses: f.groups.Address.map(({ label, value }) => ({
			type: label,
			formattedValue: value,
			streetAddress: value,
		})),
		biographies: f.notes ? [{ value: f.notes, contentType: "TEXT_PLAIN" }] : [],
	};
	const labels = [...new Set(f.tags)].sort();
	const tagIds = person.tags.map((tag) => tag.id).sort();
	return { id: person.id, updatedAt: person.updatedAt, fields, labels, tagIds };
}
export type Mapped = ReturnType<typeof googlePerson>;

type Rows = Fields[];
type Projection = Mapped["fields"] & { memberships: Rows };
type Agreement = { mine: Rows; google: Rows; updateTime: string | null; tagIds?: string[] };
type Baseline = Record<Field, Agreement>;

function resource(row: Fields) {
	return asRecord(row.contactGroupMembership)?.contactGroupResourceName;
}
function managed(row: Fields, groups: ManagedGroups) {
	const id = resource(row);
	return id === myContacts || (typeof id === "string" && groups.byResource.has(id));
}
function rows(remote: Remote, key: Field) {
	return asArray(remote.fields[key]).map((row) => asRecord(row) ?? {});
}
function snapshot(remote: Remote, key: Field, groups: ManagedGroups) {
	const current = rows(remote, key);
	return key === "memberships" ? current.filter((row) => managed(row, groups)) : current;
}
export function projection(mapped: Mapped, groups: ManagedGroups): Projection {
	const memberships = [myContacts, ...groups.resources(mapped.tagIds)].map(
		(contactGroupResourceName) => ({ contactGroupMembership: { contactGroupResourceName } }),
	);
	return { ...mapped.fields, memberships };
}

// A field's timestamp belongs to the copy the owner agreed to. An unrelated write
// must not move the receive baseline, even if Google returns the entire contact.
export function baseline(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous?: string,
	keys = fieldNames,
) {
	const saved: Partial<Baseline> = previous ? JSON.parse(previous) : {};
	const mine = projection(mapped, groups);
	for (const key of keys) {
		saved[key] = {
			mine: mine[key],
			google: snapshot(remote, key, groups),
			updateTime: remote.updateTime,
			...(key === "memberships" ? { tagIds: mapped.tagIds } : {}),
		};
	}
	return JSON.stringify(saved);
}

const contactKinds = {
	emailAddresses: "email",
	phoneNumbers: "phone",
	urls: "website",
	addresses: "address",
} as const;
function contactKey(key: keyof typeof contactKinds, row: Fields, region: CountryCode) {
	const value = String(
		key === "addresses" ? row.formattedValue || row.streetAddress || "" : (row.value ?? ""),
	);
	const { normalized, extension } = normalizeContact(
		contactKinds[key],
		key === "phoneNumbers" ? value.replace(/,(\d+)$/, " x$1") : value,
		region,
	);
	return normalized ? JSON.stringify([normalized, extension]) : value;
}

// Replace only owned properties. Pair repeated contact values once each, never by position.
function merge(
	key: Field,
	mine: Rows,
	current: Rows,
	groups: ManagedGroups,
	region: CountryCode,
): Rows {
	switch (key) {
		case "memberships":
			return [
				...mine.map((row) => current.find((other) => resource(other) === resource(row)) ?? row),
				...current.filter((row) => !managed(row, groups)),
			];
		case "phoneNumbers":
		case "emailAddresses":
		case "addresses":
		case "urls": {
			const available = groupBy(current, (row) => contactKey(key, row, region));
			return mine.map((row) => {
				const id = contactKey(key, row, region);
				return { ...available.get(id)?.shift(), ...row };
			});
		}
		default: {
			const first = mine[0];
			if (first) return [{ ...current[0], ...first }, ...current.slice(1)];
			// Keep a Google-only job description or location even if our role was cleared.
			if (key === "organizations" && current[0]) {
				const { name, title, department, ...rest } = current[0];
				if (Object.keys(rest).some((k) => k !== "metadata" && k !== "formattedType"))
					return [rest, ...current.slice(1)];
			}
			return current.slice(1);
		}
	}
}

// The batch shares one mask. Echo the Google copy for every untouched field.
export function updateFields(
	remote: Remote,
	updates: Map<Field, Rows>,
	keys: Field[] = [...updates.keys()],
) {
	return Object.fromEntries(
		fieldNames.map((key) => [
			key,
			(keys.includes(key) ? updates.get(key) : undefined) ?? rows(remote, key),
		]),
	);
}

const owned = {
	names: [
		"givenName",
		"middleName",
		"familyName",
		"phoneticFamilyName",
		"honorificPrefix",
		"honorificSuffix",
	],
	organizations: ["name", "title", "department"],
	nicknames: ["value"],
	biographies: ["value", "contentType"],
	emailAddresses: ["type", "value"],
	phoneNumbers: ["type", "value"],
	urls: ["type", "value"],
	addresses: ["type", "formattedValue", "streetAddress"],
};

// Additions carried through unchanged cannot conflict. For entries we would
// remove, compare all details, including ones outside the projection.
function atRisk(key: Field, copy: Rows, outgoing: Rows, region: CountryCode) {
	if (key === "memberships")
		return copy
			.map(resource)
			.filter((id) => id !== myContacts)
			.sort();
	const values = (row: Fields) =>
		owned[key].map((k) => row[k] ?? (k === "contentType" ? "TEXT_PLAIN" : ""));
	if (key !== "addresses" && key !== "urls" && key !== "phoneNumbers" && key !== "emailAddresses")
		return copy.slice(0, 1).map(values);
	const retained = groupBy(outgoing, (row) => contactKey(key, row, region));
	return copy.map((row) => {
		if (retained.get(contactKey(key, row, region))?.shift()) return values(row);
		const { metadata, ...removed } = row;
		return removed;
	});
}

export function compare(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous: string,
	region: CountryCode,
	attempted?: Fields,
) {
	const saved: Baseline = JSON.parse(previous);
	const mine = projection(mapped, groups);
	const changed = fieldNames.filter(
		(key) =>
			!equal(saved[key].mine, mine[key]) ||
			(key === "memberships" && !equal(saved[key].tagIds, mapped.tagIds)),
	);
	const conflicts: Field[] = [];
	const writes = new Map<Field, Rows>();
	for (const key of changed) {
		const current = snapshot(remote, key, groups);
		const before = saved[key];
		if (equal(current, attempted?.[key])) continue;
		// After a removal, the next Google-only organization can move to index
		// zero. It must survive both a retry and a later new local role.
		if (key === "organizations" && !mine[key].length && equal(current, before.google.slice(1)))
			continue;
		const outgoing = merge(key, mine[key], current, groups, region);
		const visible = atRisk(key, current, outgoing, region);
		if (
			equal(visible, atRisk(key, outgoing, outgoing, region)) &&
			(key !== "memberships" || current.some((row) => resource(row) === myContacts))
		)
			continue;
		if (key === "organizations" && !before.mine.length && before.google.length) {
			writes.set(key, [...mine[key], ...current]);
			continue;
		}
		writes.set(
			key,
			key === "memberships" ? merge(key, mine[key], rows(remote, key), groups, region) : outgoing,
		);
		if (!equal(visible, atRisk(key, before.google, outgoing, region))) conflicts.push(key);
	}
	return { changed, writes, conflicts };
}

function render(rows: Rows) {
	return rows
		.map((row) =>
			Object.entries(row)
				.filter(([key, value]) => key !== "metadata" && value !== "")
				.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
				.join("\n"),
		)
		.join("\n\n");
}

export function reviewData(mapped: Mapped, remote: Remote, groups: ManagedGroups, keys: Field[]) {
	const mine: GoogleValues = {},
		google: GoogleValues = {};
	const copies: Fields = {};
	for (const key of keys) {
		const current = snapshot(remote, key, groups);
		copies[key] = current;
		if (key === "memberships") {
			mine.labels = mapped.labels;
			google.labels = current
				.flatMap((row) => groups.byResource.get(String(resource(row))) ?? [])
				.sort();
			continue;
		}
		const local = mapped.fields[key];
		const name = reviewKeys[key];
		const plainNotes =
			key === "biographies" &&
			local.length <= 1 &&
			current.length <= 1 &&
			current.every(
				(row) =>
					(!row.contentType || row.contentType === "TEXT_PLAIN") &&
					Object.keys(row).every((k) => ["metadata", "contentType", "value"].includes(k)),
			);
		const describe = (values: Rows) =>
			plainNotes ? String(values[0]?.value ?? "") : render(values);
		let left = describe(local),
			right = describe(current);
		if (left === right) {
			left = JSON.stringify(local);
			right = JSON.stringify(current);
		}
		if (name === "name" || name === "nickname" || name === "organization" || name === "notes") {
			mine[name] = left;
			google[name] = right;
		} else {
			mine[name] = left ? [left] : [];
			google[name] = right ? [right] : [];
		}
	}
	// Consent binds the full local projection and just the Google fields in question.
	const hash = createHash("sha256")
		.update(
			JSON.stringify({ mapped, copies, labels: google.labels }, (_, v: unknown) => {
				const record = asRecord(v);
				return record
					? Object.fromEntries(
							Object.keys(record)
								.sort()
								.map((k) => [k, record[k]]),
						)
					: v;
			}),
		)
		.digest("hex");
	return {
		resourceName: remote.resourceName,
		etag: remote.etag,
		hash,
		mine,
		google,
		deferred: false,
	};
}
