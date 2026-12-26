import { z } from "zod";

/**
 * The same piece of card text in the two scripts a card may print it in.
 *
 * `local` is the non-Latin-script form exactly as printed (中文, 日本語, 한국어 …).
 * `latin` is the Latin-script form exactly as printed (English, romanised names …).
 * Either may be empty. Nothing here is ever a translation or transliteration made by the system:
 * a side is filled only when the card (or the owner) supplied it.
 */
export const bilingualSchema = z.object({
	local: z.string(),
	latin: z.string(),
});
export type Bilingual = z.infer<typeof bilingualSchema>;

export const EMPTY_BILINGUAL: Bilingual = Object.freeze({ local: "", latin: "" });

export function bilingual(local = "", latin = ""): Bilingual {
	return { local, latin };
}

export function isEmptyBilingual(value: Bilingual): boolean {
	return value.local.trim() === "" && value.latin.trim() === "";
}

/** The text to show for a UI language, falling back to the other script when one side is empty. */
export function displayText(value: Bilingual, prefer: "local" | "latin" = "local"): string {
	const first = prefer === "local" ? value.local : value.latin;
	const second = prefer === "local" ? value.latin : value.local;
	return first.trim() !== "" ? first : second;
}

/** Both sides on one line, e.g. `王大明 David Wang`. Used for search text and compact labels. */
export function joinBilingual(value: Bilingual, separator = " "): string {
	const parts = [value.local.trim(), value.latin.trim()].filter((part) => part !== "");
	return parts.join(separator);
}

// Han, Hiragana, Katakana, Hangul, Bopomofo, plus the CJK symbol and full-width blocks.
const NON_LATIN_SCRIPT =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Thai}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}]/u;
const LATIN_LETTER = /\p{Script=Latin}/u;

export function hasNonLatinScript(text: string): boolean {
	return NON_LATIN_SCRIPT.test(text);
}

export function hasLatinLetters(text: string): boolean {
	return LATIN_LETTER.test(text);
}

/**
 * Puts text on the side its script belongs to without changing a single character.
 *
 * A model sometimes returns an English-only name in `local` or a Chinese-only name in `latin`.
 * Moving it is a placement fix, not a guess: when one side is empty and the other holds text of
 * the opposite script, the text moves over. Mixed or doubly-filled values are left untouched.
 */
export function normalizeBilingualPlacement(value: Bilingual): Bilingual {
	const local = value.local.trim();
	const latin = value.latin.trim();
	if (local !== "" && latin === "" && !hasNonLatinScript(local) && hasLatinLetters(local)) {
		return { local: "", latin: local };
	}
	if (latin !== "" && local === "" && hasNonLatinScript(latin) && !hasLatinLetters(latin)) {
		return { local: latin, latin: "" };
	}
	return { local, latin };
}

/**
 * Comparison key for names and organisations: lower-cased, width-folded (NFKC), with spaces and
 * punctuation removed. Used only for matching and search, never stored in place of the original.
 */
export function matchKey(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, "");
}

// Legal-form words that do not tell two organisations apart. Longest first, so that
// "股份有限公司" is removed whole instead of leaving "股份" behind.
const CJK_LEGAL_FORMS = [
	"股份有限公司",
	"有限責任公司",
	"有限责任公司",
	"股份公司",
	"有限公司",
	"株式会社",
	"株式會社",
	"有限会社",
	"合同会社",
	"주식회사",
] as const;
const LATIN_LEGAL_FORMS = new Set([
	"co",
	"ltd",
	"inc",
	"corp",
	"corporation",
	"incorporated",
	"limited",
	"llc",
	"llp",
	"plc",
	"gmbh",
	"ag",
	"sa",
	"bv",
	"pte",
	"pty",
	"sdn",
	"bhd",
	"kk",
	"company",
]);

/**
 * Comparison key for an organisation name: `matchKey` after dropping the legal-form words, so
 * "範例科技股份有限公司", "範例科技(股)公司" and "範例科技" share a key, as do "Example Tech Co., Ltd."
 * and "Example Tech". Used to suggest that two cards name the same organisation; the stored name
 * is never changed.
 */
export function organizationKey(name: string): string {
	let text = name.normalize("NFKC").toLowerCase();
	// "(股)公司" and "㈱" (which NFKC turns into "(株)") are abbreviations of the full forms.
	text = text
		.replace(/[(（]\s*股\s*[)）]\s*公司/g, "股份有限公司")
		.replace(/[(（]\s*株\s*[)）]/g, "株式会社");
	for (const form of CJK_LEGAL_FORMS) text = text.replaceAll(form, " ");

	const words = text.split(/[\s\p{P}\p{S}]+/u).filter((word) => word !== "");
	// Latin legal forms are whole trailing words only: "Costco" must not lose its "co".
	while (words.length > 1) {
		const last = words.at(-1);
		if (last === undefined || !LATIN_LEGAL_FORMS.has(last)) break;
		words.pop();
	}
	const key = words.join("");
	// A name that consists only of legal-form words keeps its plain key rather than becoming empty.
	return key !== "" ? key : matchKey(name);
}
