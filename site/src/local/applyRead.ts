import { hasLatinLetters, hasNonLatinScript } from "../../../src/shared/bilingual.ts";
import { type Fields, printedFields } from "../../../src/web/ocr/fields.ts";
import type { LocalRole } from "./contacts.ts";

const latin = (value: string) => hasLatinLetters(value) && !hasNonLatinScript(value);
function isMobile(value: string, source: string) {
	const digits = value.normalize("NFKC").replace(/\D/g, "");
	if (/^(?:09|8869)\d{8}$/.test(digits)) return true;
	return (
		digits.length >= 7 &&
		source
			.split(/\r?\n/)
			.some(
				(line) =>
					/(?:\bmobile\b|\bcell\b|手機|手机|^M\s*[:：])/i.test(line) &&
					line.normalize("NFKC").replace(/\D/g, "").includes(digits),
			)
	);
}

// Keep both scripts when a title/address appears in both, regardless of line order.
// QR-derived fields remain first; print can add another number or script.
export function fillRole(role: LocalRole, fields: Fields, text: string, qr: string[]) {
	const updated = { ...role };
	const lines = text.split(/\r?\n/);
	const card = qr.find((code) => /^BEGIN:VCARD/i.test(code.trim()));
	const cardLines = (card?.split(/END:VCARD/i)[0] ?? "").split(/\r?\n/);
	const source = [...cardLines, text].join("\n");
	function addPhone(number: string) {
		const clean = (s: string) => s.normalize("NFKC").replace(/\D/g, "");
		const digits = clean(number);
		if (!digits || digits === clean(updated.mobile) || digits === clean(updated.phone)) return;
		updated[isMobile(number, source) ? "mobile" : "phone"] ||= number.slice(0, 500);
	}
	if (fields.phone) addPhone(fields.phone);
	for (const line of cardLines) {
		if (/\bfax\b/i.test(line)) continue;
		const number = /^(?:item\d+\.)?tel(?:;[^:]*)?:(?:tel:)?([+\d() .-]+)$/i.exec(line)?.[1];
		if (number) addPhone(number);
	}
	const guesses = [
		fields,
		printedFields(lines.filter(latin).join("\n")),
		printedFields(lines.filter(hasNonLatinScript).join("\n")),
	];
	for (const guess of guesses) {
		for (const key of [
			"email",
			"website",
			"company",
			"companyLatin",
			"title",
			"address",
		] as const) {
			const value = guess[key]?.replace(/[\r\n]+/g, " ").trim();
			if (!value) continue;
			const field =
				key === "title" && latin(value)
					? "titleLatin"
					: key === "address" && latin(value)
						? "addressLatin"
						: key;
			updated[field] ||= value.slice(0, key === "address" ? 2000 : 500);
		}
	}
	for (const line of lines) {
		if (updated.mobile && updated.phone) break;
		const number = printedFields(line).phone;
		if (number) addPhone(number);
	}
	return updated;
}
