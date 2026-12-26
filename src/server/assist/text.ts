import type { UiLanguage } from "../../shared/vocab.ts";

/** How a prompt names the language the owner reads. */
export const LANGUAGE_NAMES: Record<UiLanguage, string> = {
	"zh-TW": "Traditional Chinese (繁體中文)",
	en: "English",
};

/**
 * Stored text as one line of a prompt, at most `max` characters long. A line break inside a value
 * must not read as a second value, and half a character must not reach a provider: a cut never
 * falls inside a character, and one that arrived broken is replaced.
 */
export function oneLine(text: string, max: number): string {
	const line = text
		.replace(/\p{Surrogate}/gu, "�")
		.replace(/\s+/g, " ")
		.trim();
	return line.length <= max ? line : Array.from(line).slice(0, max).join("").trimEnd();
}
