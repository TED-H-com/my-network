import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { contact, person, role, title } from "../../../test/helpers/person-detail.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { cardDraftSchema } from "../../shared/extraction.ts";
import { toCsv, toGoogleCsv } from "../export/csv.ts";
import { toVCards } from "../export/vcard.ts";
import { parseImportFile } from "./index.ts";

const street = "  110臺北市信義區信義路五段7號\r\n89樓 ";
const latin = ' 89F, "Tower" Taipei ';
const main = role({
	titles: [title("經理", "Manager"), title("顧問", "Advisor")],
	contacts: [
		contact("phone", "02 12345678", { extension: "42", normalized: "+886212345678" }),
		contact("email", "work@example.test"),
		contact("address", street, { valueLatin: latin }),
		contact("website", "https://example.test/a b"),
		contact("line", "@example"),
	],
});
const prior = role({
	id: "b",
	isPrimary: false,
	isCurrent: false,
	organization: { kind: "academic", id: "o", name: bilingual("大學", "University") },
	department: bilingual(),
	titles: [title("教授", "Professor", false)],
	contacts: [contact("fax", "55567", { identityId: "b", status: "retired" })],
});
const sample = person({
	identities: [main, prior],
	reading: "Wang Da Ming",
	nickname: "@Dave",
	note: '=a,"b"\n中文',
	tags: [
		{ id: "t", name: "朋友", source: "user", category: "custom" },
		{ id: "u", name: "Co-worker", source: "user", category: "custom" },
	],
	lastContactedDate: "2025-12-01",
	nextFollowupDate: "2026-01-01",
});
const expected = { name: sample.name, reading: sample.reading, nickname: sample.nickname };
const options = { prefer: "latin", layout: "person", productId: "-//My Network//1//EN" } as const;

it("reassembles nonadjacent native CSV rows, pairs scripts, reverses only neutralized cells, and restores dates", () => {
	const solo = person({
		id: "solo",
		name: bilingual("", "Jane"),
		contacts: [contact("email", "solo@example.test", { identityId: null })],
		note: "'+12345678",
	});
	const lines = toCsv([sample, solo]).split("\r\n");
	// A quoted address contains CRLF, so the primary row spans two lines.
	const [head, first, last, past, other] = lines;
	const file = parseImportFile(Buffer.from([head, first, last, other, past].join("\r\n")));
	expect(file).toMatchObject({ format: "my-network-csv", unmappedColumns: [], encoding: "utf-8" });
	expect(file.contacts).toMatchObject([
		{
			position: 1,
			note: sample.note,
			tags: ["朋友", "Co-worker"],
			lastContactedDate: sample.lastContactedDate,
			nextFollowupDate: sample.nextFollowupDate,
			skipped: [],
			draft: {
				person: expected,
				sharedContacts: [],
				identities: [
					{
						organization: main.organization?.name,
						organizationKind: "company",
						department: main.department,
						isPrimary: true,
						titles: main.titles.map((t) => t.title),
						contacts: [
							{ kind: "phone", value: "02 12345678", extension: "42" },
							{ kind: "email", value: "work@example.test" },
							{ kind: "address", value: street, valueLatin: latin },
							{ kind: "website", value: "https://example.test/a b" },
							{ kind: "line", value: "@example" },
						],
					},
					{
						organization: prior.organization?.name,
						organizationKind: "academic",
						department: bilingual(),
						isPrimary: false,
						titles: [bilingual("教授", "Professor")],
						contacts: [{ kind: "fax", value: "55567" }],
					},
				],
			},
		},
		{
			position: 2,
			note: solo.note,
			draft: {
				person: { name: solo.name },
				identities: [],
				sharedContacts: [{ kind: "email", value: "solo@example.test" }],
			},
		},
	]);
});

it("reads native lists and keeps personal details separate from the primary row", () => {
	const value = person({
		identities: [
			role({ contacts: [contact("mobile", "0911111111"), contact("email", "a@b.test")] }),
		],
		contacts: [
			contact("mobile", "0922222222", { identityId: null }),
			contact("email", "b@a.test", { identityId: null }),
			contact("other", "id:42", { identityId: null }),
		],
	});
	const file = parseImportFile(Buffer.from(toCsv([value])));
	expect(file.contacts[0]?.draft.identities[0]?.contacts.map((c) => c.value)).toEqual([
		"0911111111",
		"a@b.test",
	]);
	expect(file.contacts[0]?.draft.sharedContacts.map((c) => c.value)).toEqual([
		"0922222222",
		"b@a.test",
		"id:42",
	]);
});

