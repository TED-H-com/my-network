import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import SqliteDatabase from "better-sqlite3";
import { Kysely, SqliteDialect, sql, WithSchemaPlugin } from "kysely";
import { Migrator } from "kysely/migration";
import pg from "pg";
import { AppError } from "../../shared/errors.ts";
import { sha256Hex } from "../blobs/store.ts";
import type { AppConfig } from "../config.ts";
import { startupPhase } from "../startup.ts";
import { buildMigrations } from "./migrations.ts";
import {
	PostgresColumnTypesPlugin,
	postgresTypes,
	SchemaPostgresDialect,
	StorableTextPlugin,
} from "./postgres.ts";
import type { Database, Db, SqlDialect, Tx } from "./schema.ts";
import { startupTransaction } from "./util.ts";

export interface DatabaseHandle {
	db: Db;
	dialect: SqlDialect;
	/** Postgres schema that holds the tables. Null on SQLite. */
	schema: string | null;
	/** Human-readable location for `doctor` and the settings screen. Never contains a password. */
	location: string;
	/** A consistent view for the whole read, scoped to the callback. */
	withSnapshot<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
	/** A separate, initially unmigrated database on this same backend, scoped to the callback. */
	withStaging<T>(work: (stage: DatabaseHandle) => Promise<T>): Promise<T>;
	close(): Promise<void>;
}

export interface OpenOptions {
	/** Run pending migrations before returning. Default true. */
	migrate?: boolean;
}

/** Opens the database the configuration points at and brings its schema up to date. */
export async function openDatabase(
	config: Pick<AppConfig, "backend" | "dataDir" | "supabase">,
	options: OpenOptions = {},
): Promise<DatabaseHandle> {
	startupPhase("opening database");
	const handle =
		config.backend === "supabase" && config.supabase !== null
			? await openPostgres(config.supabase.dbUrl, config.supabase.schema)
			: openSqlite(join(config.dataDir, "my-network.db"));
	if (options.migrate !== false) {
		try {
			startupPhase("running migrations");
			await migrateToLatest(handle);
			startupPhase("initializing runtime services");
		} catch (error) {
			await handle.close();
			throw error;
		}
	}
	return handle;
}

function sqliteDb(sqlite: SqliteDatabase.Database) {
	// The snapshot and writer compare draft bytes without returning a page of large JSON strings.
	sqlite.function("mn_sha256", { deterministic: true, directOnly: true }, (bytes: Buffer | null) =>
		bytes === null ? null : sha256Hex(bytes),
	);
	return new Kysely<Database>({
		dialect: new SqliteDialect({ database: sqlite }),
		plugins: [new StorableTextPlugin()],
	});
}

