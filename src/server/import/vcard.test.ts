import { Buffer } from "node:buffer";
import sharp from "sharp";
import { expect, it } from "vitest";
import { bilingual } from "../../shared/bilingual.ts";
import { parseImportFile } from "./index.ts";

function read(...lines: string[]) {
	return parseImportFile(Buffer.from(["BEGIN:VCARD", ...lines, "END:VCARD"].join("\r\n")));
}

it("imports grouped iPhone labels, home and work details, and the bytes of a folded JPEG", async () => {
	const jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } })
		.jpeg()
		.toBuffer();
	const file = read(
		"VERSION:3.0",
		"FN:David Wang 王大明",
		"ORG:範例 Example;研發;工程",
		"NICKNAME:Dave",
		"item1.TEL;type=CELL;type=pref:0912345678",
		"item1.X-ABLabel:Private Line",
		"item2.X-ABLabel:Desk",
		"item2.TEL;TYPE=WORK,VOICE:1234567 ext. 2",
		"EMAIL;TYPE=HOME,INTERNET:d@w.test",
		"TEL;TYPE=FAX,Assistant:55555",
		"CATEGORIES:One,Two\\, three",
		"NOTE:one\\ntwo",
		"NOTE:three",
		`PHOTO;ENCODING=b;TYPE=JPEG:${jpeg
			.toString("base64")
			.match(/.{1,60}/g)
			?.join("\r\n ")}`,
	);
	expect(file).toMatchObject({
		format: "vcard",
		encoding: "utf-8",
		unmappedColumns: [],
		contacts: [
			{
				photo: { mime: "image/jpeg" },
				tags: ["One", "Two, three"],
				note: "one\ntwo\n\nthree",
				skipped: [],
				draft: {
					person: { name: bilingual("王大明", "David Wang"), nickname: "Dave" },
					identities: [
						{
							organization: bilingual("範例", "Example"),
							department: bilingual("研發;工程"),
							contacts: [
								{ kind: "mobile", label: "Private Line" },
								{ kind: "phone", label: "Desk", value: "1234567", extension: "2" },
								{ kind: "fax", label: "Assistant" },
							],
						},
					],
					sharedContacts: [{ kind: "email", label: "", value: "d@w.test" }],
				},
			},
		],
	});
	expect(file.contacts[0]?.photo?.bytes).toEqual(jpeg);
});

it("keeps Outlook 2.1 quoted-printable Big5, bare parameters and soft breaks", () => {
	const bytes = Buffer.from("a4fda46aa9fa", "hex");
	expect(new TextDecoder("big5").decode(bytes)).toBe("王大明");
	const file = read(
		"VERSION:2.1",
		"FN;CHARSET=BIG5;ENCODING=QUOTED-PRINTABLE:=A4=FD=A4j=A9=FA",
		"ORG;CHARSET=BIG5;QUOTED-PRINTABLE:=A4=FD=",
		"=A4j=A9=FA;Test",
		"TEL;WORK;FAX:5551234",
		"PHOTO;JPEG;BASE64:",
		"/9j/",
		"AA==",
		"",
		"NOTE:after",
	);
	expect(file.contacts).toMatchObject([
		{
			photo: { mime: "image/jpeg" },
			note: "after",
			draft: {
				person: { name: bilingual("王大明") },
				identities: [
					{
						organization: bilingual("王大明"),
						department: bilingual("", "Test"),
						contacts: [{ kind: "fax", label: "" }],
					},
				],
			},
		},
	]);
});

it("reads structured names, exact names, fallback scripts, reading, and positions in a multi-card file", () => {
	const file = read(
		"VERSION:3.0",
		"END:VCARD",
		"BEGIN:VCARD",
		"BDAY:1980-01-01",
		"END:VCARD",
		"BEGIN:VCARD",
		"N:王;大明;;;",
		"X-PHONETIC-FIRST-NAME:Da Ming",
		"X-PHONETIC-LAST-NAME:Wang",
		"END:VCARD",
		"BEGIN:VCARD",
		"N:Wang;David;A.;Dr.;Jr.",
		"FN:王大明",
		"END:VCARD",
		"BEGIN:VCARD",
		"FN:Unwanted",
		"X-NAME-LATIN:David Wang",
		"X-NAME-LOCAL:王大明",
		"N:Wrong;;;;",
	);
	expect(file.contacts).toMatchObject([
		{ position: 3, draft: { person: { name: bilingual("王大明"), reading: "Wang Da Ming" } } },
		{ position: 4, draft: { person: { name: bilingual("王大明", "Dr. David A. Wang Jr.") } } },
		{ position: 5, draft: { person: { name: bilingual("王大明", "David Wang") } } },
	]);
});

