import { createHmac, randomBytes } from "node:crypto";
import type { CountryCode } from "libphonenumber-js/max";
import { z } from "zod";
import type { GoogleValues } from "../../shared/google.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import { isCountryCode, splitExtension } from "../domain/normalize.ts";
import { contactKey } from "./entries.ts";
import type { Fields } from "./fields.ts";

// This index belongs to the link, independent of row order, timestamps and
// Review decisions. A row digest alone cannot recognize a value after a rename.
// Each half has its own budget across all deletions on this link. Null
// means the budget was exceeded and every candidate must be withheld.
const limit = 8192;
const markers = z.object({
	region: z.string().refine(isCountryCode).optional(),
	values: z.record(z.string(), z.array(z.number().int().positive())).nullable(),
	notes: z.array(z.string()).nullable(),
});

// Writes are dormant until the contributor is erased. Each group uses the
// salt of its containing slot, so deletion can promote hashes without text.
const evidence = markers.extend({
	owner: z.string(),
	merge: z.string(),
	first: z.string(),
	last: z.string(),
});
const index = markers.extend({
	salt: z.string(),
	check: z.string().optional(),
	writes: z.array(evidence).optional(),
});
type Markers = z.infer<typeof markers>;
const storedIndex = index.extend({ secondary: index.optional() });
type Index = z.infer<typeof index>;

function emptyIndex(): Index {
	return { salt: randomBytes(16).toString("base64url"), values: {}, notes: [] };
}

