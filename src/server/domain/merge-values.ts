import type { ReviewPayloads, TitleHistoryPayload } from "../../shared/review.ts";
import type { ReviewItemTable } from "../db/schema.ts";
import { dialString } from "../export/content-line.ts";
import { type Field, reviewKeys } from "../google/fields.ts";
import type { PersonMergeRecord } from "./merge.ts";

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
	const ids = new Set([
		...titleIds,
		...contactIds,
		...record.identities.map((role) => role.id),
		...record.cardIds,
		...record.photoIds,
		...record.faceIds,
		...record.reviewItemIds,
	]);
	return {
		ids,
		fields,
		roleFields,
		note: contributedNote(record),
		sequence: record.noteSequence?.groupId,
	};
}
export type Transfer = ReturnType<typeof transferred>;

/** Google agreements can contain rendered text without row ids. Limit matching
 * to the values projected from the transfer, never the whole combined note.
 * Use the same projection for Review and stored agreements. */
export function projectedValues(originals: PersonMergeRecord["originals"], data: Transfer) {
	const values = new Map<Field, Set<string>>();
	const add = (field: Field, ...parts: (string | null | undefined)[]) => {
		const set = values.get(field) ?? new Set<string>();
		for (const part of parts) if (part) set.add(part);
		if (set.size) values.set(field, set);
	};
	for (const id of data.ids)
		for (const field of ["phoneNumbers", "emailAddresses", "urls", "addresses"] as const)
			add(field, id);

	for (const { id, fields, normalized } of originals?.contacts ?? []) {
		if (!data.ids.has(id)) continue;
		const { kind, value, value_latin, extension } = fields;
		if (kind === "mobile" || kind === "phone" || kind === "fax")
			add("phoneNumbers", value, normalized, dialString(normalized || value, extension));
		else if (kind === "email") add("emailAddresses", value || normalized);
		else if (kind === "website") add("urls", value || normalized);
		else if (kind === "address") add("addresses", value, value_latin);
		else add("biographies", value || normalized);
	}
	for (const { id, fields } of originals?.titles ?? [])
		if (data.ids.has(id)) {
			add("organizations", fields.title_local, fields.title_latin);
			add("biographies", fields.title_local, fields.title_latin);
		}
	const fields = data.fields;
	add("names", fields.name_local, fields.name_latin, fields.name_reading);
	add("nicknames", fields.nickname);
	add(
		"biographies",
		data.note,
		fields.next_followup_note,
		fields.next_followup_date,
		fields.last_contacted_date,
	);
	for (const role of data.roleFields.values()) {
		add("organizations", role.department_local, role.department_latin);
		add("biographies", ...Object.values(role));
	}
	function matches(value: unknown, field: Field, parts: Set<string>): boolean {
		if (typeof value === "string")
			return (
				parts.has(value) ||
				((field === "organizations" || field === "names" || field === "biographies") &&
					[...parts].some((part) => value.includes(part)))
			);
		return (
			!!value &&
			typeof value === "object" &&
			Object.entries(value).some(
				([key, item]) =>
					!["type", "contentType", "language", "updateTime", "metadata"].includes(key) &&
					matches(item, field, parts),
			)
		);
	}

	return {
		fields: [...values.keys()],
		matches(field: Field, value: unknown) {
			const parts = values.get(field);
			return !!parts && matches(value, field, parts);
		},
		inReview(row: ReviewItemTable, payload: Record<string, unknown>) {
			if (row.kind === "title_history") {
				const question = payload as Partial<TitleHistoryPayload>;
				const stored = question.department?.stored;
				const role = question.identityId && data.roleFields.get(question.identityId);
				return !!(
					role &&
					stored &&
					(role.department_local === stored.local || role.department_latin === stored.latin)
				);
			}
			if (row.kind !== "google_conflict" && row.kind !== "google_update") return false;
			const { mine, google, take, received } = payload as Partial<
				ReviewPayloads["google_conflict"]
			>;
			for (const [field, parts] of values) {
				const key = reviewKeys[field];
				for (const side of [
					mine,
					google,
					take?.before,
					take?.after,
					received?.before,
					received?.after,
				]) {
					if (matches(side?.[key], field, parts)) return true;
				}
			}
			return false;
		},
	};
}