it("pairs titles by position, retains extra titles and keeps unassigned details shared", () => {
	const file = read(
		"VERSION:4.0",
		"ORG:One",
		"ORG:二",
		"TITLE:Manager",
		"TITLE:董事 Director",
		"TITLE:Chair",
		"TEL;TYPE=WORK:tel:%2B123456;ext=42",
		"URL:https://example.test",
		"EMAIL:mailto:a%40b.test",
		"IMPP;X-SERVICE-TYPE=WeChat:weixin:ada",
		"X-SOCIALPROFILE;TYPE=twitter;X-USER=ada:https://x.com/ada",
		"IMPP:https://t.me/ada",
		"IMPP:unknown:ada",
		"BDAY:1980-02-03",
		"ANNIVERSARY:2010-01-01",
		"X-INTEREST:Coffee\\, tea",
		"X-INTEREST:Cards",
		"NOTE:Last contacted: 2026-06-01",
	);
	expect(file.contacts).toMatchObject([
		{
			skipped: [],
			extras: [
				{ label: "Birthday", value: "1980-02-03" },
				{ label: "Anniversary", value: "2010-01-01" },
				{ label: "Interest", value: "Coffee, tea" },
				{ label: "Interest", value: "Cards" },
			],
			lastContactedDate: null,
			draft: {
				identities: [
					{
						organization: bilingual("", "One"),
						isPrimary: true,
						titles: [bilingual("", "Manager")],
						contacts: [],
					},
					{
						organization: bilingual("二"),
						isPrimary: false,
						titles: [bilingual("董事", "Director"), bilingual("", "Chair")],
						contacts: [],
					},
				],
				sharedContacts: [
					{ kind: "phone", value: "+123456", extension: "42" },
					{ kind: "website" },
					{ kind: "email", value: "a@b.test" },
					{ kind: "wechat" },
					{ kind: "x", value: "ada", label: "" },
					{ kind: "telegram" },
					{ kind: "other" },
				],
			},
		},
	]);
});

it("keeps titles without an organisation on one role", () => {
	expect(
		read("FN:A", "TITLE:One", "TITLE:Two", "TEL:123").contacts[0]?.draft.identities,
	).toMatchObject([
		{
			organization: bilingual(),
			titles: [bilingual("", "One"), bilingual("", "Two")],
			contacts: [{ value: "123" }],
		},
	]);
});

it("preserves address labels, single components and the two orders of structured components", () => {
	const file = read(
		"VERSION:4.0",
		"FN:A",
		'ADR;LABEL="  台北市A棟^n 2樓  ":;;ignore;;;;',
		"item1.ADR;TYPE=HOME:;;ignored;;;;",
		"item1.LABEL;TYPE=HOME:  1st Street\\, Apt. 2  ",
		"ADR:;; 臺北市信義區信義路五段7號89樓 ;;;;",
		"ADR:;三樓;信義路;信義區;臺北市;110;臺灣",
		"ADR:;Unit 5;Main St;Brooklyn;NY;11201;USA",
		"ADR: PO Box 41 ;;;;;;",
		"item3.LABEL:before",
		"item3.ADR:;;later;;;;",
	);
	expect(file.contacts[0]?.draft.sharedContacts).toMatchObject([
		{ kind: "address", value: "  台北市A棟\n 2樓  ", valueLatin: "" },
		{ value: "", valueLatin: "  1st Street, Apt. 2  " },
		{ value: " 臺北市信義區信義路五段7號89樓 " },
		{ value: "臺灣110臺北市信義區信義路三樓" },
		{ valueLatin: "Main St, Unit 5, Brooklyn, NY, 11201, USA" },
		{ valueLatin: " PO Box 41 " },
		{ valueLatin: "before" },
	]);
});

it.each(["png", "webp", "gif"] as const)(
	"uses %s signature even with a misleading data MIME",
	async (format) => {
		const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
			.toFormat(format)
			.toBuffer();
		const file = read(
			"VERSION:4.0",
			"FN:A",
			`PHOTO:data:image/jpeg;base64,${bytes.toString("base64")}`,
		);
		expect(file.contacts[0]?.photo).toEqual({ mime: `image/${format}`, bytes });
	},
);

it("recognises a HEIC file header", () => {
	const file = read(
		"VERSION:4.0",
		"FN:A",
		"PHOTO:data:image/heic,%00%00%00%18ftypheic%00%00%00%00heicmif1",
	);
	expect(file.contacts[0]?.photo?.mime).toBe("image/heic");
});

it("never fetches photos and declines unsupported or invalid bytes", () => {
	const file = read(
		"FN:A",
		"PHOTO;VALUE=uri:https://example.invalid/p",
		"PHOTO;ENCODING=b:SGVsbG8=",
		"PHOTO:data:image/png;base64,!bad",
	);
	expect(file.contacts).toMatchObject([
		{
			photo: null,
			skipped: [
				"Photo is a link and was not fetched",
				"Photo is not a supported image",
				"Photo is not a supported image",
			],
		},
	]);
});

it("enforces the decoded limit including its exact boundary", () => {
	const size = 15 * 1024 * 1024;
	const bytes = Buffer.alloc(size + 1);
	bytes.set([255, 216, 255]);
	const photo = (length: number) =>
		read("FN:A", `PHOTO;ENCODING=b:${bytes.toString("base64", 0, length)}`).contacts[0];
	expect(photo(size)?.photo?.bytes.length).toBe(size);
	expect(photo(size + 1)).toMatchObject({ photo: null, skipped: ["Photo exceeds 15 MB"] });
});

it("places third-party language alternatives by script and ignores date-like prose", () => {
	const file = read(
		"VERSION:4.0",
		"PRODID:Other",
		"UID:urn:uuid:1",
		"FN;ALTID=1;LANGUAGE=fr:André",
		"FN;ALTID=1;LANGUAGE=zh:王",
		"ORG;X-ORG-KIND=academic:Lab",
		"NOTE:Last contacted: 2026-02-03",
	);
	expect(file.contacts).toMatchObject([
		{
			draft: {
				person: { name: bilingual("王", "André") },
				identities: [{ organizationKind: "academic" }],
			},
			lastContactedDate: null,
		},
	]);
});

