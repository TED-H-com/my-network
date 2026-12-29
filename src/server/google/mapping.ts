import { createHash, createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { CountryCode } from "libphonenumber-js/max";
import { z } from "zod";
import { editFromDetail } from "../../shared/edit.ts";
import { type GooglePart, type GoogleValues, googleOriginSchema } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import { asArray, asRecord } from "../ai/shape.ts";
import {
	type MergedSource,
	type ProjectedValues,
	sentContributions,
} from "../domain/merge-values.ts";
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
	pool,
	same,
} from "./entries.ts";
import {
	type Erasure,
	erasureIndex,
	linkErasure,
	maskValues,
	mergedWrites,
	selectWrites,
} from "./erasure.ts";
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
export function googlePerson(person: PersonDetail, language: ExportLanguage, masterKey?: Buffer) {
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
		detail: () => person,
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
		) => masterKey && agreedRows(masterKey, key, value, current, rendered, region, incoming),
		erasure: (saved: Fields) => linkErasure(masterKey, saved, rendered.fields),
		protect: (key: Field, value: unknown, filter: Erasure) =>
			masterKey ? redactAgreement(masterKey, key, value, undefined, filter) : value,
		sentRows: (key: Field, value: unknown, rows: Rows, mine: Rows) =>
			masterKey ? sentRows(masterKey, key, value, rows, mine) : rows,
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
	...googleOriginSchema.shape,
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
	keptPastJob: z.boolean().optional(),
	carried: z.record(z.string(), z.record(z.string(), z.string())).optional(),
	tagIds: z.array(z.string()).optional(),
	language: z.enum(["en", "zh-TW"]).optional(),
});