it.each(["local", "latin"] as const)("reads Google CSV with %s first", (prefer) => {
	const value = person({
		...sample,
		identities: [main],
		contacts: [contact("email", "home@example.test", { identityId: null })],
	});
	const file = parseImportFile(Buffer.from(toGoogleCsv([value], { prefer, language: "en" })));
	expect(file.format).toBe("google-csv");
	expect(file.unmappedColumns).toEqual([]);
	const addresses =
		prefer === "local"
			? [{ value: street }, { valueLatin: latin }]
			: [{ valueLatin: latin }, { value: street }];
	expect(file.contacts).toMatchObject([
		{
			tags: ["朋友", "Co-worker"],
			note: `${sample.note}\n\nLast contacted: 2025-12-01\nNext follow-up: 2026-01-01\n\nline: @example`,
			draft: {
				person: expected,
				sharedContacts: [{ kind: "email", value: "home@example.test" }],
				identities: [
					{
						organization: main.organization?.name,
						department: main.department,
						titles: main.titles.map((t) => t.title),
						contacts: [
							{ kind: "email", value: "work@example.test" },
							{ kind: "phone", value: "+886212345678", extension: "42" },
							...addresses,
							{ kind: "website", value: "https://example.test/a b" },
						],
					},
				],
			},
		},
	]);
});

it.each(["label", "pause", "android"] as const)(
	"restores complete vCard role groups, history indicators, dates and %s extensions",
	(extension) => {
		const accounts = [
			"line",
			"telegram",
			"wechat",
			"whatsapp",
			"facebook",
			"instagram",
			"linkedin",
			"x",
			"other",
		] as const;
		const empty = role({
			id: "c",
			isPrimary: false,
			organization: null,
			department: bilingual(),
			titles: [],
			contacts: [contact("mobile", "0912345678", { identityId: "c" })],
		});
		const value = person({
			...sample,
			identities: [prior, main, empty],
			contacts: accounts.map((kind) =>
				contact(kind, "@test", { identityId: null, label: "Account" }),
			),
		});
		const input = toVCards([value], { ...options, version: "4.0", extension });
		const file = parseImportFile(Buffer.from(input));
		const first = file.contacts[0];
		expect(cardDraftSchema.safeParse(first?.draft).success).toBe(true);
		expect(first).toMatchObject({
			tags: ["朋友", "Co-worker"],
			lastContactedDate: sample.lastContactedDate,
			nextFollowupDate: sample.nextFollowupDate,
			skipped: [],
			draft: {
				person: expected,
				sharedContacts: accounts.map((kind) => ({ kind, value: "@test", label: "Account" })),
				identities: [
					{
						organization: main.organization?.name,
						department: main.department,
						isPrimary: true,
						titles: main.titles.map((t) => t.title),
						contacts: [
							{ kind: "phone", value: "02 12345678", extension: "42", label: "" },
							{ kind: "email", value: "work@example.test" },
							{ kind: "address", value: street, valueLatin: latin },
							{ kind: "website", value: "https://example.test/a b" },
							{ kind: "line", value: "@example" },
						],
					},
					{
						organization: bilingual(),
						isPrimary: false,
						titles: [],
						contacts: [{ kind: "mobile", value: "0912345678" }],
					},
					{
						organization: prior.organization?.name,
						isPrimary: false,
						titles: [bilingual("教授", "Professor")],
						contacts: [{ kind: "fax", value: "55567" }],
					},
				],
			},
		});
		expect(first?.note).toBe(sample.note);
	},
);

it("reads the address-book vCard's combined titles and generated note", () => {
	const file = parseImportFile(
		Buffer.from(toVCards([sample], { ...options, version: "3.0", language: "en" })),
	);
	const row = file.contacts[0];
	expect(row?.draft.person).toEqual(expected);
	expect(row?.draft.identities[0]?.titles).toEqual(main.titles.map((t) => t.title));
	expect(row?.roles).toEqual([active, { ...active, isCurrent: false, pastTitles: [0] }]);
	// Everything the export added to the note has gone back where it came from.
	expect(row?.note).toBe(sample.note);
	expect(row?.lastContactedDate).toBe(sample.lastContactedDate);
	expect(row?.nextFollowupDate).toBe(sample.nextFollowupDate);
});

