import sharp from "sharp";
import { expect, it } from "vitest";
import { contact, person, role, title } from "../../../test/helpers/person-detail.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { exportLabels } from "./labels.ts";
import {
	detectLocalLanguage,
	escapeVCardValue,
	foldVCardLine,
	identityVCard,
	parseVCards,
	relationshipFacts,
	splitStructuredName,
	toVCards,
	type VCardOptions,
} from "./vcard.ts";

const options = {
	version: "3.0",
	layout: "person",
	prefer: "local",
	productId: "-//My Network//0.1.0//EN",
} satisfies VCardOptions;
const complete = { ...options, version: "4.0", extension: "pause" } satisfies VCardOptions;

function desk(extension = "123") {
	return person({
		reading: "Wang Da Ming",
		nickname: "Dave",
		note: "Hello, world",
		tags: [{ name: "Demo", id: "tag", source: "user", category: "custom" }],
		identities: [
			role({
				contacts: [
					contact("phone", "+12345678901", { extension, label: "Desk" }),
					contact("email", "d@example.test"),
					contact("address", "測試街", { valueLatin: "Test Street" }),
					contact("website", "https://example.test"),
				],
			}),
		],
	});
}

it("pins the address-book card: both scripts side by side and the address as printed", () => {
	expect(toVCards([desk()], options).split("\r\n")).toEqual([
		"BEGIN:VCARD",
		"VERSION:3.0",
		"PRODID:-//My Network//0.1.0//EN",
		"UID:urn:uuid:01912345-6789-7abc-8123-456789abcdef",
		"REV:2026-05-01T01:02:03Z",
		"N:王大明 David Wang;;;;",
		"FN:王大明 David Wang",
		"X-PHONETIC-LAST-NAME:Wang Da Ming",
		"NICKNAME:Dave",
		"ORG:範例科技 Example Co.;研發 R&D",
		"TITLE:經理 Manager",
		"item1.TEL;TYPE=WORK,VOICE:+12345678901",
		"item1.X-ABLabel:Desk 分機 123",
		"EMAIL;TYPE=INTERNET,WORK:d@example.test",
		"ADR;TYPE=WORK:;;測試街;;;;",
		"ADR;TYPE=WORK:;;Test Street;;;;",
		"URL;TYPE=WORK:https://example.test",
		"CATEGORIES:Demo",
		"NOTE:Hello\\, world\\n\\n+12345678901 分機 123",
		"END:VCARD",
		"",
	]);
});

it("writes an extension so that no importer dials a wrong number", () => {
	const lines = (extension: "label" | "pause" | "android", ext = "123") =>
		toVCards([desk(ext)], { ...options, extension, language: "en" }).split("\r\n");
	expect(lines("label")).toEqual(
		expect.arrayContaining([
			"item1.TEL;TYPE=WORK,VOICE:+12345678901",
			"item1.X-ABLabel:Desk ext. 123",
			"NOTE:Hello\\, world\\n\\n+12345678901 ext. 123",
		]),
	);
	expect(lines("pause")).toEqual(
		expect.arrayContaining([
			"item1.TEL;TYPE=WORK,VOICE:+12345678901,123",
			"item1.X-ABLabel:Desk",
			"NOTE:Hello\\, world",
		]),
	);
	expect(lines("android")).toContain("item1.TEL;TYPE=WORK,VOICE:+12345678901p123");
	// Only digits can follow a pause. Anything else stays out of the number.
	expect(lines("pause", "12A")).toEqual(
		expect.arrayContaining([
			"item1.TEL;TYPE=WORK,VOICE:+12345678901",
			"item1.X-ABLabel:Desk ext. 12A",
		]),
	);
	for (const extension of ["label", "pause", "android"] as const) {
		for (const language of ["zh-TW", "en"] as const) {
			const [card] = parseVCards(toVCards([desk()], { ...options, extension, language }));
			expect(card?.phones).toMatchObject([
				{ value: "+12345678901", extension: "123", label: "Desk", types: ["WORK", "VOICE"] },
			]);
		}
	}
});

