import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import type { Preferences } from "../../shared/api.ts";
import { splitExtension } from "../../shared/phone.ts";
import { type ContactKind, PHONE_KINDS } from "../../shared/vocab.ts";

/** Display only. Never reinterpret a locally printed number or extract one from prose. */
export function displayNumber(
	kind: ContactKind,
	value: string,
	preferences: Preferences | undefined,
) {
	if (!preferences?.showLocalNumbers || !PHONE_KINDS.includes(kind)) return value;
	if (!/^(?:\+|00)/.test(value)) return value;
	const { number } = splitExtension(value.normalize("NFKC"));
	const parsed = parsePhoneNumberFromString(number.replace(/^00/, "+"), {
		defaultCountry: preferences.defaultRegion,
		extract: false,
	});
	if (!parsed?.isValid() || parsed.country !== preferences.defaultRegion) return value;
	return parsed.formatNational();
}