it.each(["zh-TW", "en"] as const)(
	"recovers additional and former roles in the %s owner summary",
	(language) => {
		const secondary = role({
			id: "d",
			isPrimary: false,
			organization: { id: "school", name: bilingual("中學", "School"), kind: "academic" },
			contacts: [contact("email", "school@example.test", { identityId: "d" })],
		});
		const value = person({ ...sample, identities: [main, secondary, prior] });
		const file = parseImportFile(
			Buffer.from(toVCards([value], { ...options, version: "3.0", language })),
		);
		expect(file.contacts[0]?.draft.identities).toMatchObject([
			{ organization: main.organization?.name, isPrimary: true },
			{
				organization: secondary.organization?.name,
				isPrimary: false,
				contacts: [{ kind: "email", value: "school@example.test" }],
			},
			{
				organization: prior.organization?.name,
				isPrimary: false,
				titles: [bilingual("教授", "Professor")],
			},
		]);
		expect(file.contacts[0]?.skipped).toEqual([]);
		expect(file.contacts[0]?.roles).toEqual([
			active,
			active,
			{ ...active, isCurrent: false, pastTitles: [0] },
		]);
		// The main role's details, the address in both its scripts as one.
		expect(file.contacts[0]?.draft.identities[0]?.contacts).toEqual([
			{ kind: "phone", value: "+886212345678", extension: "42", label: "", valueLatin: "" },
			{ kind: "email", value: "work@example.test", extension: "", label: "", valueLatin: "" },
			{
				kind: "address",
				value: street.replace("\r\n", "\n"),
				valueLatin: latin,
				extension: "",
				label: "",
			},
			{
				kind: "website",
				value: "https://example.test/a%20b",
				extension: "",
				label: "",
				valueLatin: "",
			},
		]);
		expect(file.contacts[0]?.draft.identities[1]?.contacts).toEqual([
			{ kind: "email", value: "school@example.test", extension: "", label: "", valueLatin: "" },
		]);
		expect(file.contacts[0]?.draft.sharedContacts).toEqual([
			{
				kind: "website",
				value: "https://line.me/R/ti/p/%40example",
				extension: "",
				label: "LINE",
				valueLatin: "",
			},
		]);
		expect(file.contacts[0]?.note).toBe(sample.note);
	},
);

it.each(["zh-TW", "en"] as const)(
	"restores each role's period and remark from the %s address-book summary",
	(language) => {
		const current = role({ ...main, startDate: "2020-01-01", note: "每週三在新竹\n\nWednesdays" });
		const open = role({
			id: "e",
			isPrimary: false,
			organization: { id: "club", kind: "association", name: bilingual("同學會", "") },
			department: bilingual(),
			titles: [],
			endDate: "2030-06-30",
		});
		const old = role({ ...prior, startDate: "2010-01-01", endDate: "2019-12-31", note: "Board" });
		const value = person({ ...sample, identities: [current, open, old] });
		const row = parseImportFile(
			Buffer.from(toVCards([value], { ...options, version: "3.0", language })),
		).contacts[0];
		expect(row?.draft.identities.map((r) => r.organization)).toEqual([
			main.organization?.name,
			bilingual("同學會", ""),
			prior.organization?.name,
		]);
		expect(row?.roles).toEqual([
			// A remark with an empty line in it, and the roles written after it.
			{ ...active, startDate: "2020-01-01", note: current.note },
			{ ...active, endDate: "2030-06-30" },
			{
				...active,
				isCurrent: false,
				startDate: "2010-01-01",
				endDate: "2019-12-31",
				note: "Board",
				pastTitles: [0],
			},
		]);
		expect(row?.note).toBe(sample.note);
	},
);

it.each([
	["zh-TW", "local"],
	["en", "latin"],
] as const)(
	"takes each role's period and remark back out of the note of a %s complete card, %s script first",
	(language, prefer) => {
		const current = role({ ...main, startDate: "2020-01-01", note: "每週三在新竹\nWednesdays" });
		const old = role({ ...prior, startDate: "2010-01-01", note: "Board" });
		const open = role({
			id: "e",
			isPrimary: false,
			organization: null,
			department: bilingual("志工隊", ""),
			titles: [],
			endDate: "2030-06-30",
		});
		const untitled = role({
			id: "f",
			isPrimary: false,
			organization: null,
			department: bilingual(),
			titles: [title("顧問", "Advisor"), title("講師", "", false)],
			startDate: "2024-03-01",
		});
		const ended = role({
			id: "g",
			isPrimary: false,
			isCurrent: false,
			organization: null,
			department: bilingual(),
			titles: [title("理事", "Director", false)],
			startDate: "2001-01-01",
			endDate: "2002-12-31",
		});
		const value = person({
			...sample,
			identities: [current, open, untitled, old, ended],
			nextFollowupNote: "約吃飯\n帶名片",
		});
		const row = parseImportFile(
			Buffer.from(toVCards([value], { ...options, prefer, version: "4.0", language })),
		).contacts[0];
		expect(row?.roles).toEqual([
			{ ...active, startDate: "2020-01-01", note: current.note },
			// Named by its department where it has no organisation,
			{ ...active, endDate: "2030-06-30" },
			// and by the titles held in it where it has neither: all of them once it has ended.
			{ ...active, startDate: "2024-03-01", pastTitles: [1] },
			{ ...active, isCurrent: false, startDate: "2010-01-01", note: "Board", pastTitles: [0] },
			{
				...active,
				isCurrent: false,
				startDate: "2001-01-01",
				endDate: "2002-12-31",
				pastTitles: [0],
			},
		]);
		expect(row?.nextFollowupNote).toBe(value.nextFollowupNote);
		expect(row?.note).toBe(sample.note);
	},
);

