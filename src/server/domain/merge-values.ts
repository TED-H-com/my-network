import { randomBytes } from "node:crypto";
import type { CountryCode } from "libphonenumber-js/max";
import { type Bilingual, hasNonLatinScript, joinBilingual } from "../../shared/bilingual.ts";
import type { GoogleOrigin, GoogleValues } from "../../shared/google.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import { asArray, asRecord } from "../ai/shape.ts";
import type { ReviewItemTable } from "../db/schema.ts";
import { dialString } from "../export/content-line.ts";
import { googleAccountPrefix, googleFields } from "../export/csv.ts";
import { EXPORT_LABELS } from "../export/labels.ts";
import { needsRolesSummary } from "../export/vcard-writer.ts";
import { type Erasure, erasureIndex } from "../google/erasure.ts";
import { type Field, type Fields, fieldNames, reviewKeys } from "../google/fields.ts";
import type { Mapped } from "../google/mapping.ts";
import type { PersonMergeRecord } from "./merge-record.ts";

export function transferredRows(
	record: Pick<PersonMergeRecord, "identities" | "titles" | "contacts">,
) {
	const titleIds = new Set(record.titles.map((row) => row.id));
	const contactIds = new Set(record.contacts.map((row) => row.id));
	for (const role of record.identities) {
		for (const id of role.children?.titleIds ?? []) titleIds.add(id);
		for (const id of role.children?.contactIds ?? []) contactIds.add(id);
	}
	return { titleIds, contactIds };
}

export function contributedNote(record: PersonMergeRecord) {
	if (record.noteContribution !== undefined) return record.noteContribution;
	const { before, after } = record.fields;
	if (!after.note) return undefined;
	return before.note?.trim() ? after.note.slice(before.note.length + 2) : after.note;
}

export function transferred(record: PersonMergeRecord) {
	const { titleIds, contactIds } = transferredRows(record);
	const fields = { ...record.fields.after };
	delete fields.note;
	const roleFields = new Map(
		record.identityFields.map((change) => [change.id, { ...change.after }]),
	);
	// Undo leaves later answers on the keeper. Remember the version that
	// actually crossed over so a refreshed question can keep the same ID.
	const copiedQuestions = new Map<string, string>();
	for (const { before, after } of record.reviewChanges ?? [])
		if (after && before.person_id === record.mergedId)
			copiedQuestions.set(before.id, after.payload_json);
	const detailIds = [...titleIds, ...contactIds, ...record.identities.map((role) => role.id)];
	const ids = new Set([
		...detailIds,
		...record.cardIds,
		...record.photoIds,
		...record.faceIds,
		...record.reviewItemIds,
	]);
	return {
		roles: record.identities,
		cardIds: record.cardIds,
		titles: record.titles,
		contactIds,
		detailIds,
		copiedQuestions,
		ids,
		fields,
		roleFields,
		note: contributedNote(record),
		sequence: record.noteSequence?.groupId,
	};
}
export type Transfer = ReturnType<typeof transferred>;

// Reconstruct the two export orders of a bilingual value. The separator in
// the roles summary is different from the one in Google's organization row.
function renderings(local = "", latin = "") {
	return [joinBilingual({ local, latin }), joinBilingual({ local: latin, latin: local })].filter(
		Boolean,
	);
}

// A bilingual Google column contains one whole script on each side of a
// single space. The separator's position is recorded for new projections.
// With no marker, only consider complete script boundaries in this column.
function copiedScript(value: string, local?: string, latin?: string, split?: number) {
	if (!value || (!local && !latin)) return false;
	if (value === local || value === latin) return true;
	if (split !== undefined) {
		if (split <= 0 || value[split] !== " ") return false;
		const first = value.slice(0, split),
			second = value.slice(split + 1);
		return first === local || second === local || first === latin || second === latin;
	}
	return [local, latin].some(
		(part) => part && (value.startsWith(`${part} `) || value.endsWith(` ${part}`)),
	);
}

// Match complete paragraphs, including a contribution spanning several of
// them. A phrase inside an owner-written sentence is not a contribution.
export function contributionIndex(note: string, part: string) {
	const paragraphs = note.split("\n\n");
	const parts = part.split("\n\n");
	return paragraphs.findIndex(
		(text, i) => text === parts[0] && parts.every((p, j) => p === paragraphs[i + j]),
	);
}

