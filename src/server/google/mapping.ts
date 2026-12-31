import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { CountryCode } from "libphonenumber-js/max";
import { z } from "zod";
import { editFromDetail } from "../../shared/edit.ts";
import type { GooglePart, GoogleValues } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import { asArray, asRecord } from "../ai/shape.ts";
import { googleFields } from "../export/csv.ts";
import { type ExportLanguage, exportLabels } from "../export/labels.ts";
import { needsRolesSummary } from "../export/vcard-writer.ts";
import {
	type Carried,
	type Copies,
	contactKey,
	entryChanges,
	findPrimary,
	type Kept,
	matchingGoogle,
	owned,
	type Pair,
	parts,
	same,
} from "./entries.ts";
import { type Field, type Fields, fieldNames, reviewKeys } from "./fields.ts";
import type { ManagedGroups } from "./labels.ts";
import type { Remote } from "./people.ts";

const myContacts = "contactGroups/myContacts";

function renderFields(person: PersonDetail, language: ExportLanguage) {
	const f = googleFields(person, language === "en" ? "latin" : "local", exportLabels(language));
	const entry = ({ label, value }: { label: string; value: string }) => ({ type: label, value });
	const fields = {
		names: [
			{
				givenName: f.given,
				middleName: f.middle,
				familyName: f.family,
				phoneticFamilyName: f.reading,
				honorificPrefix: f.prefix,
				honorificSuffix: f.suffix,
			},
		],
		nicknames: f.nickname ? [{ value: f.nickname }] : [],
		organizations:
			f.organization || f.title || f.department
				? [{ name: f.organization, title: f.title, department: f.department }]
				: [],
		emailAddresses: f.groups["E-mail"].map(entry),
		phoneNumbers: f.groups.Phone.map(entry),
		urls: f.groups.Website.map(entry),
		addresses: f.groups.Address.map(({ label, value }) => ({
			type: label,
			formattedValue: value,
			streetAddress: value,
		})),
		biographies: f.notes ? [{ value: f.notes, contentType: "TEXT_PLAIN" }] : [],
	};
	const labels = [...new Set(f.tags)].sort();
	// These local IDs disambiguate a replacement from an unrelated deletion
	// plus addition. Neither the CSV writer nor the People projection emits them.
	const contactIds: Partial<Record<Field, string[]>> = {
		emailAddresses: f.groups["E-mail"].map((row) => row.contactId),
		phoneNumbers: f.groups.Phone.map((row) => row.contactId),
		urls: f.groups.Website.map((row) => row.contactId),
		addresses: f.groups.Address.map((row) => row.contactId),
	};
	return { fields, labels, contactIds };
}
export function googlePerson(person: PersonDetail, language: ExportLanguage) {
	const primary =
		person.identities.find((r) => r.isPrimary && r.isCurrent) ??
		person.identities.find((r) => r.isCurrent);
	const written = newId();
	const separator = ({ local, latin }: PersonDetail["name"]) =>
		local && latin ? (language === "en" ? latin : local).length : 0;
	const tagIds = person.tags.map((tag) => tag.id).sort();
	const rendered = renderFields(person, language);
	return {
		id: person.id,
		updatedAt: person.updatedAt,
		...rendered,
		tagIds,
		language,
		edit: () => editFromDetail(person),
		// Like render and edit, this stays out of serialized projections and review hashes.
		origin: (key: Field) => {
			if (key === "memberships") return;
			if (key === "names") return { written, split: separator(person.name) };
			if (key === "organizations" && primary)
				return { written, split: separator(primary.department) };
			if (key === "biographies")
				return {
					written,
					noteLength: person.note.length,
					summaryIds: needsRolesSummary(person.identities)
						? person.identities.map((role) => [role.id, ...role.titles.map((title) => title.id)])
						: undefined,
				};
			return { written };
		},
		roleContacts: () =>
			new Set(person.identities.flatMap((role) => role.contacts.map((c) => c.id))),
		role: () => ({
			roleId: primary?.id,
			titleIds: primary?.titles.filter((t) => t.isCurrent).map((t) => t.id),
		}),
		agreedRows: (
			key: Field,
			value: unknown,
			current: Rows,
			region: CountryCode,
			incoming = false,
		) => agreedRows(key, value, current, rendered, region, incoming),
		render: (other: ExportLanguage) => renderFields(person, other).fields,
	};
}
export type Mapped = ReturnType<typeof googlePerson>;