it("reads the titles of an address-book card of its own as a list, whatever their script", () => {
	const value = person({
		identities: [role({ titles: [title("", "Manager"), title("", "Advisor")] })],
	});
	const row = parseImportFile(Buffer.from(toVCards([value], { ...options, version: "3.0" })))
		.contacts[0];
	expect(row?.draft.identities[0]?.titles).toEqual([
		bilingual("", "Manager"),
		bilingual("", "Advisor"),
	]);
});

it("keeps the addresses of two roles of a complete card apart, though one line follows the other", () => {
	const first = role({ titles: [], contacts: [contact("address", "台北市信義區松仁路1號")] });
	const second = role({
		id: "b",
		isPrimary: false,
		organization: { kind: "company", id: "o", name: bilingual("乙", "") },
		department: bilingual(),
		titles: [],
		contacts: [contact("address", "", { identityId: "b", valueLatin: "2 Other Rd., Taipei" })],
	});
	const row = parseImportFile(
		Buffer.from(
			toVCards([person({ identities: [first, second] })], { ...options, version: "4.0" }),
		),
	).contacts[0];
	expect(
		row?.draft.identities.map((entry) => entry.contacts.map((c) => [c.value, c.valueLatin])),
	).toEqual([[["台北市信義區松仁路1號", ""]], [["", "2 Other Rd., Taipei"]]]);
});

it("leaves a period in the note when two roles go by the name it gives, or it says nothing", () => {
	const first = role({ startDate: "2020-01-01" });
	const second = role({
		id: "s",
		isPrimary: false,
		department: bilingual("業務", "Sales"),
		endDate: "2031-01-01",
	});
	const text = toVCards([person({ identities: [first, second] })], {
		...options,
		version: "4.0",
		language: "en",
	});
	const lines = [
		"Role period (Example Co.): 2020-01-01 to present",
		"Role period (Example Co.): ? to 2031-01-01",
	];
	const current = parseImportFile(Buffer.from(text)).contacts[0];
	expect(current?.roles).toEqual([
		{ ...active, startDate: first.startDate },
		{ ...active, endDate: second.endDate },
	]);
	expect(current?.note).toBe("");
	// Before structured history, the reader could only use unambiguous names.
	const legacy = (vcf: string) =>
		vcf.replace(/^X-MYNETWORK-METADATA:.*(?:\r\n .*)*\r\n/gm, "").replace("summary.NOTE:", "NOTE:");
	const row = parseImportFile(Buffer.from(legacy(text))).contacts[0];
	expect(row?.roles).toEqual([active, active]);
	expect(row?.note).toBe(lines.join("\n"));

	const alone = toVCards([person({ identities: [first] })], {
		...options,
		version: "4.0",
		language: "en",
	});
	const read = (note: string) =>
		parseImportFile(Buffer.from(legacy(alone).replace(/NOTE:.*\r\n/, `NOTE:${note}\r\n`)))
			.contacts[0];
	// As written, then with each thing that makes it something else.
	expect(read("Role period (Example Co.): 2020-01-01 to present")).toMatchObject({
		note: "",
		roles: [{ ...active, startDate: "2020-01-01" }],
	});
	for (const note of [
		"Role period (Example Co.): last year to present",
		"Role period (Example Co.): ? to ?",
		"Role period (Example Co.): 2020-01-01 to 至今",
		"Role period (Elsewhere): 2020-01-01 to present",
		// Nothing of the owner's is replaced by what a note says.
		"Role period (Example Co.): 2020-01-01 to present\\nRole period (Example Co.): 2021-01-01 to present",
		"Role note (Example Co.): one\\nRole note (Example Co.): two",
	]) {
		const kept = read(note);
		const text = note.replaceAll("\\n", "\n");
		expect(kept?.note).toBe(text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : text);
	}
});

it("keeps a number of the person's own away from a role, unless the card shows a single one held now", () => {
	const mobile = contact("mobile", "0912345678", { identityId: null });
	const read = (identities: (typeof main)[]) =>
		parseImportFile(
			Buffer.from(
				toVCards([person({ identities, contacts: [mobile] })], { ...options, version: "3.0" }),
			),
		).contacts[0]?.draft;
	const past = read([prior]);
	expect(past?.identities).toMatchObject([
		{ organization: prior.organization?.name, contacts: [] },
	]);
	expect(past?.sharedContacts).toMatchObject([{ kind: "mobile", value: "0912345678" }]);
	const several = read([role(), prior]);
	expect(several?.identities.map((r) => r.contacts)).toEqual([[], []]);
	expect(several?.sharedContacts).toMatchObject([{ kind: "mobile", value: "0912345678" }]);
	// One organisation on the card, as on anyone's: the number on it is that role's.
	const single = read([role()]);
	expect(single?.identities).toMatchObject([
		{ contacts: [{ kind: "mobile", value: "0912345678" }] },
	]);
	expect(single?.sharedContacts).toEqual([]);
});

