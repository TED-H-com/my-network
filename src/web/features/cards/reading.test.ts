import { expect, it } from "vitest";
import { cardContact, draft, draftIdentity } from "../../../../test/helpers/drafts.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { ROLE_LIMITS } from "../../../shared/edit.ts";
import { type CardDraft, emptyDraft, emptyExtraction } from "../../../shared/extraction.ts";
import { availableReading, fillReading, readingProposals } from "./reading.ts";

const card = {
	status: "draft",
	draftSource: "owner",
	extractionStatus: "done",
	extraction: { ...emptyExtraction(), person: { name: bilingual("測試"), reading: "ㄘㄜˋ" } },
} as const;

it("offers a stored reading beside owner and imported drafts", () => {
	expect(availableReading(card)?.person).toEqual({ ...card.extraction.person, nickname: "" });
	expect(availableReading({ ...card, draftSource: "import" })?.person.name.local).toBe("測試");
	expect(availableReading({ ...card, extractionStatus: "failed" })?.person.name.local).toBe("測試");
});

it.each([
	{ status: "confirmed" },
	{ status: "archived" },
	{ draftSource: "ai" },
	{ extractionStatus: "pending" },
	{ extractionStatus: "running" },
	{ extraction: null },
] as const)("hides the panel for %j", (change) => {
	expect(availableReading({ ...card, ...change })).toBeNull();
});

const plan = (owner: CardDraft, reading: CardDraft) => readingProposals(owner, reading, "US");
function accept(owner: CardDraft, reading: CardDraft) {
	return fillReading(owner, reading, plan(owner, reading));
}
const org = bilingual("紙鳶測試", "Paper Kite");
const role = () =>
	draftIdentity(org, [bilingual("主任", "Lead"), bilingual("", "Pilot")], {
		department: bilingual("測試部", "Trials"),
		contacts: [cardContact("phone", "+1 202 555 0112")],
	});

it("offers only empty person scripts and scalar fields and leaves both inputs intact", () => {
	const reading = emptyDraft();
	reading.person = { name: bilingual("紙測試", "Ink Test"), reading: "測", nickname: "Kite" };
	const owner = emptyDraft();
	const original = structuredClone(reading);
	const choices = plan(owner, reading);
	expect(choices.map((row) => row.path)).toEqual([
		"person.name.local",
		"person.name.latin",
		"person.reading",
		"person.nickname",
	]);
	expect(accept(owner, reading)).toEqual(original);
	expect(owner).toEqual(emptyDraft());
	expect(reading).toEqual(original);
	owner.person = { name: bilingual("自填"), reading: "保留", nickname: "!" };
	expect(plan(owner, reading).map((item) => item.value)).toEqual(["Ink Test"]);
	owner.person.name = bilingual("", "Keep");
	expect(plan(owner, reading).map((item) => item.value)).toEqual(["紙測試"]);
	expect(plan(owner, emptyDraft())).toEqual([]);
	expect(plan(emptyDraft(), emptyDraft())).toEqual([]);
});

it("matches normalized local organizations and fills only missing sides in the correct role", () => {
	const stored = draftIdentity(bilingual("纸鸢测试股份有限公司"), [bilingual()], {
		department: bilingual("原部門"),
	});
	const owner = draft({}, [draftIdentity(bilingual("其他"), []), stored]);
	const reading = draft({}, [role()]);
	const items = plan(owner, reading);
	expect(items.map((row) => [row.role, row.field, row.script])).toEqual([
		[1, "org", "latin"],
		[1, "department", "latin"],
		[1, "title", "local"],
		[1, "title", "latin"],
		[1, "title", "latin"],
		[1, "addContact", undefined],
	]);
	expect(accept(owner, reading)?.identities).toEqual([
		owner.identities[0],
		{
			...role(),
			organization: bilingual("纸鸢测试股份有限公司", "Paper Kite"),
			department: bilingual("原部門", "Trials"),
		},
	]);
});