it("recognises HEIC compatible brands and rejects malformed URI escapes", () => {
	const file = read(
		"VERSION:4.0",
		"FN:A",
		"PHOTO:data:image/jpeg,%FG",
		"PHOTO:data:image/heic,%00%00%00%18ftypmif1%00%00%00%00heicmif1",
	);
	expect(file.contacts[0]?.photo?.mime).toBe("image/heic");
	expect(file.contacts[0]?.skipped).toEqual(["Photo is not a supported image"]);
});

it("keeps honorific-only runs on a full name and attaches prefixes to structured names", () => {
	for (const name of ["Dr. 王大明", "王大明 m.d.", "Prof. Dr. 王大明", "王大明 III"]) {
		expect(read(`FN:${name}`).contacts[0]?.draft.person.name).toEqual(bilingual(name));
	}
	expect(read("N:王;大明;;Dr.;").contacts[0]?.draft.person.name).toEqual(bilingual("Dr. 王大明"));
});

it("reads a third-party title as a list only where it holds local script", () => {
	const file = read(
		"VERSION:4.0",
		"ORG:A",
		"ORG:B",
		"TITLE:經理 Manager / 顧問 Advisor",
		"TITLE:董事長/總經理",
		"TITLE:Lead / Head",
	);
	expect(file.contacts[0]?.draft.identities.map((r) => r.titles)).toEqual([
		[bilingual("經理", "Manager"), bilingual("顧問", "Advisor")],
		// "Sales / Marketing Manager" is one position far more often than two.
		[bilingual("董事長/總經理"), bilingual("", "Lead / Head")],
	]);
});

it("divides a name in two scripts at the one place the script changes between words", () => {
	const role = read("FN:A", "ORG:台灣IBM股份有限公司 IBM Taiwan Corporation;業務部Sales Dept")
		.contacts[0]?.draft.identities[0];
	expect(role?.organization).toEqual(bilingual("台灣IBM股份有限公司", "IBM Taiwan Corporation"));
	// Two words run together: where one ends cannot be told, so nothing is moved.
	expect(role?.department).toEqual(bilingual("業務部Sales Dept"));
	for (const whole of ["台灣IBM", "IBM台灣", "台灣 IBM 股份有限公司"]) {
		expect(read("FN:A", `ORG:${whole}`).contacts[0]?.draft.identities[0]?.organization).toEqual(
			bilingual(whole),
		);
	}
	expect(
		read("FN:A", "ORG:IBM台灣 IBM Taiwan").contacts[0]?.draft.identities[0]?.organization,
	).toEqual(bilingual("IBM台灣", "IBM Taiwan"));
});

it("keeps the property name attached through spaced notes and broken lines", () => {
	const row = read("FN:A", "X-BROKEN;A=1", "NOTE :spaced note", "BDAY:1980-02-03", "NOTE:real note")
		.contacts[0];
	expect(row?.note).toBe("spaced note\n\nreal note");
	expect(row?.extras).toEqual([{ label: "Birthday", value: "1980-02-03" }]);
	expect(row?.skipped).toEqual([]);
});

it("imports iPhone group labels on dates and relations in either order, ignoring device metadata", () => {
	const row = read(
		"VERSION:3.0",
		"PRODID:-//Apple Inc.//iPhone OS//EN",
		"FN:王大明",
		"SORT-STRING:Wang Da Ming",
		"item1.URL:https://example.test",
		"item1.X-ABLabel:_$!<HomePage>!$_",
		"item2.URL;TYPE=HOMEPAGE:https://example.org",
		"item3.IMPP;X-SERVICE-TYPE=Line;type=pref:x-apple:david.line",
		"item4.X-ABDATE:2010-05-06",
		"item4.X-ABLabel:_$!<Anniversary>!$_",
		"item5.X-ABLabel:_$!<Spouse>!$_",
		"ITEM5.X-ABRELATEDNAMES:林小美",
		"item6.X-ABDATE:2015-03-02",
		"item6.X-ABLabel:入會日",
		"X-ABShowAs:COMPANY",
		"item1.X-ABADR:tw",
		"X-APPLE-OMIT-YEAR:1604",
		"CATEGORIES:myContacts,朋友,starred,VIP",
	).contacts[0];
	expect(row?.draft.person.reading).toBe("Wang Da Ming");
	expect(row?.draft.sharedContacts.map((c) => [c.kind, c.value, c.label])).toEqual([
		["website", "https://example.test", ""],
		["website", "https://example.org", ""],
		["line", "david.line", ""],
	]);
	expect(row?.tags).toEqual(["朋友", "VIP"]);
	expect(row?.extras).toEqual([
		{ label: "Anniversary", value: "2010-05-06" },
		{ label: "Spouse", value: "林小美" },
		{ label: "入會日", value: "2015-03-02" },
	]);
	expect(row?.skipped).toEqual([]);
});

