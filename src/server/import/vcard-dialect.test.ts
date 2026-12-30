import { expect, it } from "vitest";
import { contact, person, role } from "../../../test/helpers/person-detail.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { toVCards } from "../export/vcard.ts";
import { collectQrFacts } from "../extract/qr.ts";
import { parseQrPayload } from "../qr/payload.ts";
import { parseImportFile } from "./index.ts";

function read(...lines: string[]) {
	const text = [
		"BEGIN:VCARD",
		"VERSION:3.0",
		"FN;CHARSET=UTF-8:雲小星",
		...lines,
		"END:VCARD",
	].join("\r\n");
	return parseImportFile(Buffer.from(text)).contacts[0];
}

const number = "+1 (202)  555-0101";

it.each([
	[";ext=0", "0"],
	["  ;  ExT=0012345678", "0012345678"],
	[" ;ext=007", "007"],
	["; EXT=123", "123"],
])(
	"splits only the final bare TEL extension %s and keeps the printed number",
	(suffix, extension) => {
		expect(read(`TEL;TYPE=WORK:${number}${suffix}`)?.draft.sharedContacts).toMatchObject([
			{ kind: "phone", value: number, extension },
		]);
	},
);

it.each([
	";ext=",
	";ext=12a",
	";ext=x12",
	";ext=12345678901",
	";ext=1;foo=2",
	";foo=2;ext=1",
	";ext=1;ext=2",
	";ext=1;23",
	";ext= 123",
	";ext =123",
	";ext=123 ",
])("leaves malformed or compound TEL suffix %s intact", (suffix) => {
	const value = number + suffix;
	expect(read(`TEL:${value}`)?.draft.sharedContacts).toMatchObject([{ value, extension: "" }]);
});

it("does not turn a bare extension without a number into an empty TEL", () => {
	expect(read("TEL:;ext=123")?.draft.sharedContacts).toMatchObject([
		{ value: ";ext=123", extension: "" },
	]);
});

it("keeps URI, wait and label extensions and gives a bare suffix precedence over a conflicting label", () => {
	expect(
		read(
			"TEL:tel:%2B12025550101;ext=001;phone-context=example.org",
			"TEL:5550102;34",
			"item1.X-ABLabel:總機 分機 123",
			"item1.TEL:5550103",
			"item2.TEL:5550104;ext=004",
			"item2.X-ABLabel:客服 分機 987",
		)?.draft.sharedContacts,
	).toMatchObject([
		{ value: "+12025550101", extension: "001" },
		{ value: "5550102", extension: "34" },
		{ value: "5550103", extension: "123", label: "總機" },
		{ value: "5550104", extension: "004", label: "客服 分機 987" },
	]);
});

it("passes the split extension to the card QR reader", () => {
	const payload = parseQrPayload(`BEGIN:VCARD\nVERSION:3.0\nTEL:${number};ext=012\nEND:VCARD`);
	expect(collectQrFacts([payload]).phones).toEqual([
		{ kind: "phone", value: number, extension: "012" },
	]);
});

const english = [
	"X-COMPANY-ENGLISH-NAME:Cloud Loom",
	"X-DEPARTMENT-ENGLISH:Kites",
	"X-TITLE-ENGLISH:Pilot",
];
const notes = [
	{ label: "Company english name", value: "Cloud Loom" },
	{ label: "Department english", value: "Kites" },
	{ label: "Title english", value: "Pilot" },
];

it("fills one role from decoded English properties without consuming unrelated notes", () => {
	expect(
		read(
			"x-company-english-name;CHARSET=UTF-8:Cloud\\, Loom",
			"ORG:雲織;風箏部",
			"TITLE:試飛員",
			"X-DEPARTMENT-ENGLISH:Kites",
			"X-TITLE-ENGLISH:Pi",
			" lot",
			"NOTE:保留",
			"X-TAX-ID:fictional",
		),
	).toMatchObject({
		note: "保留",
		extras: [{ label: "Tax id", value: "fictional" }],
		draft: {
			identities: [
				{
					organization: bilingual("雲織", "Cloud, Loom"),
					department: bilingual("風箏部", "Kites"),
					titles: [bilingual("試飛員", "Pilot")],
				},
			],
		},
	});
});

it("creates one primary Latin-only role with aligned history and work details without ORG or TITLE", () => {
	expect(read(...english, "TEL;TYPE=WORK:5550101")).toMatchObject({
		extras: [],
		roles: [{ isCurrent: true, pastTitles: [] }],
		draft: {
			sharedContacts: [],
			identities: [
				{
					isPrimary: true,
					organization: bilingual("", "Cloud Loom"),
					department: bilingual("", "Kites"),
					titles: [bilingual("", "Pilot")],
					contacts: [{ value: "5550101" }],
				},
			],
		},
	});
});

