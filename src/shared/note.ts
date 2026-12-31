import { z } from "zod";

/** Compare whole lines, preserving the original note and the spelling of new lines. */
export function appendNoteLines(note: string, text: string, limit: number, heading = "") {
	const lines = /\r\n?|\n/;
	const seen = new Set(note.split(lines).map((line) => line.trim()));
	const added = text.split(lines).filter((line) => {
		const key = line.trim();
		if (!key || seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	if (!added.length) return { note, changed: false, overLimit: false };
	const next = [note, heading, ...added].filter(Boolean).join("\n");
	if (next.length > limit && z.util.codePointLength(next) > limit)
		return { note, changed: false, overLimit: true };
	return { note: next, changed: true, overLimit: false };
}