it("puts the main role in the fields a phone shows and every other role in the note", () => {
	const shared = contact("mobile", "+886912345678");
	const p = person({
		identities: [
			role({
				id: "past",
				isPrimary: false,
				isCurrent: false,
				organization: {
					id: "u",
					kind: "academic",
					name: bilingual("範例大學", "Example University"),
				},
				department: bilingual(),
				titles: [title("教授", "Professor")],
				contacts: [contact("phone", "+886200000000")],
			}),
			role({
				id: "guild",
				isPrimary: false,
				organization: {
					id: "g",
					kind: "association",
					name: bilingual("範例公會", "Example Guild"),
				},
				department: bilingual(),
				titles: [title("理事", "Director")],
				contacts: [shared, contact("phone", "+886277777777"), contact("email", "g@example.test")],
			}),
			role({
				titles: [
					title("助理", "Assistant", false),
					title("經理", "Manager"),
					title("技術長", "CTO"),
				],
				contacts: [
					shared,
					contact("phone", "+886288888888"),
					contact("fax", "+886299999999", { status: "retired" }),
				],
			}),
		],
		contacts: [contact("email", "home@example.test", { identityId: null })],
	});
	const output = toVCards([p], options);
	const lines = output.split("\r\n");
	expect(lines.filter((line) => /(^|\.)(ORG|TITLE|TEL|EMAIL)[;:]/.test(line))).toEqual([
		"ORG:範例科技 Example Co.;研發 R&D",
		"TITLE:經理 Manager / 技術長 CTO",
		"TEL;TYPE=CELL:+886912345678",
		"TEL;TYPE=WORK,VOICE:+886288888888",
		"item1.TEL;TYPE=WORK,VOICE:+886277777777",
		"item2.EMAIL;TYPE=INTERNET,WORK:g@example.test",
		"EMAIL;TYPE=INTERNET,HOME:home@example.test",
	]);
	expect(lines.filter((line) => line.includes("X-ABLabel"))).toEqual([
		"item1.X-ABLabel:範例公會",
		"item2.X-ABLabel:範例公會",
	]);
	const [card] = parseVCards(output);
	expect(card?.note.split("\n")).toEqual([
		"主要身份: 範例科技 / Example Co. — 研發 / R&D",
		"  過去職稱: 助理 / Assistant",
		"  職稱: 經理 / Manager",
		"  職稱: 技術長 / CTO",
		"其他身份: 範例公會 / Example Guild",
		"  職稱: 理事 / Director",
		"過去身份: 範例大學 / Example University",
		"  過去職稱: 教授 / Professor",
	]);
	// One card per role: the role that ended still shows what it was.
	const cards = parseVCards(toVCards([p], { ...options, layout: "identity" }));
	expect(
		cards.map((c) => [c.orgs[0]?.name, c.titles[0]?.value, c.phones.map((t) => t.value)]),
	).toEqual([
		["範例科技 Example Co.", "經理 Manager / 技術長 CTO", ["+886912345678", "+886288888888"]],
		["範例公會 Example Guild", "理事 Director", ["+886912345678", "+886277777777"]],
		["範例大學 Example University", "教授 Professor", ["+886200000000"]],
	]);
});

it("hands others a card without anything the owner wrote about the person", () => {
	const p = person({
		reading: "Wang Da Ming",
		nickname: "Dave",
		note: "Prefers calls after lunch",
		nextFollowupNote: "Invite",
		tags: [{ name: "Demo", id: "tag", source: "user", category: "custom" }],
		contacts: [contact("mobile", "+886900000000", { identityId: null })],
		identities: [
			role({
				note: "Met at a trade fair",
				contacts: [
					contact("phone", "+886288888888", { extension: "42" }),
					contact("line", "@sample"),
					contact("wechat", "sample"),
					contact("other", "live:sample", { label: "Skype" }),
				],
			}),
		],
	});
	expect(toVCards([p], { ...options, audience: "public" }).split("\r\n")).toEqual([
		"BEGIN:VCARD",
		"VERSION:3.0",
		"N:王大明 David Wang;;;;",
		"FN:王大明 David Wang",
		"X-PHONETIC-LAST-NAME:Wang Da Ming",
		"ORG:範例科技 Example Co.;研發 R&D",
		"TITLE:經理 Manager",
		"item1.TEL;TYPE=WORK,VOICE:+886288888888",
		"item1.X-ABLabel:分機 42",
		"item2.URL:https://line.me/R/ti/p/%40sample",
		"item2.X-ABLabel:LINE",
		"NOTE:+886288888888 分機 42\\nWeChat: sample\\nSkype: live:sample",
		"END:VCARD",
		"",
	]);
	const own = toVCards([p], options).replaceAll("\r\n ", "");
	for (const fact of [
		"Prefers calls after lunch",
		"Invite",
		"Met at a trade fair",
		"+886900000000",
	])
		expect(own).toContain(fact);
});

