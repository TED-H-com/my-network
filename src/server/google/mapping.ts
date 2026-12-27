import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { CountryCode } from "libphonenumber-js/max";
import { z } from "zod";
import type { GoogleValues } from "../../shared/google.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { asArray, asRecord } from "../ai/shape.ts";
import { googleFields } from "../export/csv.ts";
import { type ExportLanguage, exportLabels } from "../export/labels.ts";
import { type Carried, entryChanges, matchesProjection, owned } from "./entries.ts";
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

function renderFields(person: PersonDetail, language: ExportLanguage) {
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
	// These local IDs disambiguate a replacement from an unrelated deletion
	// plus addition. Neither the CSV writer nor the People projection emits them.
	const contactIds: Partial<Record<Field, string[]>> = {
		emailAddresses: f.groups["E-mail"].map((row) => row.contactId),
		phoneNumbers: f.groups.Phone.map((row) => row.contactId),
		urls: f.groups.Website.map((row) => row.contactId),
		addresses: f.groups.Address.map((row) => row.contactId),
	};
	return { fields, labels, contactIds };
}
export function googlePerson(person: PersonDetail, language: ExportLanguage) {
	const tagIds = person.tags.map((tag) => tag.id).sort();
	return {
		id: person.id,
		updatedAt: person.updatedAt,
		...renderFields(person, language),
		tagIds,
		language,
		render: (other: ExportLanguage) => renderFields(person, other).fields,
	};
}
export type Mapped = ReturnType<typeof googlePerson>;

type Rows = Fields[];
type Projection = Mapped["fields"] & { memberships: Rows };
const entries = z.array(z.record(z.string(), z.unknown()));
const agreement = z.object({
	mine: entries,
	google: entries,
	updateTime: z.string().nullable(),
	contactIds: z.array(z.string()).optional(),
	carried: z.record(z.string(), z.record(z.string(), z.string())).optional(),
	tagIds: z.array(z.string()).optional(),
	language: z.enum(["en", "zh-TW"]).optional(),
});

function readBaseline(previous?: string): Fields {
	try {
		return previous ? (asRecord(JSON.parse(previous)) ?? {}) : {};
	} catch {
		return {};
	}
}

function readAgreement(key: Field, value: unknown) {
	const parsed = agreement.safeParse(value);
	if (!parsed.success) return;
	const { mine, google } = parsed.data;
	if (key === "memberships") {
		if (
			!parsed.data.tagIds ||
			[...mine, ...google].some((row) => typeof resource(row) !== "string")
		)
			return;
	} else {
		if (mine.some((row) => owned[key].some((k) => typeof row[k] !== "string"))) return;
		if (google.some((row) => owned[key].some((k) => row[k] != null && typeof row[k] !== "string")))
			return;
	}
	return parsed.data;
}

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

export type BaselineChange = { key: Field; localOnly?: boolean; carried?: Carried };

