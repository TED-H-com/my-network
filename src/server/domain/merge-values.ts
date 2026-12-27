import { joinBilingual } from "../../shared/bilingual.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";
import { inChunks } from "../db/util.ts";
import { dialString } from "../export/content-line.ts";
import { type Field, type Fields, reviewKeys } from "../google/fields.ts";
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
		keeper: record.keptId,
		roles: record.identities,
		titles: record.titles,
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

// Old agreements and Review contain rendered rows. Associate each department
// and title with its own employer before comparing those rows.
async function projectedRoles(
	db: Queryable,
	originals: PersonMergeRecord["originals"],
	data: Transfer,
) {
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
	const rows = await inChunks([...ids], (part) =>
		db
			.selectFrom("identity as i")
			.leftJoin("organization as o", "o.id", "i.organization_id")
			.select(["i.id", "i.department_local", "i.department_latin", "o.name_local", "o.name_latin"])
			.where("i.id", "in", part)
			.execute(),
	);
	const organizations = new Set<string>();
	const roles = rows.map((role) => {
		const moved = data.ids.has(role.id);
		const fill = data.roleFields.get(role.id);
		const org = { local: role.name_local ?? "", latin: role.name_latin ?? "" };
		const names = renderings(org.local, org.latin);
		if (moved) for (const name of names) organizations.add(name);
		const department = {
			local: fill?.department_local ?? role.department_local,
			latin: fill?.department_latin ?? role.department_latin,
		};
		const departments =
			moved || fill?.department_local || fill?.department_latin
				? renderings(department.local, department.latin)
				: [];
		const titles = new Set<string>();
		const summary = new Set<string>();
		if (departments.length) summary.add(joinBilingual(department, " / "));
		if (fill?.note) summary.add(fill.note);
		for (const { id, fields } of originals?.titles ?? []) {
			if (titleRoles.get(id) !== role.id || !data.ids.has(id)) continue;
			const { title_local: local, title_latin: latin } = fields;
			for (const title of renderings(local, latin)) titles.add(title);
			summary.add(joinBilingual({ local, latin }, " / "));
		}
		return {
			id: role.id,
			moved,
			names,
			departments,
			titles,
			summary,
			organization: joinBilingual(org, " / "),
		};
	});
	function columns(row: Fields, roleId?: string, titleIds?: string[]) {
		const name = String(row.name ?? "");
		const parts = String(row.title ?? "").split(" / ");
		const department = String(row.department ?? "");
		const candidates = roles.filter((role) => !name || role.names.includes(name));
		const moved = roleId
			? data.ids.has(roleId)
			: candidates.some(
					(role) =>
						role.moved &&
						name &&
						(!department || role.departments.includes(department)) &&
						(!row.title || parts.every((title) => role.titles.has(title))),
				);
		if (moved) return ["name", "title", "department"];
		const result = [];
		if (
			candidates.some(
				(role) => (!roleId || roleId === role.id) && role.departments.includes(department),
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
	function inSummary(lines: string[]) {
		let current: typeof roles = [];
		for (const line of lines) {
			const start = line.indexOf(": ");
			if (start < 0) continue;
			const text = line.slice(start + 2);
			if (line.startsWith("  ")) {
				if (current.some((role) => role.summary.has(text))) return true;
			} else {
				const [organization, department] = text.split(" — ");
				current = roles.filter((role) => role.organization === organization);
				if (current.some((role) => role.moved || (department && role.summary.has(department))))
					return true;
			}
		}
		return false;
	}
	return { organizations, columns, inSummary };
}

export async function projectedValues(
	db: Queryable,
	originals: PersonMergeRecord["originals"],
	data: Transfer,
) {
	const contacts = new Map<Field, Set<string>>();
	const noteParts = new Set<string>();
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
			add("phoneNumbers", value, normalized, dialString(normalized || value, extension));
		else if (kind === "email") add("emailAddresses", value || normalized);
		else if (kind === "website") add("urls", value || normalized);
		else if (kind === "address") add("addresses", value, value_latin);
		else noteParts.add(value || normalized);
	}
	const names = new Set<string>();
	if (fields.name_local || fields.name_latin) {
		const keeper = await db
			.selectFrom("person")
			.select(["name_local", "name_latin"])
			.where("id", "=", data.keeper)
			.executeTakeFirst();
		for (const name of renderings(
			fields.name_local ?? keeper?.name_local,
			fields.name_latin ?? keeper?.name_latin,
		))
			names.add(name);
	}
	const roles = await projectedRoles(db, originals, data);
	function biography(value: string) {
		if (data.note && value.includes(data.note)) return true;
		const lines = value.split("\n");
		return (
			roles.inSummary(lines) ||
			lines.some((line) => {
				const start = line.indexOf(": ");
				return start >= 0 && noteParts.has(line.slice(start + 2));
			})
		);
	}
	// Return the actual columns to erase. In particular, filling a department
	// does not erase the old job name or the keeper's title.
	function columns(key: Field, row: Fields, roleId?: string, titleIds?: string[]): string[] {
		switch (key) {
			case "names":
				return Object.keys(row).filter((k) =>
					k === "phoneticFamilyName"
						? !!fields.name_reading && row[k] === fields.name_reading
						: names.has(String(row[k])),
				);
			case "nicknames":
				return fields.nickname && fields.nickname === row.value ? ["value"] : [];
			case "biographies":
				return biography(String(row.value ?? "")) ? ["value"] : [];
			case "organizations":
				return roles.columns(row, roleId, titleIds);
			default:
				return ["value", "formattedValue", "streetAddress"].filter((k) =>
					contacts.get(key)?.has(String(row[k])),
				);
		}
	}
	function matches(field: Field, value: unknown): boolean {
		if (typeof value === "string") return field === "biographies" && biography(value);
		if (!value || typeof value !== "object") return false;
		if (Array.isArray(value)) return value.some((item) => matches(field, item));
		const row = value as Fields;
		return (
			!!columns(field, row).length ||
			[row.entries, row.added, row.removed].some(
				(list) => Array.isArray(list) && matches(field, list),
			)
		);
	}
	return {
		owns: (id: string) => data.ids.has(id),
		wholeEmployer: (row: Fields) => roles.organizations.has(String(row.name)),
		matches,
		columns,
		inReview(row: ReviewItemTable, payload: Record<string, unknown>, afterUndo = false) {
			if (row.kind !== "google_conflict" && row.kind !== "google_update") return false;
			const { mine, google, take, received } = payload as Partial<
				ReviewPayloads["google_conflict"]
			>;
			if (
				!afterUndo &&
				[take, received].some((change) =>
					change?.destinations.some(({ role }) => role && roles.organizations.has(role)),
				)
			)
				return true;
			// After undo, a new local edit belongs to the keeper. The old
			// agreement and Google's copy can still show the returned rows.
			const sides = [
				afterUndo ? undefined : mine,
				google,
				take?.before,
				take?.after,
				received?.before,
				received?.after,
			];
			return (Object.keys(reviewKeys) as Field[]).some((field) =>
				sides.some((side) => matches(field, side?.[reviewKeys[field]])),
			);
		},
	};
}
export type ProjectedValues = Awaited<ReturnType<typeof projectedValues>>;
