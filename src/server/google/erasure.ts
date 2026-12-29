import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import type { GoogleValues } from "../../shared/google.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import type { Fields } from "./fields.ts";

// This index belongs to the link, independent of row order, timestamps and
// Review decisions. A row digest alone cannot recognize a value after a rename.
// Each half has its own budget across all deletions on this link. Null
// means the budget was exceeded and every candidate must be withheld.
const limit = 8192;
const index = z.object({
	salt: z.string(),
	values: z.record(z.string(), z.array(z.number().int().positive())).nullable(),
	notes: z.array(z.string()).nullable(),
});

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const prefix = 8;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u;
const cjkCharacters = new RegExp(cjk, "gu");

function units(text: string) {
	return text.replaceAll(cjkCharacters, " $& ").match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];
}

// Index three consecutive words or four CJK characters. A short paragraph
// contributes just its complete sequence. Search every width so that a
// short contribution is still recognizable inside a longer note.
function* phrases(text: string, mode: "index" | "search") {
	const parts = units(text);
	for (let i = 0; i < parts.length; i++) {
		if (mode === "search") {
			for (let n = 1; n <= 4 && i + n <= parts.length; n++) yield parts.slice(i, i + n).join(" ");
		} else {
			const run = parts.slice(i, i + 3);
			const width = run.every((part) => cjk.test(part)) ? 4 : 3;
			if (i === 0 || i + width <= parts.length) yield parts.slice(i, i + width).join(" ");
		}
	}
}

export function erasureIndex(masterKey: Buffer, previous: unknown, own = new Set<string>()) {
	const saved = index.safeParse(previous).data ?? {
		salt: randomBytes(16).toString("base64url"),
		values: {},
		notes: [],
	};
	const key = createHmac("sha256", masterKey)
		.update(`mynetwork/google-erasure/v1/${saved.salt}`)
		.digest();
	const digest = (kind: "prefix" | "field" | "value" | "note", text: string) =>
		createHmac("sha256", key).update(kind).update(text).digest("base64url");
	const widths = new Set(
		Object.values(saved.values ?? {})
			.flat()
			.map((n) => Math.min(n, prefix)),
	);
	let count = Object.keys(saved.values ?? {}).length;
	const notes = new Set(saved.notes);
	function add(value: string, personalNote = false) {
		const text = normalize(value.trim());
		if (!text || !saved.values) return;
		const width = Math.min(prefix, text.length);
		widths.add(width);
		const start = digest("prefix", text.slice(0, width));
		// Keep full-note substring protection in other fields. In biographies
		// it would bypass word boundaries and the keeper's phrase exemption.
		const full = digest(personalNote && units(text).length ? "field" : "value", text);
		if (!saved.values[start]) count++;
		if (!saved.values[full]) count++;
		if (count > limit) {
			saved.values = null;
			return;
		}
		saved.values[start] ??= [];
		const lengths = saved.values[start];
		if (!lengths.includes(text.length)) lengths.push(text.length);
		saved.values[full] = [];
	}
	function addNote(value: string, own: string) {
		if (!saved.notes) return;
		const safe = new Set(phrases(normalize(own), "search"));
		for (const paragraph of normalize(value).split(/\r?\n\s*\r?\n/u)) {
			for (const phrase of phrases(paragraph, "index")) {
				if (safe.has(phrase)) continue;
				const hash = digest("note", phrase);
				if (notes.has(hash)) continue;
				if (notes.size >= limit) {
					saved.notes = null;
					return;
				}
				saved.notes.push(hash);
				notes.add(hash);
			}
		}
	}
	// Check full values even inside a longer note or a combined bilingual
	// column. Index a bounded prefix to avoid scanning once per contribution.
	function hidden(value: unknown, note = false): boolean {
		if (!value || typeof value !== "string" || own.has(value)) return false;
		if (!saved.values || (note && !saved.notes)) return true;
		const text = normalize(value);
		if (note && notes.size)
			for (const phrase of phrases(text, "search"))
				if (notes.has(digest("note", phrase))) return true;
		for (const width of widths) {
			for (let i = 0; i + width <= text.length; i++) {
				const lengths = saved.values[digest("prefix", text.slice(i, i + width))];
				if (!lengths) continue;
				for (const n of lengths) {
					if (i + n > text.length) continue;
					const part = text.slice(i, i + n);
					if (saved.values[digest("value", part)] || (!note && saved.values[digest("field", part)]))
						return true;
				}
			}
		}
		return false;
	}
	return { saved, add, addNote, hidden };
}

export type Erasure = ReturnType<typeof erasureIndex>;

export function linkErasure(
	masterKey: Buffer | undefined,
	saved: Fields,
	local?: Record<string, Fields[]>,
) {
	if (!masterKey || !saved.erased) return;
	// A value re-entered by hand belongs to the keeper again. Don't
	// mask it or prevent a later label change from being applied.
	const own = new Set<string>();
	for (const rows of Object.values(local ?? {}))
		for (const row of rows)
			for (const value of Object.values(row)) if (typeof value === "string") own.add(value);
	return erasureIndex(masterKey, saved.erased, own);
}

// The hashes bind the actual proposal. Only the display copy is masked.
// Leave list positions, destinations and unchanged labels intelligible.
export function maskValues(filter: Erasure, values: GoogleValues) {
	for (const [field, change] of Object.entries(values)) {
		if (typeof change === "string") {
			if (filter.hidden(change, true)) values.notes = "…";
		} else if (change && !Array.isArray(change)) {
			for (const row of [...change.entries, ...(change.added ?? []), ...(change.removed ?? [])])
				for (const [key, value] of Object.entries(row))
					if (filter.hidden(value, field === "notes")) row[key] = "…";
		}
	}
}

export function maskReview<T extends ReviewPayloads["google_conflict"]>(
	filter: Erasure | undefined,
	payload: T,
) {
	if (!filter) return payload;
	// Some differences share rows with the in-memory comparison.
	const display = structuredClone(payload);
	maskValues(filter, display.mine);
	maskValues(filter, display.google);
	for (const change of [display.received, display.take]) {
		if (!change) continue;
		maskValues(filter, change.before);
		maskValues(filter, change.after);
		for (const dest of change.destinations) {
			if (filter.hidden(dest.value)) dest.value = "…";
			if (filter.hidden(dest.role)) dest.role = null;
		}
	}
	return display;
}
