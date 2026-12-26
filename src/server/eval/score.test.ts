import { expect, it } from "vitest";
import { bilingual } from "../../shared/bilingual.ts";
import {
	type ExtractedContact,
	type ExtractedIdentity,
	emptyExtraction,
} from "../../shared/extraction.ts";
import type { ContactKind } from "../../shared/vocab.ts";
import { expectedCardSchema, scoreCard } from "./index.ts";

function contact(
	kind: ContactKind,
	value: string,
	extension = "",
	valueLatin = "",
): ExtractedContact {
	return { kind, label: "", value, extension, valueLatin };
}

function identity(local: string, latin: string, ...titles: string[]): ExtractedIdentity {
	return {
		organization: bilingual(local, latin),
		organizationKind: "company",
		department: bilingual(),
		titles: titles.map((title) => bilingual("", title)),
		contacts: [],
	};
}

it("defaults omitted fields and scores every printed value on a bilingual card", () => {
	const expected = expectedCardSchema.parse({
		person: { name: { local: "王範例", latin: "Ada Example" } },
		identities: [
			{
				organization: { local: "範例科技", latin: "Example Technology" },
				department: { local: "研發處" },
				titles: [{ local: "協理", latin: "Associate Vice President" }],
				contacts: [
					{ kind: "address", value: "台北市範例路一段1號", valueLatin: "1 Example Rd, Taipei" },
				],
			},
		],
		sharedContacts: [{ kind: "phone", value: "02 0000 0000", extension: "123" }],
	});
	const actual = emptyExtraction();
	actual.person.name = bilingual("王範例", "Ada Example");
	const company = identity("範例科技", "Example Technology");
	company.department.local = "研發處";
	company.titles.push(bilingual("協理", "Associate Vice President"));
	company.contacts.push(
		contact("address", "台北市範例路一段1號", "", "1 Example Rd, Taipei"),
		contact("phone", "(02) 0000-0000", "123"),
	);
	actual.identities.push(company);
	const score = scoreCard(expected, actual);
	expect(score.facts).toHaveLength(10);
	expect(score.facts.every((fact) => fact.outcome === "correct")).toBe(true);
	expect(score.titlePairs).toEqual({ expected: 2, correct: 2 });
	expect(score.contactPairs).toEqual({ expected: 2, correct: 2 });
	expect(score.identities).toEqual({ expected: 1, actual: 1 });
	expect(expectedCardSchema.parse({ sharedContacts: [{ kind: "fax" }] })).toEqual({
		person: { name: bilingual() },
		identities: [],
		sharedContacts: [{ kind: "fax", value: "", valueLatin: "", extension: "" }],
	});
	// A detail typed without its kind would be scored as "something else", so it is refused.
	expect(() => expectedCardSchema.parse({ sharedContacts: [{ value: "0912-345-678" }] })).toThrow();
});

it("places what was typed on the side its script belongs to, as a reading is placed", () => {
	const typed = expectedCardSchema.parse({
		person: { name: { local: " Ada Example " } },
		identities: [
			{
				organization: { latin: "範例科技" },
				department: { local: "研發處 R&D" },
				titles: [{ local: "Director" }, { local: "協理", latin: "AVP" }],
				contacts: [
					{ kind: "address", value: "1 Example Rd, Taipei" },
					{ kind: "address", valueLatin: "台北市範例路1號" },
					{ kind: "address", value: "台北市範例路1號 1F" },
					{ kind: "line", value: "ada-example" },
				],
			},
		],
	});
	expect(typed.person.name).toEqual(bilingual("", "Ada Example"));
	const [role] = typed.identities;
	expect(role?.organization).toEqual(bilingual("範例科技", ""));
	// Text in both scripts is left where it was typed.
	expect(role?.department).toEqual(bilingual("研發處 R&D", ""));
	expect(role?.titles).toEqual([bilingual("", "Director"), bilingual("協理", "AVP")]);
	expect(role?.contacts.map((item) => [item.value, item.valueLatin])).toEqual([
		["", "1 Example Rd, Taipei"],
		["台北市範例路1號", ""],
		["台北市範例路1號 1F", ""],
		// Only an address has two sides; anything else stays as typed.
		["ada-example", ""],
	]);

	// So a reading that has them on the right side is right, not "on the wrong side".
	const actual = emptyExtraction();
	actual.person.name = bilingual("", "Ada Example");
	const company = identity("範例科技", "", "Director");
	company.department = bilingual("研發處 R&D");
	company.titles.push(bilingual("協理", "AVP"));
	company.contacts.push(
		contact("address", "", "", "1 Example Rd, Taipei"),
		contact("address", "台北市範例路1號"),
		contact("address", "台北市範例路1號 1F"),
		contact("line", "ada-example"),
	);
	actual.identities.push(company);
	expect(scoreCard(typed, actual).facts.map((fact) => fact.outcome)).toEqual(
		Array.from({ length: 10 }, () => "correct"),
	);
});

