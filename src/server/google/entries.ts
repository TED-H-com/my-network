import { isDeepStrictEqual as equal } from "node:util";
import type { CountryCode } from "libphonenumber-js/max";
import { groupBy } from "../db/util.ts";
import { normalizeContact } from "../domain/normalize.ts";
import type { Fields } from "./fields.ts";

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
export type Copies = {
	resend?: Rows | undefined;
	mine: Rows;
	google: Rows;
	contactIds?: string[] | undefined;
	carried?: Carried | undefined;
	keptPastJob?: boolean | undefined;
};

const contactKinds = {
	emailAddresses: "email",
	phoneNumbers: "phone",
	urls: "website",
	addresses: "address",
} as const;
export function contactKey(key: keyof typeof contactKinds, row: Fields, region: CountryCode) {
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

function overlay(key: Key, current: Fields | undefined, mine: Fields) {
	const row = { ...current, ...mine };
	if (key === "names") delete row.unstructuredName;
	// Both street and formattedValue contain the entire verbatim address.
	// Only untouched Google rows can keep their structured components.
	if (key === "addresses") {
		for (const part of [
			"poBox",
			"extendedAddress",
			"city",
			"region",
			"postalCode",
			"country",
			"countryCode",
		])
			delete row[part];
	}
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
	const next = mine[0] && overlay(key, current[0], mine[0]);
	return {
		outgoing: [...(next ? [next] : []), ...current.slice(1)],
		conflict: !unchanged,
		pairs: [{ next, found: current[0] }],
	};
}

type Primary = "organizations" | "nicknames";
type Contact = keyof typeof contactKinds;
export type Pair = { next: Fields | undefined; found: Fields | undefined };
export type Kept = { carried: Carried; keptPastJob?: true };
type Changes = {
	write?: { outgoing: Rows; conflict: boolean; pairs: Pair[] } | undefined;
	carried?: Carried;
	kept?: Kept;
};

export function parts(key: Key, row: Fields): Fields {
	return Object.fromEntries(owned[key].map((k) => [k, row[k] ?? ""]));
}

export function same(key: Key, a: Fields, b: Fields) {
	return equal(values(key, a), values(key, b));
}

// Recognize the same edits on both sides before looking for incoming changes
// or replaying a send. Reserve unchanged occurrences first, so a duplicate
// added only in Google cannot borrow the agreement of its sibling.
export function matchingGoogle(
	key: Key,
	before: Copies,
	mine: Rows,
	current: Rows,
	contactIds?: string[],
) {
	if (key === "names" || key === "biographies") {
		const next = mine[0];
		if (!next && !current.length) return [];
		return next && current[0] && same(key, next, current[0])
			? [current[0], ...before.google.slice(1)]
			: before.google;
	}
	const ids = new Map(mine.map((row, i) => [row, contactIds?.[i]]));
	const take = (rows: Set<Fields>, probe: Fields, id?: string) => {
		const match = [...rows].find((row) => (!id || ids.get(row) === id) && same(key, row, probe));
		if (match) rows.delete(match);
		return match;
	};
	const local = new Set(mine);
	const remote = new Set(current);
	const missing = new Set<Fields>();
	let extraChanges = false;
	for (const row of before.google) {
		const found = take(remote, row);
		if (!found) missing.add(row);
		else if (!equal({ ...row, metadata: null }, { ...found, metadata: null })) extraChanges = true;
	}
	// Reserve unchanged details by ID before falling back to value. Otherwise
	// deleting the first of two equal rows consumes the surviving sibling.
	const unpaired = before.mine.flatMap((row, i) => {
		const id = before.contactIds?.[i];
		return id && take(local, row, id) ? [] : [{ row, i }];
	});
	const removed = unpaired.flatMap(({ row, i }) => (take(local, row) ? [] : [i]));
	const matches: Rows = [];
	const replaced = new Set<string>();
	for (const row of local) {
		const match = take(remote, row);
		if (!match) continue;
		local.delete(row);
		matches.push(match);
		const id = ids.get(row);
		if (id) replaced.add(id);
	}
	// A local deletion paired with an unfamiliar Google value could be
	// a competing replacement. Keep the old side for Review in that case.
	const google = new Set(before.google);
	for (const i of removed) {
		const old = before.carried?.[i] ?? before.mine[i];
		const id = before.contactIds?.[i];
		const replacement = id ? replaced.has(id) : !contactIds && matches.length > 0;
		const deleted = !local.size || (id && !contactIds?.includes(id));
		if (!old || before.keptPastJob || (!replacement && (!deleted || remote.size))) continue;
		const gone = take(missing, old);
		if (gone) google.delete(gone);
	}
	if (!missing.size && !remote.size && !extraChanges) return current;
	return [...google, ...matches];
}

function organizationName(row: Fields) {
	return String(row.name ?? "")
		.trim()
		.replace(/\s+/gu, " ")
		.toLowerCase();
}

/** The only Google organization with the same name as `row`, other than `skip`. */
function namesake(key: Primary, row: Fields, current: Rows, skip?: Fields) {
	if (key !== "organizations") return;
	const matches = current.filter(
		(other) => other !== skip && organizationName(other) === organizationName(row),
	);
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Find the agreed role by its values or name, or a nickname by value or an unambiguous
 * substitution. After a language switch Google may already hold the new `rendered` form.
 */
export function findPrimary(
	key: Primary,
	agreed: Fields,
	current: Rows,
	previous?: Rows,
	rendered?: Fields,
) {
	const exact =
		current.find((row) => same(key, row, agreed)) ??
		(rendered && current.find((row) => same(key, row, rendered)));
	if (exact) return exact;
	if (key === "organizations")
		return namesake(key, agreed, current) ?? (rendered && namesake(key, rendered, current));
	if (!previous) return;
	const absent = (rows: Rows, others: Rows) =>
		rows.filter((row) => !others.some((other) => same(key, row, other)));
	const added = absent(current, previous);
	return added.length === 1 && absent(previous, current).length === 1 ? added[0] : undefined;
}

function hasJobDetails(row: Fields) {
	return Object.entries(row).some(
		([key, value]) =>
			key !== "metadata" &&
			!key.startsWith("formatted") &&
			!owned.organizations.includes(key) &&
			value != null &&
			(typeof value === "object" ? Object.keys(value).length > 0 : String(value).trim() !== ""),
	);
}

/**
 * Decide each part independently. A Google edit we pass through is still unreviewed.
 * A part Google already holds in our new form is agreed, for example after a lost
 * response to a language switch.
 */
function primaryParts(
	key: Primary,
	old: Fields,
	orig: Fields,
	next: Fields,
	agreed: Fields,
	found: Fields,
) {
	const outgoing = { ...found };
	const carried = parts(key, agreed);
	let conflict = false;
	for (const k of owned[key]) {
		const changed = orig[k] !== old[k];
		const remote = found[k] ?? "";
		if (changed && remote !== carried[k] && remote !== next[k]) conflict = true;
		if (changed || remote === old[k] || remote === next[k]) {
			outgoing[k] = next[k];
			carried[k] = next[k];
		}
	}
	return { outgoing, carried, conflict };
}

/** Assemble the write and its Review pairs together, including additions and removals. */
function assemble(
	current: Rows,
	replacements: Map<Fields, Fields | null>,
	additions: Rows,
	conflict: boolean,
	first = false,
) {
	if (!additions.length && !replacements.size) return;
	const pairs: Pair[] = [];
	const retained: Rows = [];
	for (const found of current) {
		const replacement = replacements.get(found);
		if (replacement !== null) retained.push(replacement ?? found);
		if (replacement !== undefined) pairs.push({ next: replacement ?? undefined, found });
	}
	for (const next of additions) pairs.push({ next, found: undefined });
	return {
		outgoing: first ? [...additions, ...retained] : [...retained, ...additions],
		conflict,
		pairs,
	};
}

/** A primary role or nickname has one local entry, even when Google has several. */
function primaryChanges(
	key: Primary,
	mine: Rows,
	current: Rows,
	before?: Copies,
	original?: Rows,
): Changes {
	const old = before?.mine[0];
	const next = mine[0];
	const orig = original?.[0] ?? next;
	const agreed = before?.carried?.[0];
	const replacements = new Map<Fields, Fields | null>();
	// A role that Google lists under the same organization is never added
	// next to it. The owner decides between the two versions.
	const joinNamesake = (twin: Fields, row: Fields) => {
		replacements.set(twin, overlay(key, twin, row));
		return {
			write: assemble(current, replacements, [], true),
			kept: { carried: { 0: parts(key, twin) } },
		};
	};
	if (!old || !agreed) {
		if (!next) return {};
		const found = findPrimary(key, next, current);
		if (found && same(key, found, next)) return {};
		if (found) return joinNamesake(found, next);
		return { write: assemble(current, replacements, [next], !before, true) };
	}

	const move = key === "organizations" && orig && organizationName(orig) !== organizationName(old);
	// After the owner declined a job change, the accepted Google row
	// describes the past job. A later edit of the new one cannot target it.
	const found = before.keptPastJob
		? undefined
		: findPrimary(key, agreed, current, before.google, original && !move ? next : undefined);
	if (!next || !orig || move) {
		const remove = found && !(key === "organizations" && hasJobDetails(found));
		if (remove) replacements.set(found, null);
		const exists = next && current.some((row) => same(key, row, next));
		if (next && !exists) {
			const twin = namesake(key, next, current, found);
			if (twin) return joinNamesake(twin, next);
		}
		const conflict = !!remove && !same(key, found, agreed);
		const write = assemble(current, replacements, next && !exists ? [next] : [], conflict, true);
		if (conflict && next)
			return { write, kept: { carried: { 0: parts(key, found) }, keptPastJob: true } };
		return { write };
	}
	if (!found) {
		if (current.some((row) => same(key, row, next))) return {};
		if (same(key, orig, old)) return { carried: { 0: agreed } };
		const twin = namesake(key, next, current);
		if (twin) return joinNamesake(twin, next);
		return {
			write: assemble(current, replacements, [next], true, true),
			kept: { carried: { 0: agreed }, ...(before.keptPastJob && { keptPastJob: true }) },
		};
	}
	const result = primaryParts(key, old, orig, next, agreed, found);
	if (!same(key, found, result.outgoing)) replacements.set(found, result.outgoing);
	return {
		write: assemble(current, replacements, [], result.conflict),
		carried: { 0: result.carried },
		kept: { carried: { 0: parts(key, found) } },
	};
}

// Consume each occurrence once, preferring equal owned values after a reorder.
export function pool(key: Contact, rows: Rows, region: CountryCode) {
	const available = new Set(rows);
	const ids = new Map(rows.map((row) => [row, contactKey(key, row, region)]));
	function take(probe: Fields, exact = false, accept?: (row: Fields) => boolean) {
		const id = contactKey(key, probe, region);
		let match: Fields | undefined;
		for (const row of available) {
			if (ids.get(row) !== id || (accept && !accept(row))) continue;
			if (same(key, row, probe)) {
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

// Without history, keep unpaired Google rows in their slots. Matched slots
// follow our order, and entirely new contact values go at the end.
function initialContacts(
	key: Contact,
	mine: Rows,
	current: Rows,
	remote: ReturnType<typeof pool>,
): Changes {
	const pairs = mine.map((row) => {
		const found = remote.take(row);
		return { next: overlay(key, found, row), found };
	});
	const matched = pairs.filter(({ found }) => found).map(({ next }) => next);
	const outgoing = current.map((row) =>
		remote.available.has(row) ? row : (matched.shift() ?? row),
	);
	for (const { next, found } of pairs) if (!found) outgoing.push(next);
	if (
		outgoing.length === current.length &&
		current.every((row, i) => same(key, row, outgoing[i] ?? {}))
	)
		return {};
	return { write: { outgoing, conflict: true, pairs } };
}

function contactChanges(
	key: Contact,
	mine: Rows,
	current: Rows,
	region: CountryCode,
	before?: Copies,
	original?: Rows,
	contactIds?: string[],
): Changes {
	const local = pool(key, mine, region);
	const remote = pool(key, current, region);
	if (!before) return initialContacts(key, mine, current, remote);
	const agreed = pool(key, before.google, region);
	const oldLanguage = original && pool(key, original, region);
	const replacements = new Map<Fields, Fields | null>();
	const additions: Rows = [];
	let conflict = false;
	// Reserve each surviving local detail by ID within its normalized value.
	// A role can precede a personal row even when only the latter was imported.
	const ids = new Map(mine.map((row, i) => [row, contactIds?.[i]]));
	const previous = before.mine.map((old, index) => {
		const contactId = before.contactIds?.[index];
		const snapshot = agreed.take(before.carried?.[index] ?? old, true);
		const saved = before.carried?.[index] ?? snapshot;
		const next =
			contactId && contactIds
				? local.take(old, false, (row) => ids.get(row) === contactId)
				: undefined;
		return {
			old,
			contactId,
			saved,
			next,
			// When both sides deleted a duplicate, its surviving twin
			// needs the one remaining Google occurrence.
			found: next && saved && remote.take(saved, true),
			languageOnly: oldLanguage?.take(old, true),
		};
	});

	// Older agreements can lack IDs. Reserve unchanged occurrences before
	// letting a removed sibling claim a normalized match.
	for (const entry of previous) entry.next ??= local.take(entry.old, true);
	// Older Keep Google's decisions can lack the imported pairing. If
	// several rows could own a Google value, show the proposed removal
	// in Review even when the deleted detail was last in local order.
	const unmatched = groupBy(
		previous.filter((entry) => !entry.saved),
		({ old }) => contactKey(key, old, region),
	);
	for (const siblings of unmatched.values()) {
		siblings.sort((a, b) => Number(!!a.next) - Number(!!b.next));
		for (const entry of siblings) {
			entry.saved = agreed.take(entry.old);
			if (entry.saved && siblings.length > 1) conflict = true;
		}
	}

	// A changed contact value has a new identity. Its two halves are a
	// removal and an addition. Recognize matching additions before deciding
	// whether a missing old value means a competing edit or a committed send.
	const missing = new Set<string | undefined>();
	const carried: Carried = {};
	for (const entry of previous) {
		const { old, contactId, saved, languageOnly } = entry;
		const found = entry.found ?? (saved && remote.take(saved));
		let next = entry.next;
		// An imported row deleted before the first send must not absorb
		// a local-only addition with a different ID.
		if (!before.resend || !contactId) next ??= local.take(old);
		// Match unchanged identities first: both scripts of one address can
		// share its local ID and swap places when the language changes.
		if (!next && languageOnly && contactId) {
			next = [...local.available].find((row) => ids.get(row) === contactId);
			if (next) local.available.delete(next);
		}
		if (next && same(key, old, next)) {
			if (saved && (!found || !same(key, saved, found) || !same(key, saved, next)))
				carried[mine.indexOf(next)] = parts(key, saved);
			continue;
		}
		if (
			next &&
			languageOnly &&
			(!found || !same(key, found, old) || !saved || !same(key, saved, old))
		) {
			if (saved) carried[mine.indexOf(next)] = parts(key, saved);
			continue;
		}
		if (!next) {
			if (found) {
				replacements.set(found, null);
				if (!saved || !same(key, found, saved)) conflict = true;
			} else if (saved) missing.add(contactId);
			continue;
		}
		if (found && same(key, found, next)) continue;
		if (!found && remote.take(next, true)) continue;
		if (found) {
			// A pending spelling can share a row with a newly accepted label.
			// Keep Google's original type when our display label is unchanged.
			const agreed = saved && same(key, found, saved);
			if (
				key === "emailAddresses" &&
				before.resend &&
				agreed &&
				old.type === next.type &&
				found.type !== next.type
			) {
				const spelling = { ...found, value: next.value };
				replacements.set(found, spelling);
				carried[mine.indexOf(next)] = parts(key, spelling);
			} else replacements.set(found, overlay(key, found, next));
			if (!agreed) conflict = true;
		} else {
			additions.push(next);
			if (saved) conflict = true;
		}
	}
	for (const row of local.available) {
		const found = remote.take(row);
		if (found && same(key, found, row)) continue;
		if (found) {
			replacements.set(found, overlay(key, found, row));
			conflict = true;
		} else {
			additions.push(row);
			if (missing.has(undefined) || missing.has(ids.get(row))) conflict = true;
		}
	}
	return { carried, write: assemble(current, replacements, additions, conflict) };
}

export function entryChanges(
	key: Key,
	mine: Rows,
	current: Rows,
	region: CountryCode,
	before?: Copies,
	original?: Rows,
	contactIds?: string[],
): Changes {
	if (key === "names" || key === "biographies")
		return { write: singleton(key, mine, current, before, original) };
	if (key === "organizations" || key === "nicknames")
		return primaryChanges(key, mine, current, before, original);
	return contactChanges(key, mine, current, region, before, original, contactIds);
}