export function readBaseline(previous?: string): Fields {
	try {
		return previous ? (asRecord(JSON.parse(previous)) ?? {}) : {};
	} catch {
		return {};
	}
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

// The master key stays outside the database. A separate key per redaction also
// prevents linking equal values across contacts. Ignore Google-only metadata.
function agreementDigest(masterKey: Buffer, salt: string, key: Exclude<Field, "memberships">) {
	const secret = createHmac("sha256", masterKey)
		.update(`mynetwork/google-agreement/v1/${salt}/${key}`)
		.digest();
	return (row: Fields) =>
		createHmac("sha256", secret)
			.update(JSON.stringify(parts(key, row)))
			.digest("base64url");
}

// Only rows belonging to the erased person get a digest. Keep the other
// rows in their original slots, including Google's unmanaged entries.
const marker = z.object({
	salt: z.string(),
	digest: z.string(),
	identity: z.string().optional(),
	managed: z.boolean(),
});
const markers = z.record(z.string(), marker);
type Marker = z.infer<typeof marker>;

function identityParts(key: Exclude<Field, "memberships">, row: Fields) {
	const identity = parts(key, row);
	delete identity.type;
	if (key === "organizations") return { name: identity.name };
	return identity;
}

type AgreementKey = Exclude<Field, "memberships">;
type Source = Pick<
	ProjectedValues,
	"inWindow" | "owns" | "columns" | "matches" | "wholeEmployer" | "overlapsNote"
> & { copied?: ProjectedValues["copied"] };

function redactUnreadableAgreement(key: AgreementKey, value: unknown, source: Source) {
	const raw = asRecord(value);
	if (!raw || legacy.safeParse(raw).success) return value;
	return [raw.mine, raw.google, raw.resend, ...Object.values(asRecord(raw.carried) ?? {})].some(
		(rows) =>
			source.matches(key, rows) ||
			(key === "biographies" && source.copied?.filter.contains(rows, "notes")),
	) || asArray(raw.contactIds).some((id) => typeof id === "string" && source.owns(id))
		? undefined
		: value;
}

// Row ownership controls writes. Content controls what may be stored, even
// when Google has changed the employer or a Take advanced the local revision.
function redactionScope(
	key: AgreementKey,
	value: unknown,
	prior: Agreement,
	source: Source | undefined,
	filter: Erasure | undefined,
) {
	const contains = (v: unknown) => (filter ? filter.contains(v, reviewKeys[key]) : true);
	const inWindow = source?.inWindow(prior.written);
	const removals = { ...prior.removals };
	const returned = new Set<number>();
	for (const [index, origin] of Object.entries(removals)) {
		if (!source?.owns(origin.contactId) || !source.inWindow(origin.written)) continue;
		returned.add(Number(index));
		delete removals[index];
	}
	const hidden = markers.safeParse(asRecord(value)?.redacted).data ?? {};
	const primary = key === "organizations" || key === "nicknames";
	const single = key === "names" || key === "biographies";
	const reviewedNote = prior.googleNoteWritten && source?.inWindow(prior.googleNoteWritten);
	const reviewedJob = prior.carriedWritten && source?.inWindow(prior.carriedWritten);
	const agreed = primary && prior.carried?.[0];
	const reviewed =
		agreed && (prior.keptPastJob || !prior.mine[0] || !same(key, agreed, prior.mine[0]));
	let slot = agreed ? prior.google.findIndex((row) => same(key, row, agreed)) : -1;
	// A rename appears as a removal and an addition. Only a single
	// replacement retaining the copied column can identify the old job.
	if (
		slot < 0 &&
		key === "organizations" &&
		agreed &&
		prior.resend &&
		!prior.resend.length &&
		prior.google.length === 1 &&
		["department", "title"].some((k) => contains(agreed[k]) && agreed[k] === prior.google[0]?.[k])
	)
		slot = 0;
	const keeperNote = (row: Fields) =>
		key === "biographies" &&
		typeof row.value === "string" &&
		source?.copied?.keeperNotes.has(row.value);
	const splitNotes = new Set<Fields>();
	if (key === "biographies" && filter) {
		for (const rows of [prior.mine, prior.google, prior.resend ?? []])
			for (const row of filter.acrossNotes(rows)) splitNotes.add(row);
	}
	function columns(row: Fields, carried = false) {
		if (keeperNote(row)) return [];
		const remove = new Set(filter ? filter.columns(reviewKeys[key], row) : Object.keys(row));
		if (splitNotes.has(row)) remove.add("value");
		// A new Google job with a different title can share the moved
		// employer. Its name alone is not evidence of the old job.
		if (
			key === "organizations" &&
			source &&
			!inWindow &&
			!carried &&
			row.title &&
			remove.size === 1 &&
			remove.has("name") &&
			source.wholeEmployer(row) &&
			!source.columns(key, row).length
		)
			remove.delete("name");
		if (source && (inWindow || (carried && reviewedJob))) {
			if (key === "organizations" && reviewed && carried && source.wholeEmployer(row))
				return [...owned.organizations];
			for (const column of source.columns(key, row, carried && !reviewed ? prior : undefined))
				remove.add(column);
		}
		if (
			key === "biographies" &&
			source &&
			(inWindow || reviewedNote) &&
			row.value &&
			(source.matches(key, row) || source.overlapsNote(String(row.value)))
		)
			remove.add("value");
		return [...remove];
	}
	const withheld = reviewed && columns(agreed, true).length > 0;
	return {
		key,
		prior,
		source,
		inWindow,
		removals,
		returned,
		hidden,
		primary,
		single,
		slot,
		columns,
		contains,
		keeperNote,
		splitNotes,
		withheld,
	};
}
type Redaction = ReturnType<typeof redactionScope>;

function keepLocalRows(scope: Redaction) {
	const { key, prior, source, inWindow, withheld, hidden } = scope;
	const mine: Rows = [],
		contactIds: string[] = [],
		carried: Carried = {};
	const paired = new Map<number, boolean>();
	let changed = !!withheld;
	for (const [i, row] of prior.mine.entries()) {
		const id = prior.contactIds?.[i];
		const local = source?.columns(key, row, prior) ?? [];
		const remove =
			key === "biographies"
				? !!source &&
					!scope.keeperNote(row) &&
					((inWindow && local.length > 0) || scope.columns(row).length > 0)
				: !!inWindow && (id ? !!source?.owns(id) : local.length > 0);
		const saved = prior.carried?.[i];
		const agreed = saved ?? row;
		const index = prior.google.findIndex(
			(g, j) => !hidden[j] && !prior.removals?.[j] && !paired.has(j) && same(key, agreed, g),
		);
		if (index >= 0) paired.set(index, remove && !prior.keptPastJob);
		let kept = row;
		if (remove) {
			changed = true;
			// A merged column may share a row with a title kept in Google.
			// Preserve the independent local snapshot for those other columns.
			if (key !== "organizations" || local.includes("name") || prior.keptPastJob) continue;
			kept = { ...row };
			for (const column of local) kept[column] = "";
		}
		if (saved) {
			const erase = withheld || remove || scope.contains(saved);
			if (erase) changed = true;
			carried[mine.length] = erase ? kept : saved;
		}
		mine.push(kept);
		if (id) contactIds.push(id);
	}
	return { mine, contactIds, carried, paired, changed };
}

function redactGoogleRows(masterKey: Buffer, scope: Redaction, paired: Map<number, boolean>) {
	const { key, prior, source, hidden, returned, slot, single, primary } = scope;
	const salt = randomBytes(16).toString("base64url");
	const digest = agreementDigest(masterKey, salt, key);
	let changed = false;
	const google = prior.google.map((row, i) => {
		const managed = returned.has(i) || paired.get(i);
		const columns = scope.columns(row, i === slot);
		if (managed && source) columns.push(...source.columns(key, row, prior));
		if (hidden[i]) {
			// A second contributor can own a different column. The first
			// marker already authenticates the complete original Google row.
			if (!columns.some((column) => column in row)) return row;
			changed = true;
			return Object.fromEntries(Object.entries(row).filter(([k]) => !columns.includes(k)));
		}
		if (
			!managed &&
			(!columns.length || (managed === false && !single && !primary && !scope.contains(row)))
		)
			return row;
		changed = true;
		hidden[i] = {
			salt,
			digest: digest(row),
			identity: digest(identityParts(key, row)),
			managed: single
				? i === 0 && (!!managed || !!prior.resend || (!prior.googleNoteWritten && !!scope.inWindow))
				: !!managed || (i === slot && !!prior.resend && !prior.keptPastJob),
		};
		if (
			(key === "names" ||
				(key === "organizations" && (!prior.roleId || !source?.owns(prior.roleId)))) &&
			columns.length
		)
			return Object.fromEntries(
				Object.entries(parts(key, row)).filter(([k]) => !columns.includes(k)),
			);
		return {};
	});
	return { google, changed };
}

function redactAgreement(
	masterKey: Buffer,
	key: Field,
	value: unknown,
	source: Source | undefined,
	filter = source?.copied?.filter,
) {
	if (key === "memberships" || !value) return value;
	const prior = readAgreement(key, value);
	if (!prior)
		return source
			? redactUnreadableAgreement(key, value, source)
			: filter?.contains(value, reviewKeys[key])
				? undefined
				: value;
	const scope = redactionScope(key, value, prior, source, filter);
	const { hidden, removals, withheld } = scope;
	const { mine, contactIds, carried, paired, changed } = keepLocalRows(scope);
	const remote = redactGoogleRows(masterKey, scope, paired);
	const resend =
		key === "biographies" && hidden[0]
			? undefined
			: prior.resend?.filter((row) =>
					key === "biographies"
						? !scope.contains(row) && !scope.splitNotes.has(row)
						: !scope.columns(row, true).length,
				);
	if (!changed && !remote.changed && resend?.length === prior.resend?.length) return value;
	return {
		...prior,
		mine,
		google: remote.google,
		resend,
		contactIds: prior.contactIds ? contactIds : undefined,
		roleId: prior.roleId && !source?.owns(prior.roleId) ? prior.roleId : undefined,
		summaryIds: mine.length ? prior.summaryIds : undefined,
		noteLength: mine.length ? prior.noteLength : undefined,
		googleNoteWritten: hidden[0] ? undefined : prior.googleNoteWritten,
		titleIds: prior.titleIds?.filter((id) => !source?.owns(id)),
		carried: Object.keys(carried).length ? carried : undefined,
		carriedWritten: withheld && !prior.keptPastJob ? undefined : prior.carriedWritten,
		redacted: hidden,
		removals: Object.keys(removals).length ? removals : undefined,
		returned: prior.returned?.filter((i) => !hidden[i]),
		...(prior.keptPastJob && !withheld && { carried: prior.carried }),
	};
}

// The agreement still describes the previous send while Google is writing.
// Old reservations have only field names. New ones also have dormant markers.
const mergedSend = z.object({
	written: z.string(),
	fields: z.array(z.enum(fieldNames)),
	language: z.enum(["en", "zh-TW"]),
});

export function pendingMergedSend(saved: Fields) {
	return saved.mergedSend ? mergedSend.safeParse(saved.mergedSend).data : undefined;
}

export function stageMergedSend(
	masterKey: Buffer,
	json: string,
	mapped: Mapped,
	fields: Field[],
	outgoing: Fields,
	sources: MergedSource[],
	region: CountryCode,
) {
	const saved = readBaseline(json);
	if (typeof saved.linkId !== "string") saved.linkId = newId();
	const written = mapped.origin("names")?.written ?? newId();
	saved.mergedSend = { written, language: mapped.language, fields };
	const contributions = sentContributions(mapped.detail(), sources, fields, outgoing, mapped);
	for (const [owner, { merge, values, phones, notes }] of contributions) {
		const index = erasureIndex(masterKey, saved.erased, undefined, undefined, {
			owner,
			merge,
			written,
		});
		for (const value of values) index.add(value, false, phones.has(value) ? region : undefined);
		for (const note of notes) {
			index.add(note, true);
			index.addNote(note, "");
		}
		saved.erased = index.saved;
	}
	return JSON.stringify(saved);
}

export function confirmedSend(json: string) {
	const saved = readBaseline(json);
	delete saved.mergedSend;
	return JSON.stringify(saved);
}

export function contributedLink(json: string, source: ProjectedValues, owner: string) {
	const saved = readBaseline(json);
	if (typeof saved.linkId !== "string") return;
	const writes = mergedWrites(saved).filter((w) => source.inWindow(w.last));
	// A keeper-only write in this window does not establish that the
	// transferred person's values were ever sent on this link.
	if (writes.length) return writes.some((w) => w.owner === owner) ? saved.linkId : undefined;
	const pending = pendingMergedSend(saved);
	if (pending && source.inWindow(pending.written)) return saved.linkId;
	for (const key of fieldNames) {
		const prior = readAgreement(key, saved[key]);
		if (!prior || !source.inWindow(prior.written) || key === "memberships") continue;
		if (
			prior.contactIds?.some(source.owns) ||
			source.matches(key, prior.mine, prior) ||
			source.copied.filter.contains(prior.google, reviewKeys[key])
		)
			return saved.linkId;
	}
	return undefined;
}

export function eraseBaseline(
	masterKey: Buffer,
	json: string,
	source: ProjectedValues,
	contributedId?: string,
	owners?: Set<string>,
) {
	const saved = readBaseline(json);
	const selected =
		owners &&
		selectWrites(
			masterKey,
			saved.erased,
			owners,
			source.copied.own,
			source.copied.keeperNotes,
			source.inWindow,
		);
	const filter = erasureIndex(masterKey, selected?.saved ?? saved.erased);
	const touched = !!contributedId && saved.linkId === contributedId && source.copied.hasContent;
	const pending = pendingMergedSend(saved);
	const sending = !!pending && source.inWindow(pending.written);
	if (sending) delete saved.mergedSend;
	let changed = sending || !!selected;
	// A pending write has no agreed rows yet. Another deletion can also
	// have hidden the same combined biography before this one.
	let protectedRows = !!selected || (touched && (!!saved.erased || sending));
	for (const key of fieldNames) {
		const before = saved[key];
		const prior = readAgreement(key, before);
		if (prior && !source.sinceMerge(prior.written)) continue;
		// A post-undo comparison can already have cleared the last copy.
		// An unreadable agreement alone cannot establish such a write.
		if (touched && prior && !source.inWindow(prior.written)) protectedRows = true;
		const clean = redactAgreement(masterKey, key, before, source);
		if (clean === before) continue;
		changed = true;
		saved[key] = clean;
		protectedRows ||= !!prior;
		// Hidden biographies may mix several people's prose. The transfer
		// itself supplies the phrases, never the entire Google replacement.
		if (selected || !prior || key === "memberships" || key === "biographies") continue;
		const visible = readAgreement(key, clean)?.google;
		for (const [i, row] of prior.google.entries()) {
			// A name may merely render a multiword nickname. Never promote
			// individual words from that rendering to independent markers.
			const columns = key === "names" ? source.columns(key, row, prior) : owned[key];
			for (const column of columns) {
				const text = row[column];
				if (
					typeof text !== "string" ||
					!text ||
					visible?.[i]?.[column] === text ||
					source.copied.own.has(text)
				)
					continue;
				if (column !== "type")
					filter.add(text, false, key === "phoneNumbers" ? source.copied.region : undefined);
			}
		}
	}
	if (!changed && !protectedRows) return json;
	// The undo may already have removed the merged biography from Google.
	if (!selected) source.copied.populate?.(filter);
	if (protectedRows) saved.erased = filter.saved;
	return JSON.stringify(saved);
}

// A write that outlived its lease cannot tell which rows came from a merge
// undone in the meantime. Keep only verifiable digests of every row it sent.
const everyRow: Source = {
	inWindow: () => true,
	owns: () => true,
	wholeEmployer: () => true,
	matches: () => true,
	overlapsNote: () => true,
	columns: (key) => (key === "memberships" ? [] : [...owned[key]]),
};
export function redactSent(masterKey: Buffer, key: Field, value: unknown) {
	return redactAgreement(masterKey, key, value, everyRow);
}

// W10.10 stored a single salt and a digest for every Google row.
const legacy = z.object({ salt: z.string(), redacted: z.array(marker.omit({ salt: true })) });
function hiddenRows(value: unknown): Record<string, Marker> {
	const old = legacy.safeParse(value).data;
	return old
		? Object.fromEntries(old.redacted.map((entry, i) => [i, { ...entry, salt: old.salt }]))
		: (markers.safeParse(asRecord(value)?.redacted).data ?? {});
}

// A write can echo a duplicate, or a merged biography Google moved out of
// the primary slot. Sending our answer does not authorize saving that text.
function sentRows(masterKey: Buffer, key: Field, value: unknown, rows: Rows, mine: Rows) {
	if (key === "memberships" || !asRecord(value)?.redacted) return rows;
	const hidden = Object.values(hiddenRows(value));
	return rows.filter(
		(row) =>
			mine.some((local) => same(key, local, row)) ||
			!hidden.some((entry) => {
				const digest = agreementDigest(masterKey, entry.salt, key);
				return (
					digest(row) === entry.digest ||
					("type" in row && digest(identityParts(key, row)) === entry.identity)
				);
			}),
	);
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

function exactMatches(
	masterKey: Buffer,
	key: Exclude<Field, "memberships">,
	entries: Record<string, Marker>,
	prior: Agreement,
	current: Rows,
) {
	const remaining = new Set(current);
	const single = key === "names" || key === "biographies";
	// Reserve exact occurrences before looking for a changed label.
	const matched = new Map<number, Fields>();
	for (const [i, row] of prior.google.entries()) {
		const entry = entries[i];
		const digest = entry && agreementDigest(masterKey, entry.salt, key);
		const found = [...remaining].find(
			(candidate) =>
				(!single || current[i] === candidate) &&
				(entry ? digest?.(candidate) === entry.digest : same(key, row, candidate)),
		);
		if (found) {
			remaining.delete(found);
			matched.set(i, found);
		}
	}
	return { remaining, matched };
}

function readMarkedAgreement(key: Field, value: unknown) {
	const raw = asRecord(value);
	if (key === "memberships" || (!raw?.redacted && !raw?.returned && !raw?.removals)) return;
	const entries = hiddenRows(value);
	const prior: Agreement | undefined =
		readAgreement(key, value) ??
		(Array.isArray(raw?.redacted)
			? { mine: [], google: Object.keys(entries).map(() => ({})), updateTime: null }
			: undefined);
	if (!prior) return;
	return { key, raw, entries, prior };
}

function matchAgreementRows(
	masterKey: Buffer,
	agreement: NonNullable<ReturnType<typeof readMarkedAgreement>>,
	current: Rows,
	rendered: ReturnType<typeof renderFields>,
	region: CountryCode,
	incoming: boolean,
) {
	const { key, raw, entries, prior } = agreement;
	const single = key === "names" || key === "biographies";
	const primary = key === "organizations" || key === "nicknames";
	// A kept primary with no pending write needs its marker on the next read.
	if (
		!incoming &&
		!prior.resend &&
		!prior.removals &&
		!prior.returned?.length &&
		!Object.values(entries).some((entry) => entry.managed) &&
		(!prior.keptPastJob || prior.mine.length) &&
		equal(prior.mine, rendered.fields[key])
	)
		return;
	if (!single && !primary) reclaimContacts(key, prior, rendered, region);
	const { matched, remaining } = exactMatches(masterKey, key, entries, prior, current);
	// Reserve one changed occurrence per unmatched visible row before
	// a hidden row can claim it by identity alone.
	if (incoming && !single && !primary && raw?.redacted && remaining.size) {
		const candidates = pool(key, [...remaining], region);
		for (const [i, row] of prior.google.entries()) {
			if (entries[i] || matched.has(i)) continue;
			const found = candidates.take(row);
			if (found) remaining.delete(found);
		}
	}
	const unmatched = prior.google.length - matched.size;
	// A changed value has no stable Google ID. Offer a removal only for
	// an unambiguous substitution, and only behind an explicit decision.
	const replacement =
		!incoming && !single && unmatched === 1 && remaining.size === 1 ? [...remaining][0] : undefined;
	return {
		masterKey,
		key,
		current,
		incoming,
		prior,
		single,
		primary,
		entries,
		matched,
		remaining,
		replacement,
	};
}
type AgreementMatches = NonNullable<ReturnType<typeof matchAgreementRows>>;

// The send compares from resend when present. Reconstruct managed
// removals there too, but never persist them as the keeper's rows.
function includeForRemoval({ key, primary, prior, single }: AgreementMatches, row: Fields) {
	const local = parts(key, row);
	if (!primary || !prior.mine.length) prior.mine.push(local);
	if (!single) prior.resend?.push(local);
	return local;
}

type RestoredRows = {
	google: Rows;
	returned: number[];
	removals: NonNullable<Agreement["removals"]>;
	missing: boolean;
	hiddenNote: Marker | undefined;
	concealed: Map<Fields, Marker>;
	relabelled: Set<Fields>;
};

function restoreVisibleRow(matches: AgreementMatches, rows: RestoredRows, row: Fields, i: number) {
	const { prior, incoming, matched, replacement } = matches;
	const { google, removals, returned } = rows;
	if (prior.returned?.includes(i)) returned.push(google.length);
	const removal = prior.removals?.[i];
	if (removal) {
		removals[google.length] = removal;
		if (!incoming) includeForRemoval(matches, row);
	}
	google.push(row);
	if (!incoming && (removal || prior.returned?.includes(i)) && !matched.has(i)) {
		rows.missing = true;
		if (replacement) {
			google.push(replacement);
			includeForRemoval(matches, replacement);
		}
	}
}

function restoreHiddenRow(
	matches: AgreementMatches,
	rows: RestoredRows,
	row: Fields,
	i: number,
	entry: Marker,
) {
	const { masterKey, key, prior, current, remaining, incoming, primary, single } = matches;
	const { google, concealed, relabelled } = rows;
	let found = matches.matched.get(i);
	if (!found && entry.managed) {
		rows.missing = true;
		// A Take can renew a deleted note's marker, but cannot safely
		// separate the edited paragraphs to save any of their text.
		if (incoming && key === "biographies" && i === 0 && current[0]) {
			const digest = agreementDigest(masterKey, entry.salt, key);
			rows.hiddenNote = { salt: entry.salt, managed: true, digest: digest(current[0]) };
		}
		if (!single && (!incoming || !primary) && entry.identity) {
			const digest = agreementDigest(masterKey, entry.salt, key);
			found = [...remaining].find(
				(candidate) => digest(identityParts(key, candidate)) === entry.identity,
			);
			if (incoming && found) {
				relabelled.add(found);
				// Take agrees to remove the new label on the next send.
				entry.digest = digest(found);
			}
			found ??= matches.replacement;
			if (found) remaining.delete(found);
		}
	}
	if (!found) {
		if (Object.keys(row).length) google.push(row);
		return;
	}
	google.push(found);
	if (
		primary &&
		!prior.keptPastJob &&
		(entry.managed || (prior.mine.length && prior.carried?.[0]?.name === found.name))
	) {
		const agreed = parts(key, found);
		prior.carried = { 0: z.record(z.string(), z.string()).parse(agreed) };
		if (entry.managed && !prior.resend && prior.mine[0]) {
			for (const column of owned[key]) if (!(column in row)) prior.mine[0][column] = agreed[column];
		}
	}
	if (entry.managed) {
		if (!single && !primary) concealed.set(found, entry);
		includeForRemoval(matches, found);
	}
}

function agreedRows(
	masterKey: Buffer,
	key: Field,
	value: unknown,
	current: Rows,
	rendered: ReturnType<typeof renderFields>,
	region: CountryCode,
	incoming = false,
) {
	const marked = readMarkedAgreement(key, value);
	if (!marked) return;
	const matches = matchAgreementRows(masterKey, marked, current, rendered, region, incoming);
	if (!matches) return;
	const { prior, entries } = matches;
	const rows: RestoredRows = {
		google: [],
		returned: [],
		removals: {},
		missing: false,
		hiddenNote: undefined,
		concealed: new Map(),
		relabelled: new Set(),
	};
	for (const [i, row] of prior.google.entries()) {
		const entry = entries[i];
		if (entry) restoreHiddenRow(matches, rows, row, i, entry);
		else restoreVisibleRow(matches, rows, row, i);
	}
	const { google, returned, removals, missing, concealed, relabelled, hiddenNote } = rows;
	return {
		prior: { ...prior, google, returned, removals },
		missing,
		concealed,
		relabelled,
		hiddenNote,
	};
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
	resend?: Rows;
	removals?: NonNullable<Agreement["removals"]>;
	redacted?: Record<string, Marker>;
	key: Field;
	pending?: Pick<Agreement, "google" | "updateTime">;
	acceptGoogle?: boolean;
	carried?: Carried;
	kept?: Kept;
	keptPastJob?: true;
};
export type Attempt = { fields: Fields; changed: BaselineChange[] };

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
	const filter = mapped.erasure(saved);
	// A rename keeps this local identity. A recreated contact starts a new baseline.
	if (previous === undefined) saved.linkId = newId();
	const mine = projection(mapped, groups);
	for (const {
		key,
		pending,
		carried,
		keptPastJob,
		resend,
		acceptGoogle,
		removals,
		redacted,
	} of changes) {
		const google = pending?.google ?? snapshot(remote, key, groups);
		const previousPrimary =
			(key === "organizations" || key === "nicknames") &&
			(keptPastJob || resend || acceptGoogle) &&
			carried?.[0] &&
			!equal(carried[0], mine[key][0])
				? readAgreement(key, saved[key])
				: undefined;
		saved[key] = {
			carriedWritten: previousPrimary?.carriedWritten ?? previousPrimary?.written,
			resend,
			removals,
			redacted,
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
			google: redacted
				? google.map((row, i) => (redacted[i] ? {} : row))
				: acceptGoogle || filter
					? google
					: mapped.sentRows(key, saved[key], google, mine[key]),
			updateTime: pending ? pending.updateTime : remote.updateTime,
			...(key === "memberships" ? { tagIds: mapped.tagIds } : {}),
		};
		if (filter) saved[key] = mapped.protect(key, saved[key], filter);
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
function resendCarried(key: Field, stored: Agreement, resend: Rows) {
	if (key === "organizations" || key === "nicknames")
		return resend[0] ? { 0: resend[0] } : undefined;
	if (!stored.carried) return;
	const carried: Carried = {};
	const remaining = new Set(stored.mine.keys());
	for (const [i, row] of resend.entries()) {
		const index = [...remaining].find((j) => equal(stored.mine[j], row));
		if (index === undefined) continue;
		remaining.delete(index);
		const source = stored.carried[index];
		if (source) carried[i] = source;
	}
	return carried;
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

export function compare(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous: string,
	region: CountryCode,
	attempted?: Attempt,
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
		const stored =
			verified?.missing && (key === "names" || key === "biographies")
				? undefined
				: (verified?.prior ?? readAgreement(key, saved[key]));
		const before = stored?.resend
			? {
					...stored,
					mine: stored.resend,
					contactIds: undefined,
					carried: resendCarried(key, stored, stored.resend),
				}
			: stored;
		if (
			before &&
			(!verified || (before.keptPastJob && !verified.missing)) &&
			equal(before.mine, mine[key]) &&
			(key !== "memberships" || equal(before.tagIds, mapped.tagIds))
		)
			continue;
		// Once the exact write is confirmed, its agreement is authoritative.
		// The new rendering may no longer match the old Google identity.
		const sent = attempted?.changed.find((change) => change.key === key);
		if (sent && equal(current, attempted?.fields[key])) {
			changed.push(sent);
			continue;
		}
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
		if (carried && Object.keys(carried).length) advance.carried = carried;
		const conflict =
			change?.conflict ||
			verified?.missing ||
			(verified && before?.keptPastJob && !before.mine.length && mine[key].length);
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
	filter?: Erasure,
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
	if (filter) maskValues(filter, google);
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
