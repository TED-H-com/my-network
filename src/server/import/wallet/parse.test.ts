import { expect, it } from "vitest";
import { parseWallet } from "./parse.ts";

const data = (value: unknown) => Buffer.from(JSON.stringify(value));
const card = {
	fn: "虛構 One",
	createdAt: "2026-10-01T00:00:00+08:00",
	cropQuad: null,
	displayIsOriginal: false,
	photoEnhanced: true,
};
it("reads UTF-8 v4 or legacy lists and keeps only unknown names", () => {
	for (const input of [
		[card],
		{ cards: [card] },
		{
			app: "名片快手",
			version: 4,
			photoMode: "cropped-only",
			exportedAt: card.createdAt,
			cards: [card],
		},
	]) {
		expect(parseWallet(data(input), 20)).toEqual([
			{ fields: card, notImported: [], original: null, display: null },
		]);
	}
	for (const wrapper of ["fields", "cardData"]) {
		const fields = { companySummary: "A", personalSummary: "B", timestamp: 0 };
		const result = parseWallet(
			data([
				{
					[wrapper]: { ...fields, future: "no" },
					imageBase64: "YQ==",
					originalImageBase64: "data:image/jpeg;base64,Yg==",
					outer: 1,
				},
			]),
			1,
		);
		expect(result).toEqual([
			{
				fields,
				original: Buffer.from("b"),
				display: Buffer.from("a"),
				notImported: ["outer", "future"],
			},
		]);
	}
});
it("distinguishes a newer version, a different app and unsupported or ambiguous shapes", () => {
	expect(() => parseWallet(data({ cards: [card], version: 5 }), 1)).toThrow(/version/);
	expect(() => parseWallet(data({ cards: [card], app: "Other" }), 1)).toThrow(/another app/);
	for (const value of [
		null,
		{},
		[null],
		[{}],
		[{ foo: "x" }],
		{ cards: 1 },
		{ cards: [card], photoMode: "other" },
		{ cards: [card], version: "4" },
		{ cards: [card], exportedAt: "today" },
		...[
			{ fields: [], fn: "One" },
			{ fields: card, cardData: card },
			{ fields: card, fn: "duplicate" },
			{ fn: 1 },
			{ fn: "a\0b" },
			{ createdAt: "yesterday" },
			{ timestamp: 1e18 },
			{ photoEnhanced: 0 },
			{ displayIsOriginal: "no" },
			{ phones: ["text"] },
			{ cropQuad: [] },
			{ imageBase64: "YQ" },
			{ imageBase64: "%bad" },
			{ imageBase64: "YQ==", displayImageFile: "card-1.jpg" },
		].map((item) => [card, item]),
	])
		expect(() => parseWallet(data(value), 50)).toThrow(/shape/);
	for (const bytes of [
		Buffer.from("{"),
		Buffer.concat([Buffer.from('[{"fn":"'), Buffer.from([255]), Buffer.from('"}]')]),
	])
		expect(() => parseWallet(bytes, 1)).toThrow(/shape/);
});
it("checks each decoded picture and the combined budget before allocating", () => {
	const bytes = data([{ imageBase64: "YWI=", originalImageBase64: "Yw==" }]);
	expect(parseWallet(bytes, 2, 1024 ** 3 - 3)).toHaveLength(1);
	expect(() => parseWallet(bytes, 1)).toThrow(/picture/);
	expect(() => parseWallet(bytes, 2, 1024 ** 3 - 2)).toThrow(/expanded/);
});
it("accepts 5,000 cards but refuses the next one", () => {
	const cards = Array(5000).fill({ fn: "Test" });
	expect(parseWallet(data(cards), 1)).toHaveLength(5000);
	expect(() => parseWallet(data([...cards, card]), 1)).toThrow(/cards/);
});
it("bounds JSON bytes and structural separators without counting quoted punctuation", () => {
	const bytes = Buffer.alloc(64 * 1024 ** 2 + 1, 32);
	bytes.write('[{"fn":"[\\"{,]"}]');
	expect(parseWallet(bytes.subarray(0, -1), 1)).toHaveLength(1);
	expect(() => parseWallet(bytes, 1)).toThrow(/data.json/);
	const many = (n: number) => Buffer.from(`[{"fn":"test","extra":[${"0,".repeat(n)}0]}]`);
	expect(parseWallet(many(999996), 1)).toHaveLength(1);
	expect(() => parseWallet(many(999997), 1)).toThrow(/structure/);
});

it("bounds the total category list even across cards", () => {
	const many = { categories: "a、".repeat(500000) };
	expect(parseWallet(data([many, many]), 1)).toHaveLength(2);
	expect(() => parseWallet(data([many, many, { categories: "x" }]), 1)).toThrow(/categories/);
});

it("counts members through escaped punctuation without confusing siblings or array values", () => {
	const value = {
		fn: '"a":3,',
		// One escaped quote: a reader that ends the string there counts this punctuation.
		note: 'say "a:b, [c] {d}',
		other: [{ "a:b": [null, 1, "x:"] }, { "a:b": { __proto__x: true } }],
	};
	const parsed = parseWallet(data([value, value]), 1);
	expect(parsed).toHaveLength(2);
	expect(parsed[1]?.fields.note).toBe(value.note);
	expect(() => parseWallet(Buffer.from('[{"fn":"ok","extra":[{"v":1,"v":1}]}]'), 1)).toThrow(
		/Repeated/,
	);
});