function bindIndex(masterKey: Buffer, slot: Index) {
	const key = createHmac("sha256", masterKey)
		.update(`mynetwork/google-erasure/v1/${slot.salt}`)
		.digest();
	const check = createHmac("sha256", key).update("key-check").digest("base64url");
	// Unchecked indexes predate the check. Keep their salt and comparisons.
	slot.check ??= check;
	return { key, matches: slot.check === check };
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const compact = (text: string) => normalize(text).trim().replace(/\s+/gu, " ");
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

function markerDigest(key: Buffer) {
	return (kind: "prefix" | "field" | "value" | "note" | "phone" | "dial", text: string) =>
		createHmac("sha256", key).update(kind).update(text).digest("base64url");
}

function slots(saved: z.infer<typeof storedIndex>) {
	return saved.secondary ? [saved, saved.secondary] : [saved];
}

export function erasureIndex(
	masterKey: Buffer,
	previous: unknown,
	own = new Set<string>(),
	ownNotes = new Set<string>(),
	writing?: { owner: string; merge: string; written: string },
) {
	const saved: z.infer<typeof storedIndex> = storedIndex.safeParse(previous).data ?? emptyIndex();
	const primary = bindIndex(masterKey, saved);
	// Reads never replace an unreadable index. Staging and deletion
	// share the same two slots and the same two per-link budgets.
	const slot = primary.matches ? saved : (saved.secondary ?? emptyIndex());
	const { key, matches: canWrite } = primary.matches ? primary : bindIndex(masterKey, slot);
	const other = primary.matches ? saved.secondary : saved;
	let writable: Markers = slot;
	if (writing && canWrite) {
		if (!primary.matches) saved.secondary = slot;
		const { owner, merge, written } = writing;
		slot.writes ??= [];
		const writes = slot.writes;
		let bucket = writes.find((w) => w.owner === owner && w.merge === merge);
		if (!bucket && writes.length >= limit) {
			// Even empty writes must not grow the link indefinitely.
			slot.values = slot.notes = null;
		} else {
			if (!bucket) {
				bucket = { owner, merge, first: written, last: written, values: {}, notes: [] };
				writes.push(bucket);
			}
			bucket.last = written;
			writable = bucket;
		}
	}
	const all = slots(saved).flatMap((s) => [s, ...(s.writes ?? [])]);
	const noteLimit =
		limit - all.reduce((n, s) => n + (s === writable ? 0 : (s.notes?.length ?? 0)), 0);
	// With markers from two keys, neither alone can rule out a match.
	// Even a third key is covered by this same overflow state.
	const readable: Index = other ? { ...saved, values: null, notes: null } : saved;
	const digest = markerDigest(key);
	const widths = new Set(
		Object.values(writable.values ?? {})
			.flat()
			.map((n) => Math.min(n, prefix)),
	);
	let count = all.reduce((n, s) => n + Object.keys(s.values ?? {}).length, 0);
	const notes = new Set(writable.notes);
	function add(value: string, personalNote = false, phoneRegion?: CountryCode) {
		const text = compact(value);
		if (!canWrite || !text || !writable.values) return;
		if (!primary.matches) saved.secondary = slot;
		const width = Math.min(prefix, text.length);
		widths.add(width);
		const start = digest("prefix", text.slice(0, width));
		// Keep full-note substring protection in other fields. In biographies
		// it would bypass word boundaries and the keeper's phrase exemption.
		const full = digest(
			phoneRegion ? "dial" : personalNote && units(text).length ? "field" : "value",
			text,
		);
		if (phoneRegion) {
			writable.region = phoneRegion;
			const id = digest("phone", contactKey("phoneNumbers", { value }, phoneRegion));
			if (!writable.values[id]) count++;
			writable.values[id] = [];
		}
		if (!writable.values[start]) count++;
		if (!writable.values[full]) count++;
		if (count > limit) {
			writable.values = null;
			return;
		}
		writable.values[start] ??= [];
		const lengths = writable.values[start];
		if (!lengths.includes(text.length)) lengths.push(text.length);
		writable.values[full] = [];
	}
	function addNote(value: string, own: string) {
		if (!canWrite || !writable.notes) return;
		const safe = new Set(phrases(normalize(own), "search"));
		for (const paragraph of normalize(value).split(/\r?\n\s*\r?\n/u)) {
			for (const phrase of phrases(paragraph, "index")) {
				if (safe.has(phrase)) continue;
				const hash = digest("note", phrase);
				if (notes.has(hash)) continue;
				if (!primary.matches) saved.secondary = slot;
				if (notes.size >= noteLimit) {
					writable.notes = null;
					return;
				}
				writable.notes.push(hash);
				notes.add(hash);
			}
		}
	}
	// Check full values even inside a longer note or a combined bilingual
	// column. Index a bounded prefix to avoid scanning once per contribution.
	function* matches(text: string, note: boolean, phone: boolean) {
		const values = readable.values;
		if (!values) return;
		for (const width of widths) {
			for (let i = 0; i + width <= text.length; i++) {
				const lengths = values[digest("prefix", text.slice(i, i + width))];
				if (!lengths) continue;
				for (const n of lengths) {
					if (i + n > text.length) continue;
					const part = text.slice(i, i + n);
					if (
						values[digest("value", part)] ||
						(!note && values[digest("field", part)]) ||
						(!phone && readable.region && values[digest("dial", part)])
					)
						yield { start: i, end: i + n };
				}
			}
		}
	}

	function hidden(value: unknown, note = false, phone = false): boolean {
		if (!value || typeof value !== "string" || own.has(value) || (note && ownNotes.has(value)))
			return false;
		if (!readable.values || (note && !readable.notes)) return true;
		const text = compact(value);
		if (note && notes.size)
			for (const phrase of phrases(text, "search"))
				if (notes.has(digest("note", phrase))) return true;
		const region = readable.region;
		if (
			region &&
			isCountryCode(region) &&
			(phone || (!note && /^[+()\d][\d ().,+-]*$/u.test(splitExtension(text).number)))
		) {
			phone = true;
			if (readable.values[digest("phone", contactKey("phoneNumbers", { value }, region))])
				return true;
		}
		return !matches(text, note, phone).next().done;
	}

	// Match the rendered name, retaining offsets so a neighboring name or
	// honorific never becomes private merely because it shares the row.
	function columns(field: string, row: Fields) {
		const remove = new Set(
			Object.keys(row).filter((k) =>
				hidden(row[k], field === "notes" && k === "value", field === "phones" && k === "value"),
			),
		);
		if (field === "name") {
			let text = "";
			const spans = [];
			for (const key of ["givenName", "middleName", "familyName"]) {
				const value = row[key];
				if (typeof value !== "string" || !value.trim()) continue;
				if (text) text += " ";
				const start = text.length;
				text += compact(value);
				spans.push({ key, start, end: text.length });
			}
			if (spans.length > 1)
				for (const match of matches(text, false, false)) {
					const parts = spans.filter((s) => s.start < match.end && s.end > match.start);
					if (parts.length > 1) for (const part of parts) remove.add(part.key);
				}
		}
		return [...remove];
	}

	// Only the last three units can begin a phrase ending in another row.
	// Keep their row identities so unrelated biographies remain readable.
	function acrossNotes(rows: Fields[]) {
		const affected = new Set<Fields>();
		if (rows.length < 2 || !readable.notes || !notes.size) return affected;
		const tail: { word: string; row: Fields }[] = [];
		for (const row of rows) {
			if (typeof row.value !== "string") continue;
			for (const word of units(normalize(row.value))) {
				tail.push({ word, row });
				for (let i = 0; i < tail.length && tail[i]?.row !== row; i++) {
					const run = tail.slice(i);
					if (notes.has(digest("note", run.map((p) => p.word).join(" "))))
						for (const part of run) affected.add(part.row);
				}
				if (tail.length === 4) tail.shift();
			}
		}
		return affected;
	}
	function contains(value: unknown, field = ""): boolean {
		if (typeof value === "string") return hidden(value, field === "notes", field === "phones");
		if (!value || typeof value !== "object") return false;
		if (Array.isArray(value)) {
			if (
				field === "notes" &&
				acrossNotes(value.filter((row) => row && typeof row === "object")).size
			)
				return true;
			return value.some((item) => contains(item, field));
		}
		const row = value as Fields;
		if (field === "name" && columns(field, row).length) return true;
		return Object.entries(row).some(([key, item]) =>
			contains(item, key === "notes" || key === "phones" || key === "name" ? key : field),
		);
	}
	return { saved, add, addNote, hidden, columns, acrossNotes, contains, matches };
}

export type Erasure = ReturnType<typeof erasureIndex>;

function appendMarkers(to: Markers, from: Markers) {
	if (!from.notes) to.notes = null;
	else if (to.notes) to.notes = [...new Set([...to.notes, ...from.notes])];
	if (!from.values) to.values = null;
	else if (to.values) {
		if (from.region) to.region = from.region;
		for (const [hash, lengths] of Object.entries(from.values))
			to.values[hash] = [...new Set([...(to.values[hash] ?? []), ...lengths])];
	}
}

export function mergedWrites(saved: Fields) {
	const parsed = storedIndex.safeParse(saved.erased).data;
	return parsed ? slots(parsed).flatMap((slot) => slot.writes ?? []) : [];
}

function exemptOwner(
	masterKey: Buffer,
	slot: Index,
	part: Markers,
	own: Set<string>,
	keeperNotes: Set<string>,
) {
	const { key, matches } = bindIndex(masterKey, slot);
	if (matches) {
		const digest = markerDigest(key);
		if (part.values) {
			for (const value of own) {
				const text = compact(value);
				for (const kind of ["value", "field", "dial"] as const)
					delete part.values[digest(kind, text)];
				if (part.region && /\d/u.test(value))
					delete part.values[digest("phone", contactKey("phoneNumbers", { value }, part.region))];
			}
			// Do not retain a field marker for prose repeated inside a
			// longer note. Independent values still need substring matching.
			const lookup = erasureIndex(masterKey, {
				salt: slot.salt,
				check: slot.check,
				values: part.values,
				notes: [],
			});
			for (const note of keeperNotes) {
				const text = compact(note);
				for (const { start, end } of lookup.matches(text, false, false))
					delete part.values[digest("field", text.slice(start, end))];
			}
			if (Object.values(part.values).every((lengths) => lengths.length)) part.values = {};
		}
		if (part.notes) {
			const safe = new Set<string>();
			for (const note of keeperNotes)
				for (const phrase of phrases(normalize(note), "search")) safe.add(digest("note", phrase));
			part.notes = part.notes.filter((hash) => !safe.has(hash));
		}
	}
}

// An unmerged send establishes independent ownership even if a later
// edit removes the value again. Leave already active deletion markers alone.
export function reclaimWrites(
	masterKey: Buffer,
	previous: unknown,
	own: Set<string>,
	keeperNotes: Set<string>,
) {
	const saved = storedIndex.safeParse(previous).data;
	if (!saved) return previous;
	for (const slot of slots(saved)) {
		if (!slot.writes) continue;
		for (const write of slot.writes) exemptOwner(masterKey, slot, write, own, keeperNotes);
		slot.writes = slot.writes.filter(
			(w) => !w.values || !w.notes || Object.keys(w.values).length || w.notes.length,
		);
		if (!slot.writes.length) delete slot.writes;
	}
	return saved;
}

// Restrict both the temporary comparison and the permanent markers to
// these owners. Unreadable slots retain their checks and their original
// digests. The normal foreign-key null view then applies to both uses.
export function selectWrites(
	masterKey: Buffer,
	previous: unknown,
	owners: Set<string>,
	own: Set<string>,
	keeperNotes: Set<string>,
	inWindow?: (written: string) => boolean,
) {
	const saved = storedIndex.safeParse(previous).data;
	if (!saved) return;
	const selected: Index[] = [];
	for (const slot of slots(saved)) {
		const writes = slot.writes?.filter(
			(w) => owners.has(w.owner) && (!inWindow || inWindow(w.first) || inWindow(w.last)),
		);
		if (!writes?.length) continue;
		const part: Index = { salt: slot.salt, check: slot.check, values: {}, notes: [] };
		for (const write of writes) appendMarkers(part, write);
		exemptOwner(masterKey, slot, part, own, keeperNotes);
		selected.push(part);
		slot.writes = slot.writes?.filter((w) => !writes.includes(w));
		if (!slot.writes?.length) delete slot.writes;
		appendMarkers(slot, part);
	}
	const [first, secondary] = selected;
	if (!first) return;
	return { saved, filter: erasureIndex(masterKey, { ...first, secondary }, own, keeperNotes) };
}

export function linkErasure(
	masterKey: Buffer | undefined,
	saved: Fields,
	local?: Record<string, Fields[]>,
) {
	if (!masterKey || !saved.erased) return;
	const parsed = storedIndex.safeParse(saved.erased).data;
	if (
		parsed?.writes &&
		slots(parsed).every((s) => s.values && !Object.keys(s.values).length && s.notes?.length === 0)
	)
		return;
	// A value re-entered by hand belongs to the keeper again. Don't
	// mask it or prevent a later label change from being applied.
	const own = new Set<string>();
	const ownNotes = new Set<string>();
	for (const [field, rows] of Object.entries(local ?? {}))
		for (const row of rows)
			for (const value of Object.values(row))
				if (typeof value === "string") (field === "biographies" ? ownNotes : own).add(value);
	return erasureIndex(masterKey, saved.erased, own, ownNotes);
}

// The hashes bind the actual proposal. Only the display copy is masked.
// Leave list positions, destinations and unchanged labels intelligible.
export function maskValues(filter: Erasure, values: GoogleValues) {
	for (const [field, change] of Object.entries(values)) {
		if (typeof change === "string") {
			if (filter.hidden(change, true)) values.notes = "…";
		} else if (change && !Array.isArray(change)) {
			const rows = [...change.entries, ...(change.added ?? []), ...(change.removed ?? [])];
			const across = field === "notes" ? filter.acrossNotes(rows) : undefined;
			for (const row of rows) {
				for (const key of filter.columns(field, row)) row[key] = "…";
				if (across?.has(row)) row.value = "…";
			}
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
