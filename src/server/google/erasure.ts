import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import type { GoogleValues } from "../../shared/google.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import type { Fields } from "./fields.ts";

// This index belongs to the link, independent of row order, timestamps and
// Review decisions. A row digest alone cannot recognize a value after a rename.
const index = z.object({
	salt: z.string(),
	values: z.record(z.string(), z.array(z.number().int().positive())),
	words: z.array(z.string()),
});

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const tokens = (text: string) => normalize(text).match(/[\p{L}\p{N}_]+/gu) ?? [];
const prefix = 8;

export function erasureIndex(masterKey: Buffer, previous: unknown, own = new Set<string>()) {
	const saved = index.safeParse(previous).data ?? {
		salt: randomBytes(16).toString("base64url"),
		values: {},
		words: [],
	};
	const key = createHmac("sha256", masterKey)
		.update(`mynetwork/google-erasure/v1/${saved.salt}`)
		.digest();
	const digest = (text: string) => createHmac("sha256", key).update(text).digest("base64url");
	const widths = new Set(
		Object.values(saved.values)
			.flat()
			.map((n) => Math.min(n, prefix)),
	);
	const words = new Set(saved.words);
	function add(value: string) {
		const text = normalize(value.trim());
		if (!text) return;
		const width = Math.min(prefix, text.length);
		widths.add(width);
		const start = digest(text.slice(0, width));
		saved.values[start] ??= [];
		const lengths = saved.values[start];
		if (!lengths.includes(text.length)) lengths.push(text.length);
		saved.values[digest(text)] ??= [];
	}
	function addNote(value: string, own: string) {
		const safe = new Set(tokens(own));
		for (const word of tokens(value)) {
			if (safe.has(word)) continue;
			const hash = digest(word);
			if (!words.has(hash)) saved.words.push(hash);
			words.add(hash);
		}
	}
	// Check full values even inside a longer note or a combined bilingual
	// column. Index a bounded prefix to avoid scanning once per contribution.
	function hidden(value: unknown, note = false): boolean {
		if (!value || typeof value !== "string" || own.has(value)) return false;
		const text = normalize(value);
		if (note && tokens(text).some((word) => words.has(digest(word)))) return true;
		for (const width of widths) {
			for (let i = 0; i + width <= text.length; i++) {
				const lengths = saved.values[digest(text.slice(i, i + width))];
				if (
					lengths?.some((n) => i + n <= text.length && saved.values[digest(text.slice(i, i + n))])
				)
					return true;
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
