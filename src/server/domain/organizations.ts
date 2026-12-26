import { type Bilingual, matchKey, organizationKey } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { OrgKind } from "../../shared/vocab.ts";
import type { OrganizationTable, Queryable } from "../db/schema.ts";
import { recordChange } from "./changelog.ts";

export interface ChangeContext {
	groupId: string;
	actor: string;
}

export function organizationSearchText(name: Bilingual, website: string, note: string): string {
	return [name.local, name.latin, website, note]
		.map(matchKey)
		.filter((part) => part !== "")
		.join("\n");
}

/**
 * The active organisation that a name refers to, if one is already stored. Names are compared by
 * `organizationKey`, so the legal form, spacing and letter case do not create a second record for
 * the same organisation. When several match, the oldest wins so the answer is stable.
 */
export async function findOrganizationByName(
	db: Queryable,
	name: Bilingual,
): Promise<OrganizationTable | undefined> {
	const keyLocal = name.local.trim() === "" ? "" : organizationKey(name.local);
	const keyLatin = name.latin.trim() === "" ? "" : organizationKey(name.latin);
	if (keyLocal === "" && keyLatin === "") return undefined;
	return db
		.selectFrom("organization")
		.selectAll()
		.where("status", "=", "active")
		.where((eb) => {
			const conditions = [];
			if (keyLocal !== "") conditions.push(eb("name_key_local", "=", keyLocal));
			if (keyLatin !== "") conditions.push(eb("name_key_latin", "=", keyLatin));
			return eb.or(conditions);
		})
		.orderBy("id", "asc")
		.limit(1)
		.executeTakeFirst();
}

export async function insertOrganization(
	db: Queryable,
	at: string,
	input: { name: Bilingual; kind: OrgKind; website?: string; note?: string },
	change: ChangeContext,
): Promise<string> {
	const name = { local: input.name.local.trim(), latin: input.name.latin.trim() };
	if (name.local === "" && name.latin === "") {
		throw new AppError("bad_request", "An organisation needs a name");
	}
	const id = newId();
	const row: OrganizationTable = {
		id,
		name_local: name.local,
		name_latin: name.latin,
		name_key_local: name.local === "" ? "" : organizationKey(name.local),
		name_key_latin: name.latin === "" ? "" : organizationKey(name.latin),
		kind: input.kind,
		website: input.website ?? "",
		note: input.note ?? "",
		status: "active",
		merged_into: null,
		search_text: organizationSearchText(name, input.website ?? "", input.note ?? ""),
		created_at: at,
		updated_at: at,
	};
	await db.insertInto("organization").values(row).execute();
	await recordChange(db, at, {
		...change,
		entityType: "organization",
		entityId: id,
		action: "create",
		after: { name, kind: input.kind },
	});
	return id;
}

/**
 * Returns the organisation a name refers to, creating it when it is new.
 *
 * When the stored organisation lacks one script of its name and the incoming name has it, the
 * missing side is filled in (and logged). A side that is already filled is never replaced.
 */
export async function resolveOrganization(
	db: Queryable,
	at: string,
	name: Bilingual,
	kind: OrgKind,
	change: ChangeContext,
): Promise<string | null> {
	const local = name.local.trim();
	const latin = name.latin.trim();
	if (local === "" && latin === "") return null;

	const existing = await findOrganizationByName(db, { local, latin });
	if (existing === undefined)
		return insertOrganization(db, at, { name: { local, latin }, kind }, change);

	const fillLocal = existing.name_local === "" && local !== "";
	const fillLatin = existing.name_latin === "" && latin !== "";
	const setKind = existing.kind === "other" && kind !== "other";
	if (fillLocal || fillLatin || setKind) {
		const next = {
			local: fillLocal ? local : existing.name_local,
			latin: fillLatin ? latin : existing.name_latin,
		};
		await db
			.updateTable("organization")
			.set({
				name_local: next.local,
				name_latin: next.latin,
				name_key_local: next.local === "" ? "" : organizationKey(next.local),
				name_key_latin: next.latin === "" ? "" : organizationKey(next.latin),
				kind: setKind ? kind : existing.kind,
				search_text: organizationSearchText(next, existing.website, existing.note),
				updated_at: at,
			})
			.where("id", "=", existing.id)
			.execute();
		await recordChange(db, at, {
			...change,
			entityType: "organization",
			entityId: existing.id,
			action: "fill",
			before: {
				name: { local: existing.name_local, latin: existing.name_latin },
				kind: existing.kind,
			},
			after: { name: next, kind: setKind ? kind : existing.kind },
		});
	}
	return existing.id;
}