type Rows = Fields[];
type Projection = Mapped["fields"] & { memberships: Rows };
const entries = z.array(z.record(z.string(), z.unknown()));
const agreement = z.object({
	// A manual field accepted in Review still needs a send. Compare from the
	// owned rows Google holds, keeping the actual local snapshot intact.
	resend: entries.optional(),
	mine: entries,
	google: entries,
	updateTime: z.string().nullable(),
	written: z.string().optional(),
	split: z.number().optional(),
	noteLength: z.number().optional(),
	summaryIds: z.array(z.array(z.string())).optional(),
	roleId: z.string().optional(),
	titleIds: z.array(z.string()).optional(),
	// Taking a manual note advances the local snapshot, but Google may
	// still hold paragraphs from the last send.
	googleNoteWritten: z.string().optional(),
	// A Take after undo can still carry the primary from the merged send.
	carriedWritten: z.string().optional(),
	returned: z.array(z.number().int().nonnegative()).optional(),
	// After taking a sibling edit, these Google slots no longer have a
	// counterpart in mine. They still await removal by the next send.
	removals: z
		.record(z.string(), z.object({ contactId: z.string(), written: z.string().optional() }))
		.optional(),
	contactIds: z.array(z.string()).optional(),
	sharedWorkIds: z.array(z.string()).optional(),
	keptPastJob: z.boolean().optional(),
	carried: z.record(z.string(), z.record(z.string(), z.string())).optional(),
	tagIds: z.array(z.string()).optional(),
	language: z.enum(["en", "zh-TW"]).optional(),
});

export function readBaseline(previous?: string): Fields {
	try {
		const saved = previous ? (asRecord(JSON.parse(previous)) ?? {}) : {};
		// Migration 0015 stopped protected links. Dormant evidence must not
		// enter a fresh agreement or the hash of an incoming preview.
		delete saved.erased;
		return saved;
	} catch {
		return {};
	}
}

// When a link is copied verbatim for undo, leave unrelated JSON byte-for-byte intact.
export function copyBaseline(json: string) {
	return json.includes('"erased"') ? JSON.stringify(readBaseline(json)) : json;
}

export function readAgreement(key: Field, value: unknown) {
	const parsed = agreement.safeParse(value);
	if (!parsed.success) return;
	const { mine, google } = parsed.data;
	if (key === "memberships") {
		if (
			!parsed.data.tagIds ||
			[...mine, ...google].some((row) => typeof resource(row) !== "string")
		)
			return;
	} else {
		if (key === "organizations" || key === "nicknames") {
			const agreed = parsed.data.carried?.[0];
			if (
				mine.length > 1 ||
				(mine.length && (!agreed || owned[key].some((k) => typeof agreed[k] !== "string")))
			)
				return;
		}
		if (mine.some((row) => owned[key].some((k) => typeof row[k] !== "string"))) return;
		if (google.some((row) => owned[key].some((k) => row[k] != null && typeof row[k] !== "string")))
			return;
	}
	return parsed.data;
}

function contactSlots(key: Exclude<Field, "memberships">, prior: Agreement) {
	const slots = new Map<number, number>();
	for (const [i, row] of prior.mine.entries()) {
		const index = prior.google.findIndex(
			(g, j) => !prior.removals?.[j] && !slots.has(j) && same(key, g, prior.carried?.[i] ?? row),
		);
		if (index >= 0) slots.set(index, i);
	}
	return slots;
}

