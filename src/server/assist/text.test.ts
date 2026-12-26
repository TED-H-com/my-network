import { describe, expect, it } from "vitest";
import { UI_LANGUAGES } from "../../shared/vocab.ts";
import { LANGUAGE_NAMES, oneLine } from "./text.ts";

describe("stored text as a line of a prompt", () => {
	it("is one line, without the spacing around it", () => {
		expect(oneLine("  台北市\n信義區\t信義路  五段 ", 100)).toBe("台北市 信義區 信義路 五段");
		expect(oneLine("", 100)).toBe("");
		expect(oneLine(" \n ", 100)).toBe("");
	});

	it("is cut at the length given, and not shorter", () => {
		expect(oneLine("abcdef", 6)).toBe("abcdef");
		expect(oneLine("abcdefg", 6)).toBe("abcdef");
		// A cut that lands on a space does not leave it at the end.
		expect(oneLine("abcde fgh", 6)).toBe("abcde");
	});

	it("never ends on half a character", () => {
		// Each of these takes two units of a string; a cut by units would split the third.
		const rare = "𠮷𠮷𠮷𠮷";
		const cut = oneLine(rare, 5);
		expect(cut).toBe("𠮷𠮷𠮷𠮷");
		expect(oneLine(`${rare}𠮷𠮷`, 5)).toBe("𠮷𠮷𠮷𠮷𠮷");
		expect(/\p{Surrogate}/u.test(oneLine(`a${rare}`, 2))).toBe(false);
		expect(oneLine(`a${rare}`, 2)).toBe("a𠮷");
	});

	it("replaces half a character that was stored that way", () => {
		expect(oneLine("王\ud83d大明", 100)).toBe("王�大明");
		expect(oneLine("大明\udc00", 100)).toBe("大明�");
		// A whole one is left as it is.
		expect(oneLine("大明😀", 100)).toBe("大明😀");
	});
});

describe("the language a prompt names", () => {
	it("has a name for every language the owner can choose", () => {
		for (const language of UI_LANGUAGES) expect(LANGUAGE_NAMES[language]).toMatch(/\S/);
		expect(LANGUAGE_NAMES["zh-TW"]).toContain("Traditional Chinese");
		expect(LANGUAGE_NAMES.en).toBe("English");
	});
});