it("keeps awkward text intact in the address-book card", async () => {
	const awkward = ';,"^n:\\\n🦉';
	const jpeg = await sharp({ create: { width: 30, height: 30, channels: 3, background: "blue" } })
		.jpeg()
		.toBuffer();
	const p = person({
		name: bilingual(`王大明${awkward}`, `David Wang${awkward}`),
		note: awkward,
		tags: [{ id: "tag", name: awkward, category: "custom", source: "user" }],
		identities: [
			role({
				organization: { id: "o", kind: "company", name: bilingual(`範例${awkward}`, "") },
				contacts: [
					contact("email", `User${awkward}@example.test`),
					contact("address", "臺北".repeat(60), {
						valueLatin: ` Suite${awkward} `,
						label: "Office",
					}),
				],
			}),
		],
	});
	const output = toVCards([p], { ...options, photos: new Map([[p.id, jpeg]]) });
	expect(output.replaceAll("\r\n ", "")).toContain(
		`PHOTO;ENCODING=b;TYPE=JPEG:${jpeg.toString("base64")}`,
	);
	for (const line of output.split("\r\n")) {
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
		expect(Buffer.from(line).toString()).toBe(line);
	}
	const [card] = parseVCards(output);
	expect(card).toMatchObject({
		formattedName: `王大明${awkward} David Wang${awkward}`,
		categories: [awkward],
		note: awkward,
		orgs: [{ name: `範例${awkward}`, department: "研發 R&D" }],
		emails: [{ value: `User${awkward}@example.test` }],
		addresses: [
			{ street: "臺北".repeat(60), label: "Office", locality: "", region: "", country: "" },
			{ street: ` Suite${awkward} `, label: "Office" },
		],
	});
});