const active = { isCurrent: true, startDate: null, endDate: null, note: "", pastTitles: [] };

it("round trips native role history, separate notes, paired lists and personal ownership", () => {
	const old = role({
		...prior,
		startDate: "2016-02-01",
		endDate: "2021-05-01",
		note: "=Board\nAlumni",
		contacts: [...prior.contacts, contact("email", "past@example.test", { identityId: "b" })],
	});
	const current = role({
		titles: [
			title("經理", "Manager"),
			title("前任", "Lead", false),
			title("", "Advisor"),
			title("顧問", ""),
		],
		contacts: [
			contact("email", "work@example.test"),
			contact("address", "台北; 八樓"),
			contact("address", "", { valueLatin: latin }),
		],
	});
	const value = person({
		...sample,
		identities: [old, current],
		nextFollowupNote: "@Invite\nLunch",
		contacts: [contact("email", "home@example.test", { identityId: null })],
	});
	const csv = toCsv([value]);
	expect(csv.includes("55567")).toBe(true);
	const row = parseImportFile(Buffer.from(csv)).contacts[0];
	expect(row?.note).toBe(value.note);
	expect(row?.nextFollowupNote).toBe(value.nextFollowupNote);
	expect(row?.roles).toEqual([
		{
			isCurrent: false,
			startDate: old.startDate,
			endDate: old.endDate,
			note: old.note,
			pastTitles: [0],
		},
		{ ...active, pastTitles: [1] },
	]);
	expect(row?.roles.length).toBe(row?.draft.identities.length);
	expect(row?.draft.identities.map((r) => r.isPrimary)).toEqual([false, true]);
	expect(row?.draft.identities.map((r) => r.titles)).toEqual([
		[bilingual("教授", "Professor")],
		[
			bilingual("經理", "Manager"),
			bilingual("前任", "Lead"),
			bilingual("", "Advisor"),
			bilingual("顧問", ""),
		],
	]);
	const email = (value: string) => ({
		kind: "email",
		label: "",
		value,
		valueLatin: "",
		extension: "",
	});
	expect(row?.draft.identities[0]?.contacts).toEqual([
		{ ...email("55567"), kind: "fax" },
		email("past@example.test"),
	]);
	expect(row?.draft.identities[1]?.contacts).toEqual([
		email("work@example.test"),
		{ kind: "address", label: "", value: "台北; 八樓", valueLatin: "", extension: "" },
		{ kind: "address", label: "", value: "", valueLatin: latin, extension: "" },
	]);
	expect(row?.draft.sharedContacts).toEqual([email("home@example.test")]);
	expect(row?.skipped).toEqual([]);
});

it("aligns complete vCard history with sorted roles and leaves literal title separators alone", () => {
	const current = role({ titles: [title("", "Lead / Chair"), title("", "Advisor", false)] });
	const ended = role({
		id: "z",
		organization: null,
		department: bilingual(),
		titles: [],
		isCurrent: false,
		isPrimary: false,
	});
	const input = toVCards([person({ identities: [current, prior, ended] })], {
		...options,
		version: "4.0",
	});
	const row = parseImportFile(Buffer.from(input)).contacts[0];
	expect(row?.draft.identities[0]?.titles).toEqual([
		bilingual("", "Lead / Chair"),
		bilingual("", "Advisor"),
	]);
	expect(row?.roles).toEqual([
		{ ...active, pastTitles: [1] },
		{ ...active, isCurrent: false, pastTitles: [0] },
		{ ...active, isCurrent: false },
	]);
	expect(row?.draft.identities[1]?.contacts).toMatchObject([{ kind: "fax", value: "55567" }]);
	expect(row?.skipped).toEqual([]);
});

it.each(["en", "zh-TW"] as const)(
	"consumes only valid %s relationship lines and removes empty paragraphs",
	(language) => {
		const value = person({
			...sample,
			identities: [],
			nextFollowupNote: "Call next week",
			note: "First\n\nLast contacted: 2026-02-30\n  Next follow-up: 2026-01-01\nTail",
		});
		for (const version of ["3.0", "4.0"] as const) {
			const row = parseImportFile(Buffer.from(toVCards([value], { ...options, version, language })))
				.contacts[0];
			expect(row?.lastContactedDate).toBe(value.lastContactedDate);
			expect(row?.nextFollowupDate).toBe(value.nextFollowupDate);
			expect(row?.nextFollowupNote).toBe(value.nextFollowupNote);
			expect(row?.note).toBe(value.note);
		}
	},
);