// Undo returns these contacts to their original owner. Keep the old copy
// for receive, but require a decision if a written row has since changed.
export function returnedContacts(previous: string, ids: Set<string>) {
	const saved = readBaseline(previous);
	let changed = false;
	for (const key of contactFields) {
		const prior = readAgreement(key, saved[key]);
		if (!prior?.contactIds?.some((id) => ids.has(id))) continue;
		const returned = new Set(prior.returned);
		for (const [index, i] of contactSlots(key, prior)) {
			if (ids.has(prior.contactIds[i] ?? "")) returned.add(index);
		}
		if (!returned.size) continue;
		saved[key] = { ...asRecord(saved[key]), returned: [...returned] };
		changed = true;
	}
	return changed ? JSON.stringify(saved) : previous;
}

const contactFields = ["phoneNumbers", "emailAddresses", "urls", "addresses"] as const;

// A second merge can restore the same detail ID. A hand-entered copy
// has a new ID. Reserve the keeper's other occurrences before matching
// either kind by normalized identity, including the phone extension.
function reclaimContacts(
	key: (typeof contactFields)[number],
	prior: Agreement,
	rendered: ReturnType<typeof renderFields>,
	region: CountryCode,
) {
	if (!prior.contactIds || (!prior.returned?.length && !prior.removals)) return;
	const slots = contactSlots(key, prior);
	let changed = false;
	const reserved = new Set(prior.contactIds);
	const ids = rendered.contactIds[key];
	const local = rendered.fields[key].map((row, i) => ({
		id: ids?.[i],
		value: contactKey(key, row, region),
	}));
	for (const [slot, row] of prior.google.entries()) {
		const removal = prior.removals?.[slot];
		if (!removal && !prior.returned?.includes(slot)) continue;
		const index = slots.get(slot);
		const old = index === undefined ? removal?.contactId : prior.contactIds[index];
		const value = contactKey(key, row, region);
		const matching = local.filter((item) => item.value === value);
		const available = matching.filter((item) => item.id && !reserved.has(item.id));
		const id =
			matching.find((item) => item.id === old)?.id ??
			(available.length === 1 ? available[0]?.id : undefined);
		if (!id) continue;
		changed = true;
		reserved.add(id);
		if (removal) {
			delete prior.removals?.[slot];
			prior.mine.push(parts(key, row));
			prior.contactIds.push(id);
			prior.resend?.push(parts(key, row));
		} else if (index !== undefined) {
			prior.contactIds[index] = id;
			prior.returned = prior.returned?.filter((i) => i !== slot);
		}
	}
	return changed;
}

// Rebind live details before deletion loses the old IDs and values.
// A historical merge snapshot must never borrow the current keeper's IDs.
export function reclaimReturned(previous: string, keeper: PersonDetail, region: CountryCode) {
	const saved = readBaseline(previous);
	let changed = false;
	for (const key of contactFields) {
		const raw = asRecord(saved[key]);
		if (!raw?.returned && !raw?.removals) continue;
		const prior = readAgreement(key, raw);
		if (!prior) continue;
		const rendered = renderFields(keeper, prior.language ?? "en");
		if (!reclaimContacts(key, prior, rendered, region)) continue;
		saved[key] = { ...raw, ...prior };
		changed = true;
	}
	return changed ? JSON.stringify(saved) : previous;
}

