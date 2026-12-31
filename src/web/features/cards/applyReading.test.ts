import { expect, it } from "vitest";
import { cardContact, draft, draftIdentity } from "../../../../test/helpers/drafts.ts";
import { contact, identity, person } from "../../../../test/helpers/people.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { CONTACT_KINDS } from "../../../shared/vocab.ts";
import { applyReading } from "./applyReading.ts";

function changes(values: Record<string, string>) {
	return Object.entries(values).map(([path, read]) => ({ path, read, saved: "" }));
}
const linked = { cardId: "card", identityIds: ["second"] };

it("patches both scripts and clears saved-only text without rebuilding the draft", () => {
	const role = draftIdentity(
		bilingual("紙", "Paper"),
		[bilingual("甲", "A"), bilingual("乙", "B")],
		{
			organizationId: "old",
			identityId: "keep",
			historyDecision: "keep_all",
			isPrimary: true,
			contacts: [cardContact("address", "範例路", { valueLatin: "Old Lane", label: "office" })],
		},
	);
	const base = draft(bilingual("測試", "Fable"), [role], {
		tags: [
			{ name: "Print", category: "industry" },
			{ name: "Keep", category: "custom" },
		],
		otherText: ["old", "remove", "keep"],
		uncertain: [{ path: "otherText[2]", reason: "Faint" }],
	});
	base.person.nickname = "Ink";
	const before = structuredClone(base);
	expect(
		applyReading(
			base,
			changes({
				"person.name.local": "甲",
				"person.name.latin": "Quill",
				"person.nickname": "",
				"person.reading": "Echo",
				"identities[0].organization.local": "墨",
				"identities[0].organization.latin": "Ink",
				"identities[0].organizationKind": "guild",
				"identities[0].department.local": "測試",
				"identities[0].department.latin": "Test",
				"identities[0].titles[0].local": "",
				"identities[0].titles[0].latin": "",
				"identities[0].titles[1].local": "丙",
				"identities[0].titles[1].latin": "C",
				"identities[0].titles[2].latin": "D",
				"identities[0].contacts[0].label": "",
				"identities[0].contacts[0].value": "乙路",
				"identities[0].contacts[0].valueLatin": "New Lane",
				"tags[0].name": "Ink",
				"tags[0].category": "expertise",
				"tags[2].name": "E",
				"tags[2].category": "region",
				"otherText[0]": "new",
				"otherText[1]": "",
				"otherText[3]": "extra",
				"otherText[4]": "last",
			}),
		),
	).toEqual({
		...base,
		person: { name: bilingual("甲", "Quill"), nickname: "", reading: "Echo" },
		identities: [
			{
				...role,
				organizationId: null,
				organization: bilingual("墨", "Ink"),
				organizationKind: "guild",
				department: bilingual("測試", "Test"),
				titles: [bilingual("丙", "C"), bilingual("", "D")],
				contacts: [cardContact("address", "乙路", { valueLatin: "New Lane" })],
			},
		],
		tags: [{ name: "Ink", category: "expertise" }, base.tags[1], { name: "E", category: "region" }],
		otherText: ["new", "keep", "extra", "last"],
		uncertain: [{ path: "otherText[1]", reason: "Faint" }],
	});
	expect(base).toEqual(before);
});

it.each(CONTACT_KINDS)("adds and clears %s while keeping other shared rows", (kind) => {
	const keep = cardContact("other", "keep");
	const base = draft({}, [], { sharedContacts: [cardContact(kind, "old"), keep] });
	expect(
		applyReading(
			base,
			changes({
				"sharedContacts[2].value": "added",
				"sharedContacts[2].kind": kind,
				"sharedContacts[0].kind": "",
				"sharedContacts[0].value": "",
			}),
		),
	).toEqual({ ...base, sharedContacts: [keep, cardContact(kind, "added")] });
});

