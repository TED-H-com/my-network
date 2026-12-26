import { Buffer } from "node:buffer";

// vCard and iCalendar count the continuation space in the next 75 octets.
// Iterate by code point so no fold can bisect a UTF-8 sequence or surrogate pair.
export function foldLine(line: string): string {
	if (Buffer.byteLength(line) <= 75) return line;
	const chunks: string[] = [];
	let start = 0;
	let index = 0;
	let bytes = 0;
	for (const ch of line) {
		const size = Buffer.byteLength(ch);
		if (bytes + size > 75) {
			chunks.push(line.slice(start, index));
			start = index;
			bytes = 1;
		}
		bytes += size;
		index += ch.length;
	}
	chunks.push(line.slice(start));
	return chunks.join("\r\n ");
}

export function escapeText(text: string): string {
	return text.replace(/[\\,;]/g, "\\$&").replace(/\r\n?|\n/g, "\\n");
}

export function splitEscaped(text: string, separator: "," | ";"): string[] {
	const parts: string[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\") i++;
		else if (text[i] === separator) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts;
}

export function decodeUriPart(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

export function parseTelUri(uri: string) {
	const [number = "", ...params] = uri.slice(4).split(";");
	const ext =
		params
			.find((p) => /^ext=/i.test(p.trim()))
			?.trim()
			.slice(4) ?? "";
	return { value: decodeUriPart(number), extension: decodeUriPart(ext) };
}

/**
 * A number with its extension in the form a phone can dial: the comma is a pause, after which the
 * handset sends the extension digits. Both iOS and Android dial this as written.
 */
export function dialString(number: string, extension: string): string {
	const digits = extension.trim();
	return /^\d+$/.test(digits)
		? `${number},${digits}`
		: digits === ""
			? number
			: `${number} x${digits}`;
}

/**
 * Splits a trailing extension: a pause (`,123` or `p123`), a wait (`;123` or `w123`), `x123`,
 * `ext. 123`, or the forms printed on cards in Taiwan (`#123`, `轉 123`, `分機 123`).
 */
export function splitDialString(text: string): { value: string; extension: string } {
	const suffix = /(?:[,;]+|(?<=\d)[pw]|\s*(?:x|ext\.?|#|轉|分機)\s*)(\d+)$/i.exec(text);
	if (suffix === null || suffix.index === 0) return { value: text, extension: "" };
	return { value: text.slice(0, suffix.index), extension: suffix[1] ?? "" };
}
