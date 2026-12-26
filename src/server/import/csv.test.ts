import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { bilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { cardDraftSchema } from "../../shared/extraction.ts";
import { GENERIC_CSV_ALIASES, IMPORT_FORMATS, parseImportFile } from "./index.ts";

function read(text: string) {
	return parseImportFile(Buffer.from(text));
}

it("reads quoted spreadsheets, detects delimiters from the header and retains untouched addresses", () => {
	const address = '  臺北市, "A"座\r\n8 樓 ';
	const file = read(
		'\uFEFF姓名; 公司名稱 ;部門;職稱;手機;公司電話;傳真;電子郵件;公司地址;網站;備註;分類;"Unused,,,";Extra;Extra\r\n' +
			'王大明 David Wang;Example Tech 範例科技;研發 R&D;經理 Manager;0912;02-2356789 內線123;12345;a@b.co;"  臺北市, ""A""座\r\n8 樓 ";https://x.co;" first;\r\nnext ";"a、b;c,d";42;x;y',
	);
	expect(file).toMatchObject({
		format: "generic-csv",
		encoding: "utf-8",
		unmappedColumns: ["Unused,,,", "Extra"],
	});
	expect(file.contacts).toMatchObject([
		{
			position: 1,
			note: " first;\r\nnext ",
			tags: ["a", "b", "c", "d"],
			photo: null,
			skipped: [],
			draft: {
				person: { name: bilingual("王大明", "David Wang") },
				tags: [],
				uncertain: [],
				otherText: [],
				sharedContacts: [],
				identities: [
					{
						isPrimary: true,
						identityId: null,
						organizationId: null,
						historyDecision: null,
						organizationKind: "company",
						organization: bilingual("範例科技", "Example Tech"),
						department: bilingual("研發", "R&D"),
						titles: [bilingual("經理", "Manager")],
						contacts: [
							{ kind: "mobile", value: "0912" },
							{ kind: "phone", value: "02-2356789", extension: "123" },
							{ kind: "fax" },
							{ kind: "email" },
							{ kind: "address", value: address, valueLatin: "" },
							{ kind: "website" },
						],
					},
				],
			},
		},
	]);
	expect(cardDraftSchema.safeParse(file.contacts[0]?.draft).success).toBe(true);
	expect(GENERIC_CSV_ALIASES.tags).toContain("分類");
	expect(IMPORT_FORMATS).toContain(file.format);
});

it.each([
	["王大明 David Wang", "王大明", "David Wang"],
	["David Wang 王大明", "王大明", "David Wang"],
	["範例科技 Example Tech", "範例科技", "Example Tech"],
	["王 David 明", "王 David 明", ""],
	["王ABC科技", "王ABC科技", ""],
	["Ada 王 Alice", "Ada 王 Alice", ""],
	["山田　太郎 Taro  Yamada", "山田　太郎", "Taro  Yamada"],
	["Αλέξης", "Αλέξης", ""],
	["Émilie Smith", "", "Émilie Smith"],
])("places %s without inventing a missing script", (value, local, latin) => {
	expect(read(` FuLL NaME \n${value}`).contacts[0]?.draft.person.name).toEqual(
		bilingual(local, latin),
	);
});

it.each(["utf-16le", "utf-16be"])("reads %s with BOM and tab stops", (encoding) => {
	const bytes = Buffer.from("\uFEFF姓名\t公司\t電話\r\n陳\t範例\t12345", "utf16le");
	if (encoding === "utf-16be") bytes.swap16();
	expect(parseImportFile(bytes)).toMatchObject({
		encoding,
		contacts: [{ draft: { person: { name: bilingual("陳") } } }],
	});
});

it("falls back to Big5 for bytes invalid in UTF-8", () => {
	const bytes = Buffer.concat([
		Buffer.from("Name,Email\n"),
		Buffer.from("a4fda46aa9fa", "hex"),
		Buffer.from(",a@b.co\n"),
	]);
	expect(parseImportFile(bytes)).toMatchObject({
		encoding: "big5",
		contacts: [
			{ draft: { person: { name: bilingual("王大明") }, sharedContacts: [{ kind: "email" }] } },
		],
	});
});

it("reads Google contacts with multiline notes, labels, a formatted address and sparse columns", () => {
	const file = read(
		"First Name,Last Name,Organization Name,Organization Department,Organization Title,E-mail 1 - Value,Phone 7 - Label,Phone 7 - Value,Address 1 - Formatted,Address 1 - Street,Notes,Labels,Birthday,Photo,Junk\n" +
			'大明,王,範例 Example,研發,Engineer,d@w.co,Mobile,5551234," 4F, 台北市 ",ignore,"first ""meeting""\nsecond",* myContacts ::: 朋友 ::: Work ::: * starred,2000-10-01,https://example.test/p,extra',
	);
	expect(file).toMatchObject({
		format: "google-csv",
		unmappedColumns: ["Junk"],
		contacts: [
			{
				tags: ["朋友", "Work"],
				note: 'first "meeting"\nsecond',
				extras: [{ label: "Birthday", value: "2000-10-01" }],
				skipped: ["Photo is a link and was not fetched"],
				draft: {
					person: { name: bilingual("王大明") },
					identities: [
						{
							organization: bilingual("範例", "Example"),
							department: bilingual("研發"),
							titles: [bilingual("", "Engineer")],
							contacts: [
								{ kind: "email" },
								{ kind: "mobile", label: "" },
								{ kind: "address", value: " 4F, 台北市 ", valueLatin: "" },
							],
						},
					],
				},
			},
		],
	});
});

it("reads older Google group, name, typed fields and multi-organization columns", () => {
	const file = read(
		"Name,Given Name,Family Name,Organization 1 - Name,Organization 2 - Name,Organization 2 - Title,Group Membership,Phone 1 - Type,Phone 1 - Value,E-mail 1 - Type,E-mail 1 - Value,Address 1 - Street,Address 1 - City\n" +
			"王大明,David,Wang,Example,University,Professor,* myContacts ::: Board,Work Fax,12345,Assistant,a@b.co ::: b@a.co,Main St,Boston",
	);
	expect(file).toMatchObject({
		format: "google-csv",
		unmappedColumns: [],
		contacts: [
			{
				tags: ["Board"],
				draft: {
					person: { name: bilingual("王大明", "David Wang") },
					identities: [{ contacts: [] }, { titles: [bilingual("", "Professor")], contacts: [] }],
					sharedContacts: [
						{ kind: "fax", label: "" },
						{ label: "Assistant", value: "a@b.co" },
						{ value: "b@a.co" },
						{ valueLatin: "Main St, Boston" },
					],
				},
			},
		],
	});
});

it("maps Outlook's role and business address, keeping home numbers separate", () => {
	const file = read(
		"First Name,Last Name,Company,Department,Job Title,E-mail Address,E-mail 2 Address,Mobile Phone,Business Phone,Business Fax,Home Phone,Business Street,Business City,Business State,Business Postal Code,Business Country/Region,Web Page,Notes,Categories,User 1\n" +
			'Ada,Lovelace,Example,Lab,Lead,a@b.test,b@a.test,123,456 x7,789,000,1 High St,New York,NY,10101,USA,example.org,Hello,"A; B,C",text',
	);
	expect(file).toMatchObject({
		format: "outlook-csv",
		unmappedColumns: ["User 1"],
		contacts: [
			{
				note: "Hello",
				tags: ["A", "B", "C"],
				draft: {
					person: { name: bilingual("", "Ada Lovelace") },
					identities: [
						{
							organization: bilingual("", "Example"),
							department: bilingual("", "Lab"),
							titles: [bilingual("", "Lead")],
							contacts: [
								{ kind: "email" },
								{ kind: "email" },
								{ kind: "mobile" },
								{ kind: "phone", extension: "7" },
								{ kind: "fax" },
								{ kind: "website" },
								{ valueLatin: "1 High St, New York, NY, 10101, USA" },
							],
						},
					],
					sharedContacts: [{ kind: "phone", value: "000" }],
				},
			},
		],
	});
});

it("counts records before dropping empty drafts, accepts organization-only and contact-only rows", () => {
	const file = read('Name,Company,email,note\n,,,"text\nonly"\n,Example,,\n,,a@b.co,\n');
	expect(file.contacts.map((c) => c.position)).toEqual([2, 3]);
});

it.each([
	["", "bad_request"],
	["Name,Company\n", "bad_request"],
	["Name,Title\n,Manager", "bad_request"],
	["BEGIN:VCARD\nNOTE:only\nEND:VCARD", "bad_request"],
	["not a file", "unsupported_media"],
	["Phone,Email,Something\n123,x,y", "unsupported_media"],
	['Name\n"unclosed', "unsupported_media"],
	['Name\n"bad"extra', "unsupported_media"],
])("rejects %j as %s", (value, code) => {
	expect(() => read(value)).toThrow(AppError);
	expect(() => read(value)).toThrow(expect.objectContaining({ code }));
});

it("describes unrecognized headers", () => {
	expect(() => read("Random,Foreign,Header,Web\n1,2,3,4")).toThrow(
		/vCard.*CSV.*Random.*Foreign.*Header/,
	);
});

it("allows 20,000 real contacts and rejects the next", () => {
	const max = `Name,Note\n${",empty\n".repeat(2)}${"A,\n".repeat(20_000)}`;
	expect(read(max).contacts).toHaveLength(20_000);
	expect(() => read(`${max}B,\n`)).toThrow(expect.objectContaining({ code: "payload_too_large" }));
});

it("keeps an empty leading column in a tab-separated file and counts blank records", () => {
	const file = read("\tName\tEmail\n\nx\tAlice\ta@b.test\n");
	expect(file.contacts).toMatchObject([
		{
			position: 2,
			draft: {
				person: { name: bilingual("", "Alice") },
				sharedContacts: [{ kind: "email", value: "a@b.test" }],
			},
		},
	]);
	expect(file.unmappedColumns).toEqual([""]);
});

it("preserves a literal apostrophe in a third-party Google note", () => {
	expect(read("Given Name,Notes\nAda,'=name").contacts[0]?.note).toBe("'=name");
});

it("attaches Outlook honorifics to existing name sides and preserves family facts", () => {
	const file = read(
		"Title,First Name,Last Name,Suffix,Business Phone,Job Title,Birthday,Anniversary,Spouse,Children,Assistant's Name,Manager's Name\n" +
			"Dr.,大明,王,,123,經理 Manager / 顧問 Advisor,1980-02-03,2010-05-06,林小美,Amy,Bob,Cara\n" +
			"Dr.,David,Wang,Jr.,456\nProf.,,,MD,789\nDr.,大明 David,王 Wang,先生,101",
	);
	expect(file.format).toBe("outlook-csv");
	expect(file.unmappedColumns).toEqual([]);
	expect(file.contacts.map((c) => c.draft.person.name)).toEqual([
		bilingual("Dr. 王大明"),
		bilingual("", "Dr. David Wang Jr."),
		bilingual(),
		bilingual("王大明 先生", "Dr. David Wang"),
	]);
	expect(file.contacts[0]?.draft.identities[0]?.titles).toEqual([
		bilingual("經理", "Manager"),
		bilingual("顧問", "Advisor"),
	]);
	expect(file.contacts[0]?.extras).toEqual([
		{ label: "Birthday", value: "1980-02-03" },
		{ label: "Anniversary", value: "2010-05-06" },
		{ label: "Spouse", value: "林小美" },
		{ label: "Children", value: "Amy" },
		{ label: "Assistant's Name", value: "Bob" },
		{ label: "Manager's Name", value: "Cara" },
	]);
});

it("keeps degrees with full names without changing placement for other fields", () => {
	const { draft } =
		read(
			"姓名,公司,部門,職稱\n王大明 Ph.D. MBA,醫院 Dr.,研發 MD,經理 Manager / 顧問 Advisor / 董事長/總經理",
		).contacts[0] ?? {};
	expect(draft?.person.name).toEqual(bilingual("王大明 Ph.D. MBA"));
	expect(draft?.identities[0]?.organization).toEqual(bilingual("醫院", "Dr."));
	expect(draft?.identities[0]?.department).toEqual(bilingual("研發", "MD"));
	expect(draft?.identities[0]?.titles).toEqual([
		bilingual("經理", "Manager"),
		bilingual("顧問", "Advisor"),
		bilingual("董事長/總經理"),
	]);
});

it("reads Google events, relations and custom fields with label fallbacks", () => {
	const file = read(
		"First Name,Last Name,Birthday,Relation 1 - Label,Relation 1 - Value,Event 1 - Label,Event 1 - Value,Custom Field 2 - Label,Custom Field 2 - Value,Relation 3 - Value,Event 2 - Value,Custom Field 3 - Value,Unknown\n" +
			"大明,王,1980-02-03,Spouse,林小美,Anniversary,2010-05-06,會員編號,00123,An,2020-01-01,extra,x",
	);
	expect(file.format).toBe("google-csv");
	expect(file.unmappedColumns).toEqual(["Unknown"]);
	expect(file.contacts[0]?.extras).toEqual([
		{ label: "Birthday", value: "1980-02-03" },
		{ label: "Spouse", value: "林小美" },
		{ label: "Anniversary", value: "2010-05-06" },
		{ label: "會員編號", value: "00123" },
		{ label: "Related person", value: "An" },
		{ label: "Date", value: "2020-01-01" },
		{ label: "Custom Field", value: "extra" },
	]);
	expect(file.contacts[0]?.skipped).toEqual([]);
});

it("keeps PO boxes omitted from Google and Outlook addresses", () => {
	for (const file of [
		read("First Name,Address 1 - Street,Address 1 - PO Box\nAda,High St,Box 4"),
		read("First Name,Business Street,Business PO Box\nAda,High St,Box 4"),
	]) {
		expect(file.contacts[0]?.extras).toEqual([{ label: "PO box", value: "Box 4" }]);
		expect(file.contacts[0]?.draft.sharedContacts[0]?.valueLatin).toBe("High St");
	}
});

it("recognises a LinkedIn spreadsheet as generic with only Connected On unmapped", () => {
	const file = read(
		"First Name, Last Name, URL, Email Address, Company, Position, Connected On\nAda,Lovelace,https://example.test,a@example.test,Lab,Lead,2026-01-01",
	);
	expect(file.format).toBe("generic-csv");
	expect(file.unmappedColumns).toEqual([" Connected On"]);
	const draft = file.contacts[0]?.draft;
	expect(draft?.person.name).toEqual(bilingual("", "Ada Lovelace"));
	expect(draft?.identities[0]?.titles).toEqual([bilingual("", "Lead")]);
	expect(draft?.identities[0]?.contacts.map((c) => [c.kind, c.value])).toEqual([
		["website", "https://example.test"],
		["email", "a@example.test"],
	]);
});

it("keeps CRM Title as a job unless a separate job column exists", () => {
	const file = read(
		"First Name, Last Name, Company, Title, Email, Phone\nDavid,Wang,Lab,Manager,d@example.test,123",
	);
	expect(file.format).toBe("generic-csv");
	expect(file.unmappedColumns).toEqual([]);
	const draft = file.contacts[0]?.draft;
	expect(draft?.person.name).toEqual(bilingual("", "David Wang"));
	expect(draft?.identities[0]?.titles).toEqual([bilingual("", "Manager")]);
	expect(draft?.identities[0]?.contacts.map((c) => [c.kind, c.value])).toEqual([
		["email", "d@example.test"],
		["phone", "123"],
	]);
	for (const job of ["Job Title", "Position", "職稱"]) {
		const row = read(`firstname,lastname,title,${job}\n大明,王,Dr.,Manager`).contacts[0];
		expect(row?.draft.person.name).toEqual(bilingual("Dr. 王大明"));
		expect(row?.draft.identities[0]?.titles).toEqual([bilingual("", "Manager")]);
	}
});

it("fills only absent name sides and interprets 名字 according to the headers", () => {
	for (const [input, expected] of [
		["名字,姓氏\n大明,王", bilingual("王大明")],
		["名字,First Name,Last Name\n大明,David,Wang", bilingual("大明", "David Wang")],
		["名字,First Name\n王大明,David", bilingual("王大明", "David")],
		["姓名,名,姓\nDavid Wang,大明,王", bilingual("王大明", "David Wang")],
		["Surname\nWang", bilingual("", "Wang")],
		["First Name\nAda", bilingual("", "Ada")],
	] as const) {
		const file = read(input);
		expect(file.format).toBe("generic-csv");
		expect(file.contacts[0]?.draft.person.name).toEqual(expected);
	}
});

it.each([
	["gb18030", "d0d5c3fb2ccad6bbfa0acdf5d0a1c3f72c3133383030313338303030", "王小明"],
	["shift_jis", "90a996bc0a8e52936391be9859", "山田太郎"],
] as const)("decodes %s bytes only with the explicit override", (encoding, hex, name) => {
	const bytes = Buffer.from(hex, "hex");
	expect(() => parseImportFile(bytes)).toThrow(AppError);
	const file = parseImportFile(bytes, { encoding });
	expect(file.encoding).toBe(encoding);
	expect(file.contacts[0]?.draft.person.name).toEqual(bilingual(name));
	if (encoding === "gb18030")
		expect(file.contacts[0]?.draft.sharedContacts[0]?.value).toBe("13800138000");
});

it("removes a BOM with an explicit encoding", () => {
	const file = parseImportFile(Buffer.from("\uFEFF姓名\n王", "utf16le"), { encoding: "utf-16le" });
	expect(file.encoding).toBe("utf-16le");
	expect(file.contacts[0]?.draft.person.name).toEqual(bilingual("王"));
});

it("reads a cell as a list of titles only where it holds local script", () => {
	for (const [format, header] of [
		["google-csv", "First Name,Organization Name,Organization Title"],
		["outlook-csv", "First Name,Company,Job Title,Business Phone"],
		["generic-csv", "Name,Company,Position"],
	] as const) {
		const titles = (cell: string) => {
			const file = read(`${header}\nAda,Lab,${cell}`);
			expect(file.format).toBe(format);
			return file.contacts[0]?.draft.identities[0]?.titles;
		};
		// One position far more often than two.
		expect(titles("Sales / Marketing Manager")).toEqual([
			bilingual("", "Sales / Marketing Manager"),
		]);
		expect(titles("董事長 / 總經理")).toEqual([bilingual("董事長"), bilingual("總經理")]);
		expect(titles("經理 Manager / 顧問 Advisor")).toEqual([
			bilingual("經理", "Manager"),
			bilingual("顧問", "Advisor"),
		]);
	}
});

it("leaves out a date Outlook wrote for a field nobody filled", () => {
	const header = "First Name,Company,Business Phone,Birthday,Anniversary";
	expect(read(`${header}\nAda,Lab,123,0/0/00,0/0/00`).contacts[0]?.extras).toEqual([]);
	expect(read(`${header}\nAda,Lab,123,1980/2/3,0/0/00`).contacts[0]?.extras).toEqual([
		{ label: "Birthday", value: "1980/2/3" },
	]);
	expect(read(`${header}\nAda,Lab,123,0/0/00,2010/10/10`).contacts[0]?.extras).toEqual([
		{ label: "Anniversary", value: "2010/10/10" },
	]);
});

it("reads several values from one cell only when each of them is plainly a value", () => {
	const details = (header: string, cell: string) =>
		read(`Name,${header}\nAda,"${cell}"`).contacts[0]?.draft.sharedContacts.map((c) => [
			c.kind,
			c.value || c.valueLatin,
			c.extension,
		]);
	expect(details("Email", "a@x.test; b@x.test")).toEqual([
		["email", "a@x.test", ""],
		["email", "b@x.test", ""],
	]);
	expect(details("Email", "a@x.test\nb@x.test,c@x.test")).toEqual([
		["email", "a@x.test", ""],
		["email", "b@x.test", ""],
		["email", "c@x.test", ""],
	]);
	// A name beside the address is not a second address, and is not thrown away either.
	expect(details("Email", "David <d@x.test>")).toEqual([["email", "David <d@x.test>", ""]]);
	expect(details("Phone", "02-2345-6789、0912-345-678")).toEqual([
		["phone", "02-2345-6789", ""],
		["phone", "0912-345-678", ""],
	]);
	// A wait and an extension, not a second number.
	expect(details("Phone", "0223456789;123")).toEqual([["phone", "0223456789", "123"]]);
	// A comma with a space after it, or a stroke, stands between two numbers,
	expect(details("Phone", "02 2345 6789, 0912 345 678")).toEqual([
		["phone", "02 2345 6789", ""],
		["phone", "0912 345 678", ""],
	]);
	expect(details("Phone", "(02)2345-6789 分機 123 / 0912-345-678")).toEqual([
		["phone", "(02)2345-6789", "123"],
		["phone", "0912-345-678", ""],
	]);
	// while a comma inside a number is a pause, and a stroke may add the ending of another.
	expect(details("Phone", "+15551234567,,123456#")).toEqual([
		["phone", "+15551234567,,123456#", ""],
	]);
	expect(details("Phone", "+15551234567,123456")).toEqual([["phone", "+15551234567", "123456"]]);
	expect(details("Phone", "02-2345-6789/90")).toEqual([["phone", "02-2345-6789/90", ""]]);
	// A space alone separates nothing: it is written inside one number.
	expect(details("Phone", "0223456789 0912345678")).toEqual([
		["phone", "0223456789 0912345678", ""],
	]);
	expect(details("Website", "x.test, y.test/a")).toEqual([
		["website", "x.test", ""],
		["website", "y.test/a", ""],
	]);
	expect(details("Website", "x.test (new)")).toEqual([["website", "x.test (new)", ""]]);
	expect(details("Address", "台北市信義區松仁路1號; 8樓、A座")).toEqual([
		["address", "台北市信義區松仁路1號; 8樓、A座", ""],
	]);
	// Nothing divides an address, though each part of this one could pass for a number.
	expect(details("Address", "100001 北京市東城區1號; 100002 北京市西城區2號")).toEqual([
		["address", "100001 北京市東城區1號; 100002 北京市西城區2號", ""],
	]);
});

it("reads bytes that look like another encoding's mark as text in the encoding the owner chose", () => {
	// In Big5 these are two characters and the first letter of a header nobody knows.
	const head = Uint8Array.of(0xef, 0xbb, 0xbf, 0x40);
	const bytes = Buffer.concat([head, Buffer.from(",Name\n,Ada")]);
	expect(parseImportFile(bytes)).toMatchObject({ encoding: "utf-8", unmappedColumns: ["@"] });
	const file = parseImportFile(bytes, { encoding: "big5" });
	expect(file.encoding).toBe("big5");
	expect(file.unmappedColumns).toEqual([new TextDecoder("big5").decode(head)]);
	expect(file.contacts[0]?.draft.person.name).toEqual(bilingual("", "Ada"));
});

it("turns down an encoding it does not offer, though the platform could decode it", () => {
	expect(() =>
		parseImportFile(Buffer.from("Name\nAda"), { encoding: "windows-1252" as never }),
	).toThrow(expect.objectContaining({ code: "bad_request" }));
});
