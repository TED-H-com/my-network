import { mkdirSync } from "node:fs";
import { join } from "node:path";
import SqliteDatabase from "better-sqlite3";
import { Kysely, SqliteDialect, sql, WithSchemaPlugin } from "kysely";
import { Migrator } from "kysely/migration";
import pg from "pg";
import { AppError } from "../../shared/errors.ts";
import type { AppConfig } from "../config.ts";
import { buildMigrations } from "./migrations.ts";
import {
	PostgresColumnTypesPlugin,
	postgresTypes,
	SchemaPostgresDialect,
	StorableTextPlugin,
} from "./postgres.ts";
import type { Database, Db, SqlDialect } from "./schema.ts";

export interface DatabaseHandle {
	db: Db;
	dialect: SqlDialect;
	/** Postgres schema that holds the tables. Null on SQLite. */
	schema: string | null;
	/** Human-readable location for `doctor` and the settings screen. Never contains a password. */
	location: string;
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
	const handle =
		config.backend === "supabase" && config.supabase !== null
			? await openPostgres(config.supabase.dbUrl, config.supabase.schema)
			: openSqlite(join(config.dataDir, "my-network.db"));
	if (options.migrate !== false) {
		try {
			await migrateToLatest(handle);
		} catch (error) {
			await handle.close();
			throw error;
		}
	}
	return handle;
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
	const db = new Kysely<Database>({
		dialect: new SqliteDialect({ database: sqlite }),
		plugins: [new StorableTextPlugin()],
	});
	return {
		db,
		dialect: "sqlite",
		schema: null,
		location: file,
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

export async function migrateToLatest(handle: DatabaseHandle): Promise<string[]> {
	const migrations = buildMigrations(handle.dialect);
	const migrator = new Migrator({
		// Postgres is told to store text and numbers the way SQLite does; see `postgres.ts`.
		db:
			handle.dialect === "postgres"
				? handle.db.withPlugin(new PostgresColumnTypesPlugin())
				: handle.db,
		provider: { getMigrations: async () => migrations },
		...(handle.schema === null ? {} : { migrationTableSchema: handle.schema }),
	});
	const { error, results } = await migrator.migrateToLatest();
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
