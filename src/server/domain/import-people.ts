import type { CountryCode } from "libphonenumber-js/max";
import { isEmptyBilingual, matchKey, organizationKey } from "../../shared/bilingual.ts";
import type { ContactEdit, IdentityEdit, PersonEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonTag, Tag } from "../../shared/model.ts";
import type {
	ChangeLogTable,
	ContactPointTable,
	IdentityTable,
	IdentityTitleTable,
	OrganizationTable,
	PersonTable,
	PersonTagTable,
	TagTable,
	Tx,
} from "../db/schema.ts";
import { chunk, groupBy, inChunks } from "../db/util.ts";
import { changeRow } from "./changelog.ts";
import { tagKey } from "./confirm.ts";
import {
	type ChangeContext,
	fillOrganization,
	newOrganization,
	refreshOrganizationMembers,
} from "./organizations.ts";
import { personFields, personSearchText, snapshotFromRows } from "./people-read.ts";
import { contactValues, identityValues, personValues, titleValues } from "./person-edit.ts";
import { tagNameKey, tagRow, validTagName } from "./tags.ts";

export async function importTags(db: Tx, names: string[]) {
	const existing = await inChunks(names.map(matchKey), (part) =>
		db
			.selectFrom("tag")
			.select(["id", "name", tagNameKey.as("name_key"), "category"])
			.where(tagNameKey, "in", part)
			.orderBy("id")
			.execute(),
	);
	// Prefer the oldest spelling when the same name exists in several categories.
	const tags = new Map<string, Tag>();
	for (const tag of existing.reverse()) {
		tags.set(tag.name_key, tag);
		tags.set(tagKey(tag.category, tag.name), tag);
	}
	return tags;
}

// Native tags have a category. Address books choose the oldest spelling by name alone.
// Remember a new spelling only once the entire contact is valid.
export function resolveImportTags(
	edit: PersonEdit,
	known: Map<string, Tag>,
	pending: TagTable[],
	at: string,
): PersonTag[] {
	for (const tag of edit.tags) validTagName(tag.name);
	return edit.tags.map((tag) => {
		const key = tagKey(tag.category, tag.name);
		let stored = known.get(key);
		if (!stored) {
			const row = tagRow(at, tag);
			pending.push(row);
			known.set(key, row);
			if (!known.has(row.name_key)) known.set(row.name_key, row);
			stored = row;
		}
		return { id: stored.id, name: stored.name, category: stored.category, source: tag.source };
	});
}

interface NewPerson {
	native: boolean;
	edit: PersonEdit;
	tags: PersonTag[];
	personId: string;
}

// Snapshots and search use the database's category/name order, including its collation.
// At most 200 tags per edit, so each ordering query binds at most 20,000 ids.
async function orderTags(tx: Tx, people: NewPerson[]) {
	for (const part of chunk(
		people.filter((p) => p.tags.length > 1),
		100,
	)) {
		const ids = new Set(part.flatMap((p) => p.tags.map((t) => t.id)));
		const rows = await tx
			.selectFrom("tag")
			.select("id")
			.where("id", "in", [...ids])
			.orderBy("category")
			.orderBy("name")
			.execute();
		const order = new Map(rows.map((row, i) => [row.id, i]));
		for (const { tags } of part)
			tags.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
	}
}

// Match the oldest active row on either side, just like findOrganizationByName.
// Make fills visible to later roles immediately, without changing earlier snapshots.
async function organizations(tx: Tx, people: NewPerson[], at: string, changes: ChangeLogTable[]) {
	const local = new Map<string, string>();
	const latin = new Map<string, string>();
	const byId = new Map<string, OrganizationTable>();
	// Two distinct organisations can share a spelling or a folded search key.
	const exact = new Map<string, string>();
	const signature = (local: string, latin: string, kind: string) =>
		JSON.stringify([local, latin, kind]);
	const pending = new Map<string, OrganizationTable>();
	function index(row: OrganizationTable) {
		byId.set(row.id, row);
		const key = signature(row.name_local, row.name_latin, row.kind);
		const prior = exact.get(key);
		if (!prior || row.id < prior) exact.set(key, row.id);
		for (const [keys, key] of [
			[local, row.name_key_local],
			[latin, row.name_key_latin],
		] as const) {
			const previous = keys.get(key);
			if (key && (!previous || row.id < previous)) keys.set(key, row.id);
		}
	}
	const keys = people
		.flatMap(({ edit }) =>
			edit.identities.flatMap(({ organization: name }) => [
				organizationKey(name.local),
				organizationKey(name.latin),
			]),
		)
		.filter(Boolean);
	const rows = await inChunks(keys, (part) =>
		tx
			.selectFrom("organization")
			.selectAll()
			.where("status", "=", "active")
			.where((eb) => eb.or([eb("name_key_local", "in", part), eb("name_key_latin", "in", part)]))
			.execute(),
	);
	for (const row of rows) index(row);
	function resolve(
		{ organization: name, organizationKind: kind }: IdentityEdit,
		change: ChangeContext,
		native: boolean,
	) {
		if (isEmptyBilingual(name)) return null;
		const left = local.get(organizationKey(name.local));
		const right = latin.get(organizationKey(name.latin));
		const id = native
			? exact.get(signature(name.local, name.latin, kind))
			: left && (!right || left < right)
				? left
				: right;
		const existing = id && byId.get(id);
		if (!existing) {
			const { row, entry } = newOrganization(at, { name, kind }, change);
			index(row);
			pending.set(row.id, row);
			changes.push(changeRow(at, entry));
			return row.id;
		}
		const fill = fillOrganization(at, existing, { name, kind }, change);
		if (fill) {
			const row = { ...existing, ...fill.columns };
			index(row);
			pending.set(row.id, row);
			changes.push(changeRow(at, fill.entry));
		}
		return existing.id;
	}
	async function flush() {
		for (const part of chunk([...pending.values()])) {
			await tx
				.insertInto("organization")
				.values(part)
				.onConflict((c) =>
					c.column("id").doUpdateSet((eb) => ({
						name_local: eb.ref("excluded.name_local"),
						name_latin: eb.ref("excluded.name_latin"),
						name_key_local: eb.ref("excluded.name_key_local"),
						name_key_latin: eb.ref("excluded.name_key_latin"),
						kind: eb.ref("excluded.kind"),
						search_text: eb.ref("excluded.search_text"),
						updated_at: eb.ref("excluded.updated_at"),
					})),
				)
				.execute();
		}
		await refreshOrganizationMembers(
			tx,
			at,
			rows.filter((row) => pending.has(row.id)).map((row) => row.id),
		);
	}
	return { resolve, byId, flush };
}

