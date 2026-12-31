import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { bilingual, EMPTY_BILINGUAL } from "../../shared/bilingual.ts";
import { TAG_CATEGORIES } from "../../shared/vocab.ts";
import {
	BilingualField,
	cx,
	EmptyState,
	ErrorState,
	getAvatarInitials,
	resolveBilingualDisplay,
	TAG_CATEGORY_STYLES,
} from "./index.ts";

describe("accessible field and state markup", () => {
	it("keeps the hint alongside the error on both scripts and the fieldset", () => {
		for (const multiline of [false, true]) {
			const html = renderToStaticMarkup(
				createElement(BilingualField, {
					id: "title",
					value: EMPTY_BILINGUAL,
					onChange: vi.fn(),
					multiline,
					hint: "中文／原文",
					error: "必填",
				}),
			);
			expect(html.match(/aria-describedby="title-error title-hint"/g)).toHaveLength(3);
			expect(html).toContain('id="title-error"');
			expect(html).toContain('id="title-hint"');
		}
	});

	it("uses h2 for page states and permits a heading nested in a section", () => {
		for (const State of [EmptyState, ErrorState]) {
			expect(renderToStaticMarkup(createElement(State, { title: "待確認" }))).toContain("<h2 ");
			expect(
				renderToStaticMarkup(createElement(State, { title: "待確認", titleAs: "h3" })),
			).toContain("<h3 ");
		}
	});
});

describe("cx helper", () => {
	it("joins truthy class strings and ignores falsy entries", () => {
		expect(cx("px-4", false && "hidden", undefined, null, "", "py-2")).toBe("px-4 py-2");
		expect(cx(false, undefined, null)).toBe("");
	});
});

describe("getAvatarInitials", () => {
	it("extracts leading CJK character for local-script names", () => {
		expect(getAvatarInitials(bilingual("王大明", "David Wang"))).toBe("王");
		expect(getAvatarInitials(bilingual("林雅婷", ""))).toBe("林");
		expect(getAvatarInitials("歐陽修")).toBe("歐");
	});

	it("extracts first and last initials for Latin-script names", () => {
		expect(getAvatarInitials(bilingual("", "David Wang"))).toBe("DW");
		expect(getAvatarInitials("grace hopper")).toBe("GH");
		expect(getAvatarInitials("Mary Anne Evans")).toBe("ME");
		expect(getAvatarInitials("Cher")).toBe("C");
	});

	it("returns empty string when name is empty or absent", () => {
		expect(getAvatarInitials(EMPTY_BILINGUAL)).toBe("");
		expect(getAvatarInitials("   ")).toBe("");
		expect(getAvatarInitials(undefined)).toBe("");
	});
});

describe("resolveBilingualDisplay", () => {
	it("returns null when both local and latin scripts are empty", () => {
		expect(resolveBilingualDisplay(EMPTY_BILINGUAL, "local")).toBeNull();
		expect(resolveBilingualDisplay(bilingual("  ", " "), "latin")).toBeNull();
	});

	it("orders primary and secondary scripts according to preference when both exist", () => {
		const both = bilingual("王大明", "David Wang");
		expect(resolveBilingualDisplay(both, "local")).toEqual({
			primary: "王大明",
			secondary: "David Wang",
		});
		expect(resolveBilingualDisplay(both, "latin")).toEqual({
			primary: "David Wang",
			secondary: "王大明",
		});
	});

	it("promotes the non-empty script to primary and leaves secondary empty when one side is blank", () => {
		expect(resolveBilingualDisplay(bilingual("王大明", ""), "latin")).toEqual({
			primary: "王大明",
			secondary: "",
		});
		expect(resolveBilingualDisplay(bilingual("", "David Wang"), "local")).toEqual({
			primary: "David Wang",
			secondary: "",
		});
	});
});

describe("TAG_CATEGORY_STYLES", () => {
	it("defines non-empty colour styles for every TagCategory", () => {
		for (const category of TAG_CATEGORIES) {
			expect(TAG_CATEGORY_STYLES[category]).toBeTruthy();
		}
	});
});

it("links only the overlong script to its count for a name or address", () => {
	for (const multiline of [false, true]) {
		const html = renderToStaticMarkup(
			createElement(BilingualField, {
				id: "pair",
				value: bilingual("名字🪪", "abc🪪"),
				onChange: vi.fn(),
				multiline,
				maxLength: 3,
				hint: "提示",
			}),
		);
		expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
		expect(html).toContain('aria-describedby="pair-hint pair-latin-error"');
		expect(html).toContain('id="pair-latin-error"');
		expect(html).not.toContain("pair-local-error");
		expect(html.toLowerCase()).not.toContain("maxlength");
	}
});
