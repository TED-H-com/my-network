import { describe, expect, it } from "vitest";
import { AppError } from "../../shared/errors.ts";
import { formatMonth } from "./format.ts";
import {
	en,
	formatDate,
	formatRelativeDay,
	gapAfter,
	gapBetween,
	interpolate,
	joinSentences,
	removeRowLabel,
	resolveInitialLanguage,
	type TranslationKey,
	toHtmlLang,
	translate,
	zhTW,
} from "./index.tsx";

function flattenEntries(node: Readonly<Record<string, unknown>>, prefix = ""): Map<string, string> {
	const entries = new Map<string, string>();
	for (const [key, value] of Object.entries(node)) {
		const path = prefix === "" ? key : `${prefix}.${key}`;
		if (typeof value === "string") {
			entries.set(path, value);
		} else if (typeof value === "object" && value !== null) {
			for (const [childPath, childValue] of flattenEntries(
				value as Readonly<Record<string, unknown>>,
				path,
			)) {
				entries.set(childPath, childValue);
			}
		}
	}
	return entries;
}

function extractTokens(template: string): string[] {
	return Array.from(template.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? "").sort();
}

describe("i18n dictionaries", () => {
	const zhMap = flattenEntries(zhTW);
	const enMap = flattenEntries(en);

	it("keeps identical key sets across zh-TW and en", () => {
		expect([...enMap.keys()].sort()).toEqual([...zhMap.keys()].sort());
		expect(zhMap.size).toBeGreaterThan(30);
	});

	it("has no empty or whitespace-only translations in either language", () => {
		for (const [key, value] of zhMap) {
			expect(value.trim(), `zh-TW key ${key}`).not.toBe("");
		}
		for (const [key, value] of enMap) {
			expect(value.trim(), `en key ${key}`).not.toBe("");
		}
	});

	it("uses identical interpolation placeholder tokens in zh-TW and en", () => {
		for (const [key, zhValue] of zhMap) {
			const enValue = enMap.get(key) ?? "";
			expect(extractTokens(enValue), `tokens for ${key}`).toEqual(extractTokens(zhValue));
		}
	});

	it("addresses the owner as 你 in zh-TW, as the README does", () => {
		// A follow-up letter addresses the contact, not the owner, and keeps the 您 of a business letter.
		const letter = (key: string) => key.startsWith("people.letter.template.");
		expect([...zhMap].filter(([key, text]) => !letter(key) && text.includes("您"))).toEqual([]);
		expect([...zhMap].filter(([key, text]) => letter(key) && /認識你|你好/.test(text))).toEqual([]);
	});

	it("puts a space between Chinese characters and Latin letters or digits in zh-TW", () => {
		const touching = /\p{Script=Han}[A-Za-z0-9]|[A-Za-z0-9]\p{Script=Han}/u;
		expect([...zhMap].filter(([, text]) => touching.test(text))).toEqual([]);
	});

	it("uses one apostrophe and one spelling of email in English", () => {
		expect([...enMap].filter(([, text]) => /[A-Za-z]'[A-Za-z]/u.test(text))).toEqual([]);
		expect([...enMap].filter(([, text]) => /e-mail/iu.test(text))).toEqual([]);
	});

	it("contains required product signature labels", () => {
		expect(translate("zh-TW", "bilingual.localLabel")).toBe("中文／原文");
		expect(translate("zh-TW", "bilingual.latinLabel")).toBe("英文／拉丁字母");
		expect(translate("zh-TW", "app.updateAvailable")).toBe("有新版本，重新整理以更新");
	});
});

describe("interpolation and translation lookup", () => {
	it("interpolates named parameters in both languages", () => {
		expect(translate("zh-TW", "common.removeItem", { name: "半導體" })).toBe("移除 半導體");
		expect(translate("en", "common.removeItem", { name: "Semiconductor" })).toBe(
			"Remove Semiconductor",
		);
	});

	it("spaces removal actions before Latin letters and digits but not Chinese row names", () => {
		expect(removeRowLabel("zh-TW", "統一編號")).toBe("移除統一編號");
		expect(removeRowLabel("zh-TW", "身分 1")).toBe("移除身分 1");
		expect(removeRowLabel("zh-TW", "LINE")).toBe("移除 LINE");
		expect(removeRowLabel("zh-TW", "1")).toBe("移除 1");
		expect(removeRowLabel("en", "Tax ID (統一編號)")).toBe("Remove Tax ID (統一編號)");
	});

	it("handles multiple parameters, numbers, and leaves missing tokens intact", () => {
		expect(interpolate("共 {count} 張，第 {page} 頁", { count: 12, page: 2 })).toBe(
			"共 12 張，第 2 頁",
		);
		expect(interpolate("你好 {name}", {})).toBe("你好 {name}");
	});

	it("resolves every flattened key through translate()", () => {
		for (const key of flattenEntries(zhTW).keys()) {
			const typedKey = key as TranslationKey;
			expect(translate("zh-TW", typedKey)).not.toBe("");
			expect(translate("en", typedKey)).not.toBe("");
		}
	});
});

describe("language detection and html lang reflection", () => {
	it("prefers persisted language over navigator.language", () => {
		expect(resolveInitialLanguage("en", "zh-TW")).toBe("en");
		expect(resolveInitialLanguage("zh-TW", "en-US")).toBe("zh-TW");
	});

	it("uses navigator.language on first visit only to pick between zh-TW and en, defaulting to zh-TW", () => {
		expect(resolveInitialLanguage(null, "en-US")).toBe("en");
		expect(resolveInitialLanguage(null, "en")).toBe("en");
		expect(resolveInitialLanguage(null, "zh-TW")).toBe("zh-TW");
		expect(resolveInitialLanguage(null, "zh-Hant-TW")).toBe("zh-TW");
		expect(resolveInitialLanguage(null, "ja-JP")).toBe("zh-TW");
		expect(resolveInitialLanguage(undefined, undefined)).toBe("zh-TW");
		expect(resolveInitialLanguage("invalid", "fr-FR")).toBe("zh-TW");
	});

	it("maps UI languages to BCP-47 html lang values", () => {
		expect(toHtmlLang("zh-TW")).toBe("zh-Hant-TW");
		expect(toHtmlLang("en")).toBe("en");
	});
});

describe("Intl date helpers", () => {
	it("formats backup months in the UI language without shifting the calendar month", () => {
		expect(formatMonth("2026-12", "en")).toBe("December 2026");
		expect(formatMonth("2026-12", "zh-TW")).toBe("2026 年 12 月");
		expect(formatMonth("2027-01", "en")).toBe("January 2027");
		expect(formatMonth("2027-01", "zh-TW")).toBe("2027 年 1 月");
	});

	it("formats fixed calendar dates without time-zone drift", () => {
		expect(formatDate("2026-01-01", "zh-TW")).toBe("2026年1月1日");
		expect(formatDate("2026-01-01", "en")).toBe("Jan 1, 2026");
		expect(formatDate("2024-02-29", "zh-TW")).toBe("2024年2月29日");
		expect(formatDate("2024-02-29", "en")).toBe("Feb 29, 2024");
	});

	it("formats full ISO timestamps deterministically in UTC", () => {
		expect(formatDate("2026-12-26T23:30:00.000Z", "en")).toBe("Dec 26, 2026");
		expect(formatDate("2026-12-26T00:05:00.000Z", "zh-TW")).toBe("2026年12月26日");
	});

	it("formats relative days accurately across today, past, future and year boundaries", () => {
		expect(formatRelativeDay("2026-05-10", "2026-05-10", "zh-TW")).toBe("今天");
		expect(formatRelativeDay("2026-05-09", "2026-05-10", "zh-TW")).toBe("昨天");
		expect(formatRelativeDay("2026-05-11", "2026-05-10", "zh-TW")).toBe("明天");
		expect(formatRelativeDay("2026-05-05", "2026-05-10", "zh-TW")).toBe("5 天前");
		expect(formatRelativeDay("2026-05-17", "2026-05-10", "zh-TW")).toBe("7 天後");

		expect(formatRelativeDay("2026-05-10", "2026-05-10", "en")).toBe("today");
		expect(formatRelativeDay("2026-05-09", "2026-05-10", "en")).toBe("yesterday");
		expect(formatRelativeDay("2026-05-11", "2026-05-10", "en")).toBe("tomorrow");
		expect(formatRelativeDay("2025-12-31", "2026-01-01", "en")).toBe("yesterday");
		expect(formatRelativeDay("2026-01-04", "2026-01-01", "en")).toBe("in 3 days");
	});

	it("rejects malformed or impossible dates with AppError bad_request", () => {
		expect(() => formatDate("not-a-date", "zh-TW")).toThrow(AppError);
		expect(() => formatDate("2026-02-30", "en")).toThrow(AppError);
		try {
			formatRelativeDay("2026-13-01", "2026-05-10", "zh-TW");
			expect.unreachable("should have thrown");
		} catch (error) {
			expect(error).toBeInstanceOf(AppError);
			expect((error as AppError).code).toBe("bad_request");
		}
	});
});

describe("joining sentences", () => {
	it("puts no space after full-width punctuation and one space after anything else", () => {
		expect(joinSentences("已選 0 個。", "請至少選擇一個標籤。", "未勾選的建議會捨棄。")).toBe(
			"已選 0 個。請至少選擇一個標籤。未勾選的建議會捨棄。",
		);
		expect(
			joinSentences(
				"0 selected.",
				"Select at least one tag.",
				"Unchecked suggestions will be discarded.",
			),
		).toBe("0 selected. Select at least one tag. Unchecked suggestions will be discarded.");
		expect(joinSentences("名片上讀到：", "沐知嶼")).toBe("名片上讀到：沐知嶼");
		expect(joinSentences("Read from card:", "Mira Mu")).toBe("Read from card: Mira Mu");
		expect(joinSentences("已合併到", "沐知嶼")).toBe("已合併到 沐知嶼");
	});

	it("leaves out missing parts without leaving a space behind", () => {
		expect(joinSentences("", false, "已復原合併。", null, undefined, "部分名片未還原。", "")).toBe(
			"已復原合併。部分名片未還原。",
		);
		expect(joinSentences("This reprocesses this side.", "")).toBe("This reprocesses this side.");
		expect(joinSentences(false, "Merge undone.")).toBe("Merge undone.");
		expect(joinSentences()).toBe("");
	});

	it("drops the spaces at the edges of each piece, so a blank piece adds nothing", () => {
		for (const parts of [
			["One. ", "Two."],
			["One.", " Two."],
			["One. ", " Two."],
			["One.", " ", "Two."],
			[" ", "One.", "\t", "Two.", " "],
		])
			expect(joinSentences(...parts), JSON.stringify(parts)).toBe("One. Two.");
		expect(joinSentences("甲。 ", "乙")).toBe("甲。乙");
		expect(joinSentences("甲", " （乙）")).toBe("甲（乙）");
		expect(joinSentences(" ", "\u3000")).toBe("");
		// Spaces inside a piece are the owner's.
		expect(joinSentences("North  Manager ", "(Past role)")).toBe("North  Manager (Past role)");
	});

	it("knows each full-width closing mark and nothing else", () => {
		for (const mark of "。，、；：？！」』）】〕》〉") expect(gapAfter(`字${mark}`), mark).toBe("");
		for (const end of ["字", "AI", "10%", ".", ":", ")", "」 ", "Ａ"])
			expect(gapAfter(end), end).toBe(" ");
		expect(gapAfter("")).toBe(" ");
	});

	it("puts no space before a full-width opening mark and one before a half-width one", () => {
		expect(joinSentences("第 2 筆 · 北方公司", "（過去身分）")).toBe(
			"第 2 筆 · 北方公司（過去身分）",
		);
		expect(joinSentences("#2 · North", "(Past role)")).toBe("#2 · North (Past role)");
		expect(joinSentences("北方公司", "經理", false, "（過去身分）")).toBe(
			"北方公司 經理（過去身分）",
		);
		expect(joinSentences("North", "Manager", false, "(Past role)")).toBe(
			"North Manager (Past role)",
		);
		for (const mark of "（「『【〔《〈") expect(gapBetween("字", `${mark}字`), mark).toBe("");
		for (const start of ["(", "字", "A", "“", " "])
			expect(gapBetween("字", `${start}字`), start).toBe(" ");
		expect(gapBetween("字。", "字")).toBe("");
		expect(gapBetween("", "（")).toBe("");
	});

	it("sets off each parenthesised note of the catalogue as its language does", () => {
		const zh = flattenEntries(zhTW);
		const english = flattenEntries(en);
		for (const key of ["admin.past", "cards.stored"]) {
			expect(joinSentences("北方公司", zh.get(key)), key).toMatch(/^北方公司（/u);
			expect(joinSentences("North", english.get(key)), key).toMatch(/^North \(/u);
		}
	});

	it("joins every zh-TW sentence of the catalogue without a space and every English one with one", () => {
		const zh = [...flattenEntries(zhTW).values()].filter((text) => text.endsWith("。"));
		const english = [...flattenEntries(en).values()].filter((text) => /[.!?]$/.test(text));
		expect(zh.length).toBeGreaterThan(50);
		expect(english.length).toBeGreaterThan(50);
		for (const text of zh) expect(joinSentences(text, "下一句。")).toBe(`${text}下一句。`);
		for (const text of english) expect(joinSentences(text, "Next.")).toBe(`${text} Next.`);
	});
});