it("keeps role metadata aligned for all third-party formats", () => {
	for (const [format, input] of [
		["google-csv", "First Name,Organization Name\nAda,Lab"],
		["outlook-csv", "First Name,Company,Business Phone\nAda,Lab,123"],
		["generic-csv", "Name,Company\nAda,Lab"],
		["vcard", "BEGIN:VCARD\nFN:Ada\nORG:Lab\nEND:VCARD"],
	] as const) {
		const file = parseImportFile(Buffer.from(input));
		const row = file.contacts[0];
		expect(file.format).toBe(format);
		expect(row?.roles).toEqual([active]);
		expect(row?.roles.length).toBe(row?.draft.identities.length);
	}
});

it("recovers past titles and subsequent roles after a multiline 3.0 role remark", () => {
	const current = role({
		note: "First line\nSecond line",
		titles: [title("助理", "Assistant", false), title("主管", "Director")],
	});
	const input = toVCards([person({ identities: [current, prior] })], {
		...options,
		version: "3.0",
		language: "en",
	});
	const row = parseImportFile(Buffer.from(input)).contacts[0];
	expect(row?.roles).toEqual([
		{ ...active, note: current.note, pastTitles: [0] },
		{ ...active, isCurrent: false, pastTitles: [0] },
	]);
	expect(row?.draft.identities[0]?.titles).toEqual(current.titles.map((t) => t.title));
	expect(row?.note).toBe("");
});

it("restores a 3.0 primary role with only a past title and no visible ORG or TITLE", () => {
	const current = role({
		organization: null,
		department: bilingual(),
		titles: [title("", "Lead", false)],
	});
	const input = toVCards([person({ identities: [current] })], { ...options, version: "3.0" });
	const row = parseImportFile(Buffer.from(input)).contacts[0];
	expect(row?.roles).toEqual([{ ...active, pastTitles: [0] }]);
	expect(row?.draft.identities[0]?.titles).toEqual([bilingual("", "Lead")]);
});

it.each(["en", "zh-TW"] as const)(
	"keeps a department-only final role and its full %s multiline remark",
	(language) => {
		const last = role({
			id: "b",
			organization: null,
			department: bilingual("志工隊", "Volunteers"),
			titles: [],
			isPrimary: false,
			note: "First\n\nLast\n  Indented",
		});
		const value = person({ ...sample, identities: [main, last] });
		const text = toVCards([value], { ...options, version: "3.0", language });
		expect(text).not.toContain("X-MYNETWORK");
		const row = parseImportFile(Buffer.from(text)).contacts[0];
		expect(row?.draft.identities[1]).toMatchObject({
			organization: bilingual(),
			department: last.department,
		});
		expect(row?.roles[1]?.note).toBe(last.note);
		expect(row?.note).toBe(value.note);
		expect(row?.nextFollowupDate).toBe(value.nextFollowupDate);
	},
);

it("keeps adjacent single-script streets apart from each other and a bilingual 3.0 address", () => {
	const contacts = [
		contact("address", "台北市1號"),
		contact("address", "", { valueLatin: "2 Other Road" }),
		contact("address", "高雄市3號", { valueLatin: "3 Third St" }),
	];
	const value = person({ identities: [role({ contacts })] });
	const row = parseImportFile(Buffer.from(toVCards([value], { ...options, version: "3.0" })))
		.contacts[0];
	expect(
		row?.draft.identities[0]?.contacts.map(({ value, valueLatin }) => [value, valueLatin]),
	).toEqual(contacts.map((c) => [c.value, c.valueLatin]));
});

it("splits Latin titles on the Google export template and keeps a third-party job title whole", () => {
	const titles = [title("", "Manager"), title("", "Advisor")];
	const value = person({ identities: [role({ titles })] });
	const read = (csv: string) =>
		parseImportFile(Buffer.from(csv)).contacts[0]?.draft.identities[0]?.titles;
	expect(read(toGoogleCsv([value], { prefer: "latin" }))).toEqual(titles.map((t) => t.title));
	expect(read("First Name,Organization Title\nAda,Sales / Marketing Manager")).toEqual([
		bilingual("", "Sales / Marketing Manager"),
	]);
});

it("requires a single My Network PRODID and 4.0 before reading transfer metadata", () => {
	const card = toVCards([person({ identities: [prior], nextFollowupNote: "Reminder" })], {
		...options,
		version: "4.0",
	});
	const product = `PRODID:${options.productId}`;
	const read = (text: string) => parseImportFile(Buffer.from(text)).contacts[0];
	expect(read(card)?.nextFollowupNote).toBe("Reminder");
	for (const changed of [
		card.replace(product, ""),
		card.replace(product, "PRODID:-//Other My Network//1//EN"),
		card.replace(product, `${product}\r\nPRODID:Other`),
		card.replace("VERSION:4.0", "VERSION:3.0"),
		card.replace('{"version":1', '{"version":2'),
	]) {
		const row = read(changed);
		expect(row?.native).toBeUndefined();
		expect(row?.skipped).toContain("Retired fax 55567");
	}
	expect(read(card.replace("David Wang", "David Li"))?.draft.person.name.latin).toBe("David Li");
});

