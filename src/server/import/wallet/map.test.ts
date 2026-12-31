import { expect, it } from "vitest";
import { fullFrameQuad } from "../../../shared/geometry.ts";
import { isTaxId } from "../../../shared/tax-id.ts";
import { type Choices, mapWallet, type Picture } from "./map.ts";
import { parseWallet } from "./parse.ts";

const createdAt = "2026-08-01T19:22:00Z";
const original = {
	sha256: "a".repeat(64),
	orientation: 1,
	async read() {
		return Buffer.from("original");
	},
};
const display = { ...original, sha256: "b".repeat(64) };
const cropQuad = fullFrameQuad(0.8, 0.9);

function plan(
	value: unknown,
	choices: Choices = {},
	front: Picture | null = null,
	crop: Picture | null = null,
) {
	const [entry] = parseWallet(Buffer.from(JSON.stringify([value])), 100);
	if (!entry) throw new Error("expected a card");
	return mapWallet(entry, front, crop, "Asia/Taipei", choices);
}

it("places composed names by FN script, retaining both printed sides and unused affixes", () => {
	expect(plan({ fn: "測試 One" }).draft.person.name).toEqual({ local: "測試", latin: "One" });
	expect(plan({ fn: "One", lastName: "Unused" }).draft.person.name).toEqual({
		local: "",
		latin: "One",
	});
	const result = plan({
		fn: "測試",
		nameEn: "Dr. One",
		firstName: "unused",
		prefix: "Dr.",
		middleName: "Middle",
		suffix: "Jr.",
	});
	expect(result.draft.person.name).toEqual({ local: "測試", latin: "Dr. One" });
	expect(result.uncertain).toEqual([]);
	expect(result.note).toBe("— 名片快手 —\n名字：unused\n中間名：Middle\n後綴：Jr.");
	expect(plan({ nameEn: "One", lastName: "測", prefix: "Prof." }).note).toBe(
		"— 名片快手 —\n姓氏：測\n前綴：Prof.",
	);
	expect(plan({ nameEn: "One", lastName: "測" }).draft.person.name.local).toBe("");
	expect(
		plan({
			fn: "測試",
			nameEn: "One Example",
			lastName: "測",
			firstName: "試",
			givenNameEn: "One",
			surnameEn: "Example",
		}).note,
	).toBe("");
});
it("labels only supplied parts on pictured cards and still skips displayed affixes", () => {
	const fields = { fn: "歐陽娜娜", nameEn: "Dr. Nana Fictional", prefix: "Dr." };
	expect(plan(fields, {}, original).note).toBe("");
	expect(plan({ ...fields, lastName: "歐陽" }, {}, original).note).toBe("— 名片快手 —\n姓氏：歐陽");
	expect(plan({ ...fields, givenNameEn: "Nana" }, {}, null, display).note).toBe(
		"— 名片快手 —\n英文名字：Nana",
	);
});
it("marks only reconstructed names uncertain and never duplicates used name parts", () => {
	const result = plan({
		lastName: "測",
		firstName: "試",
		surnameEn: "Example",
		givenNameEn: "One",
	});
	expect(result.draft.person.name).toEqual({ local: "測試", latin: "One Example" });
	expect(result.draft.uncertain.map((v) => v.path)).toEqual([
		"person.name.local",
		"person.name.latin",
	]);
	const latin = plan({
		firstName: "One",
		lastName: "Example",
		middleName: "Middle",
		prefix: "Dr.",
		suffix: "Jr.",
	});
	expect(latin.draft.person.name.latin).toBe("Dr. One Middle Example Jr.");
	expect(latin.note).toBe("");
	expect(plan({ note: "Only" }).uncertain).toEqual([]);
});
it("keeps one unsplit role and exact work, home, service, unknown and web contacts", () => {
	const { draft } = plan({
		orgName: "虛構",
		companyEn: "Example",
		orgUnit: "部",
		departmentEn: "Unit",
		title: "甲 / 乙",
		titleEn: "A / B",
		taxId: "00000000",
		phones: ["cell", "work", "home", "service", "pager"].map((type) => ({
			type,
			value: " +1 202 555 0100 ",
			ext: "0001",
		})),
		faxes: ["work", "home", "service"].map((type) => ({ type, value: "555-0101", ext: "02" })),
		emails: ["work", "home", "service"].map((type) => ({ type, value: "one@example.org" })),
		urls: ["work", "home", "portfolio"].map((type) => ({ type, value: "https://example.org" })),
	});
	expect(draft.identities).toHaveLength(1);
	expect(draft.identities[0]).toMatchObject({
		organization: { local: "虛構", latin: "Example" },
		organizationKind: "company",
		department: { local: "部", latin: "Unit" },
		titles: [{ local: "甲 / 乙", latin: "A / B" }],
	});
	expect(draft.identities[0]?.contacts.map((c) => [c.kind, c.label, c.extension])).toEqual([
		["mobile", "", "0001"],
		["phone", "", "0001"],
		["phone", "客服專線", "0001"],
		["phone", "pager", "0001"],
		["fax", "", "02"],
		// Only a telephone line is a service line. Other kinds keep the source's own word.
		["fax", "service", "02"],
		["email", "", ""],
		["email", "service", ""],
		["website", "", ""],
		["website", "home", ""],
		["website", "portfolio", ""],
		["other", "統一編號", ""],
	]);
	expect(draft.identities[0]?.contacts[1]?.value).toBe(" +1 202 555 0100 ");
	// The label is the one the rest of the product recognizes as a tax ID.
	expect(draft.identities[0]?.contacts.filter(isTaxId).map((c) => c.value)).toEqual(["00000000"]);
	expect(draft.sharedContacts.map((c) => [c.kind, c.label])).toEqual([
		["phone", "住家"],
		["fax", "住家"],
		["email", "住家"],
	]);
});
it.each(["orgName", "companyEn", "orgUnit", "departmentEn", "title", "titleEn", "taxId"])(
	"creates a role for %s alone",
	(key) => {
		expect(plan({ [key]: "00000000" }).draft.identities).toHaveLength(1);
	},
);
it("keeps everything personal without a role, including a single literal address", () => {
	const { draft } = plan({
		phones: [{ type: "work", value: "555-0102 x123" }],
		postalCode: "123",
		region: "臺市",
		locality: "區",
		streetAddress: "路",
		extendedAddress: "樓",
		poBox: "信箱",
		country: "台灣",
	});
	expect(draft.identities).toEqual([]);
	expect(draft.sharedContacts).toMatchObject([
		{ kind: "phone", value: "555-0102 x123", extension: "" },
		{ kind: "address", value: "123 臺市區路（樓）信箱", valueLatin: "" },
	]);
});
it("uses the Latin order and omits empty separators and domestic country variants", () => {
	const { draft } = plan({
		title: "Artist",
		streetAddress: "1 Test Rd",
		extendedAddress: "Floor 2",
		poBox: "Box 3",
		locality: "District",
		region: "City",
		postalCode: "123",
		country: "Example",
	});
	expect(draft.identities[0]?.contacts[0]?.valueLatin).toBe(
		"1 Test Rd, (Floor 2), Box 3, District, City 123, Example",
	);
	for (const country of ["臺灣", "台灣", "TaIWan", "tw", "ROC"])
		expect(plan({ region: "Test", country }).draft.sharedContacts[0]?.valueLatin).toBe("Test");
	expect(plan({ streetAddress: "街", country: "日本" }).draft.sharedContacts[0]?.value).toBe(
		"街日本",
	);
	expect(plan({ postalCode: "123" }).draft.sharedContacts[0]?.valueLatin).toBe("123");
	expect(plan({ country: "tw" }).draft.sharedContacts).toEqual([]);
});
it("offers dates and unique custom categories only on request", () => {
	const f = { createdAt, updatedAt: "2026-08-05T01:00:00Z", categories: " A 、 B、A、  、" };
	const base = plan(f);
	expect(base).toMatchObject({
		receivedDate: null,
		creationDate: "2026-08-02",
		tagNames: ["A", "B"],
		draft: { tags: [] },
	});
	expect(plan(f, { useCreationDate: true, categories: new Set(["B"]) })).toMatchObject({
		receivedDate: "2026-08-02",
		draft: { tags: [{ name: "B", category: "custom" }] },
	});
	expect(plan(f, { categories: "all" }).draft.tags).toHaveLength(2);
	expect(plan({ timestamp: 0 }, { useCreationDate: true }).receivedDate).toBe("1970-01-01");
	expect(plan({ updatedAt: createdAt }, { useCreationDate: true }).receivedDate).toBeNull();
});
it("names each selected category without searchable text and keeps mixed names", () => {
	const fields = { categories: "★、R&D、---、---研發---" };
	expect(plan(fields).problems).toEqual([]);
	expect(plan(fields, { categories: "all" }).problems).toEqual([
		{ reason: "wallet_tag_name", field: "tags[0].name", name: "★" },
		{ reason: "wallet_tag_name", field: "tags[2].name", name: "---" },
	]);
});
it("attributes background, legacy sections and sources without importing email drafts", () => {
	const f = {
		note: "Meeting",
		background: "Claim",
		companySummary: "Company",
		personalSummary: "Personal",
		backgroundSources: [{ title: "Link", url: "https://example.org" }],
		emailBody: "secret example",
		emailSubject: "Subject",
	};
	const result = plan(f);
	expect(result.note).toBe(
		"Meeting\n— 名片快手 —\n背景資料（由名片快手的研究功能撰寫，未經查證）\nClaim\n公司摘要\nCompany\n個人摘要\nPersonal\nLink — https://example.org",
	);
	expect(result.draft.sharedContacts).toEqual([]);
	expect(result.hasEmailDraft).toBe(true);
	expect(JSON.stringify(result)).not.toContain("secret example");
	expect(plan({ note: "Meeting" }).note).toBe("Meeting");
	expect(plan({ emailSubject: "Subject" }).hasEmailDraft).toBe(true);
});
it("never truncates a long note and omits only background when asked", () => {
	const f = { note: "Meeting", suffix: "III", background: "a".repeat(20001) };
	const result = plan(f);
	expect(result).toMatchObject({
		longNote: true,
		skip: false,
		canImport: false,
		problems: [{ field: "note", actual: result.note.length, limit: 20000 }],
	});
	expect(result.note).toContain(f.background);
	expect(plan(f, { longNotes: "omitBackground" })).toMatchObject({
		note: "Meeting\n— 名片快手 —\n後綴：III",
		canImport: true,
	});
	expect(plan(f, { longNotes: "skip" }).skip).toBe(true);
	expect(plan({ note: "a".repeat(20000) }, { longNotes: "skip" })).toMatchObject({
		longNote: false,
		skip: false,
		canImport: true,
	});
	expect(plan({ note: "a".repeat(20001) }, { longNotes: "omitBackground" }).canImport).toBe(false);
});
it("reports exact lengths at and over each edit limit", () => {
	for (const n of [0, 1]) {
		const result = plan(
			{
				fn: "a".repeat(500 + n),
				title: "a".repeat(500 + n),
				categories: Array.from({ length: 200 + n }, (_, i) => String(i).padEnd(60 + n, "a")).join(
					"、",
				),
				phones: Array.from({ length: 100 + n }, (_, i) => ({
					type: i ? "work" : "l".repeat(100 + n),
					value: i ? "1" : "v".repeat(2000 + n),
					ext: i ? "" : "x".repeat(20 + n),
				})),
				emails: Array.from({ length: 100 + n }, () => ({ type: "home", value: "one@example.org" })),
			},
			{ categories: "all" },
		);
		expect(result.canImport).toBe(!n);
		expect(result.problems).toHaveLength(n ? 209 : 0);
		for (const issue of result.problems) {
			expect.assert(issue.reason === "wallet_field_limit");
			expect(issue.actual).toBe(issue.limit + 1);
		}
	}
});
it("selects front, supplied crop and fractional corners including orientation fallback", () => {
	const whole = fullFrameQuad(1, 1);
	expect(plan({ displayIsOriginal: true, cropQuad }, {}, original, display).pictures).toEqual(
		expect.objectContaining({ front: original, corners: whole, suppliedCrop: null }),
	);
	expect(plan({ cropQuad }, {}, original).pictures).toMatchObject({
		front: original,
		corners: cropQuad,
		suppliedCrop: null,
	});
	expect(plan({ cropQuad }, {}, original, display).pictures).toMatchObject({
		front: original,
		corners: cropQuad,
		suppliedCrop: display,
		croppedOnly: false,
	});
	expect(plan({ fn: "One" }, {}, original, display).pictures).toMatchObject({
		suppliedCrop: display,
		corners: null,
	});
	expect(plan({ cropQuad }, {}, null, display).pictures).toMatchObject({
		front: display,
		corners: whole,
		suppliedCrop: null,
		croppedOnly: true,
	});
	expect(plan({ fn: "One" }).pictures).toMatchObject({
		front: null,
		corners: null,
		suppliedCrop: null,
	});
	expect(plan({ cropQuad }, {}, { ...original, orientation: 6 }, display).pictures).toMatchObject({
		orientationIgnored: true,
		corners: whole,
		suppliedCrop: null,
	});
	expect(plan({ cropQuad: whole }, {}, original).canImport).toBe(true);
	for (const cropQuad of [fullFrameQuad(1.1, 1), fullFrameQuad(0, 1), [...whole].reverse()])
		expect(plan({ cropQuad }, {}, original)).toMatchObject({
			canImport: false,
			reason: "wallet_corners",
		});
});
it("keys canonical source content independently from identity and owner choices", () => {
	const f = { fn: "One", createdAt, phones: [{ value: "555-0101", type: "work" }] };
	const base = plan(f, {}, original, display);
	expect(plan({ ...f, photoEnhanced: true }, {}, original, display).content).toBe(base.content);
	expect(base.identity).toMatch(/^[\w-]{8,100}$/);
	const reordered = plan(
		{
			phones: [{ type: "work", value: "555-0101" }],
			createdAt,
			fn: "One",
			emailBody: "Excluded",
			// An edit in the source app that changes no field is not new content.
			updatedAt: "2026-09-01T08:00:00Z",
		},
		{ useCreationDate: true },
		original,
		display,
	);
	expect(reordered).toMatchObject({ identity: base.identity, content: base.content });
	const edited = plan({ ...f, fn: "Two" }, {}, original, display);
	expect(edited.identity).toBe(base.identity);
	expect(edited.content).not.toBe(base.content);
	expect(plan(f, {}, original).content).not.toBe(base.content);
	expect(plan(f, {}, original).identity).toBe(base.identity);
	expect(plan(f, {}, null, display).identity).toBe(plan(f, {}, display).identity);
	expect(plan(f, {}, display).identity).not.toBe(base.identity);
	expect(plan({ ...f, createdAt: "2026-08-02T00:00:00Z" }, {}, original).identity).not.toBe(
		base.identity,
	);
	// Stored capture keys and creation records depend on these exact values on every installation.
	expect(base.identity).toBe("1IW7Ki0udNBc1DQ99gOb9gAVbgaODg7OXLmf2BSrTVM");
	expect(base.content).toBe("DNobCFiDp86-rd3goc_cbJMTI7pYCE1erZLzbn3m0fk");
	expect(plan(f).identity).not.toBe(plan({ ...f, fn: "Two" }).identity);
	expect(plan({ fn: "One" }, {}, original).identity).toBe(
		plan({ fn: "One" }, {}, display).identity,
	);
});

