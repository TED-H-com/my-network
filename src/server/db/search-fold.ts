import { sql } from "kysely";
import { type Bilingual, matchKey, organizationKey } from "../../shared/bilingual.ts";
import type { Queryable } from "./schema.ts";

// Bump whenever the fold, its dictionaries or the fields in search text change.
export const SEARCH_KEY_VERSION = 1;
export const SEARCH_KEY_OPENCC_VERSION = "1.4.2";

interface SearchReaders {
	organizationSearchText(name: Bilingual, website: string, note: string): string;
	personSearchRows(
		db: Queryable,
		ids: readonly string[],
	): Promise<{ id: string; name: Bilingual; search_text: string }[]>;
}

// Three CASE expressions and one IN list use at most seven parameters per row.
const batchSize = 120;

async function* batches(db: Queryable, table: "tag" | "contact_point" | "organization" | "person") {
	let after: string | undefined;
	for (;;) {
		let query = db.selectFrom(table).select("id").orderBy("id").limit(batchSize);
		if (after !== undefined) query = query.where("id", ">", after);
		const rows = await query.execute();
		if (!rows.length) return;
		yield rows.map((row) => row.id);
		if (rows.length < batchSize) return;
		after = rows.at(-1)?.id;
	}
}

export function byId<T extends { id: string }>(rows: T[], value: (row: T) => string) {
	const cases = rows.map((row) => sql`when ${row.id} then ${value(row)}`);
	return sql<string>`case id ${sql.join(cases, sql` `)} end`;
}

/** Upgrade derived fields only, including archived and merged records. */
export async function rebuildSearchKeys(
	db: Queryable,
	{ organizationSearchText, personSearchRows }: SearchReaders,
): Promise<number> {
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
		const name_key = byId(tags, (tag) => {
			const key = matchKey(tag.name);
			const group = `${tag.category}\n${key}`;
			const owner = owners.get(group);
			if (owner && owner !== tag.id) return `${key}\n${tag.id}`;
			owners.set(group, tag.id);
			return key;
		});
		count += tags.length;
		await db.updateTable("tag").set({ name_key }).where("id", "in", ids).execute();
	}

	for await (const ids of batches(db, "contact_point")) {
		const rows = await db
			.selectFrom("contact_point")
			.select(["id", "value", "value_latin"])
			.where("id", "in", ids)
			.where("kind", "in", ["address", "other"])
			.execute();
		if (!rows.length) continue;
		count += rows.length;
		await db
			.updateTable("contact_point")
			.set({ normalized: byId(rows, (row) => matchKey(row.value || row.value_latin)) })
			.where(
				"id",
				"in",
				rows.map((row) => row.id),
			)
			.execute();
	}

	for await (const ids of batches(db, "organization")) {
		const rows = await db.selectFrom("organization").selectAll().where("id", "in", ids).execute();
		count += rows.length;
		await db
			.updateTable("organization")
			.set({
				name_key_local: byId(rows, (row) => organizationKey(row.name_local)),
				name_key_latin: byId(rows, (row) => organizationKey(row.name_latin)),
				search_text: byId(rows, (row) =>
					organizationSearchText(
						{ local: row.name_local, latin: row.name_latin },
						row.website,
						row.note,
					),
				),
			})
			.where("id", "in", ids)
			.execute();
	}

	for await (const ids of batches(db, "person")) {
		const rows = await personSearchRows(db, ids);
		count += rows.length;
		await db
			.updateTable("person")
			.set({
				name_key_local: byId(rows, (row) => matchKey(row.name.local)),
				name_key_latin: byId(rows, (row) => matchKey(row.name.latin)),
				search_text: byId(rows, (row) => row.search_text),
			})
			.where("id", "in", ids)
			.execute();
	}
	return count;
}