it("round trips all three bilingual identities in the complete card", () => {
	const awkward = ';,"^n:\\\n🦉';
	const identities = ["a", "b", "c"].map((id, i) =>
		role({
			id,
			isPrimary: i === 0,
			organization: {
				id,
				kind: "association",
				name: bilingual(`範例${id}${awkward}`, `Example ${id}${awkward}`),
			},
			department: bilingual(`研發${i}${awkward}`, `Lab ${i}${awkward}`),
			titles: [
				title(`經理${i}${awkward}`, `Manager ${i}${awkward}`),
				title(`會長${i}`, `Chair ${i}`),
			],
			contacts: [
				contact("phone", `+88621234567${i}`, {
					identityId: id,
					extension: "123",
					label: `Desk${i}`,
				}),
				contact("email", `User${i}${awkward}@example.test`, { identityId: id, label: `Inbox${i}` }),
				contact("address", i === 0 ? "臺北".repeat(60) : ` 測試街${i}${awkward} `, {
					identityId: id,
					valueLatin: `Suite ${i}${awkward}`,
					label: `Office${i}`,
				}),
			],
		}),
	);
	const p = person({
		name: bilingual(`王大明${awkward}`, `David Wang${awkward}`),
		identities,
		nickname: awkward,
		reading: awkward,
		tags: [{ id: "tag", name: awkward, category: "custom", source: "user" }],
		note: awkward,
	});
	const output = toVCards([p], complete);
	expect(output.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
	for (const line of output.split("\r\n")) {
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
		expect(Buffer.from(line).toString()).toBe(line);
	}
	const cards = parseVCards(output);
	expect(cards).toHaveLength(1);
	const card = cards[0];
	expect(card).toMatchObject({
		version: "4.0",
		reading: awkward,
		nickname: awkward,
		categories: [awkward],
		note: awkward,
		uid: `urn:uuid:${p.id}`,
	});
	expect(card?.formattedNames.map((n) => n.value)).toEqual([p.name.local, p.name.latin]);
	const scripts = ["local", "latin"] as const;
	expect(card?.orgs).toMatchObject(
		identities.flatMap((id, i) =>
			scripts.map((s) => ({
				group: `item${i + 1}`,
				name: id.organization?.name[s],
				department: id.department[s],
			})),
		),
	);
	expect(card?.titles).toMatchObject(
		identities.flatMap((id, i) =>
			id.titles.flatMap((t) => scripts.map((s) => ({ group: `item${i + 1}`, value: t.title[s] }))),
		),
	);
	expect(card?.phones).toMatchObject(
		identities.map((id, i) => ({
			group: `item${i + 1}`,
			value: id.contacts[0]?.value,
			extension: "123",
			label: `Desk${i}`,
			types: ["WORK", "VOICE"],
		})),
	);
	expect(card?.emails).toMatchObject(
		identities.map((id, i) => ({
			group: `item${i + 1}`,
			value: id.contacts[1]?.value,
			label: `Inbox${i}`,
		})),
	);
	expect(card?.addresses).toMatchObject(
		identities.flatMap((id, i) =>
			[id.contacts[2]?.value, id.contacts[2]?.valueLatin].map((street) => ({
				group: `item${i + 1}`,
				street,
				formattedLabel: street,
				label: `Office${i}`,
				poBox: "",
				extended: "",
				locality: "",
				region: "",
				postalCode: "",
				country: "",
			})),
		),
	);
});
it("pairs 4.0 alternatives by property, detects scripts and uses preferred order", () => {
	const p = person({
		name: bilingual("山田たろう", "Taro Yamada"),
		identities: [
			role({
				titles: [title("부장", "Manager")],
				contacts: [contact("address", "東京都あ", { valueLatin: "Tokyo" })],
			}),
		],
	});
	const output = toVCards([p], { ...complete, prefer: "latin" });
	expect(output).toContain(
		"FN;ALTID=1;LANGUAGE=en:Taro Yamada\r\nFN;ALTID=1;LANGUAGE=ja:山田たろう\r\n",
	);
	const [card] = parseVCards(output);
	expect(card?.rev).toBe("20260501T010203Z");
	const pairs = [
		card?.formattedNames,
		card?.structuredNames,
		card?.orgs,
		card?.titles,
		card?.addresses,
	];
	expect(pairs.map((pair) => pair?.map((v) => v.language))).toEqual([
		["en", "ja"],
		["en", "ja"],
		["en", "zh"],
		["en", "ko"],
		["en", "ja"],
	]);
	expect(pairs.map((pair) => pair?.map((v) => v.altId))).toEqual(
		["1", "2", "3", "4", "5"].map((id) => [id, id]),
	);
	expect(card?.addresses[1]?.params.LABEL).toBe("東京都あ");
	expect(detectLocalLanguage("日本")).toBe("zh");
});
it("splits only names with clear boundaries", () => {
	expect(splitStructuredName("Mary Jane Wang")).toEqual(["Wang", "Mary Jane", "", "", ""]);
	expect(splitStructuredName("山田　太郎")).toEqual(["山田", "太郎", "", "", ""]);
	for (const name of ["歐陽修", "王 David", "金 田 小", "Lee\nWang", ""])
		expect(splitStructuredName(name)).toEqual([name, "", "", "", ""]);
});
it("keeps every past role behind current ones in the complete card", () => {
	const past = role({ id: "old", isCurrent: false, isPrimary: false });
	const main = role({ titles: [title("前", "Former", false)] });
	const next = role({ id: "b", isPrimary: false, titles: [title("現", "Active")] });
	const p = person({ identities: [past, next, main] });
	const [card] = parseVCards(toVCards([p], { ...complete, prefer: "latin" }));
	expect(card?.titles.map((t) => [t.group, t.value, t.isCurrent])).toEqual([
		["item2", "Active", true],
		["item2", "現", true],
		["item1", "Former", false],
		["item1", "前", false],
		["item3", "Manager", false],
		["item3", "經理", false],
	]);
	expect(card?.orgs.map((o) => o.isCurrent)).toEqual([true, true, true, true, false, false]);
	for (const entry of [...(card?.orgs ?? []), ...(card?.titles ?? [])]) {
		if (!entry.isCurrent) {
			expect(entry.params["X-CURRENT"]).toBe("FALSE");
			expect(entry.params.PREF).toBeUndefined();
		}
	}
});
it("separates identity cards and preserves personal contacts", () => {
	const p = person({
		identities: [
			role(),
			role({
				id: "b",
				isPrimary: false,
				organization: null,
				contacts: [contact("email", "b@example.test")],
			}),
		],
		contacts: [contact("mobile", "+12345678901", { identityId: null, label: "Home" })],
	});
	const cards = parseVCards(toVCards([p], { ...options, layout: "identity", prefer: "latin" }));
	expect(cards.map((c) => c.uid)).toEqual(["a", "b"].map((id) => `urn:uuid:${p.id}:${id}`));
	expect(cards.map((c) => c.phones[0]?.label)).toEqual(["Home", "Home"]);
	expect(cards[0]?.emails).toEqual([]);
	expect(cards[1]?.formattedName).toBe("David Wang 王大明");
	expect(cards[1]?.structuredName).toMatchObject({ given: "", family: "David Wang 王大明" });
	expect(parseVCards(identityVCard(p, "b", { ...options, prefer: "latin" }))).toEqual(
		cards.slice(1),
	);
	expect(() => identityVCard(p, "missing", options)).toThrowError(
		expect.objectContaining({ code: "not_found" }),
	);
});
it.each(["pause", "label", "android"] as const)(
	"retains addresses, CRLF and phone metadata in the complete card (%s)",
	(extension) => {
		const contacts = [
			contact("address", "first"),
			contact("address", "second\r\nfloor", { label: "Postal" }),
			contact("mobile", "+1 234 567 8901", {
				normalized: "+12345678901",
				extension: "42",
				isPrimary: true,
			}),
			contact("fax", "02 1234", { status: "retired" }),
			contact("phone", "+12345678901", { extension: "123" }),
		];
		const output = toVCards([person({ identities: [role({ contacts })] })], {
			...complete,
			extension,
		});
		const [card] = parseVCards(output);
		expect(card?.addresses.map((a) => [a.street, a.formattedLabel, a.label])).toEqual([
			["first", "first", ""],
			["second\r\nfloor", "second\r\nfloor", "Postal"],
		]);
		expect(card?.phones[0]).toMatchObject({
			value: "+12345678901",
			extension: "42",
			types: ["CELL"],
			params: { "X-PRINTED": "+1 234 567 8901", PREF: "1" },
		});
		expect(card?.phones[1]).toMatchObject({
			value: "02 1234",
			types: ["WORK", "FAX"],
			params: { "X-STATUS": "RETIRED" },
		});
		expect(card?.phones[2]).toMatchObject({ value: "+12345678901", extension: "123", label: "" });
		expect(output).toContain(
			{
				pause: "item1.TEL;VALUE=uri;TYPE=WORK,VOICE:tel:+12345678901;ext=123\r\n",
				label:
					"item1.TEL;VALUE=uri;TYPE=WORK,VOICE:tel:+12345678901\r\nitem1.X-ABLabel:分機 123\r\n",
				android: "item1.TEL;VALUE=text;TYPE=WORK,VOICE:+12345678901p123\r\n",
			}[extension],
		);
	},
);
it("keeps account handles, original URLs, notes and JPEG in the complete card", async () => {
	const kinds = [
		"line",
		"wechat",
		"whatsapp",
		"telegram",
		"facebook",
		"instagram",
		"linkedin",
		"x",
		"other",
	] as const;
	const accounts = kinds.map((kind) =>
		contact(kind, kind === "whatsapp" ? "+1 234 567 8901" : '@a:;,"^n\\😀', { label: kind }),
	);
	const site = "https://example.test/a;b,c?x=1";
	const p = person({
		note: "Notes",
		contacts: [...accounts, contact("website", site)],
		lastContactedDate: "2025-12-03",
		nextFollowupDate: "2026-12-03",
		nextFollowupNote: "Call",
		cards: [
			{
				id: "card",
				receivedDate: "2025-06-01",
				occasion: "Conference",
				introducerText: "Example",
				introducerPersonId: null,
				note: "Invite",
				identityIds: [],
				images: [],
				createdAt: "2025-06-01T12:00:00Z",
			},
		],
		identities: [role({ note: "Mentor", startDate: "2024-01-01" })],
	});
	const jpeg = await sharp({ create: { width: 30, height: 30, channels: 3, background: "blue" } })
		.jpeg()
		.toBuffer();
	const output = toVCards([p], { ...complete, photos: new Map([[p.id, jpeg]]) });
	expect(output.replaceAll("\r\n ", "")).toContain(
		`PHOTO:data:image/jpeg;base64,${jpeg.toString("base64")}`,
	);
	expect(output).not.toContain("PHONETIC");
	const [card] = parseVCards(output);
	expect(card?.socials).toMatchObject(
		accounts.map((c) => ({ value: c.value, service: c.kind, label: c.label })),
	);
	expect(card?.socials[2]?.uri).toBe("https://wa.me/12345678901");
	expect(card?.urls[0]?.value).toBe(site);
	for (const fact of [
		"Notes",
		"2025-12-03",
		"2026-12-03",
		"Call",
		"2025-06-01",
		"Conference",
		"Example",
		"Invite",
		"Mentor",
		"2024-01-01",
	])
		expect(card?.note).toContain(fact);
});
it("handles no people, no identities and missing scripts", () => {
	expect(toVCards([], options)).toBe("");
	const p = person({
		name: bilingual("", "Example"),
		contacts: [contact("email", "me@example.test", { identityId: null })],
	});
	const cards = parseVCards(
		toVCards([p, person({ name: bilingual() })], { ...options, layout: "identity" }),
	);
	expect(cards).toMatchObject([
		{ formattedName: "Example", orgs: [], emails: [{ value: "me@example.test" }] },
		{ formattedName: "", orgs: [] },
	]);
	expect(escapeVCardValue("a,;\\\n")).toBe("a\\,\\;\\\\\\n");
	expect(foldVCardLine("王".repeat(26))).toBe(`${"王".repeat(25)}\r\n 王`);
});

it("marks a historical identity without an organisation or title and keeps its contacts", () => {
	const p = person({
		identities: [
			role({
				isCurrent: false,
				isPrimary: false,
				organization: null,
				department: bilingual(),
				titles: [],
				contacts: [contact("phone", "123456")],
			}),
		],
		nextFollowupNote: "Ask for a new card",
	});
	expect(relationshipFacts(p, exportLabels("en"))).toEqual(["Follow-up note: Ask for a new card"]);
	expect(relationshipFacts(p, exportLabels(undefined))).toEqual(["聯絡備註: Ask for a new card"]);
	const output = toVCards([p], complete);
	expect(output).toContain(
		"item1.X-IDENTITY;X-CURRENT=FALSE:a\r\nitem1.TEL;VALUE=uri;TYPE=WORK,VOICE:tel:123456\r\n",
	);
	// The address-book card keeps a role that ended out of the dialler.
	expect(toVCards([p], options)).not.toContain("123456");
});

it("says that a role known by its title alone has ended, and nothing more of one still held", () => {
	const titled = (isCurrent: boolean) =>
		toVCards(
			[
				person({
					identities: [
						role({
							isCurrent,
							organization: null,
							department: bilingual(),
							titles: [title("理事", "", false)],
						}),
					],
				}),
			],
			complete,
		);
	// A former title on its own is what a role still held looks like when the title was given up.
	expect(titled(false)).toContain(
		"item1.X-IDENTITY;X-CURRENT=FALSE:a\r\nitem1.TITLE;LANGUAGE=zh;X-CURRENT=FALSE:理事\r\n",
	);
	expect(titled(true)).toContain("item1.TITLE;LANGUAGE=zh;X-CURRENT=FALSE:理事\r\n");
	expect(titled(true)).not.toContain("X-IDENTITY");
});

it("emits usable profile links and keeps a printed website verbatim", () => {
	const accountKinds = [
		"line",
		"wechat",
		"telegram",
		"facebook",
		"instagram",
		"linkedin",
		"x",
	] as const;
	const site = 'https://example.test/quote" and \\n';
	const p = person({
		contacts: [...accountKinds.map((kind) => contact(kind, "sample")), contact("website", site)],
	});
	const text = toVCards([p], complete);
	expect(text).toContain("IMPP;X-SERVICE-TYPE=line");
	expect(text).toContain("X-SOCIALPROFILE;TYPE=linkedin");
	const [card] = parseVCards(text);
	expect(card?.socials.map((account) => account.uri)).toEqual([
		"https://line.me/ti/p/~sample",
		"weixin://dl/chat?sample",
		"https://t.me/sample",
		"https://www.facebook.com/sample",
		"https://www.instagram.com/sample",
		"https://www.linkedin.com/in/sample",
		"https://x.com/sample",
	]);
	expect(card?.urls[0]?.value).toBe(site);
	// An official account keeps the "@" of its ID, written the way LINE documents the link.
	const official = person({ contacts: [contact("line", "@範例 shop")] });
	expect(parseVCards(toVCards([official], complete))[0]?.socials[0]).toMatchObject({
		value: "@範例 shop",
		uri: "https://line.me/R/ti/p/%40%E7%AF%84%E4%BE%8B%20shop",
	});
	expect(toVCards([official], options)).toContain(
		"URL:https://line.me/R/ti/p/%40%E7%AF%84%E4%BE%8B%20shop\r\n",
	);
});

it.each([
	["ดาว", "th"],
	["نور", "ar"],
	["Луна", "und-Cyrl"],
])("tags the local script of %s in the complete export", (name, language) => {
	const text = toVCards([person({ name: bilingual(name) })], complete);
	expect(text).toContain(`LANGUAGE=${language}:${name}`);
});

it("preserves a whitespace spelling and omits invalid revision and empty relationship fields", () => {
	const p = person({
		name: bilingual("   "),
		updatedAt: "unknown",
		cards: [
			{
				id: "card",
				receivedDate: null,
				occasion: "",
				introducerText: "",
				introducerPersonId: null,
				note: "",
				identityIds: [],
				images: [],
				createdAt: "2026-03-01T00:00:00Z",
			},
		],
	});
	expect(splitStructuredName(p.name.local)).toEqual(["   ", "", "", "", ""]);
	const text = toVCards([p], options);
	expect(text).not.toContain("REV:");
	expect(text).not.toContain("NOTE:");
});

it("exports a preferred number and an existing profile URL with encoded spaces", () => {
	const p = person({
		contacts: [
			contact("mobile", "0912345678", { isPrimary: true }),
			contact("linkedin", "https://www.linkedin.com/in/yu lin"),
		],
	});
	const text = toVCards([p], options);
	expect(text).toContain("TEL;TYPE=CELL,PREF:0912345678");
	expect(text).toContain("URL:https://www.linkedin.com/in/yu%20lin");
});

it("marks an unknown end date on a former role and omits blank titles", () => {
	const p = person({
		identities: [
			role({
				isCurrent: false,
				startDate: "2020-01-01",
				titles: [title("", ""), title("", "Editor")],
			}),
		],
	});
	const [card] = parseVCards(toVCards([p], { ...options, language: "en" }));
	expect(card?.note).toBe(
		"Past identity: 範例科技 / Example Co. — 研發 / R&D\n  Past title: Editor\n  Period: 2020-01-01 to ?",
	);
});