const localPair = { lastName: "測", firstName: "試" };
const englishPair = { givenNameEn: "Fictional", surnameEn: "Example" };
it.each([
	[
		{ ...localPair, ...englishPair, middleName: "中 Middle", prefix: "123" },
		"測試",
		"Fictional Example",
		"— 名片快手 —\n中間名：中 Middle\n前綴：123",
	],
	[{ ...localPair, ...englishPair, middleName: "Middle" }, "測試", "Fictional Middle Example", ""],
	[
		{ ...localPair, ...englishPair, middleName: "中", prefix: "小", suffix: "Jr." },
		"小 測試中",
		"Fictional Example Jr.",
		"",
	],
	[
		{ ...englishPair, middleName: "中", prefix: "小", suffix: "Jr." },
		"",
		"Fictional Example Jr.",
		"— 名片快手 —\n中間名：中\n前綴：小",
	],
	[
		{ ...localPair, middleName: "Middle", prefix: "Dr.", suffix: "君" },
		"測試 君",
		"",
		"— 名片快手 —\n中間名：Middle\n前綴：Dr.",
	],
	[{ ...localPair, givenNameEn: "One", middleName: "Two" }, "測試", "One Two", ""],
	[{ ...localPair, surnameEn: "Example", middleName: "Middle" }, "測試", "Middle Example", ""],
	[{ ...localPair, givenNameEn: "甲", surnameEn: "乙" }, "測試", "甲 乙", ""],
	[{ middleName: "Middle", suffix: "Jr." }, "", "", "— 名片快手 —\n中間名：Middle\n後綴：Jr."],
	[
		{ fn: "Printed", ...localPair, ...englishPair },
		"",
		"Printed",
		"— 名片快手 —\n姓氏：測\n名字：試\n英文姓氏：Example\n英文名字：Fictional",
	],
] as const)(
	"preserves explicit name sides and labels unplaced parts for %j",
	(fields, local, latin, note) => {
		const result = plan(fields);
		expect(result.draft.person.name).toEqual({ local, latin });
		expect(result.note).toBe(note);
		for (const part of Object.values(fields))
			expect([local, latin, note].join("\n")).toContain(part);
	},
);
