import { expect, it } from "vitest";
import {
	decodeUriPart,
	dialString,
	escapeText,
	foldLine,
	parseTelUri,
	splitDialString,
	splitEscaped,
} from "./content-line.ts";

it.each(["王", "🙃"])("folds on either side of a %s at exactly 75 octets", (ch) => {
	const first = "a".repeat(75 - Buffer.byteLength(ch)) + ch;
	const second = "b".repeat(74 - Buffer.byteLength(ch)) + ch;
	expect(foldLine(first)).toBe(first);
	expect(foldLine(first + second + ch)).toBe(`${first}\r\n ${second}\r\n ${ch}`);
	expect(foldLine("a".repeat(74) + ch)).toBe(`${"a".repeat(74)}\r\n ${ch}`);
});
it("distinguishes escaped punctuation from delimiters after literal backslashes", () => {
	expect(escapeText("a\\,;\r\nb\rc\n")).toBe("a\\\\\\,\\;\\nb\\nc\\n");
	expect(splitEscaped(String.raw`a\;b;c\\;d;`, ";")).toEqual(["a\\;b", "c\\\\", "d", ""]);
});
it("reads tel extensions and tolerates broken percent escapes", () => {
	expect(parseTelUri("tel:%2B123;foo=a;EXT=%34")).toEqual({ value: "+123", extension: "4" });
	expect(decodeUriPart("%xx")).toBe("%xx");
});

it("splits the extension forms found on cards and in address books", () => {
	for (const [text, value, extension] of [
		["+886223456789,123", "+886223456789", "123"],
		["+886223456789;123", "+886223456789", "123"],
		["+886223456789p123", "+886223456789", "123"],
		["+886223456789W123", "+886223456789", "123"],
		["02-2345-6789 x123", "02-2345-6789", "123"],
		["02-2345-6789 ext. 123", "02-2345-6789", "123"],
		["02-2345-6789#123", "02-2345-6789", "123"],
		["(02)2345-6789 轉 123", "(02)2345-6789", "123"],
		["(02)2345-6789分機123", "(02)2345-6789", "123"],
		["0912345678", "0912345678", ""],
		[",123", ",123", ""],
	] as const) {
		expect(splitDialString(text)).toEqual({ value, extension });
	}
	expect(dialString("+886223456789", "123")).toBe("+886223456789,123");
	expect(dialString("+886223456789", " ")).toBe("+886223456789");
	expect(dialString("+886223456789", "12A")).toBe("+886223456789 x12A");
});
