import { expect, it } from "vitest";
import { parseVCards } from "./parse-vcard.ts";

it("reads 2.1 soft breaks, legacy charsets, bare parameters and grouped labels", () => {
	const [card] = parseVCards(
		[
			"\uFEFFBEGIN:VCARD",
			"VERSION:2.1",
			"N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=E7=8E=8B;=E5=A4=",
			"=A7=E6=98=8E;;;",
			"ORG;CHARSET=ISO-8859-1;QUOTED-PRINTABLE:Caf=E9=3B Co;R=26D",
			"TITLE;CHARSET=SHIFT_JIS;QUOTED-PRINTABLE:=82=A0",
			"item1.X-ABLabel:Office",
			"ITEM1.TEL;WORK;VOICE:12345",
			"NOTE;ENCODING=QUOTED-PRINTABLE:Here=0D=0AThe=",
			" re",
			"END:VCARD",
		].join("\n"),
	);
	expect(card).toMatchObject({
		version: "2.1",
		structuredName: { family: "王", given: "大明" },
		formattedName: "大明 王",
		orgs: [{ name: "Café; Co", department: "R&D" }],
		titles: [{ value: "あ" }],
		note: "Here\nThere",
		phones: [
			{ group: "ITEM1", label: "Office", types: ["WORK", "VOICE"], params: { TYPE: "WORK,VOICE" } },
		],
	});
});
it("decodes textual BASE64 and b fields and skips multiline binary data", () => {
	const fn = Buffer.from("範例🙂").toString("base64");
	const [card] = parseVCards(
		[
			"BEGIN:VCARD",
			"VERSION:2.1",
			"PHOTO;JPEG;BASE64:",
			"AAAB",
			"YQ==",
			"",
			`FN;ENCODING=BASE64;CHARSET=UTF-8:${fn.slice(0, 4)}`,
			fn.slice(4),
			`ORG;ENCODING=b:${Buffer.from("Example;Dept").toString("base64")}`,
			"PHOTO;ENCODING=b:AA",
			" AB",
			"NOTE:after",
			"END:VCARD",
		].join("\r\n"),
	);
	expect(card).toMatchObject({
		formattedName: "範例🙂",
		orgs: [{ name: "Example", department: "Dept" }],
		note: "after",
	});
});
it("unfolds a quoted header and parses escaped values, lists and URIs", () => {
	const [card] = parseVCards(
		[
			"begin:vcard",
			"VERSION:4.0",
			"FN:Test",
			"  Person",
			'item1.ADR;LABEL="Line: 1',
			'\t^nLine 2^\'^^;a";TYPE="WORK","POSTAL":PO;Building;A\\;B;City;Region;123;Country',
			"TEL;TYPE=WORK;TYPE=VOICE:tel:%2B123;ext=4",
			"EMAIL:mailto:a%40example.test",
			"X-PHONETIC-FIRST-NAME:Taro",
			"X-PHONETIC-LAST-NAME:Yamada",
			"CATEGORIES:a\\,b,c\\\\,d",
			"item2.NOTE;LANGUAGE=en:before",
			" END:VCARD",
			"NOTE:after",
			"end:vcard",
		].join("\n"),
	);
	expect(card).toMatchObject({
		formattedName: "Test Person",
		reading: "Yamada Taro",
		addresses: [
			{
				formattedLabel: 'Line: 1\nLine 2"^;a',
				types: ["WORK", "POSTAL"],
				poBox: "PO",
				extended: "Building",
				street: "A;B",
				locality: "City",
				region: "Region",
				postalCode: "123",
				country: "Country",
			},
		],
		phones: [{ types: ["WORK", "VOICE"], value: "+123", extension: "4" }],
		emails: [{ value: "a@example.test" }],
		categories: ["a,b", "c\\", "d"],
		notes: ["beforeEND:VCARD", "after"],
		noteEntries: [
			{ group: "item2", language: "en", params: { LANGUAGE: "en" }, value: "beforeEND:VCARD" },
			{ value: "after" },
		],
	});
});
it("ignores empty, damaged and incomplete blocks and recovers a later card", () => {
	for (const input of [
		"",
		"junk",
		"BEGIN:VCARD\nEND:VCARD",
		"BEGIN:VCARD\nFN:Test",
		"BEGIN:VCARD\nVERSION:3.0\nbad\nEND:VCARD",
	])
		expect(parseVCards(input)).toEqual([]);
	expect(
		parseVCards(
			"BEGIN:VCARD\nFN:lost\nBEGIN:VCARD\nFN;ENCODING=QUOTED-PRINTABLE;CHARSET=bogus:=41\nTEL:tel:%ZZ\nEND:VCARD",
		),
	).toMatchObject([{ formattedName: "A", phones: [{ value: "%ZZ" }] }]);
});
it("never throws on seeded random bytes and truncated cards", () => {
	let seed = 17041;
	function random(max: number) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * max);
	}
	const full =
		'BEGIN:VCARD\r\nVERSION:3.0\r\nFN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=E7=8E=8B\r\nTEL:tel:%2B12\r\nADR;LABEL="x:y":;;A;;;;\r\nEND:VCARD';
	for (let i = 0; i < 512; i++) {
		const bytes = Buffer.alloc(random(256));
		for (let j = 0; j < bytes.length; j++) bytes[j] = random(256);
		const raw = bytes.toString();
		expect(parseVCards(raw)).toEqual([]);
		expect(parseVCards(full.slice(0, random(full.length)))).toEqual([]);
		const prefix = [
			"FN;ENCODING=QUOTED-PRINTABLE:",
			"TEL:tel:",
			"ORG;BASE64:",
			"ADR;",
			'NOTE;CHARSET="',
			"",
		][i % 6];
		expect(Array.isArray(parseVCards(`BEGIN:VCARD\n${prefix}${raw}\nEND:VCARD`))).toBe(true);
	}
});