// Undo only returns contact details. A Take on a sibling can leave a
// Google slot with no local counterpart, still awaiting removal on send.
function agreedRows(
	key: Field,
	value: unknown,
	current: Rows,
	rendered: ReturnType<typeof renderFields>,
	region: CountryCode,
	incoming: boolean,
) {
	if (key !== "phoneNumbers" && key !== "emailAddresses" && key !== "urls" && key !== "addresses")
		return;
	const raw = asRecord(value);
	if (!raw?.returned && !raw?.removals) return;
	const prior = readAgreement(key, value);
	if (!prior) return;
	if (
		!incoming &&
		!prior.resend &&
		!prior.removals &&
		!prior.returned?.length &&
		equal(prior.mine, rendered.fields[key])
	)
		return;
	reclaimContacts(key, prior, rendered, region);
	if (incoming) return { prior, missing: false };

	// Reserve exact occurrences before offering a single unambiguous
	// substitution. A changed number has no stable Google ID.
	const remaining = new Set(current);
	const unmatched = new Set<number>();
	for (const [i, row] of prior.google.entries()) {
		const match = [...remaining].find((candidate) => same(key, row, candidate));
		if (match) remaining.delete(match);
		else unmatched.add(i);
	}
	const replacement = unmatched.size === 1 && remaining.size === 1 ? [...remaining][0] : undefined;
	const includeForRemoval = (row: Fields) => {
		const local = parts(key, row);
		prior.mine.push(local);
		prior.resend?.push(local);
	};
	// Keep a proposed replacement beside the missing occurrence. Later
	// pending removals must follow their original rows to the new slots.
	const google: Rows = [];
	const removals: NonNullable<Agreement["removals"]> = {};
	const returned: number[] = [];
	let missing = false;
	for (const [i, row] of prior.google.entries()) {
		const removal = prior.removals?.[i];
		if (removal) {
			removals[google.length] = removal;
			includeForRemoval(row);
		}
		if (prior.returned?.includes(i)) returned.push(google.length);
		google.push(row);
		if ((removal || prior.returned?.includes(i)) && unmatched.has(i)) {
			missing = true;
			if (replacement) {
				google.push(replacement);
				includeForRemoval(replacement);
			}
		}
	}
	return { prior: { ...prior, google, removals, returned }, missing };
}

export function resource(row: Fields) {
	return asRecord(row.contactGroupMembership)?.contactGroupResourceName;
}
function managed(row: Fields, groups: ManagedGroups) {
	const id = resource(row);
	return id === myContacts || (typeof id === "string" && groups.byResource.has(id));
}
function rows(remote: Remote, key: Field) {
	return asArray(remote.fields[key]).map((row) => asRecord(row) ?? {});
}
export function snapshot(remote: Remote, key: Field, groups: ManagedGroups) {
	const current = rows(remote, key);
	return key === "memberships" ? current.filter((row) => managed(row, groups)) : current;
}
export function projection(mapped: Mapped, groups: ManagedGroups): Projection {
	const memberships = [myContacts, ...groups.resources(mapped.tagIds)].map(
		(contactGroupResourceName) => ({ contactGroupMembership: { contactGroupResourceName } }),
	);
	return { ...mapped.fields, memberships };
}

export type Agreement = z.infer<typeof agreement>;
export type BaselineChange = {
	// The optional value is Google's spelling after accepting a label-only edit.
	pendingContacts?: Map<string, string | undefined>;
	acceptedContacts?: Map<string, Fields>;
	untouched?: { id: string; local: Fields; original: Fields; sharedWork: boolean }[];
	sharedWorkIds?: string[];
	resend?: Rows;
	removals?: NonNullable<Agreement["removals"]>;
	key: Field;
	pending?: Pick<Agreement, "google" | "updateTime">;
	acceptGoogle?: boolean;
	carried?: Carried;
	kept?: Kept;
	keptPastJob?: true;
};

function previousNoteWrite(value: unknown) {
	const prior = readAgreement("biographies", value);
	if (!prior?.google[0]?.value) return;
	return prior.googleNoteWritten ?? prior.written;
}

