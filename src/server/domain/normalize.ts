import {
	type CountryCode,
	isSupportedCountry,
	parsePhoneNumberFromString,
} from "libphonenumber-js/max";
import { matchKey } from "../../shared/bilingual.ts";
import type { ContactKind } from "../../shared/vocab.ts";

export interface NormalizedContact {
	/** Comparison form. Empty when the value cannot be normalised. */
	normalized: string;
	/** Extension digits found in the value, if any. */
	extension: string;
	/**
	 * False when the value does not look like what its kind says (a phone number that cannot exist,
	 * an email without a domain). The value is still kept verbatim; it is only flagged for review.
	 */
	plausible: boolean;
}

/** Extension written the ways cards write it: `#123`, `ext. 123`, `x123`, `分機123`, `轉 123`, `内線123`. */
const EXTENSION_SUFFIX =
	/(?:[#＃]|ext\.?|extension|x|分機|分机|轉|转|內線|内線|内线)\s*[:：.]?\s*(\d{1,7})\s*$/iu;

const EMAIL_PATTERN = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:".]{2,}$/u;

export function isCountryCode(value: string): value is CountryCode {
	return isSupportedCountry(value);
}

/** Splits `02-2345-6789 分機 123` into the number part and the extension digits. */
export function splitExtension(value: string): { number: string; extension: string } {
	const match = EXTENSION_SUFFIX.exec(value);
	if (match === null || match[1] === undefined) return { number: value.trim(), extension: "" };
	const number = value.slice(0, match.index).trim();
	// A bare "x123" or "#123" with nothing in front is not an extension of anything.
	if (number.replace(/\D/g, "").length < 5) return { number: value.trim(), extension: "" };
	return { number, extension: match[1] };
}

function toAsciiDigits(value: string): string {
	return value.normalize("NFKC");
}

export function normalizePhone(value: string, defaultRegion: CountryCode): NormalizedContact {
	const split = splitExtension(toAsciiDigits(value));
	const parsed = parsePhoneNumberFromString(split.number, defaultRegion);
	if (parsed?.isValid() === true) {
		return {
			normalized: parsed.number,
			extension: split.extension !== "" ? split.extension : (parsed.ext ?? ""),
			plausible: true,
		};
	}
	// Not a number the numbering plans know. Keep a digits-only key so the same typo still matches
	// itself, and flag it.
	const digits = split.number.replace(/\D/g, "");
	return {
		normalized: digits.length >= 6 ? digits : "",
		extension: split.extension,
		plausible: false,
	};
}

export function normalizeEmail(value: string): NormalizedContact {
	const trimmed = value
		.normalize("NFKC")
		.trim()
		.replace(/^mailto:/i, "");
	const plausible = EMAIL_PATTERN.test(trimmed);
	return { normalized: plausible ? trimmed.toLowerCase() : "", extension: "", plausible };
}

/** Host and path without scheme, `www.`, default ports or a trailing slash. */
export function normalizeUrl(value: string): NormalizedContact {
	const trimmed = value.normalize("NFKC").trim();
	if (trimmed === "" || /\s/.test(trimmed))
		return { normalized: "", extension: "", plausible: false };
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	let url: URL;
	try {
		url = new URL(withScheme);
	} catch {
		return { normalized: "", extension: "", plausible: false };
	}
	const plausible =
		(url.protocol === "http:" || url.protocol === "https:") && url.hostname.includes(".");
	if (!plausible) return { normalized: "", extension: "", plausible: false };
	const host = url.hostname.toLowerCase().replace(/^www\./, "");
	const path = url.pathname.replace(/\/+$/, "");
	return { normalized: `${host}${path}${url.search}`, extension: "", plausible: true };
}

/** A social handle or id: lower-cased, without a leading `@` or surrounding spaces. */
export function normalizeHandle(value: string): NormalizedContact {
	const trimmed = value.normalize("NFKC").trim();
	if (trimmed === "") return { normalized: "", extension: "", plausible: false };
	if (/^https?:\/\//i.test(trimmed)) return normalizeUrl(trimmed);
	return { normalized: trimmed.replace(/^@/, "").toLowerCase(), extension: "", plausible: true };
}

/**
 * Comparison form of a contact detail. The verbatim value is what gets stored and shown; this
 * exists only so that `0912-345-678` on one card and `+886 912 345 678` on another are recognised
 * as the same number.
 */
export function normalizeContact(
	kind: ContactKind,
	value: string,
	defaultRegion: CountryCode,
): NormalizedContact {
	switch (kind) {
		case "mobile":
		case "phone":
		case "fax":
			return normalizePhone(value, defaultRegion);
		case "email":
			return normalizeEmail(value);
		case "website":
			return normalizeUrl(value);
		case "address":
			// Addresses are never parsed. The key only folds width, case, spaces and punctuation.
			return { normalized: matchKey(value), extension: "", plausible: value.trim() !== "" };
		case "other":
			return { normalized: matchKey(value), extension: "", plausible: value.trim() !== "" };
		default:
			return normalizeHandle(value);
	}
}