// A field's timestamp belongs to the copy the owner agreed to. An unrelated write
// must not move the receive baseline, even if Google returns the entire contact.
export function baseline(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous?: string,
	changes: BaselineChange[] = fieldNames.map((key) => ({ key })),
) {
	const saved = readBaseline(previous);
	const mine = projection(mapped, groups);
	for (const { key, localOnly, carried } of changes) {
		const prior = localOnly ? readAgreement(key, saved[key]) : undefined;
		saved[key] = {
			mine: mine[key],
			language: mapped.language,
			contactIds: mapped.contactIds[key],
			carried,
			google: prior ? prior.google : snapshot(remote, key, groups),
			updateTime: prior ? prior.updateTime : remote.updateTime,
			...(key === "memberships" ? { tagIds: mapped.tagIds } : {}),
		};
	}
	return JSON.stringify(saved);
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

function membershipChanges(mine: Rows, current: Rows, groups: ManagedGroups, previous?: Rows) {
	const labels = (rows: Rows) =>
		rows
			.map(resource)
			.filter((id) => id !== myContacts)
			.sort();
	const managedRows = current.filter((row) => managed(row, groups));
	const visible = labels(managedRows);
	if (equal(visible, labels(mine)) && managedRows.some((row) => resource(row) === myContacts))
		return;
	return {
		outgoing: [
			...mine.map((row) => current.find((other) => resource(other) === resource(row)) ?? row),
			...current.filter((row) => !managed(row, groups)),
		],
		conflict: !previous || !equal(visible, labels(previous)),
	};
}

export function compare(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous: string,
	region: CountryCode,
	attempted?: Fields,
) {
	const saved = readBaseline(previous);
	const mine = projection(mapped, groups);
	const changed: BaselineChange[] = [];
	const conflicts: Field[] = [];
	const writes = new Map<Field, Rows>();
	let original: Mapped["fields"] | undefined;
	for (const key of fieldNames) {
		const before = readAgreement(key, saved[key]);
		if (
			before &&
			equal(before.mine, mine[key]) &&
			(key !== "memberships" || equal(before.tagIds, mapped.tagIds))
		)
			continue;
		const advance: BaselineChange = { key };
		changed.push(advance);
		const current = rows(remote, key);

		const prior = before?.language;
		const switched = prior !== undefined && prior !== mapped.language;
		if (switched) original ??= mapped.render(prior);
		const { write: change, carried } =
			key === "memberships"
				? {
						write: membershipChanges(mine[key], current, groups, before?.google),
						carried: undefined,
					}
				: entryChanges(
						key,
						mine[key],
						current,
						region,
						before,
						switched ? original?.[key] : undefined,
						mapped.contactIds[key],
					);
		if (carried && Object.keys(carried).length) advance.carried = carried;
		if (!change) {
			// A language switch cannot accept an unreviewed Google edit. Remember
			// the new rendering while keeping the previous Google copy for later.
			if (
				key !== "memberships" &&
				switched &&
				equal(original?.[key], before?.mine) &&
				!matchesProjection(key, mine[key], current)
			)
				advance.localOnly = true;
			continue;
		}
		if (equal(current, attempted?.[key])) continue;
		writes.set(key, change.outgoing);
		if (change.conflict) conflicts.push(key);
	}
	return { changed, writes, conflicts };
}

function display(value: unknown): string {
	if (Array.isArray(value)) return value.map(display).join(", ");
	const nested = asRecord(value);
	return nested ? Object.values(nested).map(display).join(" / ") : String(value ?? "");
}

function differences(outgoing: Rows, current: Rows) {
	// A carried entry can move when a role is prepended or a number removed.
	// Cancel identical entries before comparing the remaining subfields.
	const right = [...current];
	const left = outgoing.filter((row) => {
		const i = right.findIndex((other) => equal(row, other));
		if (i < 0) return true;
		right.splice(i, 1);
		return false;
	});
	const side = (rows: Rows, other: Rows) =>
		rows.map((row, i) =>
			Object.fromEntries(
				Object.entries(row)
					.filter(([k, v]) => k !== "metadata" && display(v) !== display(other[i]?.[k]))
					.map(([k, v]) => [k, display(v)]),
			),
		);
	const mine = side(left, right);
	const google = side(right, left);
	if (equal(mine, google))
		return { mine: { entries: [], orderOnly: true }, google: { entries: [], orderOnly: true } };
	return { mine: { entries: mine }, google: { entries: google } };
}

export function reviewData(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	plan: ReturnType<typeof compare>,
) {
	const mine: GoogleValues = {},
		google: GoogleValues = {};
	const copies: Fields = {},
		proposed: Fields = {};
	for (const key of plan.conflicts) {
		const current = snapshot(remote, key, groups);
		const outgoing = plan.writes.get(key) ?? [];
		copies[key] = current;
		if (key === "memberships") {
			const labels = (rows: Rows) =>
				rows.flatMap((row) => groups.byResource.get(String(resource(row))) ?? []).sort();
			const local = labels(outgoing),
				other = labels(current);
			mine.labels = local.filter((name) => !other.includes(name));
			google.labels = other.filter((name) => !local.includes(name));
			proposed[key] = outgoing.filter((row) => managed(row, groups));
			continue;
		}
		proposed[key] = outgoing;
		if (
			key === "biographies" &&
			[...outgoing, ...current].every((row) => !row.contentType || row.contentType === "TEXT_PLAIN")
		) {
			mine.notes = String(outgoing[0]?.value ?? "");
			google.notes = String(current[0]?.value ?? "");
			continue;
		}
		const name = reviewKeys[key];
		const diff = differences(outgoing, current);
		mine[name] = diff.mine;
		google[name] = diff.google;
	}
	// Bind both the hidden carry-over and the actual proposal, including label names.
	const hash = createHash("sha256")
		.update(
			JSON.stringify({ mapped, copies, proposed, mine, google }, (_, v: unknown) => {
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