it.each([
	["local", "王 大 明", "王大\n明", "王太明"],
	["local", "黃", " 黃 ", "黄"],
	["local", "サンプル之社", "ｻﾝﾌﾟﾙ之社", "サンプル社"],
	["local", "山田", "山 田", "Yamada"],
	["latin", "Ａda   Gold.", "ada GOLD", "Adagold"],
	["latin", "O. Example", "o. example.", "0. Example"],
	["latin", "Co., Ltd.", "CO., LTD", "Co Ltd"],
	["latin", "Jean-Luc", "JEAN-LUC", "Jean Luc"],
] as const)("compares %s text strictly for %s", (side, value, good, bad) => {
	const expected = expectedCardSchema.parse({ person: { name: { [side]: value } } });
	const actual = emptyExtraction();
	actual.person.name[side] = good;
	expect(scoreCard(expected, actual).facts).toEqual([
		{ group: "name", side, expected: value, actual: good, outcome: "correct" },
	]);
	actual.person.name[side] = bad;
	expect(scoreCard(expected, actual).facts).toEqual([
		{ group: "name", side, expected: value, actual: null, outcome: "missing" },
		{ group: "name", side, expected: null, actual: bad, outcome: "extra" },
	]);
});

it.each([
	[
		contact("phone", "(02) 2345-6789", "123"),
		contact("phone", "０２ ２３４５６７８９", "１２３"),
		contact("phone", "02 23456789", "124"),
	],
	[
		contact("phone", "02-2345-6789 分機 123"),
		contact("phone", "0223456789", "123"),
		contact("phone", "0223456789123"),
	],
	[
		contact("mobile", "+1 202 555 0100"),
		contact("mobile", "＋1 (202) 555-0100"),
		contact("mobile", "12025550100"),
	],
	[
		contact("fax", "02 23456789"),
		contact("fax", "(02) 2345-6789"),
		contact("phone", "02 23456789"),
	],
	[
		contact("email", "Sam+X@Example.org"),
		contact("email", "sam+x@example.org"),
		contact("email", "sam@example.org"),
	],
	[
		contact("website", "https://WWW.Example.org/Docs/"),
		contact("website", "http://example.org/docs"),
		contact("website", "example.org/doc"),
	],
	[
		contact("website", "www.example.org"),
		contact("website", "example.org/"),
		contact("website", "example.org/?a=1"),
	],
	[
		contact("address", "台北市　範例路１號"),
		contact("address", "台北市範例路 1 號"),
		contact("address", "臺北市範例路1號"),
	],
	[
		contact("address", "", "", "1 Main Rd, Taipei"),
		contact("address", "", "", "1MAIN RD TAIPEI"),
		contact("address", "", "", "1 Main Rd. Taipei"),
	],
	[contact("line", "example-01"), contact("line", "example-０１"), contact("wechat", "example-01")],
])("compares contact details including their kind and extension (#%#)", (wanted, good, bad) => {
	const expected = { ...emptyExtraction(), sharedContacts: [wanted] };
	const actual = { ...emptyExtraction(), sharedContacts: [good] };
	expect(scoreCard(expected, actual).facts.map((fact) => fact.outcome)).toEqual(["correct"]);
	actual.sharedContacts = [bad];
	expect(scoreCard(expected, actual).facts.map((fact) => fact.outcome)).toEqual([
		"missing",
		"extra",
	]);
});

