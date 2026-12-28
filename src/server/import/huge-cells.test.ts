import { expect, it } from "vitest";
import { CSV_HEADERS } from "../export/csv.ts";
import { parseImportFile } from "./index.ts";
import { readNetworkRows } from "./network-csv.ts";
import type { ImportedContact } from "./types.ts";

// More entries than a call accepts as arguments: a spread push of them throws a RangeError.
const MANY = 250_000;

function nativeContact(values: Record<string, string>) {
	const row = CSV_HEADERS.map((header) => values[header] ?? "");
	const contacts: ImportedContact[] = [];
	readNetworkRows([row], true, (contact) => contacts.push(contact));
	expect(contacts).toHaveLength(1);
	return contacts[0] as ImportedContact;
}

it("reads every name of an address book Tags cell with a quarter of a million entries", () => {
	const { contacts } = parseImportFile(Buffer.from(`Name,Tags\n王大明,${"展覽;".repeat(MANY)}`));
	expect(contacts).toHaveLength(1);
	const tags = contacts[0]?.tags ?? [];
	expect(tags).toHaveLength(MANY);
	expect(new Set(tags)).toEqual(new Set(["展覽"]));
});

it("reads every title of an address book Title cell with a quarter of a million titles", () => {
	const { contacts } = parseImportFile(Buffer.from(`Name,Title\n王大明,${"經理 / ".repeat(MANY)}`));
	const titles = contacts[0]?.draft.identities[0]?.titles ?? [];
	expect(titles).toHaveLength(MANY);
	expect(titles[0]).toEqual({ local: "經理", latin: "" });
	expect(titles.at(-1)).toEqual({ local: "經理", latin: "" });
});

it("reads every past title of a My Network CSV row with a quarter of a million past titles", () => {
	const contact = nativeContact({
		person_id: "p1",
		name_local: "王大明",
		organization_local: "甲公司",
		titles_local: "經理",
		past_titles_local: "前經理 / ".repeat(MANY),
	});
	const titles = contact.draft.identities[0]?.titles ?? [];
	expect(titles).toHaveLength(MANY + 1);
	expect(titles[0]).toEqual({ local: "經理", latin: "" });
	expect(titles.at(-1)).toEqual({ local: "前經理", latin: "" });
	expect(contact.roles[0]?.pastTitles).toHaveLength(MANY);
});

it("keeps every other contact of a My Network CSV row whose order lists only one", () => {
	const others = Array.from({ length: MANY }, (_, i) => `email:p${i}@example.com`).join("; ");
	const contact = nativeContact({
		person_id: "p1",
		name_local: "王大明",
		other_contacts: others,
		contact_metadata: JSON.stringify([{ kind: "email" }]),
	});
	const values = contact.draft.sharedContacts.map((point) => point.value);
	expect(values).toHaveLength(MANY);
	expect(values[0]).toBe("p0@example.com");
	expect(values.at(-1)).toBe(`p${MANY - 1}@example.com`);
});