/** Only for newly parsed address-book contacts, which cannot link existing cards, faces or roles. */
export async function insertImportPeople(
	tx: Tx,
	people: NewPerson[],
	newTags: TagTable[],
	at: string,
	actor: string,
	region: CountryCode,
) {
	const persons: PersonTable[] = [];
	const buildSearch: Array<() => void> = [];
	const roles: IdentityTable[] = [];
	const titles: IdentityTitleTable[] = [];
	const contacts: ContactPointTable[] = [];
	const links: PersonTagTable[] = [];
	const changes: ChangeLogTable[] = [];
	for (const part of chunk(newTags)) await tx.insertInto("tag").values(part).execute();
	await orderTags(tx, people);
	const orgs = await organizations(tx, people, at, changes);
	for (const { edit, personId: id, tags, native } of people) {
		const change = { groupId: newId(), actor };
		const person: PersonTable = {
			client_key: null,
			client_key_hash: null,
			id,
			...personValues(edit, at),
			status: "active",
			merged_into: null,
			search_text: "",
			created_at: at,
		};
		const personRoles: IdentityTable[] = [];
		const personTitles: IdentityTitleTable[] = [];
		const points: ContactPointTable[] = [];
		const source = { source_card_id: null, created_at: at };
		function addContacts(rows: ContactEdit[], identityId: string | null) {
			for (const [i, row] of rows.entries())
				points.push({
					id: newId(),
					person_id: id,
					...contactValues(row, identityId, i, at, region),
					...source,
				});
		}
		for (const [index, role] of edit.identities.entries()) {
			const organizationId = orgs.resolve(role, change, native);
			const identityId = newId();
			personRoles.push({
				id: identityId,
				person_id: id,
				...identityValues(role, organizationId, index, at),
				...source,
			});
			for (const [i, title] of role.titles.entries())
				personTitles.push({ id: newId(), ...titleValues(title, identityId, i, at), ...source });
			addContacts(role.contacts, identityId);
		}
		addContacts(edit.contacts, null);
		for (const tag of tags)
			links.push({ person_id: id, tag_id: tag.id, source: tag.source, created_at: at });
		// A later row can fill a shared name. Search uses its final spelling, while the log
		// below records the organization as it was at this point in the import.
		buildSearch.push(() => {
			const fields = personFields(
				person,
				personRoles,
				orgs.byId,
				groupBy(personTitles, (row) => row.identity_id),
				points,
				tags,
				new Map(),
			);
			person.search_text = personSearchText({ ...fields, cards: [] }, []);
		});
		const after = snapshotFromRows(person, personRoles, orgs.byId, personTitles, points, tags, []);
		changes.push(
			changeRow(at, { ...change, entityType: "person", entityId: id, action: "import", after }),
		);
		persons.push(person);
		roles.push(...personRoles);
		titles.push(...personTitles);
		contacts.push(...points);
	}
	await orgs.flush();
	for (const build of buildSearch) build();
	// Bound each statement independently: a single person can supply many roles and contacts.
	for (const part of chunk(persons)) await tx.insertInto("person").values(part).execute();
	for (const part of chunk(roles)) await tx.insertInto("identity").values(part).execute();
	for (const part of chunk(titles)) await tx.insertInto("identity_title").values(part).execute();
	for (const part of chunk(contacts)) await tx.insertInto("contact_point").values(part).execute();
	for (const part of chunk(links)) await tx.insertInto("person_tag").values(part).execute();
	for (const part of chunk(changes)) await tx.insertInto("change_log").values(part).execute();
}