it("recognizes swapped scripts, including address fields, by the expected side", () => {
	const expected = emptyExtraction();
	expected.person.name = bilingual("王範例", "Ada Example");
	expected.sharedContacts.push(contact("address", "範例路1號"));
	const actual = emptyExtraction();
	actual.person.name = bilingual("ADA EXAMPLE.", "王 範例");
	actual.sharedContacts.push(contact("address", "", "", "範例路１號"));
	expect(scoreCard(expected, actual).facts).toEqual([
		{ group: "name", side: "local", expected: "王範例", actual: "王 範例", outcome: "wrong_side" },
		{
			group: "name",
			side: "latin",
			expected: "Ada Example",
			actual: "ADA EXAMPLE.",
			outcome: "wrong_side",
		},
		{
			group: "address",
			side: "local",
			expected: "範例路1號",
			actual: "範例路１號",
			outcome: "wrong_side",
		},
	]);
});

it("reserves same-side duplicates before matching across sides", () => {
	const expected = emptyExtraction();
	expected.person.name = bilingual("A", "A");
	const actual = emptyExtraction();
	actual.person.name.latin = "A";
	expect(scoreCard(expected, actual).facts.map((fact) => fact.outcome)).toEqual([
		"missing",
		"correct",
	]);
});

it("consumes duplicate values once in both facts and pairs", () => {
	const expected = emptyExtraction();
	expected.identities.push(identity("", "Example", "Director", "Director"));
	const actual = emptyExtraction();
	actual.identities.push(identity("", "Example", "Director"));
	const score = scoreCard(expected, actual);
	expect(score.facts.map((fact) => fact.outcome)).toEqual(["correct", "correct", "missing"]);
	expect(score.titlePairs).toEqual({ expected: 2, correct: 1 });
	expect(scoreCard(actual, expected).facts.map((fact) => fact.outcome)).toEqual([
		"correct",
		"correct",
		"extra",
	]);
});

it("scores transposed titles and misplaced contacts separately from their text", () => {
	const expected = emptyExtraction();
	const a = identity("甲社", "Example A", "Director", "Founder");
	const b = identity("乙社", "Example B", "Trustee");
	a.contacts.push(contact("email", "a@example.org"));
	b.contacts.push(contact("email", "b@example.org"));
	expected.identities.push(a, b);
	const actual = emptyExtraction();
	actual.identities.push(
		{ ...b, titles: a.titles, contacts: a.contacts },
		{ ...a, titles: b.titles, contacts: [] },
	);
	actual.sharedContacts = b.contacts;
	const score = scoreCard(expected, actual);
	expect(score.facts.every((fact) => fact.outcome === "correct")).toBe(true);
	expect(score.titlePairs).toEqual({ expected: 3, correct: 0 });
	expect(score.contactPairs).toEqual({ expected: 2, correct: 0 });
});

it("matches the maximum number of pairs when organization names overlap", () => {
	const expected = emptyExtraction();
	expected.identities.push(
		identity("甲社", "Example", "Director"),
		identity("乙社", "Example", "Director"),
	);
	const actual = emptyExtraction();
	actual.identities.push(identity("", "EXAMPLE.", "Director"), identity("甲 社", "", "Director"));
	expect(scoreCard(expected, actual).titlePairs).toEqual({ expected: 2, correct: 2 });
	actual.identities[1]?.titles.splice(0, 1, bilingual("Director"));
	expect(scoreCard(expected, actual).titlePairs).toEqual({ expected: 2, correct: 1 });
});