// A field's timestamp belongs to the copy the owner agreed to. An unrelated write
// must not move the receive baseline, even if Google returns the entire contact.
export function baseline(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous?: string,
	changes: BaselineChange[] = fieldNames.map((key) => ({ key })),
) {
	const saved = readBaseline(previous);
	// A rename keeps this local identity. A recreated contact starts a new baseline.
	if (previous === undefined) saved.linkId = newId();
	const mine = projection(mapped, groups);
	for (const change of changes) {
		const { key, pending, keptPastJob, acceptGoogle, removals, pendingContacts } = change;
		let { carried, sharedWorkIds, resend } = change;
		// Taking a sibling edit can shift rows or put a new role detail first.
		// Only the saved projection knows the new slots and any local corrections.
		for (const { id, local, original, sharedWork } of change.untouched ?? []) {
			const index = mine[key].findIndex(
				(row, i) => mapped.contactIds[key]?.[i] === id && equal(row, local),
			);
			if (index < 0) continue;
			carried ??= {};
			carried[index] = original;
			if (sharedWork) {
				sharedWorkIds ??= [];
				sharedWorkIds.push(id);
			}
		}
		// Start with the saved projection so accepted additions keep Google's
		// formatting and removed details cannot return in the resend subset.
		if (pendingContacts?.size) {
			resend = mine[key].flatMap<Fields>((row, i) => {
				const id = mapped.contactIds[key]?.[i] ?? "";
				if (!pendingContacts.has(id)) {
					const accepted = change.acceptedContacts?.get(id);
					if (accepted) {
						carried ??= {};
						carried[i] = accepted;
					}
					return row;
				}
				const spelling = pendingContacts.get(id);
				return spelling === undefined ? (carried?.[i] ?? []) : { ...row, value: spelling };
			});
		}
		const google = pending?.google ?? snapshot(remote, key, groups);
		const previousPrimary =
			(key === "organizations" || key === "nicknames") &&
			(keptPastJob || resend || acceptGoogle) &&
			carried?.[0] &&
			!equal(carried[0], mine[key][0])
				? readAgreement(key, saved[key])
				: undefined;
		saved[key] = {
			sharedWorkIds,
			carriedWritten: previousPrimary?.carriedWritten ?? previousPrimary?.written,
			resend,
			removals,
			mine: mine[key],
			...mapped.origin(key),
			googleNoteWritten:
				key === "biographies" && google[0]?.value && (resend || acceptGoogle)
					? previousNoteWrite(saved[key])
					: undefined,
			language: mapped.language,
			contactIds: mapped.contactIds[key],
			...(key === "organizations" ? mapped.role() : {}),
			keptPastJob,
			carried:
				carried ??
				((key === "organizations" || key === "nicknames") && mine[key][0]
					? { 0: mine[key][0] }
					: undefined),
			google,
			updateTime: pending ? pending.updateTime : remote.updateTime,
			...(key === "memberships" ? { tagIds: mapped.tagIds } : {}),
		};
	}
	return JSON.stringify(saved);
}

// The batch shares one mask. Echo the Google copy for every untouched field.
export function updateFields(
	remote: Remote,
	updates: Map<Field, Rows>,
	keys: Field[] = [...updates.keys()],
) {
	return Object.fromEntries(
		fieldNames.map((key) => [
			key,
			(keys.includes(key) ? updates.get(key) : undefined) ?? rows(remote, key),
		]),
	);
}

function membershipChanges(mine: Rows, current: Rows, groups: ManagedGroups, previous?: Rows) {
	const labels = (rows: Rows) =>
		rows
			.map(resource)
			.filter((id) => id !== myContacts)
			.sort();
	const managedRows = current.filter((row) => managed(row, groups));
	const visible = labels(managedRows);
	if (equal(visible, labels(mine)) && managedRows.some((row) => resource(row) === myContacts))
		return;
	return {
		outgoing: [
			...mine.map((row) => current.find((other) => resource(other) === resource(row)) ?? row),
			...current.filter((row) => !managed(row, groups)),
		],
		conflict: !previous || !equal(visible, labels(previous)),
	};
}

// A merge can add local-only rows among converted entries. The resend
// comparison starts with just the imported subset, whose indices may differ.
function resendCopies(key: Field, stored: Agreement, resend: Rows) {
	const before = { ...stored, mine: resend, contactIds: undefined, carried: undefined };
	if (key === "organizations" || key === "nicknames")
		return { ...before, carried: resend[0] ? { 0: resend[0] } : undefined };
	if (!stored.carried) return before;
	const carried: Carried = {};
	const contactIds: string[] = [];
	const remaining = new Set(stored.mine.keys());
	for (const [i, row] of resend.entries()) {
		const index = [...remaining].find((j) => stored.carried?.[j] && equal(stored.mine[j], row));
		if (index === undefined) continue;
		remaining.delete(index);
		const source = stored.carried[index];
		if (source) carried[i] = source;
		const id = stored.contactIds?.[index];
		if (id) contactIds[i] = id;
	}
	return { ...before, carried, contactIds };
}