it("fills missing ORG and missing TITLE independently", () => {
	expect(read("TITLE:試飛員", ...english)?.draft.identities).toMatchObject([
		{ organization: bilingual("", "Cloud Loom"), titles: [bilingual("試飛員", "Pilot")] },
	]);
	expect(read("ORG:雲織", "X-TITLE-ENGLISH:Pilot")?.draft.identities).toMatchObject([
		{ organization: bilingual("雲織"), titles: [bilingual("", "Pilot")] },
	]);
	expect(read("X-DEPARTMENT-ENGLISH:Kites")?.draft.identities).toMatchObject([
		{ organization: bilingual(), department: bilingual("", "Kites"), titles: [] },
	]);
});

it("keeps the original Latin spelling once despite case and surrounding spaces", () => {
	expect(
		read(
			"ORG: CLOUD loom ; kItEs ",
			"TITLE: PILOT ",
			...english.map((line) => `${line.replace(":", ":  ")} `),
		),
	).toMatchObject({
		extras: [],
		draft: {
			identities: [
				{
					organization: bilingual("", "CLOUD loom"),
					department: bilingual("", "kItEs"),
					titles: [bilingual("", "PILOT")],
				},
			],
		},
	});
});

it("leaves competing English spellings in the note and accepts identical repeats once", () => {
	expect(
		read("ORG:雲織", ...english, "X-TITLE-ENGLISH: pilot ", "X-COMPANY-ENGLISH-NAME:Sky Loom"),
	).toMatchObject({
		extras: [notes[0], { label: "Company english name", value: "Sky Loom" }],
		draft: { identities: [{ organization: bilingual("雲織"), titles: [bilingual("", "Pilot")] }] },
	});
});

it("respects an explicit local script designation on an owner card with identical English text", () => {
	expect(
		read(
			"VERSION:4.0",
			"PRODID:-//My Network//EN",
			"ORG;LANGUAGE=zh:Cloud Loom",
			"X-COMPANY-ENGLISH-NAME:cloud loom",
		),
	).toMatchObject({
		extras: [],
		draft: { identities: [{ organization: bilingual("Cloud Loom") }] },
	});
});

it("fills the empty English half of a complete My Network record and keeps its restored fields", () => {
	const source = person({
		identities: [
			role({
				organization: { id: "org-a", kind: "company", name: bilingual("雲織") },
				department: bilingual("風箏部"),
				titles: [{ id: "t1", title: bilingual("試飛員"), isCurrent: true, sourceCardId: null }],
			}),
		],
	});
	const text = toVCards([source], {
		version: "4.0",
		layout: "person",
		prefer: "local",
		productId: "-//My Network//EN",
	});
	expect(text).toContain("X-MYNETWORK-METADATA:");
	const edited = text.replace("END:VCARD", "X-COMPANY-ENGLISH-NAME:Sky Loom\r\nEND:VCARD");
	expect(parseImportFile(Buffer.from(edited)).contacts[0]).toMatchObject({
		extras: [],
		draft: {
			identities: [
				{
					organization: bilingual("雲織", "Sky Loom"),
					department: bilingual("風箏部"),
					titles: [bilingual("試飛員")],
				},
			],
		},
	});
});

it("preserves conflicting Latin halves as printed and keeps only the conflicts as labelled notes", () => {
	expect(
		read(
			"ORG:雲織 Sky Loom;風箏部",
			"TITLE:試飛員 Flyer",
			"X-ALIAS:Star",
			...english,
			"X-OTHER:End",
		),
	).toMatchObject({
		extras: [
			{ label: "Alias", value: "Star" },
			notes[0],
			notes[2],
			{ label: "Other", value: "End" },
		],
		draft: {
			identities: [
				{
					organization: bilingual("雲織", "Sky Loom"),
					department: bilingual("風箏部", "Kites"),
					titles: [bilingual("試飛員", "Flyer")],
				},
			],
		},
	});
	expect(
		read("ORG:雲織;Wings", "item1.X-DEPARTMENT-ENGLISH:Kites", "item1.X-ABLabel:Division")?.extras,
	).toEqual([{ label: "Division", value: "Kites" }]);
});

it("lists another program's properties before a PO box the address text could not hold", () => {
	expect(read("ADR;TYPE=WORK:PO Box 12;;1 Kite Way;Taipei;;;", "X-ALIAS:Star")?.extras).toEqual([
		{ label: "Alias", value: "Star" },
		{ label: "PO box", value: "PO Box 12" },
	]);
});

