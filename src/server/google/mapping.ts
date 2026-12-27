import { createHash } from "node:crypto";
import type { PersonDetail } from "../../shared/model.ts";
import { asArray, asRecord } from "../ai/shape.ts";
import { googleFields } from "../export/csv.ts";
import { type ExportLanguage, exportLabels } from "../export/labels.ts";
import type { ManagedGroups } from "./labels.ts";

export type Fields = Record<string, unknown>;
export const mask =
	"names,nicknames,organizations,emailAddresses,phoneNumbers,addresses,urls,biographies,memberships";
export const myContacts = "contactGroups/myContacts";

export function projectionHash(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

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
	return { id: person.id, fields, labels, tagIds };
}
export type Mapped = ReturnType<typeof googlePerson>;

export function fieldsHash({ fields, tagIds }: Mapped, groups: ManagedGroups) {
	// A 409 moves the same tag to a different resource. Keep that move pending across
	// retries until the contact update succeeds, even if the group writes already did.
	return projectionHash({ fields, tagIds, resources: groups.resources(tagIds) });
}

function groupResource(membership: unknown) {
	return asRecord(asRecord(membership)?.contactGroupMembership)?.contactGroupResourceName;
}

export function withLabels(mapped: Mapped, groups: ManagedGroups, latest?: Fields) {
	// Google replaces the whole list, including stars, unrelated labels and non-group memberships.
	const keep = asArray(latest?.memberships).filter((row) => {
		const id = groupResource(row);
		return typeof id !== "string" || (id !== myContacts && !groups.byResource.has(id));
	});
	const managed = [myContacts, ...groups.resources(mapped.tagIds)].map(
		(contactGroupResourceName) => ({ contactGroupMembership: { contactGroupResourceName } }),
	);
	return { ...mapped.fields, memberships: [...managed, ...keep] };
}

export function reviewValues(
	fields: Fields,
	groups: ManagedGroups,
	labelsBy: "name" | "resource" = "name",
) {
	const rows = (key: string) => asArray(fields[key]).map((value) => asRecord(value) ?? {});
	const joined = (key: string, keys: string[]) =>
		rows(key)
			.map((row) =>
				keys
					.map((k) => row[k])
					.filter(Boolean)
					.join(" "),
			)
			.filter(Boolean);
	const labels = rows("memberships")
		.flatMap((row) => {
			const id = groupResource(row);
			if (typeof id !== "string") return [];
			const name = groups.byResource.get(id);
			return name ? [labelsBy === "resource" ? id : name] : [];
		})
		.sort();
	return {
		name: [
			...joined("names", [
				"honorificPrefix",
				"givenName",
				"middleName",
				"familyName",
				"honorificSuffix",
				"phoneticFamilyName",
			]),
			...joined("nicknames", ["value"]),
		].join(" · "),
		organization: joined("organizations", ["name", "department", "title"]).join("\n"),
		phones: joined("phoneNumbers", ["type", "value"]),
		emails: joined("emailAddresses", ["type", "value"]),
		addresses: rows("addresses").map((a) =>
			[a.type, a.formattedValue || a.streetAddress].filter(Boolean).join(" "),
		),
		websites: joined("urls", ["type", "value"]),
		labels,
		notes: joined("biographies", ["value"]).join("\n"),
	};
}