// Replay our writes on the agreement including edits already made on
// both sides. An echoed sibling or untouched job column is still pending.
function pendingGoogle(
	key: Exclude<Field, "memberships">,
	before: Copies & Pick<Agreement, "updateTime">,
	mapped: Mapped,
	current: Rows,
	pairs: Pair[],
	carried?: Carried,
) {
	if (equal(before.google, current)) return;
	const agreed = matchingGoogle(key, before, mapped.fields[key], current, mapped.contactIds[key]);
	if (equal(agreed, current)) return;
	const google = [...agreed];
	// primaryParts can agree a matching department even when nothing
	// needs writing and the title still needs review.
	if (key === "organizations" && carried?.[0] && before.carried?.[0]) {
		const job = findPrimary(key, before.carried[0], google);
		if (job) google[google.indexOf(job)] = { ...job, ...carried[0] };
	}
	for (const { next, found } of pairs) {
		if (!found) {
			if (next) google.push(next);
			continue;
		}
		const index =
			key === "names" || key === "biographies"
				? 0
				: google.findIndex((row) => same(key, row, found));
		if (key === "organizations" && next && carried?.[0]) continue;
		if (index >= 0) {
			if (next) google[index] = next;
			else google.splice(index, 1);
		}
	}
	return { google, updateTime: before.updateTime };
}

// A move can leave both the value and its local label unchanged. Compare
// against the original Google type so the role now sends its usual label.
function accountForMoves(stored: Agreement, mapped: Mapped) {
	const roles = mapped.roleContacts();
	for (const id of stored.sharedWorkIds ?? []) {
		if (!roles.has(id)) continue;
		const index = stored.contactIds?.indexOf(id) ?? -1;
		const row = stored.mine[index];
		const original = stored.carried?.[index];
		if (!row || !original) continue;
		// Merges may still have a subset queued for their first send.
		const resend = stored.resend?.find((item) => equal(item, row));
		if (resend) resend.type = original.type;
		row.type = original.type;
	}
}

export function compare(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous: string,
	region: CountryCode,
) {
	const saved = readBaseline(previous);
	const mine = projection(mapped, groups);
	const changed: BaselineChange[] = [];
	const conflicts: Field[] = [];
	const writes = new Map<Field, Rows>();
	const pairs = new Map<Field, Pair[]>();
	let original: Mapped["fields"] | undefined;
	for (const key of fieldNames) {
		const current = rows(remote, key);
		const verified = mapped.agreedRows(key, saved[key], current, region);
		const stored = verified?.prior ?? readAgreement(key, saved[key]);
		if (stored?.sharedWorkIds) accountForMoves(stored, mapped);
		const before = stored?.resend ? resendCopies(key, stored, stored.resend) : stored;
		if (
			before &&
			!verified &&
			equal(before.mine, mine[key]) &&
			(key !== "memberships" || equal(before.tagIds, mapped.tagIds))
		)
			continue;
		const advance: BaselineChange = { key };
		changed.push(advance);

		const prior = before?.language;
		const switched = prior !== undefined && prior !== mapped.language;
		if (switched) original ??= mapped.render(prior);
		const {
			write: change,
			carried,
			kept,
		} = key === "memberships"
			? {
					write: membershipChanges(mine[key], current, groups, before?.google),
					carried: undefined,
					kept: undefined,
				}
			: entryChanges(
					key,
					mine[key],
					current,
					region,
					before,
					switched ? original?.[key] : undefined,
					mapped.contactIds[key],
				);
		if (kept) advance.kept = kept;
		if (carried && Object.keys(carried).length) {
			advance.carried = carried;
			// A sibling edit can leave other imported work details untouched.
			const ids = stored?.sharedWorkIds?.filter((id) => {
				const index = mapped.contactIds[key]?.indexOf(id) ?? -1;
				return carried[index];
			});
			if (ids?.length) advance.sharedWorkIds = ids;
		}
		const conflict = change?.conflict || verified?.missing;
		if (conflict) conflicts.push(key);
		else if (before && key !== "memberships") {
			const pending = pendingGoogle(
				key,
				before,
				mapped,
				current,
				change && "pairs" in change ? change.pairs : [],
				carried,
			);
			if (pending) advance.pending = pending;
			if (!change && before.keptPastJob) advance.keptPastJob = true;
		}
		if (!change) continue;
		writes.set(key, change.outgoing);
		if ("pairs" in change) pairs.set(key, change.pairs);
	}
	return { changed, writes, conflicts, pairs, previous, region };
}