it("imports Android 2.1 custom nickname, relations, events and other text", () => {
	const android = "X-ANDROID-CUSTOM:vnd.android.cursor.item/";
	const row = read(
		"VERSION:2.1",
		"N:Wang;David;;;",
		"TEL;CELL:0912345678",
		`${android}nickname;Dave;1;;;;`,
		`${android}relation;林小美;1;;;`,
		`${android}contact_event;2010-05-06;3;;;`,
		`${android}favorite_color;Blue;2;;`,
		"X-IMAGEHASH:abc",
		"X-SHARED-PHOTO-DISPLAY-PREF:1",
	).contacts[0];
	expect(row?.draft.person.nickname).toBe("Dave");
	expect(row?.extras).toEqual([
		{ label: "Related person", value: "林小美" },
		{ label: "Date", value: "2010-05-06" },
		{ label: "favorite_color", value: "Blue" },
	]);
	expect(row?.skipped).toEqual([]);
	expect(
		read("FN:David", "NICKNAME:D", `${android}nickname;Dave;1;;`).contacts[0]?.draft.person
			.nickname,
	).toBe("D");
});

it("separates text facts from omitted attachments and technical fields", () => {
	const row = read(
		"FN:Alice",
		"X-ANNIVERSARY:2012-04-05",
		"GENDER:F",
		"X-GENDER:Female",
		"LANG:en",
		"TZ:+0800",
		"GEO:geo:1,2",
		"ROLE:Mentor",
		"X-MAIDENNAME:Smith",
		"RELATED:Ben",
		"X-FAVORITE-FOOD;ENCODING=QUOTED-PRINTABLE:Caf=C3=A9",
		"KEY;ENCODING=b:QQ==",
		"LOGO;ENCODING=b:QQ==",
		"SOUND;BASE64:QQ==",
		...[
			"UID",
			"REV",
			"KIND",
			"CLASS",
			"MAILER",
			"PROFILE",
			"SOURCE",
			"NAME",
			"CLIENTPIDMAP",
			"XML",
			"X-ABUID",
			"X-ABCROP-RECTANGLE",
			"X-IMAGETYPE",
			"X-ADDRESSING-GRAMMAR",
			"X-MS-CARDPICTURE",
			"X-MS-OL-TEST",
			"X-EVOLUTION-TEST",
			"X-MOZILLA-TEST",
			"X-WAB-TEST",
		].map((k) => `${k}:ignored`),
	).contacts[0];
	expect(row?.extras).toEqual([
		{ label: "Anniversary", value: "2012-04-05" },
		{ label: "Gender", value: "F" },
		{ label: "Gender", value: "Female" },
		{ label: "Language", value: "en" },
		{ label: "Time zone", value: "+0800" },
		{ label: "Location", value: "geo:1,2" },
		{ label: "Role", value: "Mentor" },
		{ label: "Maiden name", value: "Smith" },
		{ label: "Related person", value: "Ben" },
		{ label: "Favorite food", value: "Café" },
	]);
	expect(row?.skipped).toEqual(["Public key attachment", "Logo attachment", "Sound attachment"]);
});

it("requires My Network in PRODID even with UUID, REV and private role flags", () => {
	const note = "Last contacted: 2026-04-01\nNext follow-up: 2026-06-01\nFollow-up note: Lunch";
	const row = read(
		"VERSION:4.0",
		"PRODID:-//Other//EN",
		"UID:urn:uuid:1",
		"REV:20260101T000000Z",
		"FN:Dr. 王大明",
		"ORG;X-CURRENT=FALSE:Lab",
		"TITLE;X-CURRENT=FALSE:Lead / Advisor",
		`NOTE:${note.replaceAll("\n", "\\n")}`,
	).contacts[0];
	expect(row?.note).toBe(note);
	expect(row?.lastContactedDate).toBe(null);
	expect(row?.nextFollowupDate).toBe(null);
	expect(row?.nextFollowupNote).toBe("");
	expect(row?.roles).toEqual([
		{ isCurrent: true, startDate: null, endDate: null, note: "", pastTitles: [] },
	]);
});

it("decodes known opaque IM handles while leaving explicit handles, links and other values alone", () => {
	const row = read(
		"FN:A",
		"IMPP:weixin:d%40ve",
		"IMPP;X-SERVICE-TYPE=Line:skype:d%20w",
		"IMPP:line://test",
		"IMPP;X-SERVICE-TYPE=Line:https://example.test/%40d",
		"IMPP;X-HANDLE=line:ignored",
		"X-SOCIALPROFILE;TYPE=twitter;X-USER=raw%20:twitter:x",
		"IMPP:unknown:raw%20",
		"X-OTHER-CONTACT:line:raw%20",
	).contacts[0];
	expect(row?.draft.sharedContacts.map((c) => c.value)).toEqual([
		"d@ve",
		"d w",
		"line://test",
		"https://example.test/%40d",
		"line",
		"raw%20",
		"unknown:raw%20",
		"line:raw%20",
	]);
});

it("joins country first, spaces adjacent ASCII components and retains omitted PO boxes", () => {
	const row = read(
		"FN:A",
		"ADR:Box 5;8樓;範例路一段1號;信義區;台北市;110;台灣",
		"ADR:;8樓;1 Main;Taipei;Taipei;110;Taiwan",
		"ADR:Box 6;;;;;;",
	).contacts[0];
	expect(row?.draft.sharedContacts.map((c) => c.value || c.valueLatin)).toEqual([
		"台灣110台北市信義區範例路一段1號8樓",
		"Taiwan 110 Taipei Taipei 1 Main 8樓",
		"Box 6",
	]);
	expect(row?.extras).toEqual([{ label: "PO box", value: "Box 5" }]);
});

