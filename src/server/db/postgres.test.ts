import { sql } from "kysely";
import { DEFAULT_MIGRATION_TABLE } from "kysely/migration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { type DatabaseHandle, migrateToLatest } from "./connect.ts";
import { buildMigrations } from "./migrations.ts";

const KYSELY_LOCK = 3853314791062309107n;
const migrations = Object.keys(buildMigrations("postgres")).sort();
// pg_locks splits a bigint advisory key into its high and low halves. Keep all 64 bits.
const advisoryKey = sql`((classid::bigint << 32) | objid::bigint)`;

// At the history read the session owns both the migration lock and the transaction's writer lock.
async function pauseAtHistory(
	handle: DatabaseHandle,
	inspect: (pid: number, resume: () => void) => Promise<void>,
) {
	return handle.db.connection().execute(async (db) => {
		const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
		expect.assert(rows[0]);
		const hold = new Hold(readsTable(DEFAULT_MIGRATION_TABLE));
		const migrating = migrateToLatest({ ...handle, db: db.withPlugin(hold) });
		try {
			await expect(Promise.race([hold.reached, migrating])).resolves.toBeUndefined();
			await inspect(rows[0].pid, hold.release);
		} finally {
			hold.release();
			await migrating;
		}
		const remaining = await sql`
			select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()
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

	it("makes a second migration wait on the same schema's lock and apply nothing twice", async () => {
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
				try {
					await expect.poll(waiting, { timeout: 3000 }).toEqual([{ scoped: true }]);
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
		const inspect = async (pid: number) => {
			const { rows } = await sql<{ key: string }>`
				select ${advisoryKey}::text as key
				from pg_locks where locktype = 'advisory' and granted and pid = ${pid}
			`.execute(runtime.ctx.db);
			expect(rows).toHaveLength(2);
			for (const row of rows) keys.add(row.key);
		};
		await pauseAtHistory(runtime.database, inspect);
		await runtime.database.withStaging((stage) => pauseAtHistory(stage, inspect));
		expect(keys.size).toBe(4);
	});
});
