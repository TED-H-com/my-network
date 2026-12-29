import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import {
	type AppRuntime,
	createRuntime,
	type RuntimeOverrides,
} from "../../src/server/bootstrap.ts";
import { type AppConfig, loadConfig } from "../../src/server/config.ts";
import {
	type DatabaseHandle,
	migrateToLatest,
	openPostgres,
	openSqlite,
} from "../../src/server/db/connect.ts";
import type { SqlDialect } from "../../src/server/db/schema.ts";
import { AnyOrder, type Hold } from "./staging.ts";

/**
 * `MYNETWORK_TEST_PG_URL`: a Postgres connection string. When set, every test runtime keeps its
 * records in a schema of its own in that database instead of a SQLite file, so the whole suite
 * runs on the other dialect. Pictures stay files in the data directory either way.
 */
export const TEST_PG_URL: string | null = process.env.MYNETWORK_TEST_PG_URL?.trim() || null;

/** The dialect the suite runs on, for the few tests that are about one of them only. */
export const TEST_DIALECT: SqlDialect = TEST_PG_URL === null ? "sqlite" : "postgres";

/**
 * `MYNETWORK_TEST_ANY_ORDER=1`: every test runtime reads its records through `AnyOrder`, so rows
 * come in another order each time wherever a query asks for none. The whole suite run this way,
 * on either database, shows what leans on an order that no database promises.
 */
const TEST_ANY_ORDER = process.env.MYNETWORK_TEST_ANY_ORDER === "1";

export interface TestRuntime extends AppRuntime {
	config: AppConfig;
	dataDir: string;
	/**
	 * What opens this runtime's records besides `config`: nothing on SQLite, where the data
	 * directory says it all, the schema on Postgres. Pass it to `startServer` with the config.
	 */
	storage: RuntimeOverrides;
	/** Closes storage and deletes the temporary data directory. */
	dispose(): Promise<void>;
	/** Closes and reopens storage on the same data directory, as a restart would. */
	reopen(): Promise<TestRuntime>;
}

/**
 * The Postgres schema of a data directory. Named after the directory, whose name is random, so a
 * runtime opened again on the same directory finds the same records, as a restart would.
 */
export function testSchema(dataDir: string): string {
	return `mn_test_${createHash("sha256").update(dataDir).digest("hex").slice(0, 24)}`;
}

/** Brings a database the helper opened itself up to date, as `openDatabase` would have. */
async function migrated(handle: DatabaseHandle): Promise<DatabaseHandle> {
	try {
		await migrateToLatest(handle);
	} catch (error) {
		await handle.close();
		throw error;
	}
	return TEST_ANY_ORDER ? { ...handle, db: handle.db.withPlugin(new AnyOrder()) } : handle;
}

function postgresStorage(url: string, dataDir: string): RuntimeOverrides {
	return { database: async () => migrated(await openPostgres(url, testSchema(dataDir))) };
}

/** Nothing as a rule: the data directory says where the file is, and the runtime opens it. */
function sqliteStorage(dataDir: string): RuntimeOverrides {
	if (!TEST_ANY_ORDER) return {};
	return { database: () => migrated(openSqlite(join(dataDir, "my-network.db"))) };
}

/**
 * One more set of connections to the records of a runtime, as a second process running on the
 * same installation would hold. The caller closes it, before the runtime is disposed of.
 */
export async function openSecondDatabase(dataDir: string): Promise<DatabaseHandle> {
	return TEST_PG_URL === null
		? openSqlite(join(dataDir, "my-network.db"))
		: openPostgres(TEST_PG_URL, testSchema(dataDir));
}

/** Pause a real read on a second handle while the original handle commits a change. */
export async function duringRead<T>(
	runtime: TestRuntime,
	hold: Hold,
	read: (reader: TestRuntime) => Promise<T>,
	change: () => Promise<unknown>,
): Promise<T> {
	const reader = await openSecondDatabase(runtime.dataDir);
	try {
		const pending = read({ ...runtime, ctx: { ...runtime.ctx, db: reader.db.withPlugin(hold) } });
		try {
			await Promise.race([
				hold.reached,
				pending.then(() => {
					throw new Error("Read completed before the expected query");
				}),
			]);
			await change();
		} finally {
			hold.release();
		}
		return await pending;
	} finally {
		await reader.close();
	}
}

async function dropSchema(url: string, schema: string): Promise<void> {
	const client = new pg.Client({ connectionString: url });
	await client.connect();
	try {
		await client.query(`drop schema if exists "${schema}" cascade`);
	} finally {
		await client.end();
	}
}

/**
 * A real runtime on a fresh temporary directory: real SQLite file (or a real Postgres schema, see
 * `TEST_PG_URL`), real blob files. Nothing is mocked, so what a test observes is what a user's
 * installation would do.
 */
export async function createTestRuntime(
	env: Record<string, string | undefined> = {},
	overrides: RuntimeOverrides = {},
	existingDir?: string,
): Promise<TestRuntime> {
	const dataDir = existingDir ?? (await mkdtemp(join(tmpdir(), "mynetwork-test-")));
	const config = loadConfig(
		// `manual`: a test never fetches face models by itself. One that wants an engine passes it.
		{ MYNETWORK_LOG_LEVEL: "silent", MYNETWORK_FACE_MODELS: "manual", ...env },
		{ dataDir, port: 0, webDir: join(dataDir, "no-web-client") },
	);
	const storage =
		TEST_PG_URL === null ? sqliteStorage(dataDir) : postgresStorage(TEST_PG_URL, dataDir);
	const discard = async (): Promise<void> => {
		if (TEST_PG_URL !== null) await dropSchema(TEST_PG_URL, testSchema(dataDir));
		await rm(dataDir, { recursive: true, force: true });
	};
	let runtime: AppRuntime;
	try {
		runtime = await createRuntime(config, { ...storage, ...overrides });
	} catch (error) {
		// Nobody gets a runtime to dispose of, so what it had begun to create goes here. A runtime
		// that fails to open again leaves its records to the one that was opened first.
		if (existingDir === undefined) await discard();
		throw error;
	}
	return {
		...runtime,
		config,
		dataDir,
		storage,
		async dispose() {
			await runtime.close();
			await discard();
		},
		async reopen() {
			await runtime.close();
			return createTestRuntime(env, overrides, dataDir);
		},
	};
}
