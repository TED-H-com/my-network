import { sql } from "kysely";
import { DEFAULT_MIGRATION_LOCK_TABLE, DEFAULT_MIGRATION_TABLE } from "kysely/migration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { Hold, Rendezvous, readsTable } from "../../../test/helpers/staging.ts";
import { type DatabaseHandle, migrateToLatest } from "./connect.ts";
import { buildMigrations } from "./migrations.ts";

const KYSELY_LOCK = 3853314791062309107n;
const migrations = Object.keys(buildMigrations("postgres")).sort();
// pg_locks splits a bigint advisory key into its high and low halves. Keep all 64 bits.
const advisoryKey = sql`((classid::bigint << 32) | objid::bigint)`;

// At the history read the transaction owns both the migration and writer locks.
async function pauseAtHistory(
	handle: DatabaseHandle,
	inspect: (pid: number, resume: () => void, keys: string[]) => Promise<void>,
) {
	return handle.db.connection().execute(async (db) => {
		const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
		expect.assert(rows[0]);
		const hold = new Hold(readsTable(DEFAULT_MIGRATION_TABLE));
		const migrating = migrateToLatest({ ...handle, db: db.withPlugin(hold) });
		let keys: string[];
		try {
			await expect(Promise.race([hold.reached, migrating])).resolves.toBeUndefined();
			const held = await sql<{ key: string }>`
				select ${advisoryKey}::text as key from pg_locks
				where locktype = 'advisory' and granted and pid = ${rows[0].pid}
			`.execute(handle.db);
			keys = held.rows.map((row) => row.key);
			expect(keys).toHaveLength(2);
			await inspect(rows[0].pid, hold.release, keys);
		} finally {
			hold.release();
			await migrating;
		}
		const remaining = await sql`
			select pid from pg_locks where locktype = 'advisory'
				and (pid = pg_backend_pid() or ${advisoryKey} = any(${keys}::bigint[]))
		`.execute(db);
		expect(remaining.rows).toEqual([]);
		return migrating;
	});
}

describe.skipIf(TEST_DIALECT !== "postgres")("Postgres migration locks", () => {
	let runtime: TestRuntime;

	beforeEach(async () => {
		runtime = await createTestRuntime();
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("leaves neither key on any backend when the pooler switches sessions for release", async () => {
		const { db } = runtime.database;
		const adapter = db.getExecutor().adapter;
		const release = adapter.releaseMigrationLock.bind(adapter);
		await db.connection().execute(async (other) => {
			using switched = vi
				.spyOn(adapter, "releaseMigrationLock")
				.mockImplementation((_db, options) => release(other, options));
			expect(await pauseAtHistory(runtime.database, async () => {})).toEqual([]);
			expect(switched).toHaveBeenCalledOnce();
		});
	});

	it("records one history when two first starts race to create the migration tables", async () => {
		await runtime.database.withStaging(async (stage) => {
			const meet = new Rendezvous(readsTable(DEFAULT_MIGRATION_LOCK_TABLE));
			const start = () => migrateToLatest({ ...stage, db: stage.db.withPlugin(meet) });
			const runs = await Promise.all([start(), start()]);
			expect(runs).toEqual(expect.arrayContaining([migrations, []]));
			expect.assert(stage.schema);
			const { rows } = await sql<{ name: string }>`
				select name from ${sql.id(stage.schema, DEFAULT_MIGRATION_TABLE)} order by name
			`.execute(stage.db);
			expect(rows.map((row) => row.name)).toEqual(migrations);
		});
	});

	it("migrates another schema while the first is paused at its history read", async () => {
		await runtime.database.withStaging(async (stage) => {
			await pauseAtHistory(runtime.database, async () => {
				await stage.db.connection().execute(async (db) => {
					await sql`set statement_timeout = '3s'`.execute(db);
					expect(await migrateToLatest({ ...stage, db })).toEqual(migrations);
				});
			});
		});
	});

	it("migrates a fresh schema while another session holds Kysely's database-wide lock", async () => {
		await runtime.database.withStaging(async (stage) => {
			await runtime.ctx.db.transaction().execute(async (tx) => {
				await sql`select pg_advisory_xact_lock(${KYSELY_LOCK})`.execute(tx);
				await stage.db.connection().execute(async (db) => {
					// Bound the wait even if the migrator sets its own one-hour lock timeout.
					await sql`set statement_timeout = '3s'`.execute(db);
					expect(await migrateToLatest({ ...stage, db })).toEqual(migrations);
				});
			});
		});
	});

	it("makes a second migration wait on the same schema's lock and apply nothing twice", async ({
		signal,
	}) => {
		await runtime.database.withStaging(async (stage) => {
			const first = await pauseAtHistory(stage, async (pid, resume) => {
				const waiting = async () => {
					const { rows } = await sql`
						select ${advisoryKey} <> ${KYSELY_LOCK} as scoped
						from pg_locks where locktype = 'advisory' and not granted
							and ${pid} = any(pg_blocking_pids(pid))
					`.execute(runtime.ctx.db);
					return rows;
				};
				const second = migrateToLatest(stage);
				// Postgres exposes the wait only once the other backend requests the lock.
				// Each query yields to that backend. Stop if it finishes without blocking.
				let settled = false;
				const finished = () => {
					settled = true;
				};
				void second.then(finished, finished);
				try {
					let rows = await waiting();
					while (rows.length === 0 && !settled && !signal.aborted) rows = await waiting();
					expect(rows).toEqual([{ scoped: true }]);
				} finally {
					resume();
					expect(await second).toEqual([]);
				}
			});
			expect(first).toEqual(migrations);
		});
	});

	it("uses distinct migration and writer keys in each of two schemas", async () => {
		const keys = new Set<string>();
		const inspect = async (_pid: number, _resume: () => void, held: string[]) => {
			for (const key of held) keys.add(key);
		};
		await pauseAtHistory(runtime.database, inspect);
		await runtime.database.withStaging((stage) => pauseAtHistory(stage, inspect));
		expect(keys.size).toBe(4);
	});
});