it.each([
	["ORG:雲織", "ORG:雲帆", "TITLE:試飛員"],
	["ORG:雲織", "TITLE:試飛員", "TITLE:設計師"],
	["ORG;ALTID=1:雲織", "ORG;ALTID=1:Sky", "TITLE:試飛員"],
	["ORG:雲織", "TITLE;ALTID=1:試飛員", "TITLE;ALTID=1:Flyer"],
	["PRODID:-//My Network//EN", "VERSION:4.0", "item1.ORG:雲織", "item2.TITLE:試飛員"],
])("keeps all English properties as notes for ambiguous roles (%s, %s, %s)", (...lines) => {
	const result = read(...lines, ...english);
	expect(result?.extras).toEqual(notes);
	expect(result?.draft.identities).toEqual(read(...lines)?.draft.identities);
});

it("does not guess between split titles or create a role from empty English text", () => {
	expect(read("ORG:雲織", "TITLE:試飛員 / 設計師", ...english)).toMatchObject({
		extras: [notes[2]],
		draft: {
			identities: [
				{
					organization: bilingual("雲織", "Cloud Loom"),
					titles: [bilingual("試飛員"), bilingual("設計師")],
				},
			],
		},
	});
	expect(read("X-TITLE-ENGLISH:   ")?.draft.identities).toEqual([]);
});

it("keeps 3.0 UTF-8 names, service labels, work details, composed addresses and both categories", () => {
	expect(
		read(
			"item1.TEL;TYPE=WORK:5550102",
			"item1.X-ABLabel:客服專線",
			"TEL;TYPE=WORK,FAX:5550103",
			"EMAIL;TYPE=INTERNET,WORK:cloud@example.org",
			"URL;TYPE=WORK:https://cloud.example.org",
			"ADR;TYPE=WORK:;某某大樓;忠孝東路四段547號10樓;信義區;台北市;110;台灣",
			"CATEGORIES:名片快手,客戶",
			"REV:20261201T090000Z",
		),
	).toMatchObject({
		tags: ["名片快手", "客戶"],
		extras: [],
		skipped: [],
		draft: {
			person: { name: bilingual("雲小星") },
			sharedContacts: [
				{ kind: "phone", label: "客服專線", value: "5550102" },
				{ kind: "fax", value: "5550103" },
				{ kind: "email", value: "cloud@example.org" },
				{ kind: "website", value: "https://cloud.example.org" },
				{ kind: "address", value: "台灣110台北市信義區忠孝東路四段547號10樓某某大樓" },
			],
		},
	});
});

for (const version of ["3.0", "4.0"] as const) {
	it.each(["label", "pause", "android"] as const)(
		`round trips a ${version} %s extension and the number`,
		(extension) => {
			const phone = contact("phone", "+12025550101", {
				identityId: null,
				extension: "007",
				label: "Desk",
			});
			const text = toVCards([person({ contacts: [phone] })], {
				version,
				layout: "person",
				prefer: "local",
				productId: "-//My Network//EN",
				extension,
			});
			expect(parseImportFile(Buffer.from(text)).contacts[0]?.draft.sharedContacts).toMatchObject([
				{ kind: "phone", value: phone.value, extension: phone.extension, label: phone.label },
			]);
		},
	);
}

it("uses a digits-only X-TAX-ID only on one role, even at a wrong length or checksum", () => {
	for (const value of ["０４５９ ５２-５７", "04595253", "045"]) {
		const line = `X-TAX-ID:${value}`;
		expect(read("ORG:Paper Kite", line)).toMatchObject({
			extras: [],
			draft: {
				identities: [
					{
						contacts: [
							{
								kind: "other",
								label: "統一編號",
								value: value.startsWith("０") ? "04595257" : value,
							},
						],
					},
				],
			},
		});
		for (const orgs of [[], ["ORG:Paper Kite", "ORG:Moon Boats"]])
			expect(read(...orgs, line)?.extras).toEqual([{ label: "Tax id", value }]);
	}
	// The number is the organisation's, whatever its line says about home.
	for (const line of ["X-TAX-ID;TYPE=HOME:04595257", "personal1.X-TAX-ID:04595257"])
		expect(read("ORG:Paper Kite", line)?.draft).toMatchObject({
			identities: [{ contacts: [{ kind: "other", label: "統一編號", value: "04595257" }] }],
			sharedContacts: [],
		});
	for (const value of ["TW04595257", "+88604595257", "04595257/10458575"])
		expect(
			read("ORG:Paper Kite", "item1.X-ABLabel:VAT", `item1.X-TAX-ID:${value}`)?.extras,
		).toEqual([{ label: "VAT", value }]);
	// A value marked as no longer used is left out and listed, like any other such detail.
	expect(read("ORG:Paper Kite", "X-TAX-ID;X-STATUS=RETIRED:04595257")).toMatchObject({
		extras: [],
		skipped: ["Retired other 04595257"],
		draft: { identities: [{ contacts: [] }] },
	});
});