function display(value: unknown): string {
	if (Array.isArray(value)) return value.map(display).join(", ");
	const nested = asRecord(value);
	return nested ? Object.values(nested).map(display).join(" / ") : String(value ?? "");
}

type ReviewRow = Record<string, GooglePart>;

function visible(key: string, value: unknown): GooglePart {
	if (typeof value === "boolean" || typeof value === "number") return value;
	if (key === "startDate" || key === "endDate") {
		const date = asRecord(value);
		if (date)
			return Object.fromEntries(
				["year", "month", "day"].flatMap((part) =>
					typeof date[part] === "number" ? [[part, date[part]]] : [],
				),
			);
	}
	return display(value);
}

export function multipleNotes(...sides: Rows[]) {
	return sides.some((rows) =>
		rows.slice(1).some((row) => typeof row.value === "string" && row.value),
	);
}

export function full(row: Fields): ReviewRow {
	return Object.fromEntries(
		Object.entries(row)
			.filter(([key, value]) => key !== "metadata" && value != null && value !== "")
			.map(([key, value]) => [key, visible(key, value)]),
	);
}

// The part that tells the owner which entry a paired edit belongs to,
// shown on both sides when that part itself is unchanged.
const namingParts: Partial<Record<Field, readonly string[]>> = {
	organizations: ["name"],
	emailAddresses: ["value"],
	phoneNumbers: ["value"],
	urls: ["value"],
	addresses: ["formattedValue", "streetAddress"],
};

function naming(key: Field, found: Fields, shown: ReviewRow): ReviewRow {
	for (const part of namingParts[key] ?? []) {
		if (part in shown) return {};
		const value = visible(part, found[part]);
		if (value !== "") return { [part]: value };
	}
	return {};
}

export function differences(key: Field, pairs: Pair[]) {
	const mine: ReviewRow[] = [],
		google: ReviewRow[] = [];
	const added: ReviewRow[] = [],
		removed: ReviewRow[] = [];
	for (const { next, found } of pairs) {
		if (!found && next) added.push(full(next));
		else if (!next && found) removed.push(full(found));
		else if (next && found) {
			const left: ReviewRow = {},
				right: ReviewRow = {};
			for (const part of new Set([...Object.keys(next), ...Object.keys(found)])) {
				// Google builds the unstructured name from the parts we send.
				if (part === "metadata" || (key === "names" && part === "unstructuredName")) continue;
				const a = visible(part, next[part]),
					b = visible(part, found[part]);
				if (equal(a, b)) continue;
				left[part] = a;
				right[part] = b;
			}
			if (Object.keys(left).length) {
				const name = naming(key, found, left);
				mine.push({ ...name, ...left });
				google.push({ ...name, ...right });
			}
		}
	}
	if (!mine.length && !added.length && !removed.length)
		return { mine: { entries: [], orderOnly: true }, google: { entries: [], orderOnly: true } };
	return {
		mine: { entries: mine, ...(added.length ? { added } : {}) },
		google: { entries: google, ...(removed.length ? { removed } : {}) },
	};
}

