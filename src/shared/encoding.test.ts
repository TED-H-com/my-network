import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { bytesToBase64, textToBase64Url, utf8Length } from "./encoding.ts";

it("encodes Unicode, partial triples, lone surrogates and 1 MiB the same way as Node", () => {
	for (const text of ["", "A", "名片𠮷🪪", "\ud800", "🪪".repeat(2 ** 18)]) {
		const bytes = Buffer.from(text);
		expect(utf8Length(text)).toBe(bytes.length);
		expect(textToBase64Url(text)).toBe(bytes.toString("base64url"));
		expect(bytesToBase64(new Uint8Array(bytes))).toBe(bytes.toString("base64"));
	}
	const picture = Uint8Array.from({ length: 2 ** 20 }, (_, i) => i % 256);
	expect(bytesToBase64(picture)).toBe(Buffer.from(picture).toString("base64"));
});

it("counts UTF-8 bytes like TextEncoder at every size boundary and for unpaired surrogates", () => {
	const encoder = new TextEncoder();
	const units = [
		0x00, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfffd, 0xffff,
	];
	const samples = ["𐀀", "􏿿", "\udc00\ud800", "\ud800𐀀", "𠮷\ud800"];
	for (const a of units) for (const b of units) samples.push(String.fromCharCode(a, b));
	// A fixed pseudo-random mix of every class, so pairs also form across sample boundaries.
	let seed = 1;
	const mixed: number[] = [];
	for (let i = 0; i < 4096; i++) {
		seed = (seed * 48271) % 0x7fffffff;
		mixed.push(units[seed % units.length] ?? 0);
	}
	samples.push(String.fromCharCode(...mixed));
	for (const text of samples) {
		expect(utf8Length(text), JSON.stringify(text)).toBe(encoder.encode(text).length);
	}
});
