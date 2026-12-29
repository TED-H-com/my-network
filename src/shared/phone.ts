/** Extension written the ways cards write it: `#123`, `ext. 123`, `x123`, `分機123`, `轉 123`, `内線123`. */
const EXTENSION_SUFFIX =
	/(?:[#＃]|ext\.?|extension|x|分機|分机|轉|转|內線|内線|内线)\s*[:：.]?\s*(\d{1,7})\s*$/iu;

/** Splits `02-2345-6789 分機 123` into the number part and the extension digits. */
export function splitExtension(value: string): { number: string; extension: string } {
	const match = EXTENSION_SUFFIX.exec(value);
	if (match === null || match[1] === undefined) return { number: value.trim(), extension: "" };
	const number = value.slice(0, match.index).trim();
	// A bare "x123" or "#123" with nothing in front is not an extension of anything.
	if (number.replace(/\D/g, "").length < 5) return { number: value.trim(), extension: "" };
	return { number, extension: match[1] };
}

export function isTaiwanTollFree(value: string, region: string | undefined) {
	const number = value.replace(/[\p{Zs}.()-]/gu, "");
	return /^\+88680[09]\d{6}$/.test(number) || (region === "TW" && /^080[09]\d{6}$/.test(number));
}
