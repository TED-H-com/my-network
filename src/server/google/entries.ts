import { isDeepStrictEqual as equal } from "node:util";
import type { CountryCode } from "libphonenumber-js/max";
import { normalizeContact } from "../domain/normalize.ts";
import type { Field, Fields } from "./mapping.ts";

export const owned = {
	names: [
		"givenName",
		"middleName",
		"familyName",
		"phoneticFamilyName",
		"honorificPrefix",
		"honorificSuffix",
	],
	organizations: ["name", "title", "department"],
	nicknames: ["value"],
	biographies: ["value", "contentType"],
	emailAddresses: ["type", "value"],
	phoneNumbers: ["type", "value"],
	urls: ["type", "value"],
	addresses: ["type", "formattedValue", "streetAddress"],
};
type Key = keyof typeof owned;
type Rows = Fields[];
export type Carried = Record<string, Fields>;
type Copies = {
	mine: Rows;
	google: Rows;
	contactIds?: string[] | undefined;
	carried?: Carried | undefined;
};

const contactKinds = {
	emailAddresses: "email",
	phoneNumbers: "phone",
	urls: "website",
	addresses: "address",
} as const;
function contactKey(key: keyof typeof contactKinds, row: Fields, region: CountryCode) {
	const value = String(
		key === "addresses" ? row.formattedValue || row.streetAddress || "" : (row.value ?? ""),
	);
	const { normalized, extension } = normalizeContact(
		contactKinds[key],
		key === "phoneNumbers" ? value.replace(/,(\d+)$/, " x$1") : value,
		region,
	);
	return normalized ? JSON.stringify([normalized, extension]) : value;
}

function values(key: Key, row: Fields) {
	return owned[key].map((k) => row[k] ?? (k === "contentType" ? "TEXT_PLAIN" : ""));
}

export function matchesProjection(key: Key, mine: Rows, current: Rows) {
	return mine.every((row) => current.some((other) => equal(values(key, row), values(key, other))));
}

function overlay(key: Key, current: Fields | undefined, mine: Fields) {
	const row = { ...current, ...mine };
	if (key === "names") delete row.unstructuredName;
	return row;
}

function singleton(
	key: "names" | "biographies",
	mine: Rows,
	current: Rows,
	before?: Copies,
	original?: Rows,
) {
	const parts = (rows: Rows) => rows.slice(0, 1).map((row) => values(key, row));
	const now = parts(current);
	if (equal(now, parts(mine))) return;
	const unchanged = before && equal(now, parts(before.google));
	if (
		before &&
		original &&
		equal(original, before.mine) &&
		(!unchanged || !equal(now, parts(before.mine)))
	)
		return;
	const outgoing = current.slice(1);
	if (mine[0]) outgoing.unshift(overlay(key, current[0], mine[0]));
	return { outgoing, conflict: !unchanged };
}

type Repeated = Exclude<Field, "names" | "biographies" | "memberships">;

// Consume each occurrence once. Prefer the same owned values when several
// entries share a normalized address or number, even after a reorder.
function pool(key: Repeated, rows: Rows, region: CountryCode) {
	const available = new Set(rows);
	const identity = (row: Fields) =>
		key === "organizations" || key === "nicknames"
			? JSON.stringify(values(key, row))
			: contactKey(key, row, region);
	const ids = new Map(rows.map((row) => [row, identity(row)]));
	function take(probe: Fields, exact = false) {
		const id = identity(probe);
		let match: Fields | undefined;
		for (const row of available) {
			if (ids.get(row) !== id) continue;
			if (equal(values(key, row), values(key, probe))) {
				match = row;
				break;
			}
			if (!exact) match ??= row;
		}
		if (match) available.delete(match);
		return match;
	}
	return { available, take };
}

export function entryChanges(
	key: Exclude<Field, "memberships">,
	mine: Rows,
	current: Rows,
	region: CountryCode,
	before?: Copies,
	original?: Rows,
	contactIds?: string[],
) {
	if (key === "names" || key === "biographies")
		return { write: singleton(key, mine, current, before, original) };
	const primary = key === "organizations" || key === "nicknames";
	const local = pool(key, mine, region);
	const remote = pool(key, current, region);
	const same = (a: Fields, b: Fields) => equal(values(key, a), values(key, b));
	if (!before) {
		// Without a history, require explicit consent for a replacement. Only
		// carry properties between entries we can actually identify.
		const outgoing = mine.map((row) => overlay(key, remote.take(row), row));
		if (
			!equal(
				current.map((r) => values(key, r)),
				mine.map((r) => values(key, r)),
			)
		)
			return { write: { outgoing, conflict: true } };
		return {};
	}
	const agreed = pool(key, before.google, region);
	const oldLanguage = original && pool(key, original, region);
	const replacements = new Map<Fields, Fields | null>();
	const additions: Rows = [];
	let conflict = false;
	const previous = before.mine.map((old, index) => {
		const snapshot = agreed.take(old);
		const saved = before.carried?.[index] ?? snapshot;
		return {
			old,
			contactId: before.contactIds?.[index],
			saved,
			found: saved && remote.take(saved),
			next: primary ? mine[0] : local.take(old),
			languageOnly: oldLanguage?.take(old, true),
		};
	});
	if (primary && previous.length) local.available.clear();

	// A changed contact value has a new identity. Its two halves are a
	// removal and an addition. Recognize matching additions before deciding
	// whether a missing old value means a competing edit or a committed send.
	const missing = new Set<string | undefined>();
	const carried: Carried = {};
	for (const { old, contactId, saved, found, next, languageOnly } of previous) {
		if (next && same(old, next)) {
			// The full field snapshot will include this Google edit, even though
			// the owner only sent a sibling. Retain the agreed properties for
			// this local projection so the next edit still checks for conflict.
			if (saved && (!found || !same(saved, found)))
				carried[mine.indexOf(next)] = Object.fromEntries(owned[key].map((k) => [k, saved[k]]));
			continue;
		}
		if (languageOnly && (!found || !same(found, old) || !saved || !same(saved, old))) continue;
		if (!next) {
			if (found) {
				replacements.set(found, null);
				if (!saved || !same(found, saved)) conflict = true;
			} else if (saved) missing.add(contactId);
			continue;
		}
		if (found && same(found, next)) continue;
		if (!found && remote.take(next, true)) continue;
		if (found) {
			replacements.set(found, overlay(key, found, next));
			if (!saved || !same(found, saved)) conflict = true;
		} else {
			additions.push(next);
			if (saved) conflict = true;
		}
	}
	for (const row of local.available) {
		const found = remote.take(row);
		if (found && same(found, row)) continue;
		if (found) {
			replacements.set(found, overlay(key, found, row));
			conflict = true;
		} else {
			additions.push(row);
			if (missing.has(undefined) || missing.has(contactIds?.[mine.indexOf(row)])) conflict = true;
		}
	}
	if (!additions.length && !replacements.size) return { carried };
	const retained = current.flatMap<Fields>((row) =>
		replacements.has(row) ? (replacements.get(row) ?? []) : row,
	);
	return {
		carried,
		write: {
			outgoing: primary ? [...additions, ...retained] : [...retained, ...additions],
			conflict,
		},
	};
}
