import { createHash, createHmac, randomBytes } from "node:crypto";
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
import {
	type Carried,
	entryChanges,
	type Kept,
	matchesProjection,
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
export function googlePerson(person: PersonDetail, language: ExportLanguage, masterKey?: Buffer) {
	const tagIds = person.tags.map((tag) => tag.id).sort();
	return {
		id: person.id,
		updatedAt: person.updatedAt,
		...renderFields(person, language),
		tagIds,
		language,
		edit: () => editFromDetail(person),
		// Like render and edit, this stays out of serialized projections and review hashes.
		agreedRows: (key: Field, value: unknown, current: Rows) =>
			masterKey && agreedRows(masterKey, key, value, current),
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

const redactedAgreement = z.object({
	salt: z.string(),
	redacted: z.array(z.object({ digest: z.string(), managed: z.boolean() })),
});

export function redactAgreement(masterKey: Buffer, key: Field, value: unknown) {
	const prior = readAgreement(key, value);
	if (!prior || key === "memberships") return redactedAgreement.safeParse(value).data;
	const salt = randomBytes(16).toString("base64url");
	const digest = agreementDigest(masterKey, salt, key);
	const pending = new Set(prior.mine.map((row, i) => prior.carried?.[i] ?? row));
	const redacted = prior.google.map((row, i) => {
		const match = [...pending].find((old) => same(key, old, row));
		if (match) pending.delete(match);
		const managed =
			key === "names" || key === "biographies" ? i === 0 : !!match && !prior.keptPastJob;
		return { digest: digest(row), managed };
	});
	return { salt, redacted };
}

// Only use values we can verify against the live copy. In particular an
// unrelated Google-only row must never become a local deletion on undo.
function agreedRows(masterKey: Buffer, key: Field, value: unknown, current: Rows) {
	if (key === "memberships" || !asRecord(value)?.redacted) return;
	const parsed = redactedAgreement.safeParse(value);
	if (!parsed.success) return;
	const { salt, redacted } = parsed.data;
	const digest = agreementDigest(masterKey, salt, key);
	const remaining = current.map(digest);
	const mine: Rows = [],
		google: Rows = [];
	for (const [i, entry] of redacted.entries()) {
		const index = remaining.indexOf(entry.digest);
		const row = current[index];
		if (!row || ((key === "names" || key === "biographies") && i !== index)) continue;
		remaining[index] = "";
		google.push(row);
		if (entry.managed) mine.push(parts(key, row));
	}
	const carried =
		(key === "organizations" || key === "nicknames") && mine[0] ? { 0: mine[0] } : undefined;
	const prior = readAgreement(key, { mine, google, updateTime: null, carried });
	return prior && { prior, missing: google.length !== redacted.length };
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
	key: Field;
	localOnly?: boolean;
	carried?: Carried;
	kept?: Kept;
	keptPastJob?: true;
};
export type Attempt = { fields: Fields; changed: BaselineChange[] };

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
	for (const { key, localOnly, carried, keptPastJob, resend } of changes) {
		const prior = localOnly ? readAgreement(key, saved[key]) : undefined;
		saved[key] = {
			resend,
			mine: mine[key],
			language: mapped.language,
			contactIds: mapped.contactIds[key],
			keptPastJob: keptPastJob ?? prior?.keptPastJob,
			carried:
				carried ??
				((key === "organizations" || key === "nicknames") && mine[key][0]
					? { 0: mine[key][0] }
					: undefined),
			google: prior ? prior.google : snapshot(remote, key, groups),
			updateTime: prior ? prior.updateTime : remote.updateTime,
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
		const verified = mapped.agreedRows(key, saved[key], current);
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
			!verified &&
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
		if (!change) {
			// A language switch cannot accept an unreviewed Google edit. Remember
			// the new rendering while keeping the previous Google copy for later.
			if (
				key !== "memberships" &&
				switched &&
				equal(original?.[key], before?.mine) &&
				!matchesProjection(key, mine[key], current)
			)
				advance.localOnly = true;
			continue;
		}
		writes.set(key, change.outgoing);
		if (change.conflict) conflicts.push(key);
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

function full(row: Fields): ReviewRow {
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
		if (
			key === "biographies" &&
			[...outgoing, ...current].every((row) => !row.contentType || row.contentType === "TEXT_PLAIN")
		) {
			mine.notes = String(outgoing[0]?.value ?? "");
			google.notes = String(current[0]?.value ?? "");
			continue;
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
