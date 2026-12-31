import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { LanguageProvider } from "../i18n/index.tsx";
import { SearchInput } from "./SearchInput.tsx";
import { TextArea } from "./TextArea.tsx";
import { TextField } from "./TextField.tsx";
import { textLimit } from "./textLimits.tsx";

it("waits for composition to finish before checking UTF-16 length", () => {
	expect(textLimit(4, 3, true)).toBeNull();
	expect(textLimit(4, 3, false)).toEqual({ length: 4, max: 3 });
	expect(textLimit(3, 3, false)).toBeNull();
	expect(textLimit(1, 0, false)).toEqual({ length: 1, max: 0 });
	expect(textLimit(20001, undefined, false)).toBeNull();
});

for (const language of ["zh-TW", "en"] as const) {
	for (const Field of [TextField, TextArea, SearchInput]) {
		it(`${Field.name} keeps the entire input and links the length error in ${language}`, () => {
			function render(value: string) {
				const props = {
					id: "field",
					maxLength: 3,
					defaultValue: value,
					"aria-describedby": "extra",
				};
				const input = createElement<typeof props>(Field, props);
				const provider = { initialLanguage: language, children: input };
				return renderToStaticMarkup(createElement(LanguageProvider, provider));
			}
			const valid = render("字🪪");
			expect(valid).not.toContain("aria-invalid");
			expect(valid).toContain('aria-describedby="extra"');
			expect(valid.toLowerCase()).not.toContain("maxlength");
			const invalid = render("名字🪪");
			expect(invalid).toContain("名字🪪");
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