export function reviewData(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	plan: ReturnType<typeof compare>,
) {
	const mine: GoogleValues = {},
		google: GoogleValues = {};
	const copies: Fields = {},
		proposed: Fields = {};
	for (const key of plan.conflicts) {
		const current = snapshot(remote, key, groups);
		const outgoing = plan.writes.get(key) ?? [];
		copies[key] = current;
		if (key === "memberships") {
			const labels = (rows: Rows) =>
				rows.flatMap((row) => groups.byResource.get(String(resource(row))) ?? []).sort();
			const local = labels(outgoing),
				other = labels(current);
			mine.labels = local.filter((name) => !other.includes(name));
			google.labels = other.filter((name) => !local.includes(name));
			proposed[key] = outgoing.filter((row) => managed(row, groups));
			continue;
		}
		proposed[key] = outgoing;
		if (key === "biographies") {
			if (multipleNotes(current, outgoing)) {
				mine.notes = { entries: outgoing.map(full) };
				google.notes = { entries: current.map(full) };
				continue;
			}
			if (
				[...outgoing, ...current].every(
					(row) => !row.contentType || row.contentType === "TEXT_PLAIN",
				)
			) {
				mine.notes = String(outgoing[0]?.value ?? "");
				google.notes = String(current[0]?.value ?? "");
				continue;
			}
		}
		const name = reviewKeys[key];
		const diff = differences(key, plan.pairs.get(key) ?? []);
		mine[name] = diff.mine;
		google[name] = diff.google;
	}
	// Bind both the hidden carry-over and the actual proposal, including label names.
	const labels = mapped.tagIds.map((id) => groups.byTag.get(id));
	const proposalHash = reviewHash({
		resourceName: remote.resourceName,
		labels,
		copies,
		proposed,
		mine,
		google,
	});
	return {
		resourceName: remote.resourceName,
		etag: remote.etag,
		proposalHash,
		hash: conflictHash(mapped, proposalHash),
		mine,
		google,
		deferred: false,
	};
}

// Bind the proposal independently so undo can verify the original local
// values, then bind the unchanged proposal to the restored edit version.
export function conflictHash(mapped: Mapped, proposalHash: string) {
	return reviewHash({ mapped, proposalHash });
}

// Undo can rebind the person to a new edit version without reading Google.
// Answering still rebuilds the preview from the current copies.
export function combinedReviewHash(personHash: string, previewHash: string) {
	return reviewHash({ personHash, previewHash });
}

export function linkIdentity(previous: string) {
	const { linkId } = readBaseline(previous);
	return typeof linkId === "string" ? linkId : undefined;
}

export function identifyLink(previous: string) {
	return JSON.stringify({ ...readBaseline(previous), linkId: newId() });
}

export function reviewHash(value: unknown) {
	return createHash("sha256")
		.update(
			JSON.stringify(value, (_, v: unknown) => {
				const record = asRecord(v);
				return record
					? Object.fromEntries(
							Object.keys(record)
								.sort()
								.map((k) => [k, record[k]]),
						)
					: v;
			}),
		)
		.digest("hex");
}

export function mergedReviewData(
	keptId: string,
	merged: { mergedId: string; mergedName: string; linkedResourceName: string },
	remote: Remote,
	groups: ManagedGroups,
) {
	const google: GoogleValues = {};
	for (const key of fieldNames) {
		const current = rows(remote, key);
		if (!current.length) continue;
		if (key === "memberships") {
			const labels = current.flatMap((row) => groups.names.get(String(resource(row))) ?? []);
			if (labels.length) google.labels = labels.sort();
		} else if (
			key === "biographies" &&
			current.length === 1 &&
			(!current[0]?.contentType || current[0].contentType === "TEXT_PLAIN")
		) {
			google.notes = String(current[0]?.value ?? "");
		} else {
			google[reviewKeys[key]] = { entries: current.map(full) };
		}
	}

	const { mergedId, mergedName, linkedResourceName } = merged;
	const data = {
		mergedId,
		mergedName,
		linkedResourceName,
		resourceName: remote.resourceName,
		etag: remote.etag,
		google,
	};
	return { ...data, hash: mergedHash(keptId, data), deferred: false };
}

export function mergedHash(
	keptId: string,
	{
		mergedId,
		mergedName,
		linkedResourceName,
		resourceName,
		etag,
		google,
	}: Omit<ReviewPayloads["google_merged"], "hash" | "deferred">,
) {
	return reviewHash({
		keptId,
		mergedId,
		mergedName,
		linkedResourceName,
		resourceName,
		etag,
		google,
	});
}
