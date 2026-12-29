export const TAX_ID_LABEL = "統一編號";

export function isTaxId(contact: { kind: string; label: string }) {
	return contact.kind === "other" && contact.label === TAX_ID_LABEL;
}

export function cleanTaxId(text: string) {
	return text
		.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
		.replace(/(\d)[\p{Zs}-]+(?=\d)/gu, "$1");
}

/** Taiwan Ministry of Finance check digit rule. A match says nothing about registration. */
export function checkTaxId(value: string) {
	if (!/^\d{8}$/.test(value)) return "length";
	let sum = 0;
	for (const [i, weight] of [1, 2, 1, 2, 1, 2, 4, 1].entries()) {
		const product = (value.charCodeAt(i) - 48) * weight;
		sum += Math.floor(product / 10) + (product % 10);
	}
	// At position seven, 28 contributes either 0 or 1 (10 is already 0 modulo 5).
	return sum % 5 === 0 || (value[6] === "7" && (sum + 1) % 5 === 0) ? "ok" : "checksum";
}

export function taxIdDigits(value: string) {
	const digits = cleanTaxId(value.trim());
	return /^\d+$/.test(digits) ? digits : null;
}

const LABELS = "統一編號|統編|Tax ID|VAT No\\.";
const LABEL = new RegExp(`^(?:${LABELS})\\p{Zs}*[:：]?$`, "iu");
const PRINTED = new RegExp(
	`^(?:${LABELS})\\p{Zs}*(?:[:：]\\p{Zs}*)?([０-９\\d][０-９\\d\\p{Zs}-]*)$`,
	"iu",
);

/** One of the labels a card prints beside the number, with or without its colon. */
export function isTaxLabel(label: string) {
	return LABEL.test(label.trim());
}

export function printedTaxId(line: string) {
	const match = PRINTED.exec(line.trim());
	return match?.[1] ? taxIdDigits(match[1]) : null;
}

export function taxIdContact(value: string) {
	return { kind: "other" as const, label: TAX_ID_LABEL, value, valueLatin: "", extension: "" };
}
