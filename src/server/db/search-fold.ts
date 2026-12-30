import { sql } from "kysely";
import { type Bilingual, matchKey, organizationKey } from "../../shared/bilingual.ts";
import type { Queryable } from "./schema.ts";
import { chunk } from "./util.ts";

// Bump whenever the fold, its dictionaries or the fields in search text change.
export const SEARCH_KEY_VERSION = 2;
export const SEARCH_KEY_OPENCC_VERSION = "1.4.2";

interface SearchReaders {
	organizationSearchText(name: Bilingual, website: string, note: string): string;
	personSearchRows(
		db: Queryable,
		ids: readonly string[],
	): Promise<
		{
			id: string;
			name: Bilingual;
			search_text: string;
			previous: string;
			previousKeys: Bilingual;
		}[]
	>;
}

// Three CASE expressions and one IN list use at most seven parameters per row.
const batchSize = 120;
// Reads take one IN list per table (chunk() in db/util.ts), so a page can be larger.
const readSize = 400;

export async function* batches(
	db: Queryable,
	table: "card" | "tag" | "organization" | "person",
	size = batchSize,
) {
	let after: string | undefined;
	for (;;) {
		let query = db.selectFrom(table).select("id").orderBy("id").limit(size);
		if (after !== undefined) query = query.where("id", ">", after);
		const rows = await query.execute();
		if (!rows.length) return;
		yield rows.map((row) => row.id);
		if (rows.length < size) return;
		after = rows.at(-1)?.id;
	}
}

// Only free-text kinds use the fold. The other kinds keep their own normalization.
async function* freeTextContacts(db: Queryable) {
	let after: string | undefined;
	for (;;) {
		let query = db
			.selectFrom("contact_point")
			.select(["id", "value", "value_latin", "normalized"])
			.where("kind", "in", ["address", "other"])
			.orderBy("id")
			.limit(readSize);
		if (after !== undefined) query = query.where("id", ">", after);
		const rows = await query.execute();
		if (!rows.length) return;
		yield rows;
		if (rows.length < readSize) return;
		after = rows.at(-1)?.id;
	}
}

export function byId<T extends { id: string }>(rows: T[], value: (row: T) => string) {
	const cases = rows.map((row) => sql`when ${row.id} then ${value(row)}`);
	return sql<string>`case id ${sql.join(cases, sql` `)} end`;
}

async function rebuildTagKeys(db: Queryable): Promise<number> {
	let count = 0;
	for await (const ids of batches(db, "tag")) {
		const tags = await db
			.selectFrom("tag")
			.selectAll()
			.where("id", "in", ids)
			.orderBy("id")
			.execute();
		// Two old spellings may now share a key. Keep both ids and every link, and respect
		// the original unique constraint. A newline cannot occur in a matchKey.
		const keys = tags.map((tag) => matchKey(tag.name));
		const taken = await db
			.selectFrom("tag")
			.select(["id", "category", "name_key"])
			.where("name_key", "in", keys)
			.execute();
		const owners = new Map(taken.map((tag) => [`${tag.category}\n${tag.name_key}`, tag.id]));
		const stale = tags.flatMap((tag) => {
			const key = matchKey(tag.name);
			const group = `${tag.category}\n${key}`;
			const owner = owners.get(group);
			let name_key = key;
			if (owner && owner !== tag.id) name_key = `${key}\n${tag.id}`;
			else owners.set(group, tag.id);
			return name_key === tag.name_key ? [] : [{ id: tag.id, name_key }];
		});
		count += tags.length;
		if (!stale.length) continue;
		await db
			.updateTable("tag")
			.set({ name_key: byId(stale, (tag) => tag.name_key) })
			.where(
				"id",
				"in",
				stale.map((tag) => tag.id),
			)
			.execute();
	}
	return count;
}

async function rebuildContactPointKeys(db: Queryable): Promise<number> {
	let count = 0;
	for await (const rows of freeTextContacts(db)) {
		count += rows.length;
		const stale = rows.flatMap((row) => {
			const normalized = matchKey(row.value || row.value_latin);
			return normalized === row.normalized ? [] : [{ id: row.id, normalized }];
		});
		for (const part of chunk(stale, batchSize)) {
			await db
				.updateTable("contact_point")
				.set({ normalized: byId(part, (row) => row.normalized) })
				.where(
					"id",
					"in",
					part.map((row) => row.id),
				)
				.execute();
		}
	}
	return count;
}

async function rebuildOrganizationKeys(
	db: Queryable,
	organizationSearchText: SearchReaders["organizationSearchText"],
): Promise<number> {
	let count = 0;
	for await (const ids of batches(db, "organization")) {
		const rows = await db.selectFrom("organization").selectAll().where("id", "in", ids).execute();
		count += rows.length;
		const stale = rows.flatMap((row) => {
			const next = {
				id: row.id,
				name_key_local: organizationKey(row.name_local),
				name_key_latin: organizationKey(row.name_latin),
				search_text: organizationSearchText(
					{ local: row.name_local, latin: row.name_latin },
					row.website,
					row.note,
				),
			};
			return next.name_key_local === row.name_key_local &&
				next.name_key_latin === row.name_key_latin &&
				next.search_text === row.search_text
				? []
				: [next];
		});
		if (!stale.length) continue;
		await db
			.updateTable("organization")
			.set({
				name_key_local: byId(stale, (row) => row.name_key_local),
				name_key_latin: byId(stale, (row) => row.name_key_latin),
				search_text: byId(stale, (row) => row.search_text),
			})
			.where(
				"id",
				"in",
				stale.map((row) => row.id),
			)
			.execute();
	}
	return count;
}

async function rebuildPersonKeys(
	db: Queryable,
	personSearchRows: SearchReaders["personSearchRows"],
): Promise<number> {
	let count = 0;
	for await (const ids of batches(db, "person", readSize)) {
		const rows = await personSearchRows(db, ids);
		count += rows.length;
		const stale = rows.flatMap((row) => {
			const next = {
				id: row.id,
				name_key_local: matchKey(row.name.local),
				name_key_latin: matchKey(row.name.latin),
				search_text: row.search_text,
			};
			return next.name_key_local === row.previousKeys.local &&
				next.name_key_latin === row.previousKeys.latin &&
				next.search_text === row.previous
				? []
				: [next];
		});
		for (const part of chunk(stale, batchSize)) {
			await db
				.updateTable("person")
				.set({
					name_key_local: byId(part, (row) => row.name_key_local),
					name_key_latin: byId(part, (row) => row.name_key_latin),
					search_text: byId(part, (row) => row.search_text),
				})
				.where(
					"id",
					"in",
					part.map((row) => row.id),
				)
				.execute();
		}
	}
	return count;
}

/**
 * Upgrade derived fields only, including archived and merged records. A restore rebuilds
 * every key, so rows whose keys are already current are not written again.
 */
export async function rebuildSearchKeys(
	db: Queryable,
	{ organizationSearchText, personSearchRows }: SearchReaders,
): Promise<number> {
	const tags = await rebuildTagKeys(db);
	const contacts = await rebuildContactPointKeys(db);
	const organizations = await rebuildOrganizationKeys(db, organizationSearchText);
	const people = await rebuildPersonKeys(db, personSearchRows);
	return tags + contacts + organizations + people;
}