function projectedRoles(originals: PersonMergeRecord["originals"], data: Transfer) {
	const whole = data.roles.filter((role) => data.ids.has(role.id));
	const titleRoles = new Map(
		data.titles
			.filter((title) => data.ids.has(title.id))
			.map((title) => [title.id, title.fromIdentityId]),
	);
	for (const role of whole)
		for (const id of role.children?.titleIds ?? []) titleRoles.set(id, role.id);
	const ids = new Set([
		...whole.map((role) => role.id),
		...data.roleFields.keys(),
		...titleRoles.values(),
	]);
	const unknownTitle = !originals && titleRoles.size > 0;
	const organizations = new Set<string>();
	const roles = [...ids].map((id) => {
		const role = originals?.roles?.find((r) => r.id === id);
		const moved = data.ids.has(id);
		const fill = data.roleFields.get(id);
		const org = { local: role?.name_local ?? "", latin: role?.name_latin ?? "" };
		const names = renderings(org.local, org.latin);
		if (moved) for (const name of names) organizations.add(name);
		const department = {
			local: fill?.department_local ?? role?.department_local ?? "",
			latin: fill?.department_latin ?? role?.department_latin ?? "",
		};
		const departments = renderings(department.local, department.latin);
		const titles = new Set<string>();
		const summary = new Set<string>();
		if (departments.length) summary.add(joinBilingual(department, " / "));
		if (fill?.note) summary.add(fill.note.replace(/\r\n?|\n/g, "\n    "));
		for (const title of originals?.titles ?? []) {
			if (titleRoles.get(title.id) !== id) continue;
			const { title_local: local, title_latin: latin } = title.fields;
			for (const text of renderings(local, latin)) titles.add(text);
			summary.add(joinBilingual({ local, latin }, " / "));
		}
		return {
			id,
			moved,
			names,
			departments,
			titles,
			summary,
			fill,
			organization: role && joinBilingual(org, " / "),
		};
	});
	function columns(row: Fields, roleId?: string, titleIds?: string[], split?: number) {
		const name = String(row.name ?? "");
		const parts = String(row.title ?? "").split(" / ");
		const department = String(row.department ?? "");
		// Old records without an employer snapshot cannot rule out any employer.
		const candidates = roles.filter(
			(role) => !name || role.organization === undefined || role.names.includes(name),
		);
		const moved = roleId
			? data.ids.has(roleId)
			: candidates.some(
					(role) =>
						role.moved &&
						(role.organization === undefined ||
							(name &&
								(!department || role.departments.includes(department)) &&
								(!row.title || parts.every((title) => role.titles.has(title))))),
				);
		if (moved || (!titleIds && unknownTitle && row.title)) return ["name", "title", "department"];
		const result = [];
		if (
			(roleId ? roles.filter((role) => role.id === roleId) : candidates).some(
				(role) =>
					role.departments.includes(department) ||
					copiedScript(department, role.fill?.department_local, role.fill?.department_latin, split),
			)
		)
			result.push("department");
		if (
			titleIds
				? titleIds.some((id) => data.ids.has(id))
				: candidates.some((role) => parts.some((title) => role.titles.has(title)))
		)
			result.push("title");
		return result;
	}
	function inSummary(lines: string[], summaryIds?: string[][]) {
		let index = 0;
		let current: typeof roles = [];
		for (const line of lines) {
			const start = line.indexOf(": ");
			if (start < 0) continue;
			const text = line.slice(start + 2);
			if (line.startsWith("  ")) {
				if (unknownTitle || current.some((role) => role.summary.has(text))) return true;
			} else if (roleLabels.has(line.slice(0, start))) {
				const [organization, department] = text.split(" — ");
				const id = summaryIds?.[index++]?.[0];
				current = roles.filter((role) =>
					id
						? role.id === id
						: role.organization === undefined || role.organization === organization,
				);
				if (current.some((role) => role.moved || (department && role.summary.has(department))))
					return true;
			}
		}
		return false;
	}
	const summaryParts = roles.flatMap(({ summary, fill }) => [
		...summary,
		fill?.start_date,
		fill?.end_date,
	]);
	const jobParts = roles.flatMap(({ titles, departments }) => [...titles, ...departments]);
	return { organizations, columns, inSummary, summaryParts, unknownTitle, jobParts };
}

const roleLabels = new Set(
	Object.values(EXPORT_LABELS).flatMap((l) => [l.primaryRole, l.otherRole, l.pastRole]),
);

