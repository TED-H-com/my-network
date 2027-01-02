import { expect, it } from "vitest";
import { emptyDraft } from "../../shared/extraction.ts";
import { fillReading, readingProposals } from "../features/cards/reading.ts";
import { printedFields, readingFromPrint } from "./fields.ts";

it("recognizes printed names, titles and organizations in both scripts without treating a fax as a phone", () => {
	expect(
		printedFields(
			"王 小 明 David Wang\n星河股份有限公司\nStarlight Labs\n總經理\nFAX 02-12345678\n手機 0912-345-678\n台北市仁愛路10號\ndavid @ example.org\nhttps://example.org",
		),
	).toEqual({
		name: "王小明",
		nameLatin: "David Wang",
		company: "星河股份有限公司",
		companyLatin: "Starlight Labs",
		title: "總經理",
		phone: "0912-345-678",
		address: "台北市仁愛路10號",
		email: "david@example.org",
		website: "https://example.org",
	});
});
it("offers additions to a draft without changing an owner's existing name", () => {
	const draft = emptyDraft();
	draft.person.name.latin = "Original Name";
	const reading = readingFromPrint(
		"Another Name\nPaper Labs\nManager\n+1 202 555 0144\ninfo@example.org",
	);
	const items = readingProposals(draft, reading, "US");
	const filled = fillReading(draft, reading, items);
	expect(filled?.person.name.latin).toBe("Original Name");
	expect(filled?.identities[0]?.organization.latin).toBe("Paper Labs");
	expect(filled?.sharedContacts.map((c) => c.value)).toEqual([
		"+1 202 555 0144",
		"info@example.org",
	]);
});