it.each(["4.0", "csv"] as const)(
	"preserves %s literal lists, point state, tag categories and exact title order",
	(format) => {
		const titles = [
			title("—", "Lead / Chair", false),
			title("評議 / 顧問", ""),
			title("", "Advisor", false),
		];
		const addresses = [
			contact("address", "南區 ::: 1號", { label: "HomePage", valueLatin: "South ::: 1" }),
		];
		const value = person({
			nickname: "'=literal",
			note: "Last contacted: 2025-01-01",
			nextFollowupNote: "Meet\n\nAfter lunch",
			identities: [role({ ...prior, isPrimary: true, titles, contacts: addresses })],
			contacts: [
				contact("other", "a; b", { identityId: null, status: "retired", label: "Old" }),
				contact("wechat", "a; b", { identityId: null, isPrimary: true }),
			],
			tags: [
				{ id: "a", category: "relationship", name: "starred", source: "user" },
				{ id: "b", category: "custom", name: "a; b", source: "user" },
			],
		});
		const bytes = Buffer.from(
			format === "csv" ? toCsv([value]) : toVCards([value], { ...options, version: "4.0" }),
		);
		const row = parseImportFile(bytes).contacts[0];
		expect(row?.skipped).toEqual([]);
		expect(row?.draft.person.nickname).toBe(value.nickname);
		expect(row?.note).toBe(value.note);
		expect(row?.lastContactedDate).toBeNull();
		expect(row?.nextFollowupNote).toBe(value.nextFollowupNote);
		expect(row?.draft.tags).toEqual(value.tags.map(({ category, name }) => ({ category, name })));
		expect(row?.roles[0]?.pastTitles).toEqual([0, 2]);
		expect(row?.draft.identities[0]).toMatchObject({
			isPrimary: true,
			organizationKind: "academic",
			titles: titles.map((t) => t.title),
			contacts: [{ value: "南區 ::: 1號", valueLatin: "South ::: 1", label: "HomePage" }],
		});
		expect(
			row?.draft.sharedContacts.map((point) => ({ ...point, ...row.native?.get(point) })),
		).toMatchObject([
			{ kind: "other", value: "a; b", status: "retired", label: "Old" },
			{ kind: "wechat", value: "a; b", status: "active", isPrimary: true },
		]);
	},
);