it("checks uncertainty at the actual path, including empty, misplaced and duplicate values", () => {
	const expected = emptyExtraction();
	expected.person.name = bilingual("王範例", "Ada Example");
	expected.identities.push(identity("範例", "", "Director"));
	expected.sharedContacts = [
		contact("email", "ada@example.org"),
		contact("phone", "02 23456789", "10"),
	];
	const actual = emptyExtraction();
	actual.person.name.latin = "王範例";
	actual.identities.push(identity("範例", "", ""));
	actual.sharedContacts = [
		contact("email", "ada@example.org"),
		contact("email", "ada@example.org"),
		contact("phone", "02 23456789", "11"),
	];
	const paths = [
		"person.name.latin",
		"identities[0].titles[0].latin",
		"sharedContacts[01].value",
		"sharedContacts[2].extension",
		"identities[0].organization.local",
		"sharedContacts[0].value",
		"sharedContacts[8].value",
		"not a path",
		"otherText",
	];
	actual.uncertain = paths.map((path) => ({ path, reason: "Faint print" }));
	expect(scoreCard(expected, actual).uncertain).toEqual({ marked: 9, justified: 4 });
});

it("judges a mark on an empty value by what the card has, wherever the reading lists it", () => {
	const expected = emptyExtraction();
	expected.person.name = bilingual("王範例", "");
	const role = identity("範例科技", "", "Director");
	role.contacts.push(
		contact("mobile", "0912-345-678"),
		contact("phone", "(02) 2345-6789"),
		contact("email", "ada@example.org"),
		contact("address", "台北市範例路1號"),
	);
	expected.identities.push(role);

	// The reading lists the details in another order and could not read the office number.
	const actual = emptyExtraction();
	actual.person.name = bilingual("王範例", "");
	const read = identity("範例科技", "", "Director");
	read.contacts.push(
		contact("phone", ""),
		contact("email", "ada@example.org"),
		contact("mobile", "0912-345-678"),
		contact("address", "台北市範例路1號"),
	);
	actual.identities.push(read);
	const mark = (...paths: string[]) => {
		actual.uncertain = paths.map((path) => ({ path, reason: "Glare" }));
		return scoreCard(expected, actual).uncertain;
	};

	// The empty phone: the card has a phone number the reading lacks.
	expect(mark("identities[0].contacts[0].value")).toEqual({ marked: 1, justified: 1 });
	// One unread value backs one mark, not two.
	read.contacts.push(contact("fax", ""));
	expect(mark("identities[0].contacts[0].value", "identities[0].contacts[4].value")).toEqual({
		marked: 2,
		justified: 1,
	});
	// Empty fields for which the card has nothing unread: a Latin name, a Latin address, a second
	// title, an e-mail address (the one on the card was read).
	read.titles.push(bilingual());
	read.contacts.push(contact("email", ""));
	expect(
		mark(
			"person.name.latin",
			"identities[0].contacts[3].valueLatin",
			"identities[0].titles[1].latin",
			"identities[0].contacts[5].value",
			"identities[0].organization.latin",
			"identities[0].department.local",
		),
	).toEqual({ marked: 6, justified: 0 });
	// A phone number has no Latin form, so that field cannot stand for an unread one.
	expect(mark("identities[0].contacts[0].valueLatin")).toEqual({ marked: 1, justified: 0 });

	// The same for each kind of text the card has and the reading left empty.
	expected.person.name.latin = "Ada Example";
	expected.identities[0]?.titles.push(bilingual("協理", ""));
	const organization = expected.identities[0]?.organization;
	if (organization !== undefined) organization.latin = "Example Technology";
	read.titles[1] = bilingual("", "");
	expect(
		mark("person.name.latin", "identities[0].titles[1].local", "identities[0].organization.latin"),
	).toEqual({ marked: 3, justified: 3 });
	// But not on the other side: the card's unread title is Chinese.
	expect(mark("identities[0].titles[1].latin")).toEqual({ marked: 1, justified: 0 });
});