it("matches normalized Latin organizations and suppresses every title once either script has text", () => {
	const stored = draftIdentity(
		bilingual("", "ＰＡＰＥＲ Kite, Ltd."),
		[bilingual(), bilingual("", "Owner")],
		{ department: bilingual("", "Mine") },
	);
	const owner = draft({}, [stored]);
	const reading = draft({}, [role()]);
	expect(plan(owner, reading).map((row) => row.value)).toEqual([
		"紙鳶測試",
		"測試部",
		"+1 202 555 0112",
	]);
	stored.titles = [bilingual("主管")];
	expect(accept(owner, reading)?.identities[0]?.titles).toEqual(stored.titles);
	stored.titles = [];
	stored.department = bilingual();
	const selected = plan(owner, reading).filter(
		(item) => item.field === "title" && item.script === "latin",
	);
	expect(fillReading(owner, reading, selected)?.identities[0]?.titles).toEqual([
		bilingual("", "Lead"),
		bilingual("", "Pilot"),
	]);
});

it("skips competing draft and reading roles in either direction", () => {
	const local = draftIdentity(bilingual(org.local), []);
	const latin = draftIdentity(bilingual("", org.latin), []);
	expect(plan(draft({}, [local, latin]), draft({}, [role()]))).toEqual([]);
	expect(plan(draft({}, [local]), draft({}, [role(), role()]))).toEqual([]);
});

it("adds unmatched roles whole without matching empty sides or replacing a primary role", () => {
	const incoming = role();
	incoming.organization.latin = "";
	incoming.isPrimary = true;
	const reading = draft({}, [incoming]);
	const first = accept(emptyDraft(), reading);
	expect(first).toEqual(reading);
	const owner = draft({}, [draftIdentity(bilingual("另一測試社"), [], { isPrimary: true })]);
	expect(plan(owner, reading).map((item) => item.value)).toEqual(["紙鳶測試 / 主任 Lead / Pilot"]);
	const next = accept(owner, reading);
	expect(next?.identities).toEqual([...owner.identities, { ...incoming, isPrimary: false }]);
	expect(next && plan(next, reading)).toEqual([]);
	incoming.organization = bilingual();
	const titleOnly = accept(owner, reading);
	expect(titleOnly?.identities[1]?.titles).toEqual(incoming.titles);
	expect(titleOnly && plan(titleOnly, reading)).toEqual([]);
	incoming.titles = [];
	expect(plan(owner, reading)).toEqual([]);
});

it("offers the complete role it will add, including every contact and both address scripts", () => {
	const incoming = role();
	incoming.contacts.push(
		cardContact("phone", "+1 202 555 0113", { label: "Desk", extension: "77" }),
		cardContact("address", "測試路", { valueLatin: "Test Road" }),
	);
	const reading = draft({}, [incoming]);
	const owner = emptyDraft();
	const items = plan(owner, reading);
	expect(items).toMatchObject([{ field: "addRole", newRole: incoming }]);
	expect(fillReading(owner, reading, items)?.identities).toEqual([
		{ ...incoming, isPrimary: true },
	]);
});

it("adds several numbers separately, respecting default region, extensions, kinds and list ownership", () => {
	const stored = draftIdentity(org, [], {
		contacts: [cardContact("mobile", "(202) 555-0112 x4"), cardContact("phone", "+1 202 555 0113")],
	});
	const owner = draft({}, [stored]);
	const incoming = draftIdentity(org, [], {
		contacts: [
			cardContact("phone", "+1 202 555 0112", { extension: "4" }),
			cardContact("phone", "+1 202 555 0112", { extension: "7" }),
			cardContact("phone", "202-555-0113", { extension: "8" }),
			cardContact("mobile", "202-555-0114"),
			cardContact("phone", "+12025550114"),
			cardContact("fax", "202-555-0113"),
			cardContact("phone", " "),
			cardContact("phone", "202-555-0112"),
		],
	});
	const reading = draft({}, [incoming], { sharedContacts: [cardContact("phone", "202-555-0113")] });
	expect(plan(owner, reading).map((row) => row.path)).toEqual([
		"identities[0].contacts[1]",
		"identities[0].contacts[3]",
		"identities[0].contacts[5]",
		"sharedContacts[0]",
	]);
	const next = accept(owner, reading);
	expect(next?.identities[0]?.contacts).toEqual([
		...stored.contacts,
		incoming.contacts[1],
		incoming.contacts[3],
		incoming.contacts[5],
	]);
	expect(next?.sharedContacts).toEqual(reading.sharedContacts);
	expect(next && plan(next, reading)).toEqual([]);
});

