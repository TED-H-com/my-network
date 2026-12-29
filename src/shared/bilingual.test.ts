import { describe, expect, it } from "vitest";
import {
	displayText,
	hasMatchableText,
	isEmptyBilingual,
	joinBilingual,
	matchKey,
	normalizeBilingualPlacement,
	organizationKey,
} from "./bilingual.ts";

describe("bilingual text", () => {
	it("shows the preferred script and falls back to the other", () => {
		expect(displayText({ local: "王大明", latin: "David Wang" })).toBe("王大明");
		expect(displayText({ local: "王大明", latin: "David Wang" }, "latin")).toBe("David Wang");
		expect(displayText({ local: "", latin: "David Wang" })).toBe("David Wang");
		expect(displayText({ local: "王大明", latin: " " }, "latin")).toBe("王大明");
		expect(joinBilingual({ local: "王大明", latin: "David Wang" })).toBe("王大明 David Wang");
		expect(isEmptyBilingual({ local: " ", latin: "" })).toBe(true);
	});

	it("moves text to the side its script belongs to, without altering it", () => {
		expect(normalizeBilingualPlacement({ local: "David Wang", latin: "" })).toEqual({
			local: "",
			latin: "David Wang",
		});
		expect(normalizeBilingualPlacement({ local: "", latin: "王大明" })).toEqual({
			local: "王大明",
			latin: "",
		});
		expect(normalizeBilingualPlacement({ local: "", latin: "やまだ 太郎" })).toEqual({
			local: "やまだ 太郎",
			latin: "",
		});
	});

	it("leaves mixed and two-sided values alone", () => {
		expect(normalizeBilingualPlacement({ local: "台積電 TSMC", latin: "" })).toEqual({
			local: "台積電 TSMC",
			latin: "",
		});
		expect(normalizeBilingualPlacement({ local: "David", latin: "王大明" })).toEqual({
			local: "David",
			latin: "王大明",
		});
		expect(normalizeBilingualPlacement({ local: "0912", latin: "" })).toEqual({
			local: "0912",
			latin: "",
		});
	});
});

describe("matchKey", () => {
	it("folds Chinese character by character, including mixed scripts and variant chains", () => {
		for (const [input, expected] of [
			["張偉", "张伟"],
			["张伟", "张伟"],
			["鄭丽文", "郑丽文"],
			["臺灣积體電路１２３", "台湾积体电路123"],
			["裡裏里", "里里里"],
			["薴", "苎"],
			["山田太郎", "山田太郎"],
			["佐藤健", "佐藤健"],
			["Élodie Li", "élodieli"],
			["A-\u0301", "á"],
		] as const) {
			expect(matchKey(input)).toBe(expected);
			expect(matchKey(matchKey(input))).toBe(expected);
			expect(organizationKey(input)).toBe(expected);
			expect(organizationKey(organizationKey(input))).toBe(expected);
		}
		expect(matchKey("乾隆")).toBe(matchKey("乾") + matchKey("隆"));
	});

	it("folds a character the same way when it comes again", () => {
		const text = "薴臺灣積體電路裡裏里";
		const first = matchKey(text);
		expect(first).toBe("苎台湾积体电路里里里");
		expect(matchKey(text)).toBe(first);
		expect([...text].map((character) => matchKey(character)).join("")).toBe(first);
		expect(matchKey("苧")).toBe("苎");
	});

	it("checks tag emptiness without a dictionary", () => {
		for (const text of ["", "　％！", "🌈", "张", "張", "Ａ", "１２", "㈱"]) {
			expect(hasMatchableText(text)).toBe(matchKey(text) !== "");
		}
	});

	it("folds width, case, spaces and punctuation", () => {
		expect(matchKey("Ｄavid  WANG")).toBe("davidwang");
		expect(matchKey("王 大明")).toBe("王大明");
		expect(matchKey("O'Brien-Smith")).toBe("obriensmith");
	});
});

describe("organizationKey", () => {
	it("ignores the legal form in Chinese and Japanese names", () => {
		const key = organizationKey("範例科技股份有限公司");
		expect(key).toBe("范例科技");
		expect(organizationKey("范例科技有限責任公司")).toBe(key);
		expect(organizationKey("範例科技有限责任公司")).toBe(key);
		expect(organizationKey(key)).toBe(key);
		expect(organizationKey("範例科技有限 公司")).toBe(key);
		expect(organizationKey("範例科技（股）公司")).toBe(key);
		expect(organizationKey("範例科技有限公司")).toBe(key);
		expect(organizationKey("範例科技")).toBe(key);
		expect(organizationKey("株式会社サンプル")).toBe("サンプル");
		expect(organizationKey("サンプル㈱")).toBe("サンプル");
	});

	it("ignores trailing legal-form words in Latin names, and only those", () => {
		expect(organizationKey("Example Technology Co., Ltd.")).toBe("exampletechnology");
		expect(organizationKey("Example Technology Inc")).toBe("exampletechnology");
		expect(organizationKey("EXAMPLE TECHNOLOGY")).toBe("exampletechnology");
		expect(organizationKey("Costco")).toBe("costco");
		expect(organizationKey("The Company Store")).toBe("thecompanystore");
	});

	it("never returns an empty key for a non-empty name", () => {
		expect(organizationKey("有限公司")).toBe("有限公司");
		expect(organizationKey("Inc")).toBe("inc");
	});
});
