import { splitEscaped } from "../../../src/server/export/content-line.ts";
import { hasNonLatinScript } from "../../../src/shared/bilingual.ts";
import type { Fields } from "../../../src/web/ocr/fields.ts";

// Decode common plain-text QR fields without resolving links, fetching PHOTO or importing a second person.
export function qrFields(codes: string[]): Fields {
	const fields: Fields = {};
	for (const code of codes) {
		const content = code.trim();
		if (/^https?:\/\/\S+$/i.test(content)) fields.website ??= content;
		if (/^tel:/i.test(content)) fields.phone ??= content.slice(4);
		if (/^mailto:/i.test(content)) fields.email ??= content.slice(7).split("?")[0] ?? "";
		const me = /^MECARD:/i.test(content);
		if (!me && !/^BEGIN:VCARD/i.test(content)) continue;
		const lines = me
			? splitEscaped(content.slice(7), ";")
			: content.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
		let fallback = "";
		for (const line of lines) {
			if (/^END:VCARD/i.test(line)) break;
			const colon = line.indexOf(":");
			if (colon < 1 || /;ENCODING=/i.test(line.slice(0, colon))) continue;
			const key = line.slice(0, colon).split(";")[0]?.split(".").at(-1)?.toUpperCase();
			const raw = line.slice(colon + 1).trim();
			const decode = (s: string) =>
				s
					.replace(/\\n/gi, " ")
					.replace(/\\([,;:\\])/g, "$1")
					.trim();
			const value = decode(raw);
			if (!value) continue;
			switch (key) {
				case "FN":
					fields[hasNonLatinScript(value) ? "name" : "nameLatin"] ??= value;
					break;
				case "N": {
					const [family = "", given = ""] = splitEscaped(raw, me ? "," : ";").map(decode);
					fallback = hasNonLatinScript(value)
						? family + given
						: [given, family].filter(Boolean).join(" ");
					break;
				}
				case "ORG":
					fields[hasNonLatinScript(value) ? "company" : "companyLatin"] ??= decode(
						splitEscaped(raw, ";")[0] ?? "",
					);
					break;
				case "TITLE":
					fields.title ??= value;
					break;
				case "TEL":
					if (!/\bfax\b/i.test(line.slice(0, colon))) fields.phone ??= value.replace(/^tel:/i, "");
					break;
				case "EMAIL":
					fields.email ??= value.replace(/^mailto:/i, "");
					break;
				case "URL":
					if (/^https?:\/\//i.test(value)) fields.website ??= value;
					break;
				case "ADR":
					fields.address ??= splitEscaped(raw, ";").map(decode).filter(Boolean).join(", ");
					break;
			}
		}
		if (fallback && !fields.name && !fields.nameLatin)
			fields[hasNonLatinScript(fallback) ? "name" : "nameLatin"] = fallback;
		break;
	}
	return fields;
}