const tax = contact("other", "04595257", { label: "統一編號" });
const kite = role({ contacts: [tax, contact("email", "kite@example.test", { isPrimary: true })] });
it.each(["3.0", "4.0"] as const)("round trips one and several roles in vCard %s", (version) => {
	const value = person({
		identities: [
			kite,
			role({
				id: "b",
				isPrimary: false,
				organization: { id: "org-b", name: bilingual("紙鳶測試社"), kind: "company" },
			}),
		],
	});
	const write = (layout: "identity" | "person") =>
		toVCards([value], { ...options, layout, version });
	const separate = write("identity");
	expect(separate).toContain("X-TAX-ID:04595257");
	// A phone shows a note and not this property, so the address-book card says it twice.
	expect(separate.match(/04595257/g)).toHaveLength(version === "3.0" ? 2 : 1);
	if (version === "3.0") expect(separate).toContain("NOTE:統一編號: 04595257\r\n");
	const [single] = parseImportFile(Buffer.from(separate)).contacts;
	expect(single?.draft.identities[0]?.contacts).toMatchObject([
		{ kind: "other", label: tax.label, value: tax.value },
		{ kind: "email", value: "kite@example.test" },
	]);
	expect(single).toMatchObject({ note: "", extras: [] });
	const together = write("person");
	expect(together).not.toContain("X-TAX-ID");
	const row = parseImportFile(Buffer.from(together)).contacts[0];
	expect(row?.draft.identities).toHaveLength(2);
	if (version === "3.0") {
		expect(together).toContain("統一編號: 04595257");
		expect(row?.note).toContain("統一編號: 04595257");
	} else {
		// The complete card keeps the detail on its role and adds no readable copy.
		expect(together.match(/04595257/g)).toHaveLength(1);
		expect(row?.note).toBe("");
		expect(row?.draft.identities[0]?.contacts[0]).toMatchObject({
			kind: "other",
			label: tax.label,
			value: tax.value,
		});
	}
});
it("takes the readable tax ID out of the note of its own 3.0 card only", () => {
	// The owner's line names a number that another detail of the role also holds.
	const desk = contact("phone", "10458575", { label: "Desk" });
	const value = person({
		identities: [role({ contacts: [...kite.contacts, desk] })],
		note: "Met at the fair\n統一編號: 10458575",
	});
	const text = toVCards([value], { ...options, version: "3.0" });
	expect(text).toContain("X-TAX-ID:04595257");
	const read = (file: string) => parseImportFile(Buffer.from(file)).contacts[0];
	// The owner's own line about another number stays; the copy of this card's number goes.
	expect(read(text)?.note).toBe("Met at the fair\n統一編號: 10458575");
	// Another program's file keeps every line it wrote.
	const foreign = text.replace(/PRODID:[^\r]+\r\n/, "");
	expect(foreign).not.toBe(text);
	expect(read(foreign)?.note).toBe("Met at the fair\n統一編號: 10458575\n\n統一編號: 04595257");
	expect(read(foreign)?.draft.identities[0]?.contacts[0]).toMatchObject({
		label: tax.label,
		value: tax.value,
	});
});
it("leaves the readable line alone when its own 3.0 card names no role to put the number on", () => {
	const unnamed = role({
		organization: { id: "o1", kind: "other", name: bilingual() },
		department: bilingual(),
		titles: [],
		contacts: [tax],
	});
	const text = toVCards([person({ identities: [unnamed], note: "Hello" })], {
		...options,
		version: "3.0",
	});
	expect(text).toContain("X-TAX-ID:04595257");
	expect(parseImportFile(Buffer.from(text)).contacts[0]).toMatchObject({
		note: "Hello\n\n統一編號: 04595257",
		extras: [],
		draft: { identities: [], sharedContacts: [] },
	});
});
it("leaves the number in the note when its own 3.0 card also lists a past role", () => {
	const past = role({
		id: "b",
		isPrimary: false,
		isCurrent: false,
		organization: { id: "org-b", name: bilingual("紙鳶測試社"), kind: "company" },
	});
	const text = toVCards([person({ identities: [kite, past] })], { ...options, version: "3.0" });
	// The card shows one role, so it carries the property. The reader finds two roles in the note.
	expect(text).toContain("X-TAX-ID:04595257");
	const row = parseImportFile(Buffer.from(text)).contacts[0];
	expect(row).toMatchObject({ note: "統一編號: 04595257", extras: [] });
	expect(row?.draft.identities.map((r) => r.contacts.map((c) => c.kind))).toEqual([["email"], []]);
});
it.each(["3.0", "4.0"] as const)(
	"keeps a tax-labelled detail of the person off the role in vCard %s",
	(version) => {
		const shared = contact("other", tax.value, { label: tax.label, identityId: null });
		const value = person({ identities: [role({ contacts: [] })], contacts: [shared] });
		const text = toVCards([value], { ...options, version });
		expect(text).not.toContain("X-TAX-ID");
		const row = parseImportFile(Buffer.from(text)).contacts[0];
		expect(row?.draft.identities.map((r) => r.contacts)).toEqual([[]]);
		// The address-book card keeps such a detail as a readable line; the complete card keeps it whole.
		expect(row?.note).toBe(version === "3.0" ? "統一編號: 04595257" : "");
		expect(row?.draft.sharedContacts).toMatchObject(
			version === "3.0" ? [] : [{ kind: "other", label: tax.label, value: tax.value }],
		);
	},
);
it.each([
	["retired", { status: "retired" }, { status: "retired", isPrimary: false }],
	["preferred", { isPrimary: true }, { status: "active", isPrimary: true }],
] as const)("keeps a %s tax ID as it was in vCard 4.0", (_name, state, expected) => {
	const value = person({
		identities: [role({ contacts: [contact("other", tax.value, { label: tax.label, ...state })] })],
	});
	const row = parseImportFile(Buffer.from(toVCards([value], { ...options, version: "4.0" })))
		.contacts[0];
	const [point] = row?.draft.identities[0]?.contacts ?? [];
	expect(point).toMatchObject({ kind: "other", label: tax.label, value: tax.value });
	expect(point && row?.native?.get(point)).toEqual(expected);
});
it("keeps a labelled tax detail in native CSV and in Google CSV Notes", () => {
	const source = [person({ identities: [kite] })];
	expect(
		parseImportFile(Buffer.from(toCsv(source))).contacts[0]?.draft.identities[0]?.contacts[0],
	).toMatchObject({ kind: "other", label: tax.label, value: tax.value });
	expect(
		parseImportFile(Buffer.from(toGoogleCsv(source, { prefer: "local" }))).contacts[0]?.note,
	).toContain("other (統一編號): 04595257");
});
it.each(["公司", "住家", "客服專線", "Work", "Home", "Customer service"])(
	"keeps the phone preset %s as a label",
	(label) => {
		for (const version of ["3.0", "4.0"] as const) {
			const text = toVCards(
				[
					person({
						identities: [role({ contacts: [contact("phone", "+12025550101", { label })] })],
					}),
				],
				{ ...options, version },
			);
			expect(text).toContain(`X-ABLabel:${label}`);
			expect(
				parseImportFile(Buffer.from(text)).contacts[0]?.draft.identities[0]?.contacts[0]?.label,
			).toBe(label);
		}
	},
);
