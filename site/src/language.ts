import type { UiLanguage } from "../../src/shared/vocab.ts";

export function chooseLanguage(
	query: string | null,
	stored: string | null,
	languages: readonly string[],
): UiLanguage {
	for (const value of [query, stored]) {
		if (value === "en" || value === "zh-TW") return value;
	}
	return languages.some((tag) => /^zh(?:-|$)/i.test(tag)) ? "zh-TW" : "en";
}
