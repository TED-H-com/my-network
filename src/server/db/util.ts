import { PostgresAdapter, type RawBuilder, sql } from "kysely";
import type { Queryable } from "./schema.ts";

/** Splits a list so that an `IN (...)` never exceeds what either database accepts as parameters. */
export function chunk<T>(items: readonly T[], size = 400): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/** Runs a query once per chunk of ids and concatenates the rows. */
export async function inChunks<Id, Row>(
	ids: readonly Id[],
	run: (part: Id[]) => Promise<Row[]>,
): Promise<Row[]> {
	const rows: Row[] = [];
	for (const part of chunk([...new Set(ids)])) rows.push(...(await run(part)));
	return rows;
}

/** `%term%` with the LIKE wildcards in `term` escaped, to be used with `likeEscaped`. */
export function containsPattern(term: string): string {
	return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * `column LIKE pattern ESCAPE '\'`, spelled the same way for SQLite and Postgres. The two differ
 * on letter case (SQLite ignores it for ASCII, Postgres never does), so both sides have to be
 * folded already, as the `search_text` columns and the terms of a search are.
 */
export function likeEscaped(column: string, pattern: string): RawBuilder<boolean> {
	return sql<boolean>`${sql.ref(column)} like ${pattern} escape '\\'`;
}

export function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
	const map = new Map<K, T[]>();
	for (const item of items) {
		const k = key(item);
		const list = map.get(k);
		if (list === undefined) map.set(k, [item]);
		else list.push(item);
	}
	return map;
}

export const flag = (value: boolean): 0 | 1 => (value ? 1 : 0);

/**
 * Whether a handle talks to Postgres, for the rare statement that has to be spelled for one
 * database in a place that has no `AppContext` to ask.
 */
export function isPostgres(db: Queryable): boolean {
	return db.getExecutor().adapter instanceof PostgresAdapter;
}