it("keeps a retired alternative out of the active address and facts", () => {
	const row = read(
		"VERSION:4.0",
		"FN:A",
		"ADR;ALTID=1:;;台北;;;;",
		"ADR;ALTID=1;X-STATUS=RETIRED:Box 5;;Old St;;;;",
	).contacts[0];
	expect(row?.draft.sharedContacts).toEqual([
		{ kind: "address", label: "", value: "台北", valueLatin: "", extension: "" },
	]);
	expect(row?.skipped).toEqual(["Retired address Old St"]);
	expect(row?.extras).toEqual([]);
});

it("takes this product's facts back from the last paragraph of a note and from no other", () => {
	const row = read(
		"PRODID:-//My Network//EN",
		"FN:A",
		"NOTE:Top\\n\\nLast contacted: 2020-01-02\\n\\nBody\\nFollow-up note: Call\\nTail",
	).contacts[0];
	// The paragraph in the middle is the owner's own words, whatever they look like.
	expect(row?.note).toBe("Top\n\nLast contacted: 2020-01-02\n\nBody");
	expect(row?.lastContactedDate).toBe(null);
	// A remark runs on until another fact begins.
	expect(row?.nextFollowupNote).toBe("Call\nTail");
});

it("leaves what belongs to a card, and a fact given a second time, readable in the note", () => {
	const row = read(
		"PRODID:-//My Network//EN",
		"FN:A",
		"NOTE:Mine\\n\\nLast contacted: 2025-12-01\\nFollow-up note: Call\\nReceived: 2025-01-01\\nOccasion: Expo\\nhall B\\nLast contacted: 2024-01-01\\nFollow-up note: Again\\nNext follow-up: next spring\\nNext follow-up: 2026-01-01",
	).contacts[0];
	expect(row?.lastContactedDate).toBe("2025-12-01");
	expect(row?.nextFollowupDate).toBe("2026-01-01");
	expect(row?.nextFollowupNote).toBe("Call");
	// So does a date that is none: it says something, and only the note can hold it.
	expect(row?.note).toBe(
		"Mine\n\nReceived: 2025-01-01\nOccasion: Expo\nhall B\nLast contacted: 2024-01-01\nFollow-up note: Again\nNext follow-up: next spring",
	);
});

const own = ["VERSION:3.0", "PRODID:-//My Network//1//EN", "FN:王大明"];
const detail = (kind: string, value: string, extra: Record<string, string> = {}) => ({
	kind,
	value,
	valueLatin: "",
	label: "",
	extension: "",
	...extra,
});

it("hands each detail of an address-book card to the role it was written for", () => {
	const row = read(
		...own,
		"ORG:範例科技",
		"TITLE:經理",
		"TEL;TYPE=WORK,VOICE:0223456789",
		"item1.TEL;TYPE=WORK,VOICE:0287654321",
		"item1.X-ABLabel:總機",
		"item2.EMAIL;TYPE=INTERNET,WORK:club@example.test",
		"item2.X-ABLabel:同學會",
		"item3.TEL;TYPE=WORK,VOICE:0277776666",
		"item3.X-ABLabel:同學會 分機 7",
		"TEL;TYPE=CELL:0912345678",
		"EMAIL;TYPE=INTERNET,HOME:home@example.test",
		"item4.URL:https://line.me/ti/p/~abc",
		"item4.X-ABLabel:LINE",
		"item5.EMAIL;TYPE=INTERNET,WORK:line@example.test",
		"item5.X-ABLabel:LINE",
		"NOTE:主要身份: 範例科技\\n  職稱: 經理\\n其他身份: 同學會\\n  職稱: 會長\\n其他身份: LINE\\n  職稱: 顧問",
	).contacts[0];
	expect(row?.draft.identities.map((role) => [role.organization, role.contacts])).toEqual([
		// The main role's details carry no label, and a number of the owner's has no "work" on it.
		[bilingual("範例科技"), [detail("phone", "0223456789")]],
		// A further role's details carry its name, which is not something printed beside them.
		[
			bilingual("同學會"),
			[detail("email", "club@example.test"), detail("phone", "0277776666", { extension: "7" })],
		],
		[bilingual("", "LINE"), [detail("email", "line@example.test")]],
	]);
	expect(row?.draft.sharedContacts).toEqual([
		// A label of the detail's own: the main role's, or a further role's that had one. Not told.
		detail("phone", "0287654321", { label: "總機" }),
		detail("mobile", "0912345678"),
		detail("email", "home@example.test"),
		// An account link names its service, never a role, though here a role goes by that name.
		detail("website", "https://line.me/ti/p/~abc", { label: "LINE" }),
	]);
	expect(row?.note).toBe("");
});

