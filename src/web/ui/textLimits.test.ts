import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { z } from "zod";
import {
	aiSettingsInputSchema,
	cardsQuerySchema,
	importDraftSchema,
	loginRequestSchema,
	organizationsQuerySchema,
	peopleQuerySchema,
	setupRequestSchema,
	tagSaveSchema,
} from "../../shared/api.ts";
import { personEditSchema } from "../../shared/edit.ts";
import { LanguageProvider } from "../i18n/index.tsx";
import { SearchInput } from "./SearchInput.tsx";
import { TextArea } from "./TextArea.tsx";
import { TextField } from "./TextField.tsx";
import { textLimit } from "./textLimits.tsx";

it("waits for composition to finish and counts code points, including combining marks", () => {
	const options = { maxLength: 3 };
	expect(textLimit("名字𠮷🪪", options, true)).toBeNull();
	expect(textLimit("名字𠮷🪪", options, false)).toEqual({ length: 4, max: 3 });
	expect(textLimit("名𠮷🪪", options, false)).toBeNull();
	expect(textLimit("𠮷", { maxLength: 0 }, false)).toEqual({ length: 1, max: 0 });
	expect(textLimit("𠮷".repeat(20001), {}, false)).toBeNull();
	for (const value of ["𠮷", "é", "e\u0301", "🧑‍💻", "🇹🇼", "字️", "\ud800"]) {
		expect(textLimit(value, { maxLength: 1 }, false) === null).toBe(
			z.string().max(1).safeParse(value).success,
		);
	}
});

it("measures the value the endpoint validates and leaves raw fields untrimmed", () => {
	for (const [schema, maxLength, trimForLimit] of [
		[personEditSchema.shape.name.shape.local, 500, false],
		[personEditSchema.shape.note, 20000, false],
		[importDraftSchema.shape.tags.element.shape.name, 60, false],
		[tagSaveSchema.shape.name, 60, true],
		[aiSettingsInputSchema.shape.model, 200, true],
		[aiSettingsInputSchema.shape.apiKey, 500, false],
		[setupRequestSchema.shape.code, 64, true],
		[loginRequestSchema.shape.passphrase, 2000, false],
		[loginRequestSchema.shape.email, 320, true],
		[peopleQuerySchema.shape.q, 200, true],
		[cardsQuerySchema.shape.q, 200, true],
		[organizationsQuerySchema.shape.q, 200, true],
	] as const) {
		const exact = "𠮷".repeat(maxLength);
		for (const [value, accepted] of [
			[exact, true],
			[`${exact}x`, false],
			[`${exact} `, trimForLimit],
		] as const) {
			expect(schema.safeParse(value).success).toBe(accepted);
			expect(textLimit(value, { maxLength, trimForLimit }, false)).toEqual(
				accepted ? null : { length: maxLength + 1, max: maxLength },
			);
		}
	}
});

it("retains UTF-16 counts for explicit server checks after trimming", () => {
	const options = { maxLength: 2, trimForLimit: true, lengthUnit: "utf16" } as const;
	expect(textLimit(" 𠮷 ", options, false)).toBeNull();
	expect(textLimit(" 𠮷字 ", options, true)).toBeNull();
	expect(textLimit(" 𠮷字 ", options, false)).toEqual({ length: 3, max: 2 });
});

for (const language of ["zh-TW", "en"] as const) {
	for (const Field of [TextField, TextArea, SearchInput]) {
		it(`${Field.name} keeps the entire input and links the length error in ${language}`, () => {
			function render(value: string, lengthUnit: "utf16" | "codePoint" = "codePoint") {
				const props = {
					id: "field",
					lengthUnit,
					maxLength: 3,
					defaultValue: value,
					"aria-describedby": "extra",
				};
				const input = createElement<typeof props>(Field, props);
				const provider = { initialLanguage: language, children: input };
				return renderToStaticMarkup(createElement(LanguageProvider, provider));
			}
			const valid = render("名字🪪");
			expect(valid).not.toContain("aria-invalid");
			expect(valid).toContain('aria-describedby="extra"');
			expect(valid.toLowerCase()).not.toContain("maxlength");
			expect(valid.toLowerCase()).not.toContain("lengthunit");
			const units = render("名字🪪", "utf16");
			expect(units).toContain('aria-invalid="true"');
			expect(units).toMatch(/4 .*3.*𠮷/);
			const invalid = render("名字𠮷🪪");
			expect(invalid).toContain("名字𠮷🪪");
			expect(invalid).toContain('aria-invalid="true"');
			expect(invalid).toContain('aria-describedby="extra field-error"');
			expect(invalid).toContain('id="field-error"');
			expect(invalid).toContain(
				language === "en"
					? "4 characters entered. The limit is 3."
					: "已輸入 4 個字元，最多 3 個字元。",
			);
			expect(invalid.includes(language === "en" ? "Search paused" : "暫停搜尋")).toBe(
				Field === SearchInput,
			);
		});
	}
}

it("measures trimmed credentials only when requested and preserves the full value", () => {
	for (const trimForLimit of [true, false]) {
		const html = renderToStaticMarkup(
			createElement(TextField, {
				type: "password",
				defaultValue: " 字🪪 ",
				maxLength: 3,
				trimForLimit,
			}),
		);
		expect(html).toContain('value=" 字🪪 "');
		expect(html.includes('aria-invalid="true"')).toBe(!trimForLimit);
		expect(html.toLowerCase()).not.toContain("trimforlimit");
	}
});
