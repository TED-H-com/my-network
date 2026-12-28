import { setTimeout as delay } from "node:timers/promises";
import { PostgresAdapter, type RawBuilder, sql } from "kysely";
import type { Db, Queryable } from "./schema.ts";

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
	// A loop, because a chunk can return more rows than a call accepts as arguments.
	for (const part of chunk([...new Set(ids)])) for (const row of await run(part)) rows.push(row);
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

/**
 * A short read that has to see one state, such as a page and the operation it offers to undo.
 * Postgres reads one snapshot without the writer lock. SQLite reads inside a deferred
 * transaction on the shared connection; `withSnapshot` opens a second connection, which suits
 * a long backup but costs a request more than the read itself.
 */
export function readTransaction<T>(db: Db, work: (tx: Db) => Promise<T>): Promise<T> {
	return db.transaction().setAccessMode("read only").execute(work);
}

/** For requests and background jobs. Wait at most one SQLite busy timeout before reading. */
export function writeTransaction<T>(db: Db, work: (tx: Db) => Promise<T>): Promise<T> {
	return lockBeforeReading(db, work, "bounded");
}

/** Only before serving requests. Wait out even a large rebuild in another process. */
export function startupTransaction<T>(db: Db, work: (tx: Db) => Promise<T>): Promise<T> {
	return lockBeforeReading(db, work, "unlimited");
}

// Postgres takes the installation's advisory lock at BEGIN. SQLite's default BEGIN is
// deferred, and two processes cannot both upgrade their read snapshots to writers.
async function lockBeforeReading<T>(
	db: Db,
	work: (tx: Db) => Promise<T>,
	wait: "bounded" | "unlimited",
): Promise<T> {
	if (isPostgres(db)) return db.transaction().execute(work);
	return db.connection().execute(async (connection) => {
		for (;;) {
			try {
				await sql`begin immediate`.execute(connection);
				break;
			} catch (error) {
				if (wait === "bounded" || (error as NodeJS.ErrnoException).code !== "SQLITE_BUSY")
					throw error;
				await delay(50);
			}
		}
		try {
			const result = await work(connection);
			await sql`commit`.execute(connection);
			return result;
		} catch (error) {
			await sql`rollback`.execute(connection);
			throw error;
		}
	});
}