it("keeps a detail with the person when two further roles go by the name on its label", () => {
	const lines = [
		...own,
		"ORG:範例科技;研發處",
		"item1.EMAIL;TYPE=INTERNET,WORK:sales@example.test",
		"item1.X-ABLabel:範例科技",
	];
	const one = read(...lines, "NOTE:主要身份: 範例科技 — 研發處\\n其他身份: 範例科技 — 業務處")
		.contacts[0];
	// The main role is never named on a label, so this can only be the other one.
	expect(one?.draft.identities.map((role) => role.contacts.length)).toEqual([0, 1]);
	expect(one?.draft.sharedContacts).toEqual([]);
	const two = read(
		...lines,
		"NOTE:主要身份: 範例科技 — 研發處\\n其他身份: 範例科技 — 業務處\\n其他身份: 範例科技 — 財務處",
	).contacts[0];
	expect(two?.draft.identities.map((role) => role.contacts.length)).toEqual([0, 0, 0]);
	expect(two?.draft.sharedContacts).toEqual([
		detail("email", "sales@example.test", { label: "範例科技" }),
	]);
});

it("joins the two lines an address-book card gives an address printed in two scripts", () => {
	const row = read(
		...own,
		"ORG:範例科技",
		"ADR;TYPE=WORK:;;台北市信義區松仁路1號;;;;",
		"ADR;TYPE=WORK:;;1 Songren Rd.\\, Taipei;;;;",
		"ADR;TYPE=WORK:;;高雄市前鎮區成功二路2號;;;;",
		"ADR;TYPE=WORK:;;新竹市東區光復路3號;;;;",
		"item1.ADR;TYPE=HOME:;;4 University Rd.\\, Tainan;;;;",
		"item1.X-ABLabel:老家",
		"item2.ADR;TYPE=HOME:;;台南市東區大學路4號;;;;",
		"item2.X-ABLabel:老家",
		"ADR;TYPE=WORK:;;5 Minsheng Rd.\\, Taichung;;;;",
		"EMAIL;TYPE=INTERNET,WORK:a@example.test",
		"ADR;TYPE=WORK:;;台中市西區民生路5號;;;;",
	).contacts[0];
	const address = (value: string, valueLatin: string, label = "") =>
		detail("address", value, { valueLatin, label });
	expect(row?.draft.identities[0]?.contacts).toEqual([
		address("台北市信義區松仁路1號", "1 Songren Rd., Taipei"),
		// Two in the same script are two addresses.
		address("高雄市前鎮區成功二路2號", ""),
		address("新竹市東區光復路3號", ""),
		// Something written between two lines means they were never one address.
		address("", "5 Minsheng Rd., Taichung"),
		detail("email", "a@example.test"),
		address("台中市西區民生路5號", ""),
	]);
	// Either script may come first: the file follows the order its owner prefers.
	expect(row?.draft.sharedContacts).toEqual([
		address("台南市東區大學路4號", "4 University Rd., Tainan", "老家"),
	]);
});

it("keeps two addresses apart when their labels or their types differ, or the file is another's", () => {
	const pair = (first: string, second: string, mine = true) =>
		read(
			...(mine ? own : ["VERSION:3.0", "FN:王大明"]),
			`${first}:;;台北市信義區松仁路1號;;;;`,
			...(first.startsWith("item") ? ["item1.X-ABLabel:甲"] : []),
			`${second}:;;1 Songren Rd.\\, Taipei;;;;`,
			...(second.startsWith("item") ? ["item2.X-ABLabel:乙"] : []),
		).contacts[0]?.draft.sharedContacts.length;
	expect(pair("ADR;TYPE=WORK", "ADR;TYPE=WORK")).toBe(1);
	expect(pair("ADR;TYPE=WORK", "ADR;TYPE=HOME")).toBe(2);
	expect(pair("item1.ADR;TYPE=WORK", "item2.ADR;TYPE=WORK")).toBe(2);
	expect(pair("ADR;TYPE=WORK", "ADR;TYPE=WORK", false)).toBe(2);
});

it("never lets an address that already has both scripts take or lose a line", () => {
	const address = (value: string, valueLatin: string) => detail("address", value, { valueLatin });
	// Alternatives of one address need not stand together, and are joined before anything else.
	expect(
		read(
			...own,
			"ADR;TYPE=WORK;ALTID=1:;;台北市信義區松仁路1號;;;;",
			"ADR;TYPE=WORK:;;2 Other Rd.\\, Taipei;;;;",
			"ADR;TYPE=WORK;ALTID=1:;;1 Songren Rd.\\, Taipei;;;;",
		).contacts[0]?.draft.sharedContacts,
	).toEqual([
		address("台北市信義區松仁路1號", "1 Songren Rd., Taipei"),
		address("", "2 Other Rd., Taipei"),
	]);
	expect(
		read(
			...own,
			"ADR;TYPE=WORK:;;高雄市前鎮區成功二路2號;;;;",
			"ADR;TYPE=WORK;ALTID=2:;;台中市西區民生路5號;;;;",
			"ADR;TYPE=WORK:;;新竹市東區光復路3號;;;;",
			"ADR;TYPE=WORK;ALTID=2:;;5 Minsheng Rd.\\, Taichung;;;;",
		).contacts[0]?.draft.sharedContacts,
	).toEqual([
		address("高雄市前鎮區成功二路2號", ""),
		address("台中市西區民生路5號", "5 Minsheng Rd., Taichung"),
		address("新竹市東區光復路3號", ""),
	]);
	// Nor does it matter which of the two comes first.
	expect(
		read(
			...own,
			"ADR;TYPE=WORK:;;2 Other Rd.\\, Taipei;;;;",
			"ADR;TYPE=WORK;ALTID=1:;;台北市信義區松仁路1號;;;;",
			"ADR;TYPE=WORK;ALTID=1:;;1 Songren Rd.\\, Taipei;;;;",
		).contacts[0]?.draft.sharedContacts,
	).toEqual([
		address("", "2 Other Rd., Taipei"),
		address("台北市信義區松仁路1號", "1 Songren Rd., Taipei"),
	]);
});