it("returns binary PHOTO values without decoding them as text or following links", () => {
	const [card] = parseVCards(
		[
			"BEGIN:VCARD",
			"PHOTO;JPEG;BASE64:",
			"/9j/",
			"AA==",
			"",
			"PHOTO;ENCODING=b:/9j/",
			" AA==",
			"PHOTO:data:image/jpeg;base64,%2F9j%2FAA==",
			"PHOTO:data:image/jpeg,%ff%d8%ff%00",
			"PHOTO;VALUE=uri:https://example.test/me.jpg",
			"PHOTO;ENCODING=b:??",
			"END:VCARD",
		].join("\r\n"),
	);
	const bytes = Buffer.from([255, 216, 255, 0]);
	expect(card?.photos).toEqual([bytes, bytes, bytes, bytes, "link", "invalid"]);
});

it("uses textual SOUND and ignores explicit and implicit sound URIs", () => {
	for (const [field, expected] of [
		["SOUND;VALUE=uri:recording.wav", ""],
		["SOUND:https://example.test/voice", ""],
		["SOUND:data:audio/ogg;base64,AABB", ""],
		["SOUND;VALUE=text:やまだ", "やまだ"],
	]) {
		const [card] = parseVCards(`BEGIN:VCARD\nFN:山田\n${field}\nEND:VCARD`);
		expect(card?.reading).toBe(expected);
	}
});

it("uses SORT-STRING only as a fallback, independent of field order", () => {
	for (const [field, expected] of [
		["", "やまだ"],
		["SOUND:Yamada", "Yamada"],
		["N;SORT-AS=Taro:Yamada;Taro;;;", "Taro"],
		["X-PHONETIC-LAST-NAME:ヤマダ", "ヤマダ"],
	]) {
		const [card] = parseVCards(
			`BEGIN:VCARD\nVERSION:3.0\nFN:山田\nSORT-STRING:やまだ\n${field}\nEND:VCARD`,
		);
		expect(card?.reading).toBe(expected);
	}
});

it("distinguishes malformed photo URIs, escaped whitespace and raw octet limits", () => {
	const [card] = parseVCards(
		[
			"BEGIN:VCARD",
			"VERSION:4.0",
			"FN:Yu Lin",
			"PHOTO:",
			"PHOTO:data:image/png",
			"PHOTO:data:image/jpeg,玉",
			"PHOTO:data:image/jpeg;base64,%2F9%20j%09%2F",
			`PHOTO:data:image/png,${"x".repeat(15 * 1024 * 1024 + 1)}`,
			"END:VCARD",
		].join("\n"),
	);
	expect(card?.photos).toEqual([
		"invalid",
		"invalid",
		"invalid",
		Buffer.from([255, 216, 255]),
		"too-large",
	]);
});

it("applies labels by language, preserves explicit labels and discards empty list items", () => {
	const [card] = parseVCards(
		[
			"BEGIN:VCARD",
			"FN:Yu Lin",
			"X-ABLabel:Unscoped",
			"TEL;TYPE=,CELL,,:1234567",
			"CATEGORIES:Bay,,Grove,",
			"a.ADR;LANGUAGE=en:;;Lane;;;;",
			'a.ADR;LANGUAGE=zh;LABEL="海路":;;路;;;;',
			"a.LABEL;LANGUAGE=en:Bay Lane",
			"a.LABEL;LANGUAGE=zh:Other",
			"END:VCARD",
		].join("\n"),
	);
	expect(card?.phones).toMatchObject([{ label: "", types: ["CELL"] }]);
	expect(card?.categories).toEqual(["Bay", "Grove"]);
	expect(card?.addresses).toMatchObject([
		{ formattedLabel: "Bay Lane" },
		{ formattedLabel: "海路" },
	]);
});