it("compares email, site, handle, tax ID and either address script without merging extra text", () => {
	const owner = emptyDraft();
	owner.sharedContacts = [
		cardContact("email", "MAILTO:Ink@Example.org"),
		cardContact("website", "https://www.example.org/test/"),
		cardContact("line", "@Test"),
		cardContact("address", "臺灣測試路", { valueLatin: "Example Rd." }),
		cardContact("address", "", { valueLatin: "Other Street" }),
		cardContact("other", "00000000"),
		cardContact("email", "bad-address"),
	];
	const reading = emptyDraft();
	reading.sharedContacts = [
		cardContact("email", "ink@example.org"),
		cardContact("website", "example.org/test"),
		cardContact("line", "test"),
		cardContact("address", "台灣 測試路", { valueLatin: "Different" }),
		cardContact("address", "", { valueLatin: "example rd" }),
		cardContact("email", "Bad Address"),
		cardContact("other", "00000000", { label: "統一編號" }),
		cardContact("address", "", { valueLatin: "New Street" }),
		cardContact("website", "example.org/Test"),
	];
	expect(accept(owner, reading)?.sharedContacts).toEqual([
		...owner.sharedContacts,
		...reading.sharedContacts.slice(6),
	]);
});

it("fills only the corresponding empty printed lines, even when choosing a later line first", () => {
	const owner = draft({}, [], { otherText: ["Keep", ""] });
	const reading = draft({}, [], { otherText: ["Ignore", "Second", "Third", "Fourth", " "] });
	const items = plan(owner, reading);
	expect(items.map((item) => item.value)).toEqual(["Second", "Third", "Fourth"]);
	const next = fillReading(owner, reading, items.slice(-1));
	expect(next?.otherText).toEqual(["Keep", "", "", "Fourth"]);
	expect(next && accept(next, reading)?.otherText).toEqual(["Keep", "Second", "Third", "Fourth"]);
});

it("remaps only selected review marks without duplicating existing ones", () => {
	const mark = { path: "person.name.local", reason: "Faint" };
	const owner = draft(
		{},
		[
			draftIdentity(bilingual("其他"), []),
			draftIdentity(org, [], { contacts: [cardContact("email", "ink@example.org")] }),
		],
		{ uncertain: [mark] },
	);
	const reading = draft(
		bilingual("測試", "Test"),
		[role(), draftIdentity(bilingual("新公司"), [])],
		{
			uncertain: [
				mark,
				{ path: "person.name.latin", reason: "Unchecked" },
				{ path: "person.name.localExtra", reason: "Different" },
				{ path: "identities[0].contacts[0].value", reason: "Check digits" },
				{ path: "identities[1].organization.local", reason: "Check print" },
			],
		},
	);
	const selected = plan(owner, reading).filter((item) => item.script !== "latin");
	expect(fillReading(owner, reading, selected)?.uncertain).toEqual([
		mark,
		{ path: "identities[1].contacts[1].value", reason: "Check digits" },
		{ path: "identities[2].organization.local", reason: "Check print" },
	]);
});

it("accepts the last contact slot and refuses overflow as a whole", () => {
	const stored = draftIdentity(org, [], {
		contacts: Array.from({ length: ROLE_LIMITS.contacts - 1 }, () => cardContact("phone", "")),
	});
	const owner = draft({}, [stored]);
	const reading = draft(bilingual("測試"), [role()]);
	expect(accept(owner, reading)?.identities[0]?.contacts).toHaveLength(ROLE_LIMITS.contacts);
	stored.contacts.push(cardContact("phone", ""));
	expect(accept(owner, reading)).toBeNull();
	expect(owner.person.name.local).toBe("");
	expect(stored.contacts).toHaveLength(ROLE_LIMITS.contacts);
});