it("maps linked IDs, current titles and active contacts without touching the rest of the person", () => {
	const retired = contact("phone", "old", { status: "retired" });
	const former = { id: "past", title: bilingual("舊"), isCurrent: false };
	const role = identity({ latin: "Book" }, [], {
		id: "second",
		note: "keep",
		organizationId: "book",
		cardIds: ["card", "other"],
		titles: [former, { id: "now", title: bilingual("甲", "A"), isCurrent: true }],
		contacts: [
			retired,
			contact("phone", "+1 202 555 0101 ext 34", { id: "work", isPrimary: true }),
		],
	});
	const base = person(bilingual("甲", "Quill"), {
		identities: [identity({}, [], { id: "first" }), role],
		contacts: [retired, contact("email", "a@example.org")],
		nextFollowupNote: "Keep",
		tags: [{ name: "Old", category: "custom", source: "user" }],
	});
	const before = structuredClone(base);
	expect(
		applyReading(
			base,
			changes({
				"person.name.latin": "Paper",
				"identities[0].titles[0].latin": "B",
				"identities[0].titles[1].local": "乙",
				"identities[0].contacts[0].extension": "",
				"sharedContacts[0].value": "b@example.org",
				"sharedContacts[1].kind": "line",
				"sharedContacts[1].value": "@quill",
				"identities[1].organization.latin": "More",
				"identities[1].organizationKind": "company",
				"tags[0].name": "",
				"tags[0].category": "",
				"tags[1].name": "New",
				"tags[1].category": "region",
			}),
			linked,
		),
	).toEqual({
		...base,
		name: bilingual("甲", "Paper"),
		identities: [
			base.identities[0],
			{
				...role,
				titles: [
					former,
					{ id: "now", title: bilingual("甲", "B"), isCurrent: true },
					{ id: null, title: bilingual("乙"), isCurrent: true },
				],
				contacts: [retired, contact("phone", "+1 202 555 0101", { id: "work", isPrimary: true })],
			},
			identity({ latin: "More" }, [], { cardIds: ["card"] }),
		],
		contacts: [retired, contact("email", "b@example.org"), contact("line", "@quill")],
		tags: [{ name: "New", category: "region", source: "ai" }],
	});
	expect(base).toEqual(before);
});
it("creates a draft role and preserves unselected phone and organization fields", () => {
	const base = draft({}, [], {
		sharedContacts: [cardContact("phone", " 123 "), cardContact("other", "123456 ext 2")],
	});
	const result = applyReading(
		base,
		changes({
			"identities[0].organization.local": "紙",
			"sharedContacts[0].extension": "23",
			"sharedContacts[1].extension": "22",
		}),
	);
	expect(result).toEqual({
		...base,
		sharedContacts: [
			cardContact("phone", " 123 ", { extension: "23" }),
			cardContact("other", "123456 ext 2", { extension: "22" }),
		],
		identities: [
			draftIdentity({ local: "紙" }, [], { organizationKind: "other", isPrimary: true }),
		],
	});
});
it("refuses missing roles and incomplete selections that would invent or erase details", () => {
	expect(() =>
		applyReading(person({}), changes({ "identities[0].department.local": "甲" }), linked),
	).toThrow("Linked role");
	for (const change of [
		{ "sharedContacts[0].kind": "mobile" },
		{ "sharedContacts[0].value": "123" },
		{ "tags[0].category": "industry" },
		{ "tags[0].name": "Paper" },
	]) {
		expect(() => applyReading(draft({}, []), changes(change))).toThrow("Incomplete");
	}
	for (const change of [{ "sharedContacts[0].kind": "" }, { "sharedContacts[0].value": "" }]) {
		expect(() =>
			applyReading(
				draft({}, [], { sharedContacts: [cardContact("phone", "123", { label: "keep" })] }),
				changes(change),
			),
		).toThrow("Incomplete");
	}
});
it("edits a single organization component, keeps a Latin-only address and clears a role contact", () => {
	const role = draftIdentity(bilingual("測", "Ink"), [], {
		organizationId: "keep",
		contacts: [cardContact("line", "@ink")],
	});
	const base = draft({}, [role], {
		sharedContacts: [
			cardContact("address", "路", { valueLatin: "Lane" }),
			cardContact("phone", "123456 ext 4"),
		],
	});
	expect(
		applyReading(
			base,
			changes({
				"sharedContacts[0].value": "",
				"identities[0].contacts[0].value": "",
				"sharedContacts[1].label": "Office",
			}),
		),
	).toEqual({
		...base,
		identities: [{ ...role, contacts: [] }],
		sharedContacts: [
			cardContact("address", "", { valueLatin: "Lane" }),
			cardContact("phone", "123456 ext 4", { label: "Office" }),
		],
	});
	for (const path of ["organization.local", "organization.latin", "organizationKind"]) {
		const edit = applyReading(
			base,
			changes({ [`identities[0].${path}`]: path === "organizationKind" ? "" : "New" }),
		);
		expect(edit.identities[0]?.organizationId).toBeNull();
		expect(edit.identities[0]?.organizationKind).toBe(
			path === "organizationKind" ? "other" : "company",
		);
	}
	expect(() =>
		applyReading(
			draft({}, [], { sharedContacts: [cardContact("phone", "123", { extension: "4" })] }),
			changes({ "sharedContacts[0].value": "" }),
		),
	).toThrow("Incomplete");
});

it("preserves an unchecked inline extension without importing a different one", () => {
	const base = draft({}, [], {
		sharedContacts: [
			cardContact("phone", "+1 202 555 0102 ext 34"),
			cardContact("fax", "+1 202 555 0103", { extension: "15" }),
			cardContact("mobile", "+1 202 555 0104"),
		],
	});
	expect(
		applyReading(
			base,
			changes({
				"sharedContacts[0].value": "+1 202 555 0112 ext 45",
				"sharedContacts[1].value": "+1 202 555 0113 ext 15",
				"sharedContacts[2].value": "+1 202 555 0114 ext 23",
			}),
		),
	).toEqual({
		...base,
		sharedContacts: [
			cardContact("phone", "+1 202 555 0112", { extension: "34" }),
			cardContact("fax", "+1 202 555 0113 ext 15", { extension: "15" }),
			cardContact("mobile", "+1 202 555 0114"),
		],
	});
});