function projectedContacts(originals: PersonMergeRecord["originals"], data: Transfer) {
	// The earliest merge records identified individual moves only by ID
	// and omitted the children of whole roles. Without a row ID or an
	// original, no rendered contact value can be safely ruled out.
	const unknownContacts =
		(!originals && [...data.contactIds].some((id) => data.ids.has(id))) ||
		data.roles.some((role) => data.ids.has(role.id) && !role.children);
	const contacts = new Map<Field, Set<string>>();
	const noteParts = new Set<string>();
	const handles = new Set<string>();
	const accountPrefixes = new Set<string>();
	const fields = data.fields;
	for (const part of [
		fields.next_followup_note,
		fields.next_followup_date,
		fields.last_contacted_date,
	])
		if (part) noteParts.add(part);
	for (const { id, fields, normalized } of originals?.contacts ?? []) {
		if (!data.ids.has(id)) continue;
		const { kind, value, value_latin, extension } = fields;
		const add = (key: Field, ...parts: string[]) => {
			const items = contacts.get(key) ?? new Set<string>();
			for (const part of parts) if (part) items.add(part);
			contacts.set(key, items);
		};
		if (kind === "mobile" || kind === "phone" || kind === "fax")
			add(
				"phoneNumbers",
				dialString(value || normalized, extension),
				dialString(normalized || value, extension),
			);
		else if (kind === "email") add("emailAddresses", value || normalized);
		else if (kind === "website") add("urls", value || normalized);
		else if (kind === "address") add("addresses", value, value_latin);
		else {
			noteParts.add(value || normalized);
			handles.add(value || normalized);
			accountPrefixes.add(googleAccountPrefix(fields));
		}
	}
	return { fields, unknownContacts, contacts, handles, noteParts, accountPrefixes };
}

