import { describe, expect, it } from "vitest";
import { parseQrPayload } from "./payload.ts";

it("reads a docomo card without breaking escaped punctuation or repeated fields", () => {
	const payload = String.raw`MECARD:N:山田,太郎;SOUND:やまだ,たろう;TEL:123;TEL:456;EMAIL:a@example.test;EMAIL:b@example.test;ADR: 町\,1,2\;3\:4 ;URL:https\://example.test;URL:http://example.test;ORG:Example\, Inc.;NOTE:A\;B\:C\,D\\E;;`;
	expect(parseQrPayload(payload)).toEqual({
		kind: "mecard",
		name: "山田太郎",
		reading: "やまだたろう",
		phones: ["123", "456"],
		emails: ["a@example.test", "b@example.test"],
		address: " 町,1,2;3:4 ",
		urls: ["https://example.test", "http://example.test"],
		org: "Example, Inc.",
		note: "A;B:C,D\\E",
	});
	expect(parseQrPayload("MECARD:N:Wang,David;TEL-AV:01;;")).toMatchObject({
		name: "David Wang",
		phones: ["01"],
	});
	expect(parseQrPayload("MECARD:N:David\\, Jr.;;")).toMatchObject({ name: "David, Jr." });
});
it.each([
	["https://line.me/ti/p/~sample", "line", "sample"],
	["https://line.me/R/ti/p/%40example", "line", "@example"],
	["https://lin.ee/Qa12", "line", "Qa12"],
	["http://u.wechat.com/abc", "wechat", "abc"],
	["https://weixin.qq.com/r/abc?x=1", "wechat", "abc"],
	["https://tw.linkedin.com/in/example/", "linkedin", "example"],
	["https://linkedin.com/company/example", "linkedin", "example"],
	["https://www.facebook.com/profile.php?id=123", "facebook", "123"],
	["https://facebook.com/david", "facebook", "david"],
	["https://instagram.com/example/", "instagram", "example"],
	["https://instagram.com/p/123", "instagram", ""],
	["https://wa.me/123456?text=Hello", "whatsapp", "123456"],
	["https://wa.me/qr/abc", "whatsapp", "abc"],
	["https://api.whatsapp.com/send?phone=123", "whatsapp", "123"],
	["https://t.me/david", "telegram", "david"],
	["https://t.me/s/news", "telegram", "news"],
	["https://x.com/@david/status/123", "x", "david"],
	["https://twitter.com/example", "x", "example"],
	["https://x.com/%zz", "x", "%zz"],
	["https://line.me.example.test/ti/p/~x", "web", ""],
	["http://example.test/", "web", ""],
])("extracts service and handle from %s", (url, service, handle) => {
	expect(parseQrPayload(` ${url} `)).toEqual({ kind: "url", url, service, handle });
});
it("reads phone, mail, MATMSG and multiple vCards", () => {
	expect(parseQrPayload("TEL:%2B886123;ext=42")).toEqual({ kind: "phone", number: "+886123 x42" });
	expect(parseQrPayload("tel:123")).toEqual({ kind: "phone", number: "123" });
	for (const text of [
		"mailto:a%40example.test?subject=Test",
		"MATMSG:TO:a@example.test;SUB:Hi;BODY:Hello;;",
	])
		expect(parseQrPayload(text)).toEqual({ kind: "email", address: "a@example.test" });
	expect(
		parseQrPayload("BEGIN:VCARD\nFN:A\nEND:VCARD\nBEGIN:VCARD\nFN:B\nEND:VCARD"),
	).toMatchObject({ kind: "vcard", cards: [{ formattedName: "A" }, { formattedName: "B" }] });
});
it("keeps unrecognised and non-HTTP inputs as plain text", () => {
	for (const text of [
		"",
		"  ",
		" arbitrary text ",
		"javascript:alert(1)",
		"ftp://example.test",
		"data:text/html,test",
		"line.me/ti/p/x",
		"https://",
		"http://[",
		"http://bad host",
		"BEGIN:VCARD",
		"MATMSG:SUB:q;;",
		"MECARD:BAD;;",
		"mailto:",
		"tel:;ext=4",
		"\ud800",
	]) {
		expect(parseQrPayload(text)).toEqual({ kind: "text", text });
	}
});

describe("partial QR contact information", () => {
	it.each([
		["https://page.line.me/cafe", "line", "cafe"],
		["https://line.me/ti/p", "line", ""],
		["https://line.me/R/ti/p", "line", ""],
		["https://wechat.com/shop", "wechat", "shop"],
		["https://weixin.qq.com/q/id", "wechat", "id"],
		["https://linkedin.com/school/uni", "linkedin", "uni"],
		["https://linkedin.com/feed", "linkedin", ""],
		["https://facebook.com/profile.php", "facebook", ""],
		["https://fb.me/people/David/123", "facebook", "123"],
		["https://facebook.com/groups/123", "facebook", ""],
		["https://instagr.am/_u/@david", "instagram", "david"],
		["https://whatsapp.com/send", "whatsapp", ""],
		["https://chat.whatsapp.com/team", "whatsapp", "team"],
		["https://telegram.dog/share", "telegram", ""],
		["https://twitter.com/intent/tweet", "x", ""],
	])("identifies the service and any profile in %s", (url, service, handle) => {
		expect(parseQrPayload(url)).toEqual({ kind: "url", url, service, handle });
	});

	it("keeps a field even when the MECARD has no usable name", () => {
		for (const [field, expected] of [
			["SOUND:リン", { reading: "リン" }],
			["TEL:123", { phones: ["123"] }],
			["EMAIL:a@example.test", { emails: ["a@example.test"] }],
			["URL:https://example.test", { urls: ["https://example.test"] }],
			["ADR:Taipei", { address: "Taipei" }],
			["ORG:Example", { org: "Example" }],
			["NOTE:Hello", { note: "Hello" }],
		] as const) {
			expect(parseQrPayload(`MECARD:N: , ;ORG: ;${field};;`)).toMatchObject({
				kind: "mecard",
				name: "",
				...expected,
			});
		}
	});

	it("decodes a single mail recipient and leaves ambiguous recipients untouched", () => {
		expect(parseQrPayload("mailto:a%40example.test")).toEqual({
			kind: "email",
			address: "a@example.test",
		});
		const text = "mailto:a%20b@example.test";
		expect(parseQrPayload(text)).toEqual({ kind: "text", text });
	});
});
