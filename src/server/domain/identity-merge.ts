import { isDeepStrictEqual } from "node:util";
import { matchKey } from "../../shared/bilingual.ts";
import { ROLE_LIMITS } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import type {
	ContactPointTable,
	IdentityTable,
	IdentityTitleTable,
	Queryable,
} from "../db/schema.ts";
import { chunk } from "../db/util.ts";
import { chosenOrganization, organizationTargets } from "./organizations.ts";

interface Role {
	identity: IdentityTable;
	titles: IdentityTitleTable[];
	contacts: ContactPointTable[];
	cardIds: string[];
}

export interface IdentityMergeRecord {
	version: 1;
	kept: Role;
	merged: Role;
	after: Role;
}

export async function readRole(
	db: Queryable,
	personId: string,
	id: string,
	undo = false,
): Promise<Role> {
	const identity = await db
		.selectFrom("identity")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirst();
	if (!identity)
		throw new AppError("conflict", "This role is no longer available. Reload the person.");
	if (identity.person_id !== personId) {
		if (undo) throw changed();
		throw new AppError("bad_request", "Both roles must belong to this person");
	}
	const titles = await db
		.selectFrom("identity_title")
		.selectAll()
		.where("identity_id", "=", id)
		.orderBy("sort_order")
		.orderBy("id")
		.execute();
	const contacts = await db
		.selectFrom("contact_point")
		.selectAll()
		.where("identity_id", "=", id)
		.orderBy("sort_order")
		.orderBy("id")
		.execute();
	const links = await db
		.selectFrom("card_identity")
		.select("card_id")
		.where("identity_id", "=", id)
		.orderBy("card_id")
		.execute();
	return { identity, titles, contacts, cardIds: links.map((link) => link.card_id) };
}

/** Only match within a script, and never discard a conflicting translation. */
export function sameTitle(a: IdentityTitleTable, b: IdentityTitleTable): boolean {
	let matches = false;
	for (const key of ["title_local", "title_latin"] as const) {
		const left = matchKey(a[key]);
		const right = matchKey(b[key]);
		if (!left || !right) continue;
		if (left !== right) return false;
		matches = true;
	}
	return matches;
}

function duplicateContact(a: ContactPointTable, b: ContactPointTable) {
	if (a.kind !== b.kind || a.extension !== b.extension) return false;
	return a.normalized !== ""
		? a.normalized === b.normalized
		: a.value === b.value && a.value_latin === b.value_latin;
}

export async function foldRole(db: Queryable, kept: Role, merged: Role, at: string) {
	const target = kept.identity;
	const source = merged.identity;
	const org = target.organization_id ?? source.organization_id;
	const organizationId =
		org === null ? null : chosenOrganization(await organizationTargets(db, [org]), org).id;
	const titles = kept.titles.map((row) => ({ ...row }));
	const contacts = [...kept.contacts];
	const cards = new Set([...kept.cardIds, ...merged.cardIds]);
	const extraSources = new Set<string>();
	for (const title of merged.titles) {
		const existing = titles.find((row) => sameTitle(row, title));
		if (!existing) {
			titles.push({ ...title });
			continue;
		}
		if (!existing.title_local) existing.title_local = title.title_local;
		if (!existing.title_latin) existing.title_latin = title.title_latin;
		// A title has one source column. Keep both cards accessible via the role.
		for (const id of [existing.source_card_id, title.source_card_id]) {
			if (id !== null && !cards.has(id)) extraSources.add(id);
		}
		existing.source_card_id ??= title.source_card_id;
	}
	for (const contact of merged.contacts) {
		if (!contacts.some((row) => duplicateContact(row, contact))) contacts.push(contact);
	}
	// Detaching a card can leave its source id on retained titles. Never link
	// that card back to a role if it is no longer this person's card.
	if (extraSources.size) {
		const owned = await db
			.selectFrom("card")
			.select("id")
			.where("person_id", "=", target.person_id)
			.where("id", "in", [...extraSources])
			.execute();
		for (const row of owned) cards.add(row.id);
	}
	if (
		titles.length > ROLE_LIMITS.titles ||
		contacts.length > ROLE_LIMITS.contacts ||
		cards.size > ROLE_LIMITS.cards
	) {
		throw new AppError(
			"bad_request",
			`A role can have at most ${ROLE_LIMITS.titles} titles, ${ROLE_LIMITS.contacts} contact details and ${ROLE_LIMITS.cards} cards`,
			{ details: { reason: "role_limit" } },
		);
	}

	// Titles have no dates of their own. Use the role's dates, preserving the
	// owner's ordering within each period and putting current titles first.
	const period = (title: IdentityTitleTable) => {
		const role = title.identity_id === target.id ? target : source;
		return role.end_date ?? role.start_date ?? "";
	};
	titles.sort((a, b) => b.is_current - a.is_current || period(b).localeCompare(period(a)));
	for (const [sort_order, title] of titles.entries()) {
		await db
			.updateTable("identity_title")
			.set({
				title_local: title.title_local,
				title_latin: title.title_latin,
				source_card_id: title.source_card_id,
				identity_id: target.id,
				sort_order,
				updated_at: at,
			})
			.where("id", "=", title.id)
			.execute();
	}
	for (const [sort_order, contact] of contacts.entries()) {
		if (contact.identity_id === target.id && contact.sort_order === sort_order) continue;
		await db
			.updateTable("contact_point")
			.set({ identity_id: target.id, sort_order, updated_at: at })
			.where("id", "=", contact.id)
			.execute();
	}
	for (const added of chunk([...cards].filter((id) => !kept.cardIds.includes(id)))) {
		await db
			.insertInto("card_identity")
			.values(added.map((card_id) => ({ card_id, identity_id: target.id })))
			.execute();
	}
	// Only duplicates remain. Contacts would otherwise become personal details.
	await db.deleteFrom("contact_point").where("identity_id", "=", source.id).execute();
	await db.deleteFrom("identity").where("id", "=", source.id).execute();
	await db
		.updateTable("identity")
		.set({
			// Empty fields of the kept role are filled; its own values and flags win.
			organization_id: organizationId,
			department_local: target.department_local || source.department_local,
			department_latin: target.department_latin || source.department_latin,
			note: target.note || source.note,
			is_primary: target.is_primary || source.is_primary,
			start_date:
				!target.start_date || (source.start_date && source.start_date < target.start_date)
					? source.start_date
					: target.start_date,
			// A role the person still holds has not ended because the other one did.
			end_date:
				target.is_current === 1
					? target.end_date
					: !target.end_date || (source.end_date && source.end_date > target.end_date)
						? source.end_date
						: target.end_date,
			updated_at: at,
		})
		.where("id", "=", target.id)
		.execute();
}