const CJK_TWO_TOKEN_NAME =
	/^([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)[ 　]+([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)$/u;

// Older Google sends split some names at spaces. Recognize those historical
// columns for erasure only, even when no explicit parts were stored.
function legacyGoogleParts(name: string): [string, string][] {
	if (/[\r\n]/.test(name)) return [];
	const text = name.trim();
	if (hasNonLatinScript(text)) {
		const match = CJK_TWO_TOKEN_NAME.exec(text);
		return match?.[1] && match[2] ? [[match[1], match[2]]] : [];
	}
	const space = text.lastIndexOf(" ");
	return space > 0 ? [[text.slice(space + 1), text.slice(0, space).trim()]] : [];
}

function googleMatchers(
	originals: PersonMergeRecord["originals"],
	data: Transfer,
	keeper?: PersonDetail,
) {
	const { fields, unknownContacts, contacts, handles, noteParts, accountPrefixes } =
		projectedContacts(originals, data);
	const roles = projectedRoles(originals, data);
	const names = [fields.name_local, fields.name_latin].flatMap((name) =>
		name ? legacyGoogleParts(name) : [],
	);
	for (const script of ["local", "latin"] as const) {
		const family = fields[`family_${script}`];
		const given = fields[`given_${script}`];
		if (family && given) names.push([family, given]);
	}
	function biography(value: string, noteLength?: number, summaryIds?: string[][]) {
		if (summaryIds?.some((ids) => ids.some((id) => data.ids.has(id)))) return true;
		const note = value.slice(0, noteLength);
		if (data.note && contributionIndex(note, data.note) >= 0) return true;
		const summary = value.slice(noteLength ?? 0);
		return (
			// rolesSummary indents continuation lines of a role note by four spaces.
			roles.inSummary(summary.split(/\n(?! {4})/), summaryIds) ||
			summary.split("\n").some((line) => {
				const start = line.indexOf(": ");
				return start >= 0 && (unknownContacts || noteParts.has(line.slice(start + 2)));
			})
		);
	}
	// Return the actual columns to erase. In particular, filling a department
	// does not erase the old job name or the keeper's title.
	function columns(
		key: Field,
		row: Fields,
		{ roleId, titleIds, split, noteLength, summaryIds }: GoogleOrigin = {},
	): string[] {
		switch (key) {
			case "names":
				return Object.keys(row).filter((k) => {
					if (k === "phoneticFamilyName")
						return !!fields.name_reading && row[k] === fields.name_reading;
					if (k !== "familyName" && k !== "givenName") return false;
					// The whole name moved from familyName to givenName. Both occur in saved rows.
					return (
						copiedScript(String(row[k]), fields.name_local, fields.name_latin, split) ||
						names.some((parts) => parts[k === "familyName" ? 0 : 1] === row[k])
					);
				});
			case "nicknames":
				return fields.nickname && fields.nickname === row.value ? ["value"] : [];
			case "biographies":
				return biography(String(row.value ?? ""), noteLength, summaryIds) ? ["value"] : [];
			case "organizations":
				return roles.columns(row, roleId, titleIds, split);
			default:
				return ["value", "formattedValue", "streetAddress"].filter(
					(k) => (unknownContacts && !!row[k]) || contacts.get(key)?.has(String(row[k])),
				);
		}
	}
	function matches(field: Field, value: unknown, origin?: GoogleOrigin): boolean {
		if (typeof value === "string")
			return field === "biographies" && !!columns(field, { value }, origin).length;
		if (!value || typeof value !== "object") return false;
		if (Array.isArray(value)) return value.some((item) => matches(field, item, origin));
		const row = value as Fields;
		// Review can show several jobs under one primary role ID. That ID
		// cannot establish ownership of a different, transferred employer.
		if (field === "organizations" && origin?.roleId && roles.organizations.has(String(row.name))) {
			const name = keeper?.identities.find((r) => r.id === origin.roleId)?.organization?.name;
			if (!renderings(name?.local, name?.latin).includes(String(row.name))) return true;
		}
		return (
			!!columns(field, row, origin).length ||
			[row.entries, row.added, row.removed].some(
				(list) => Array.isArray(list) && matches(field, list, origin),
			)
		);
	}
	return {
		roles,
		matches,
		columns,
		contacts,
		handles,
		noteParts,
		accountPrefixes,
		unknownContacts,
	};
}

// Older merged summaries can identify a rewritten account, follow-up or role
// by its heading or surviving details. Personal prose uses the phrase index.
const words = new Intl.Segmenter("zh-TW", { granularity: "word" });
function foldNote(note: string) {
	return note.normalize("NFKC").toLowerCase();
}
function noteWords(folded: string) {
	return Array.from(words.segment(folded))
		.filter((part) => part.isWordLike)
		.map((part) => part.segment);
}

function noteMatcher(
	data: Transfer,
	{
		roles,
		handles,
		noteParts,
		accountPrefixes,
		unknownContacts,
	}: ReturnType<typeof googleMatchers>,
	keeper?: PersonDetail,
) {
	// Whole roles and cards moved by ID. Their remarks and dates aren't
	// snapshotted, so even a fragment without its heading may be theirs.
	if (
		unknownContacts ||
		roles.unknownTitle ||
		data.roles.some(({ id }) => data.ids.has(id)) ||
		data.cardIds.some((id) => data.ids.has(id))
	)
		return () => true;

	if (data.note && !noteWords(foldNote(data.note)).length) return () => true;
	const parts = [...noteParts, ...accountPrefixes, ...roles.summaryParts];
	const prefixes = [...accountPrefixes];
	for (const labels of Object.values(EXPORT_LABELS)) {
		if (data.fields.next_followup_note) prefixes.push(`${labels.followupNote}:`);
		if (data.fields.next_followup_date) prefixes.push(`${labels.nextFollowup}:`);
		if (data.fields.last_contacted_date) prefixes.push(`${labels.lastContacted}:`);
		if (roles.summaryParts.length)
			for (const label of [
				labels.primaryRole,
				labels.otherRole,
				labels.pastRole,
				labels.department,
				labels.title,
				labels.pastTitle,
				labels.note,
				labels.period,
			])
				prefixes.push(`${label}:`);
	}
	const headings = prefixes.map(foldNote);
	const identifiers = [...handles].filter(Boolean).map(foldNote);
	const original = new Set<string>();
	for (const part of parts) {
		if (!part) continue;
		const tokens = noteWords(foldNote(part));
		if (!tokens.length) return () => true;
		for (const word of tokens) original.add(word);
	}
	if (!original.size && !prefixes.length) return () => false;

	// Only an exact line still exported by the keeper establishes ownership.
	// A new handle under a shared prefix could belong to either person.
	const own = new Set(
		keeper && accountPrefixes.size
			? googleFields(keeper, "local", EXPORT_LABELS["zh-TW"]).accounts
			: [],
	);
	return (value: string) =>
		value.split(/\r\n?|\n/).some((line) => {
			if (own.has(line)) return false;
			const text = foldNote(line.trimStart());
			return (
				identifiers.some((handle) => text.includes(handle)) ||
				headings.some((prefix) => text.startsWith(prefix)) ||
				noteWords(text).some((word) => original.has(word))
			);
		});
}

export interface MergedSource {
	start: string;
	record: PersonMergeRecord;
	data: Transfer;
}

// Follow a value through the active transfers, oldest first. A later
// transfer of the same row must not take credit for an earlier one.
// Compare edited children against the snapshot, before undo splits IDs.
export function sentContributions(
	person: PersonDetail,
	sources: MergedSource[],
	fields: Field[],
	outgoing: Fields,
	mapped: Mapped,
) {
	const groups = new Map<
		string,
		{ merge: string; values: Set<string>; phones: Set<string>; notes: Set<string> }
	>();
	const inherited = sources.find(
		(s) => s.record.keptId === person.id && s.record.inheritedGoogleLink,
	);
	const initial = inherited ?? sources[0];
	if (!initial) return groups;
	const start = initial.start;
	function group(source?: MergedSource) {
		const owner = source?.record.mergedId ?? person.id;
		let bucket = groups.get(owner);
		if (!bucket) {
			bucket = {
				merge: source?.start ?? start,
				values: new Set(),
				phones: new Set(),
				notes: new Set(),
			};
			groups.set(owner, bucket);
		}
		return bucket;
	}
	group();

	function add(source: MergedSource | undefined, ...values: (string | null | undefined)[]) {
		for (const value of values) if (value) group(source).values.add(value);
	}
	const sent = (field: Field, key: string, value: unknown) =>
		fields.includes(field) &&
		!!value &&
		asArray(outgoing[field]).some((row) => asRecord(row)?.[key] === value);
	function scalar(key: keyof Transfer["fields"], value: string | null) {
		return sources.find((s) => s.data.fields[key] === value);
	}
	const name = mapped.fields.names[0];
	if (name && fields.includes("names")) {
		for (const [key, value] of Object.entries(name)) {
			if (!sent("names", key, value)) continue;
			if (key === "phoneticFamilyName") add(scalar("name_reading", value), value);
			else if (person.name.local && person.name.latin) {
				const local = scalar("name_local", person.name.local);
				const latin = scalar("name_latin", person.name.latin);
				add(local, person.name.local);
				add(latin, person.name.latin);
				if (local === latin) add(local, value);
			} else {
				const script = person.name.local ? "local" : "latin";
				const part = key === "familyName" ? "family" : "given";
				const source =
					scalar(`${part}_${script}`, value) ?? scalar(`name_${script}`, person.name[script]);
				add(source, value);
			}
		}
	}
	if (sent("nicknames", "value", person.nickname))
		add(scalar("nickname", person.nickname), person.nickname);
	const bio = sent("biographies", "value", mapped.fields.biographies[0]?.value);
	if (bio) {
		for (const part of person.note.split("\n\n")) {
			if (!part) continue;
			const source = sources.find((s) => s.data.note && contributionIndex(s.data.note, part) >= 0);
			group(source).notes.add(part);
		}
		for (const [key, value] of [
			["last_contacted_date", person.lastContactedDate],
			["next_followup_date", person.nextFollowupDate],
			["next_followup_note", person.nextFollowupNote],
		] as const)
			add(scalar(key, value), value);
		for (const card of person.cards)
			add(
				sources.find((s) => s.data.cardIds.includes(card.id)),
				card.receivedDate,
				card.occasion,
				card.introducerText,
				card.note,
			);
	}
	const contacts = [
		...person.contacts,
		...person.identities.filter((r) => r.isCurrent).flatMap((r) => r.contacts),
	];
	for (const c of contacts) {
		if (c.status !== "active") continue;
		const source = sources.find((s) => {
			if (!s.data.contactIds.has(c.id)) return false;
			const original = s.record.originals?.contacts.find((row) => row.id === c.id)?.fields;
			return (
				!original ||
				(original.kind === c.kind &&
					original.value === c.value &&
					original.value_latin === c.valueLatin &&
					original.extension === c.extension)
			);
		});
		const labelOwner = sources.find((s) =>
			s.record.originals?.contacts.some((row) => row.id === c.id && row.fields.label === c.label),
		);
		const field = fieldNames.find((key) => mapped.contactIds[key]?.includes(c.id));
		if (!field || field === "memberships") {
			if (bio) {
				add(source, c.value || c.normalized);
				add(labelOwner, c.label);
			}
			continue;
		}
		const key = field === "addresses" ? "formattedValue" : "value";
		for (const [i, id] of (mapped.contactIds[field] ?? []).entries()) {
			if (id !== c.id) continue;
			const value = asRecord(mapped.fields[field][i])?.[key];
			if (typeof value !== "string" || !sent(field, key, value)) continue;
			add(source, value);
			if (field === "phoneNumbers") group(source).phones.add(value);
			if (sent(field, "type", c.label)) add(labelOwner, c.label);
		}
	}
	const summary = bio && needsRolesSummary(person.identities);
	const job = mapped.fields.organizations[0];
	function bilingual(
		part: Bilingual,
		owner: (side: "local" | "latin") => MergedSource | undefined,
	) {
		const local = owner("local"),
			latin = owner("latin");
		add(local, part.local);
		add(latin, part.latin);
		if (local === latin && part.local && part.latin)
			add(
				local,
				...renderings(part.local, part.latin),
				joinBilingual(part, " / "),
				joinBilingual({ local: part.latin, latin: part.local }, " / "),
			);
	}
	for (const role of person.identities) {
		const primary = role.id === mapped.role().roleId;
		const column = (key: keyof NonNullable<typeof job>) =>
			primary && sent("organizations", key, job?.[key]);
		const moved = (s: MergedSource) => s.data.roles.some((r) => r.id === role.id);
		if (role.organization && (summary || column("name"))) {
			const name = role.organization.name;
			bilingual(name, (side) =>
				sources.find((s) => {
					const old = s.record.originals?.roles?.find((r) => r.id === role.id);
					return moved(s) && (!old || old[`name_${side}`] === name[side]);
				}),
			);
		}
		if (summary || column("department"))
			bilingual(role.department, (side) =>
				sources.find((s) => {
					const key = `department_${side}` as const;
					const old = s.record.originals?.roles?.find((r) => r.id === role.id);
					return (
						s.data.roleFields.get(role.id)?.[key] === role.department[side] ||
						(moved(s) && (!old || old[key] === role.department[side]))
					);
				}),
			);
		for (const title of role.titles)
			if (summary || (title.isCurrent && column("title")))
				bilingual(title.title, (side) =>
					sources.find((s) => {
						const old = s.record.originals?.titles.find((t) => t.id === title.id);
						return (
							s.data.ids.has(title.id) &&
							(!old || old.fields[`title_${side}`] === title.title[side])
						);
					}),
				);
		if (summary)
			for (const [key, value] of [
				["start_date", role.startDate],
				["end_date", role.endDate],
				["note", role.note],
			] as const)
				add(
					sources.find((s) => s.data.roleFields.get(role.id)?.[key] === value || moved(s)),
					value,
				);
	}
	return groups;
}

export function googleOwnership(keeper?: PersonDetail) {
	const own = new Set<string>();
	const keeperNotes = new Set<string>();
	// Some fields appear only in the rendered note. Use their actual
	// values for ownership, never a substring of the rendered text.
	if (keeper) {
		for (const contact of [
			...keeper.contacts,
			...keeper.identities.flatMap((role) => role.contacts),
		]) {
			if (contact.status === "active" && !contact.extension) own.add(contact.value);
		}
		for (const value of [
			keeper.name.local,
			keeper.name.latin,
			keeper.lastContactedDate,
			keeper.nextFollowupDate,
			keeper.nextFollowupNote,
			...keeper.identities.flatMap((role) => [role.startDate, role.endDate, role.note]),
			...keeper.cards.flatMap((card) => [
				card.receivedDate,
				card.occasion,
				card.introducerText,
				card.note,
			]),
		])
			if (value) own.add(value);
	}
	const ownNotes = keeper
		? Object.entries(EXPORT_LABELS)
				.map(([lang, labels]) => {
					const projected = googleFields(keeper, lang === "en" ? "latin" : "local", labels);
					keeperNotes.add(projected.notes);
					for (const [key, value] of Object.entries(projected))
						if (key !== "notes" && typeof value === "string") own.add(value);
					for (const list of Object.values(projected.groups))
						for (const row of list) {
							own.add(row.value);
							own.add(row.label);
						}
					return projected.notes;
				})
				.join("\n")
		: "";
	for (const role of keeper?.identities ?? []) {
		for (const part of [
			role.organization?.name,
			role.department,
			...role.titles.map((t) => t.title),
		])
			if (part)
				for (const name of [
					part.local,
					part.latin,
					...renderings(part.local, part.latin),
					joinBilingual(part, " / "),
				])
					own.add(name);
	}
	if (keeper?.note) keeperNotes.add(keeper.note);
	return { own, keeperNotes, ownNotes };
}

// Agreement revisions can advance without rewriting every Google column.
// Keep the transferred values themselves available until deletion commits.
// Whole roles and cards have IDs in the ledger but no snapshot of their dates
// or remarks, so read those from the source while it is still available.
function contributions(
	originals: PersonMergeRecord["originals"],
	data: Transfer,
	matchers: ReturnType<typeof googleMatchers>,
	keeper?: PersonDetail,
	source?: PersonDetail,
	region?: CountryCode,
) {
	const { roles, contacts, noteParts } = matchers;
	const { own, keeperNotes, ownNotes } = googleOwnership(keeper);
	const values = new Set<string>();
	function add(...parts: (string | null | undefined)[]) {
		for (const part of parts) if (part && !own.has(part)) values.add(part);
	}
	const fields = data.fields;
	add(
		fields.name_local,
		fields.name_latin,
		fields.name_reading,
		fields.family_local,
		fields.given_local,
		fields.family_latin,
		fields.given_latin,
		fields.nickname,
		...noteParts,
		...roles.summaryParts,
		...roles.jobParts,
	);
	for (const list of contacts.values()) add(...list);
	for (const role of data.roleFields.values())
		add(role.department_local, role.department_latin, role.note);
	for (const role of originals?.roles ?? []) {
		if (!data.ids.has(role.id)) continue;
		add(
			role.name_local,
			role.name_latin,
			...renderings(role.name_local, role.name_latin),
			joinBilingual({ local: role.name_local, latin: role.name_latin }, " / "),
			role.department_local,
			role.department_latin,
		);
	}
	for (const { id, fields } of originals?.titles ?? [])
		if (data.ids.has(id)) add(fields.title_local, fields.title_latin);
	for (const { id, fields } of originals?.contacts ?? []) if (data.ids.has(id)) add(fields.label);
	for (const role of source?.identities ?? [])
		if (data.ids.has(role.id)) add(role.startDate, role.endDate, role.note);
	for (const card of source?.cards ?? [])
		if (data.ids.has(card.id))
			add(card.receivedDate, card.occasion, card.introducerText, card.note);
	return indexedContribution({
		values,
		text: data.note,
		phones: contacts.get("phoneNumbers"),
		own,
		keeperNotes,
		ownNotes,
		region,
	});
}

// Both a transfer and a returned link supply the values that actually crossed
// over. Compare them now and populate the link's saved index from the same set.
interface Contribution {
	hasContent: boolean;
	populate?: (filter: Erasure) => void;
	filter: Erasure;
	keeperNotes: Set<string>;
	own: Set<string>;
	region: CountryCode | undefined;
}

export function indexedContribution(input: {
	values: Set<string>;
	text: string | undefined;
	phones: Set<string> | undefined;
	own: Set<string>;
	keeperNotes: Set<string>;
	ownNotes: string;
	region: CountryCode | undefined;
}): Contribution {
	const { values, text, phones, own, keeperNotes, ownNotes, region } = input;
	// An independent value (e.g. an account handle) still needs substring
	// matching even if the entire personal note happens to be identical.
	const note = text && !values.has(text) ? text : undefined;
	// An owner-written note may repeat the entire contribution after
	// undo. Keep that exemption local to prose, never independent fields.
	if (note && !ownNotes.includes(note) && !own.has(note)) values.add(note);
	function populate(filter: Erasure) {
		if (note) filter.addNote(note, ownNotes);
		for (const value of values)
			filter.add(value, value === note, phones?.has(value) ? region : undefined);
	}
	// Use the same bounded matcher for existing copies and future writes.
	// This temporary index belongs only to this transfer, never to another
	// contributor whose markers may already be on the link.
	const filter = erasureIndex(randomBytes(32), undefined, own, keeperNotes);
	populate(filter);
	const hasContent = values.size > 0 || filter.saved.notes?.length !== 0;
	return { hasContent, populate, filter, keeperNotes, own, region };
}

// Only compare the displayed sides and answer. IDs, hashes and revision
// metadata are not evidence that a question contains an erased value.
export function copiedInReview(
	copied: ReturnType<typeof indexedContribution>,
	row: ReviewItemTable,
	payload: Record<string, unknown>,
	checkSides: boolean,
) {
	if (
		row.kind !== "google_conflict" &&
		row.kind !== "google_update" &&
		row.kind !== "google_merged"
	)
		return false;
	if (row.resolution_json && copied.filter.contains(JSON.parse(row.resolution_json))) return true;
	if (row.kind === "google_merged") return copied.filter.contains(payload.google);
	if (!checkSides) return false;
	const { mine, google, take, received } = payload as Partial<ReviewPayloads["google_conflict"]>;
	return [
		mine,
		google,
		take?.before,
		take?.after,
		take?.destinations,
		received?.before,
		received?.after,
		received?.destinations,
	].some((side) => copied.filter.contains(side));
}

export function projectedValues(
	originals: PersonMergeRecord["originals"],
	data: Transfer,
	start: string,
	end?: string,
	keeper?: PersonDetail,
	source?: PersonDetail,
	region: CountryCode = "TW",
) {
	const inWindow = (written?: string) => !written || (start < written && (!end || written < end));
	const matchers = googleMatchers(originals, data, keeper);
	const { roles, matches, columns } = matchers;
	const copied = contributions(originals, data, matchers, keeper, source, region);
	let overlaps: ReturnType<typeof noteMatcher> | undefined;
	function overlapsNote(note: GoogleValues["notes"]) {
		if (!note) return false;
		// Undo checks previews before the restored keeper is available.
		if (!keeper && copied.filter.contains(note, "notes")) return true;
		overlaps ??= noteMatcher(data, matchers, keeper);
		const check = overlaps;
		const rows =
			typeof note === "string"
				? [{ value: note }]
				: [...(note.entries ?? []), ...(note.added ?? []), ...(note.removed ?? [])];
		return rows.some(({ value }) => typeof value === "string" && check(value));
	}
	return {
		inWindow,
		sinceMerge: (written?: string) => !written || start < written,
		copied,
		overlapsNote,
		owns: (id: string) => data.ids.has(id),
		wholeEmployer: (row: Fields) =>
			roles.organizations.has(String(row.name)) && !copied.own.has(String(row.name)),
		matches,
		columns,
		inReview(row: ReviewItemTable, payload: Record<string, unknown>, afterUndo = false) {
			if (copiedInReview(copied, row, payload, !!keeper)) return true;
			if (row.kind !== "google_conflict" && row.kind !== "google_update") return false;
			const { mine, google, take, received, agreements, localJob, destinationRoleId } =
				payload as Partial<ReviewPayloads["google_conflict"]>;
			if (
				!afterUndo &&
				(destinationRoleId
					? data.ids.has(destinationRoleId)
					: [take, received].some((change) =>
							change?.destinations.some(({ role }) => role && roles.organizations.has(role)),
						))
			)
				return true;
			// After undo, a new local edit belongs to the keeper. The old
			// agreement and Google's copy can still show the returned rows.
			for (const id of data.contactIds) {
				const origin = agreements?.[id];
				if (data.ids.has(id) && origin && inWindow(origin.written)) return true;
			}
			const before = [take?.before, received?.before];
			const remote = [google, take?.after, received?.after];
			return (Object.keys(reviewKeys) as Field[]).some((field) => {
				const key = reviewKeys[field];
				if (
					!afterUndo &&
					row.kind === "google_conflict" &&
					matches(field, mine?.[key], field === "organizations" ? localJob : undefined)
				)
					return true;
				const prior = agreements?.[key];
				if (!inWindow(prior?.written)) return false;
				// Google can edit the first comparison's remote side. After a
				// Take, both sides can carry edits to that same Google revision.
				if (
					key === "notes" &&
					prior?.written &&
					[...before, ...remote].some((side) => overlapsNote(side?.notes))
				)
					return true;
				if (before.some((side) => matches(field, side?.[key], prior))) return true;
				// A remote edit may have changed the text length or script order.
				return remote.some((side) =>
					matches(field, side?.[key], field === "organizations" ? prior : undefined),
				);
			});
		},
	};
}
export type ProjectedValues = ReturnType<typeof projectedValues>;