export function openSqlite(file: string): DatabaseHandle {
	if (file !== ":memory:") mkdirSync(join(file, ".."), { recursive: true });
	const sqlite = new SqliteDatabase(file);
	// WAL lets the web UI read while a background job writes. NORMAL is durable against process
	// crashes and loses at most the last transaction on power loss, the usual choice with WAL.
	sqlite.pragma("journal_mode = WAL");
	sqlite.pragma("synchronous = NORMAL");
	sqlite.pragma("foreign_keys = ON");
	sqlite.pragma("busy_timeout = 5000");
	const db = sqliteDb(sqlite);
	return {
		db,
		dialect: "sqlite",
		schema: null,
		location: file,
		async withSnapshot(work) {
			// A private in-memory database has no second connection. Keep sharing its queue.
			if (sqlite.memory) return db.transaction().execute(work);
			// In WAL mode the first SELECT pins a snapshot until the read transaction
			// ends. A separate connection leaves the live connection free to write.
			const connection = new SqliteDatabase(file, { readonly: true });
			// A WAL reader rarely waits, but recovery or a checkpoint restart can make it.
			connection.pragma("busy_timeout = 5000");
			const reader = sqliteDb(connection);
			try {
				return await reader.transaction().execute(work);
			} finally {
				await reader.destroy();
			}
		},
		async withStaging(work) {
			// Table data can dwarf the compressed ZIP. Keep it and any WAL files together
			// in a private directory beside the live file, with the same disk budget.
			const dir = await mkdtemp(join(dirname(file), "mn-restore-"));
			try {
				const path = join(dir, "stage.db");
				await writeFile(path, "", { flag: "wx", mode: 0o600 });
				const stage = openSqlite(path);
				try {
					return await work(stage);
				} finally {
					await stage.close();
				}
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
		close: () => db.destroy(),
	};
}

export async function openPostgres(
	connectionString: string,
	schema: string,
): Promise<DatabaseHandle> {
	const pool = new pg.Pool({
		connectionString,
		max: 10,
		idleTimeoutMillis: 30_000,
		connectionTimeoutMillis: 10_000,
		types: postgresTypes,
	});
	// An idle client that loses its connection must not crash the process; the pool replaces it.
	pool.on("error", () => {});
	const db = new Kysely<Database>({
		dialect: new SchemaPostgresDialect({ pool }, schema),
		plugins: [new WithSchemaPlugin(schema), new StorableTextPlugin()],
	});
	try {
		await sql`create schema if not exists ${sql.id(schema)}`.execute(db);
	} catch (error) {
		await db.destroy();
		throw new AppError("upstream_failed", "Cannot reach the Postgres database", { cause: error });
	}
	return {
		db,
		dialect: "postgres",
		schema,
		location: `${safeUrl(connectionString)} (schema ${schema})`,
		// READ ONLY skips the writer lock. REPEATABLE READ keeps every page of
		// every table on the same snapshot even as other transactions commit.
		withSnapshot: (work) =>
			db
				.transaction()
				.setIsolationLevel("repeatable read")
				.setAccessMode("read only")
				.execute(work),
		async withStaging(work) {
			const name = `mn_restore_${randomBytes(16).toString("hex")}`;
			// Only drop a schema we created exclusively. Use the live connection for
			// cleanup even if opening the staging pool fails.
			await sql`create schema ${sql.id(name)}`.execute(db);
			try {
				const stage = await openPostgres(connectionString, name);
				try {
					return await work(stage);
				} finally {
					await stage.close();
				}
			} finally {
				await sql`drop schema ${sql.id(name)} cascade`.execute(db);
			}
		},
		close: () => db.destroy(),
	};
}

function safeUrl(connectionString: string): string {
	try {
		const url = new URL(connectionString);
		return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname}`;
	} catch {
		return "postgres";
	}
}

export function schemaVersion(dialect: SqlDialect): string {
	const latest = Object.keys(buildMigrations(dialect)).sort().at(-1);
	if (!latest) throw new AppError("internal", "No database migrations found");
	return latest;
}

export function migrateToLatest(handle: DatabaseHandle): Promise<string[]> {
	return migrateTo(handle);
}

function migratorFor(handle: DatabaseHandle) {
	const migrations = buildMigrations(handle.dialect);
	return new Migrator({
		// Postgres is told to store text and numbers the way SQLite does; see `postgres.ts`.
		db:
			handle.dialect === "postgres"
				? handle.db.withPlugin(new PostgresColumnTypesPlugin())
				: handle.db,
		provider: { getMigrations: async () => migrations },
		...(handle.schema === null ? {} : { migrationTableSchema: handle.schema }),
	});
}

export async function migrateTo(handle: DatabaseHandle, version?: string): Promise<string[]> {
	const migrator = migratorFor(handle);
	// Kysely's SQLite migration lock only covers one connection. If an upgrade
	// is pending, have the migrator re-read its history under the file's writer
	// lock. Still let it validate the history on a fully migrated database.
	if (
		handle.dialect === "sqlite" &&
		(version !== undefined ||
			(await migrator.getMigrations()).some((migration) => !migration.executedAt))
	) {
		return startupTransaction(handle.db, (db) =>
			runMigrations(migratorFor({ ...handle, db }), version),
		);
	}
	return runMigrations(migrator, version);
}

async function runMigrations(migrator: Migrator, version?: string): Promise<string[]> {
	const { error, results } =
		version === undefined ? await migrator.migrateToLatest() : await migrator.migrateTo(version);
	if (error !== undefined) {
		const failed = results?.find((result) => result.status === "Error")?.migrationName;
		throw new AppError(
			"internal",
			`Database migration failed${failed === undefined ? "" : ` at ${failed}`}`,
			{ cause: error },
		);
	}
	return (results ?? []).map((result) => result.migrationName);
}