function changed() {
	return new AppError(
		"conflict",
		"The roles, their details or their links have changed since the merge. It cannot be undone.",
	);
}

/** A person edit rewrites modification times even for unchanged roles and children. */
function roleContent(role: Role) {
	const withoutUpdate = <T extends { updated_at: string }>({ updated_at: _, ...rest }: T) => rest;
	return {
		identity: withoutUpdate(role.identity),
		titles: role.titles.map(withoutUpdate),
		contacts: role.contacts.map(withoutUpdate),
		cardIds: role.cardIds,
	};
}

export async function restoreRoles(
	db: Queryable,
	personId: string,
	mergedId: string,
	record: IdentityMergeRecord,
) {
	const { kept, merged, after } = record;
	if (
		record.version !== 1 ||
		merged.identity.id !== mergedId ||
		merged.identity.person_id !== personId ||
		kept.identity.person_id !== personId ||
		kept.identity.id !== after.identity.id
	)
		throw changed();
	const current = await readRole(db, personId, kept.identity.id, true);
	if (!isDeepStrictEqual(roleContent(current), roleContent(after))) throw changed();
	const reused = await db
		.selectFrom("identity")
		.select("id")
		.where("id", "=", mergedId)
		.executeTakeFirst();
	if (reused) throw changed();
	// A folded role was absent when the organisation's members were moved.
	const roles = [kept.identity, merged.identity];
	const targets = await organizationTargets(
		db,
		roles.flatMap((role) => role.organization_id ?? []),
	);
	function resolved(role: IdentityTable) {
		if (role.organization_id === null) return role;
		const organization = targets.get(role.organization_id);
		if (!organization) throw changed();
		return { ...role, organization_id: organization.id };
	}
	const restoredKept = resolved(kept.identity);
	const restoredMerged = resolved(merged.identity);

	// Refuse to reclaim a collapsed id that another edit has since reused.
	for (const [table, rows, existing] of [
		["identity_title", merged.titles, current.titles],
		["contact_point", merged.contacts, current.contacts],
	] as const) {
		const moved = new Set(existing.map((row) => row.id));
		const missing = rows.map((row) => row.id).filter((id) => !moved.has(id));
		if (
			missing.length &&
			(await db.selectFrom(table).select("id").where("id", "in", missing).executeTakeFirst())
		)
			throw changed();
	}
	const sources = [merged.identity, ...merged.titles, ...merged.contacts].flatMap(
		(row) => row.source_card_id ?? [],
	);
	const linked = new Set(current.cardIds);
	for (const ids of chunk([...new Set([...sources, ...linked])])) {
		const cards = await db
			.selectFrom("card")
			.select(["id", "person_id"])
			.where("id", "in", ids)
			.execute();
		if (
			cards.length !== ids.length ||
			cards.some((card) => linked.has(card.id) && card.person_id !== personId)
		)
			throw changed();
	}

	await db.updateTable("identity").set(restoredKept).where("id", "=", kept.identity.id).execute();
	await db.insertInto("identity").values(restoredMerged).execute();
	// These child rows have no dependants. Recreate both sets with their original
	// ids, order, source cards and timestamps, including the collapsed duplicates.
	await db.deleteFrom("identity_title").where("identity_id", "=", kept.identity.id).execute();
	await db.deleteFrom("contact_point").where("identity_id", "=", kept.identity.id).execute();
	await db.deleteFrom("card_identity").where("identity_id", "=", kept.identity.id).execute();
	for (const role of [kept, merged]) {
		if (role.titles.length) await db.insertInto("identity_title").values(role.titles).execute();
		for (const rows of chunk(role.contacts, 50))
			await db.insertInto("contact_point").values(rows).execute();
		for (const cards of chunk(role.cardIds))
			await db
				.insertInto("card_identity")
				.values(cards.map((card_id) => ({ card_id, identity_id: role.identity.id })))
				.execute();
	}
}