it("does not join a line to an address that was left out", () => {
	const row = read(
		...own,
		"ADR;TYPE=WORK;X-STATUS=RETIRED:;;台北市信義區松仁路1號;;;;",
		"ADR;TYPE=WORK:;;2 Other Rd.\\, Taipei;;;;",
	).contacts[0];
	expect(row?.draft.sharedContacts).toEqual([
		detail("address", "", { valueLatin: "2 Other Rd., Taipei" }),
	]);
	expect(row?.skipped).toEqual(["Retired address 台北市信義區松仁路1號"]);
});

it("reads both scripts of a name in the summary where either holds the separator itself", () => {
	const row = read(
		...own,
		"ORG:甲 / 乙 A / B",
		"NOTE:主要身份: 甲 / 乙 / A / B\\n過去身份: 丙 / 丁\\n過去身份: C / D\\n過去身份: 戊 / E / 己",
	).contacts[0];
	expect(row?.draft.identities.map((role) => role.organization)).toEqual([
		bilingual("甲 / 乙", "A / B"),
		bilingual("丙 / 丁"),
		bilingual("", "C / D"),
		// Local script on both sides of the Latin: no one place divides the two.
		bilingual("戊 / E / 己"),
	]);
	expect(row?.note).toBe("");
});

it("leaves a summary as text when a line of it could be read two ways or not at all", () => {
	for (const [org, summary] of [
		// Which part is the department cannot be told.
		["甲 — 乙;丙", "主要身份: 甲 — 乙 — 丙"],
		["甲", "主要身份: 甲\n其他身份: 乙 — 丙 — 丁"],
		["甲", "主要身份: 甲\n  期間: 去年 至 至今"],
		["甲", "主要身份: 甲\n  期間: 去年 至 2021-01-01"],
		["甲", "主要身份: 甲\n  期間: 2020-01-01 至 明年"],
		// It describes someone else's main role, so none of it is taken for this card's.
		["甲", "主要身份: 乙\n其他身份: 丙"],
		["甲", "主要身份: 甲\n  期間: ? 至 ?"],
		["甲", "主要身份: 甲\n  期間: 2020-01-01 至 2021-01-01 至 2022-01-01"],
		["甲", "主要身份: 甲\n  電話: 02"],
		["甲", "主要身份: 甲\n其他身份: 乙\n還有別的"],
		["甲", "照舊\n主要身份: 甲\n其他身份: 乙"],
	] as const) {
		const row = read(...own, `ORG:${org}`, `NOTE:mine\\n\\n${summary.replaceAll("\n", "\\n")}`)
			.contacts[0];
		expect(row?.draft.identities.length).toBe(1);
		expect(row?.roles).toEqual([
			{ isCurrent: true, startDate: null, endDate: null, note: "", pastTitles: [] },
		]);
		expect(row?.note).toBe(`mine\n\n${summary}`);
	}
});

it("drops system categories and standard homepage labels while retaining custom ones", () => {
	const row = read(
		"FN:A",
		"CATEGORIES:myContacts,starred,Clients,starred project",
		"item1.URL:https://example.test",
		"item1.X-ABLabel:HomePage",
		"item2.URL:https://example.test/lab",
		"item2.X-ABLabel:Lab",
	).contacts[0];
	expect(row?.tags).toEqual(["Clients", "starred project"]);
	expect(row?.draft.sharedContacts.map((c) => c.label)).toEqual(["", "Lab"]);
});

it("keeps user-supplied parameters on NOTE from masquerading as the product identifier", () => {
	const row = read(
		"FN:A",
		"NOTE;X-MN-PROPERTY=PRODID:My Network",
		"NOTE:Last contacted: 2026-01-31",
	).contacts[0];
	expect(row?.lastContactedDate).toBe(null);
	expect(row?.note).toBe("My Network\n\nLast contacted: 2026-01-31");
});

it("takes a summary on its own when a later paragraph only looks like more of it", () => {
	const row = read(...own, "ORG:甲", "NOTE:主要身份: 甲\\n過去身份: 丙\\n\\n其他身份: 乙")
		.contacts[0];
	expect(row?.draft.identities.map((role) => role.organization)).toEqual([
		bilingual("甲"),
		bilingual("丙"),
	]);
	expect(row?.roles.map((role) => role.isCurrent)).toEqual([true, false]);
	expect(row?.note).toBe("其他身份: 乙");
});

it("restores a period written into the note of either form of card", () => {
	for (const version of ["3.0", "4.0"]) {
		const row = read(
			`VERSION:${version}`,
			"PRODID:-//My Network//1//EN",
			"FN:王大明",
			"ORG:甲",
			"NOTE:mine\\n\\n任職期間 (甲): 2020-01-01 至 至今\\n身份備註 (甲): 每週三",
		).contacts[0];
		expect(row?.roles).toEqual([
			{ isCurrent: true, startDate: "2020-01-01", endDate: null, note: "每週三", pastTitles: [] },
		]);
		expect(row?.note).toBe("mine");
	}
});

