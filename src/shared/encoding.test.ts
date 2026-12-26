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
