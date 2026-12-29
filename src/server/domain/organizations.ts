import type { OrganizationList, OrganizationSave, OrganizationsQuery } from "../../shared/api.ts";
import { type Bilingual, matchKey, organizationKey } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { OrganizationDetail, OrganizationSummary } from "../../shared/model.ts";
import type { OrgKind } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { OrganizationTable, Queryable } from "../db/schema.ts";
import { containsPattern, groupBy, inChunks, likeEscaped, readTransaction } from "../db/util.ts";
import { currentMerge, recordChange } from "./changelog.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { loadPersonSummaries, refreshPeople, toTitle } from "./people-read.ts";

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
async function findOrganizationByName(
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

type OrganizationInput = { name: Bilingual; kind: OrgKind; website?: string; note?: string };

export function newOrganization(at: string, input: OrganizationInput, change: ChangeContext) {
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
	return {
		row,
		entry: {
			...change,
			entityType: "organization",
			entityId: id,
			action: "create",
			after: { name, kind: input.kind },
		} as const,
	};
}

export function fillOrganization(
	at: string,
	existing: OrganizationTable,
	{ name: { local, latin }, kind }: OrganizationInput,
	change: ChangeContext,
) {
	const fillLocal = existing.name_local === "" && local !== "";
	const fillLatin = existing.name_latin === "" && latin !== "";
	const setKind = existing.kind === "other" && kind !== "other";
	if (fillLocal || fillLatin || setKind) {
		const next = {
			local: fillLocal ? local : existing.name_local,
			latin: fillLatin ? latin : existing.name_latin,
		};
		const columns = {
			name_local: next.local,
			name_latin: next.latin,
			name_key_local: next.local === "" ? "" : organizationKey(next.local),
			name_key_latin: next.latin === "" ? "" : organizationKey(next.latin),
			kind: setKind ? kind : existing.kind,
			search_text: organizationSearchText(next, existing.website, existing.note),
			updated_at: nextUpdatedAt(at, existing.updated_at),
		};
		return {
			columns,
			entry: {
				...change,
				entityType: "organization",
				entityId: existing.id,
				action: "fill",
				before: {
					name: { local: existing.name_local, latin: existing.name_latin },
					kind: existing.kind,
				},
				after: { name: next, kind: setKind ? kind : existing.kind },
			} as const,
		};
	}
	return null;
}

export async function refreshOrganizationMembers(
	db: Queryable,
	at: string,
	ids: readonly string[],
	changed?: ReadonlySet<string>,
) {
	const members = await inChunks(ids, (part) =>
		db
			.selectFrom("identity")
			.select("person_id")
			.distinct()
			.where("organization_id", "in", part)
			.execute(),
	);
	await refreshPeople(
		db,
		at,
		members.map((row) => row.person_id),
		changed,
	);
}

async function insertOrganization(
	db: Queryable,
	at: string,
	input: OrganizationInput,
	change: ChangeContext,
): Promise<string> {
	const { row, entry } = newOrganization(at, input, change);
	await db.insertInto("organization").values(row).execute();
	await recordChange(db, at, entry);
	return row.id;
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
	exact = false,
): Promise<string | null> {
	const local = name.local.trim();
	const latin = name.latin.trim();
	if (local === "" && latin === "") return null;

	const existing = exact
		? await db
				.selectFrom("organization")
				.selectAll()
				.where("status", "=", "active")
				.where("name_local", "=", local)
				.where("name_latin", "=", latin)
				.where("kind", "=", kind)
				.orderBy("id")
				.executeTakeFirst()
		: await findOrganizationByName(db, { local, latin });
	if (existing === undefined)
		return insertOrganization(db, at, { name: { local, latin }, kind }, change);

	const fill = fillOrganization(at, existing, { name: { local, latin }, kind }, change);
	if (fill) {
		await db.updateTable("organization").set(fill.columns).where("id", "=", existing.id).execute();
		await refreshOrganizationMembers(db, at, [existing.id]);
		await recordChange(db, at, fill.entry);
	}
	return existing.id;
}

// ---------------------------------------------------------------------------------------------
// Lists, detail and editing
// ---------------------------------------------------------------------------------------------

/** How many people (not archived, not merged) have or had a role at each organisation. */
async function countPeople(db: Queryable, ids: readonly string[]): Promise<Map<string, number>> {
	const rows = await inChunks(ids, (part) =>
		db
			.selectFrom("identity")
			.innerJoin("person", "person.id", "identity.person_id")
			.select([
				"identity.organization_id as organization_id",
				(eb) => eb.fn.count<number>("identity.person_id").distinct().as("count"),
			])
			.where("identity.organization_id", "in", part)
			.where("person.status", "=", "active")
			.groupBy("identity.organization_id")
			.execute(),
	);
	return new Map(rows.map((row) => [row.organization_id ?? "", Number(row.count)]));
}

function toSummary(row: OrganizationTable, personCount: number): OrganizationSummary {
	return {
		id: row.id,
		name: { local: row.name_local, latin: row.name_latin },
		kind: row.kind,
		website: row.website,
		note: row.note,
		personCount,
		updatedAt: row.updated_at,
	};
}

export async function listOrganizations(
	db: Queryable,
	query: OrganizationsQuery,
	prefer: "local" | "latin" = "local",
): Promise<OrganizationList> {
	let select = db.selectFrom("organization").selectAll().where("status", "=", "active");
	if (query.kind !== undefined) select = select.where("kind", "=", query.kind);
	const terms = query.q
		.split(/\s+/u)
		.map(matchKey)
		.filter((term) => term !== "");
	for (const term of new Set(terms)) {
		select = select.where(likeEscaped("organization.search_text", containsPattern(term)));
	}
	const rows = await select.execute();
	const counts = await countPeople(
		db,
		rows.map((row) => row.id),
	);

	const collator = new Intl.Collator(prefer === "local" ? "zh-TW" : "en", {
		numeric: true,
		sensitivity: "base",
	});
	const filing = (row: OrganizationTable) => {
		const first = prefer === "local" ? row.name_local : row.name_latin;
		return first !== "" ? first : prefer === "local" ? row.name_latin : row.name_local;
	};
	const byName = (a: OrganizationTable, b: OrganizationTable) =>
		collator.compare(filing(a), filing(b)) || (a.id < b.id ? -1 : 1);
	const sorted = [...rows].sort((a, b) => {
		if (query.sort === "people") {
			return (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0) || byName(a, b);
		}
		if (query.sort === "recent") {
			return (
				(a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) || byName(a, b)
			);
		}
		return byName(a, b);
	});

	const offset = query.cursor === undefined ? 0 : Number(query.cursor);
	const page = sorted.slice(offset, offset + query.limit);
	const next = offset + page.length;
	return {
		items: page.map((row) => toSummary(row, counts.get(row.id) ?? 0)),
		nextCursor: next < sorted.length ? String(next) : null,
		total: sorted.length,
	};
}

/** Load each link once, including when many import rows share the same destination. */
export async function organizationTargets(
	db: Queryable,
	ids: readonly string[],
	known: readonly OrganizationTable[] = [],
) {
	const rows = new Map(known.map((row) => [row.id, row]));
	let pending = [...ids, ...known.flatMap((row) => row.merged_into ?? [])];
	while (pending.length) {
		const next = await inChunks(
			pending.filter((id) => !rows.has(id)),
			(part) => db.selectFrom("organization").selectAll().where("id", "in", part).execute(),
		);
		for (const row of next) rows.set(row.id, row);
		pending = next.flatMap((row) => row.merged_into ?? []);
	}
	const targets = new Map<string, OrganizationTable>();
	for (const start of rows.values()) {
		const path = new Set<string>();
		let row = start;
		while (row.status === "merged") {
			const next = row.merged_into && (targets.get(row.merged_into) ?? rows.get(row.merged_into));
			if (!next || path.has(row.id))
				throw new AppError(
					"bad_request",
					`Invalid organisation merge chain: ${[...path, row.id].join(" → ")}`,
				);
			path.add(row.id);
			row = next;
		}
		targets.set(row.id, row);
		for (const id of path) targets.set(id, row);
	}
	return targets;
}

export function chosenOrganization(targets: ReadonlyMap<string, OrganizationTable>, id: string) {
	const row = targets.get(id);
	if (!row)
		throw new AppError("bad_request", "The chosen organisation does not exist", {
			details: { reason: "organization_missing" },
		});
	return row;
}

/** An organisation with everyone who has or had a role there: current roles first. */
export async function getOrganization(db: Queryable, id: string): Promise<OrganizationDetail> {
	const row = (await organizationTargets(db, [id])).get(id);
	if (!row) throw new AppError("not_found", "Organisation not found");
	const currentId = row.id;
	const roles = await db
		.selectFrom("identity")
		.innerJoin("person", "person.id", "identity.person_id")
		.selectAll("identity")
		.where("identity.organization_id", "=", currentId)
		.where("person.status", "=", "active")
		// Oldest role first: the order the members keep below, among those who hold a role now and
		// among those who held one. The order a database reads rows in is not the same on both.
		.orderBy("identity.id")
		.execute();
	const titles = await inChunks(
		roles.map((role) => role.id),
		(part) =>
			db.selectFrom("identity_title").selectAll().where("identity_id", "in", part).execute(),
	);
	const titlesByRole = groupBy(titles, (title) => title.identity_id);
	const people = await loadPersonSummaries(db, [...new Set(roles.map((role) => role.person_id))]);
	const personById = new Map(people.map((person) => [person.id, person]));
	const order = new Map(people.map((person, index) => [person.id, index]));

	const members: OrganizationDetail["members"] = [];
	for (const role of roles) {
		const person = personById.get(role.person_id);
		if (person === undefined) continue;
		members.push({
			person,
			identityId: role.id,
			department: { local: role.department_local, latin: role.department_latin },
			titles: [...(titlesByRole.get(role.id) ?? [])]
				.sort((a, b) => a.sort_order - b.sort_order || (a.id < b.id ? -1 : 1))
				.map(toTitle),
			isCurrent: role.is_current === 1,
		});
	}
	members.sort(
		(a, b) =>
			Number(b.isCurrent) - Number(a.isCurrent) ||
			(order.get(a.person.id) ?? 0) - (order.get(b.person.id) ?? 0) ||
			(a.identityId < b.identityId ? -1 : 1),
	);
	const merge = id === currentId ? undefined : await currentMerge(db, id, "merge_organization");
	return { ...toSummary(row, people.length), members, ...(merge && { mergeId: merge.group_id }) };
}

type Ctx = Pick<AppContext, "db" | "now">;

/**
 * Saves the owner's edit of an organisation. Renaming it to a name another organisation already
 * has is refused with that organisation's id, so the owner can merge the two instead.
 */
export async function saveOrganization(
	ctx: Ctx,
	id: string | null,
	save: OrganizationSave,
	actor: string,
): Promise<OrganizationDetail> {
	const at = ctx.now().toISOString();
	const name = { local: save.name.local.trim(), latin: save.name.latin.trim() };
	const website = save.website.trim();
	const note = save.note.trim();
	const savedId = await ctx.db.transaction().execute(async (tx) => {
		const clash = await findOrganizationByName(tx, name);
		if (clash !== undefined && clash.id !== id) {
			throw new AppError("conflict", "An organisation with this name is already stored", {
				details: { organizationId: clash.id },
			});
		}
		const change = { groupId: newId(), actor };
		if (id === null) {
			return insertOrganization(tx, at, { name, kind: save.kind, website, note }, change);
		}
		const stored = await tx
			.selectFrom("organization")
			.selectAll()
			.where("id", "=", id)
			.executeTakeFirst();
		if (stored === undefined) throw new AppError("not_found", "Organisation not found");
		if (stored.status === "merged") {
			throw new AppError("conflict", "This organisation was merged into another one");
		}
		if (save.baseUpdatedAt !== null && save.baseUpdatedAt !== stored.updated_at) {
			throw new AppError(
				"conflict",
				"This organisation changed while you were editing. Reload to see the latest version.",
				{ details: { updatedAt: stored.updated_at } },
			);
		}
		if (name.local === "" && name.latin === "") {
			throw new AppError("bad_request", "An organisation needs a name");
		}
		await tx
			.updateTable("organization")
			.set({
				name_local: name.local,
				name_latin: name.latin,
				name_key_local: name.local === "" ? "" : organizationKey(name.local),
				name_key_latin: name.latin === "" ? "" : organizationKey(name.latin),
				kind: save.kind,
				website,
				note,
				search_text: organizationSearchText(name, website, note),
				updated_at: nextUpdatedAt(at, stored.updated_at),
			})
			.where("id", "=", id)
			.execute();
		await recordChange(tx, at, {
			...change,
			entityType: "organization",
			entityId: id,
			action: "update",
			before: {
				name: { local: stored.name_local, latin: stored.name_latin },
				kind: stored.kind,
				website: stored.website,
				note: stored.note,
			},
			after: { name, kind: save.kind, website, note },
		});
		if (
			name.local !== stored.name_local ||
			name.latin !== stored.name_latin ||
			save.kind !== stored.kind
		) {
			await refreshOrganizationMembers(tx, at, [id]);
		}
		return id;
	});
	return readTransaction(ctx.db, (tx) => getOrganization(tx, savedId));
}

/** Deletes an organisation nobody has a role at. One that is still in use is refused. */
export async function deleteOrganization(ctx: Ctx, id: string, actor: string): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const stored = await tx
			.selectFrom("organization")
			.selectAll()
			.where("id", "=", id)
			.executeTakeFirst();
		if (stored === undefined) throw new AppError("not_found", "Organisation not found");
		if (stored.status === "merged") {
			throw new AppError(
				"conflict",
				"This organisation was merged into another one; delete that one",
			);
		}
		const role = await tx
			.selectFrom("identity")
			.select("id")
			.where("organization_id", "=", id)
			.limit(1)
			.executeTakeFirst();
		const absorbed = await tx
			.selectFrom("organization")
			.select("id")
			.where("merged_into", "=", id)
			.limit(1)
			.executeTakeFirst();
		if (role !== undefined || absorbed !== undefined) {
			throw new AppError(
				"conflict",
				"This organisation still has people or merged records. Move them first.",
			);
		}
		await tx.deleteFrom("organization").where("id", "=", id).execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "organization",
			entityId: id,
			action: "delete",
			before: {
				name: { local: stored.name_local, latin: stored.name_latin },
				kind: stored.kind,
				website: stored.website,
				note: stored.note,
			},
		});
	});
}