it("reads roles out of a note only in a file this product wrote", () => {
	const row = read("VERSION:3.0", "FN:王大明", "ORG:甲", "NOTE:主要身份: 甲\\n其他身份: 乙")
		.contacts[0];
	expect(row?.draft.identities.map((role) => role.organization)).toEqual([bilingual("甲")]);
	expect(row?.note).toBe("主要身份: 甲\n其他身份: 乙");
});

it("keeps the first usable portrait and reports alternate names and unsupported brands", () => {
	const [row] = read(
		"VERSION:4.0",
		"FN:林玉",
		"FN:王芳",
		"FN:Yu Lin",
		"FN:Fang Wang",
		"PHOTO:data:image/avif,%00%00%00%18ftypavif%00%00%00%00avifmif1",
		"PHOTO:data:image/heif,%00%00%00%18ftypmif1%00%00%00%00avifmif1",
		"PHOTO:data:image/gif,GIF89a",
		"PHOTO:data:image/jpeg,%FF%D8%FF",
	).contacts;
	expect(row?.draft.person.name).toEqual(bilingual("林玉", "Yu Lin"));
	expect(row?.photo?.mime).toBe("image/gif");
	expect(row?.skipped).toEqual([
		"Alternate name 王芳",
		"Alternate name Fang Wang",
		"Photo is not a supported image",
		"Photo is not a supported image",
		"Additional photo",
	]);
});

it("matches translated labels, retains standalone addresses and identifies chat links", () => {
	const [row] = read(
		"VERSION:3.0",
		"FN:Yu Lin",
		"ORG:Bay",
		"ADR;TYPE=WORK;LANGUAGE=en:;;Lane;;;;",
		"LABEL;LANGUAGE=en:1 Bay Lane",
		"LABEL;TYPE=HOME:Home Lane",
		"LABEL:Side Lane",
		"IMPP:https://wa.me/123",
		"X-SOCIALPROFILE:https://line.me/ti/p/~yu",
	).contacts;
	expect(row?.draft.sharedContacts).toMatchObject([{ kind: "address", valueLatin: "Home Lane" }]);
	expect(row?.draft.identities[0]?.contacts).toMatchObject([
		{ kind: "address", valueLatin: "Side Lane" },
		{ kind: "address", valueLatin: "1 Bay Lane" },
		{ kind: "whatsapp", value: "https://wa.me/123" },
		{ kind: "line", value: "https://line.me/ti/p/~yu" },
	]);
});

it("ignores empty details and incomplete property headers without dropping the contact", () => {
	const [row] = read(
		"FN:Yu Lin",
		"EMAIL:  ",
		"TEL;TYPE=WORK",
		"EMAIL;TYPE=HOME",
		"ADR;TYPE=HOME",
		"IMPP;TYPE=LINE",
	).contacts;
	expect(row?.draft).toMatchObject({
		person: { name: bilingual("", "Yu Lin") },
		identities: [],
		sharedContacts: [],
	});
});

it("retains added roles beyond the owner metadata and orders numbered groups first", () => {
	const metadata = {
		version: 1,
		categories: [],
		lastContactedDate: null,
		nextFollowupDate: null,
		nextFollowupNote: "",
		roles: [],
		points: {},
	};
	const [row] = read(
		"VERSION:4.0",
		"PRODID:-//My Network//EN",
		"FN:Yu Lin",
		"ORG:Bay",
		"team.ORG:Grove",
		"item2.ORG:Lake",
		"item2.TITLE:",
		"ORG:Hill",
		`X-MYNETWORK-METADATA:${JSON.stringify(metadata)}`,
	).contacts;
	expect(row?.draft.identities.map((r) => [r.organization.latin, r.titles])).toEqual([
		["Lake", []],
		["Bay", []],
		["Grove", []],
		["Hill", []],
	]);
});

it("routes multiline remarks to title-only roles including a former role", () => {
	const [row] = read(
		...own,
		"TITLE:Lead",
		"NOTE:Primary identity: \\n  Title: Lead\\nOther identity: \\n  Title: 顧問 / Advisor\\nPast identity: \\n  Past title: Intern\\n\\nRole note (Advisor 顧問): First\\nSecond\\nRole note (Intern): Summer",
	).contacts;
	expect(row?.roles).toMatchObject([
		{ note: "" },
		{ note: "First\nSecond" },
		{ note: "Summer", isCurrent: false, pastTitles: [0] },
	]);
	expect(row?.note).toBe("");
});

it("recovers a department without a company and removes an extension-only note", () => {
	const [row] = read(
		...own,
		"ORG:;Studio",
		"NOTE:Primary identity: Studio\\nOther identity: Bay",
	).contacts;
	expect(row?.draft.identities).toMatchObject([
		{ organization: bilingual(), department: bilingual("", "Studio") },
		{ organization: bilingual("", "Bay") },
	]);
	const [phone] = read(...own, "TEL:tel:1234567;ext=42", "NOTE:1234567 ext. 42").contacts;
	expect(phone?.draft.sharedContacts).toMatchObject([{ value: "1234567", extension: "42" }]);
	expect(phone?.note).toBe("");
});
