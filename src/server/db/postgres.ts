import { createHash } from "node:crypto";
import {
	type ColumnDefinitionNode,
	CompiledQuery,
	type DatabaseConnection,
	type DatabaseIntrospector,
	type DatabaseMetadataOptions,
	DataTypeNode,
	type Driver,
	type Kysely,
	type KyselyPlugin,
	OperationNodeTransformer,
	type PluginTransformQueryArgs,
	type PluginTransformResultArgs,
	PostgresAdapter,
	PostgresDialect,
	type PostgresDialectConfig,
	PostgresDriver,
	PostgresIntrospector,
	PrimitiveValueListNode,
	type QueryId,
	type QueryResult,
	type RootOperationNode,
	type SchemaMetadata,
	sql,
	type TableMetadata,
	type TransactionSettings,
	type UnknownRow,
	type ValueNode,
} from "kysely";
import { DEFAULT_MIGRATION_LOCK_TABLE, DEFAULT_MIGRATION_TABLE } from "kysely/migration";
import pg from "pg";

/**
 * Where Postgres has to be told to behave like SQLite, so that the same queries give the same
 * answers on both: how numbers and text come back, what the migrations create, how transactions
 * take turns, and what the migrator gets to see of a database it shares with others. And the one
 * place where SQLite is held to what Postgres can store: `StorableTextPlugin`.
 */

/** Object id of `bigint`, the type of every `count(*)`. */
const INT8 = 20;

/**
 * `pg` hands 64-bit integers over as text, because not every one fits a JavaScript number. Ours
 * are counts of rows, which do, and the code that reads them expects numbers, as SQLite gives.
 * Set for this pool only: the process-wide parsers of `pg` belong to everyone who uses it.
 */
export const postgresTypes: pg.CustomTypesConfig = {
	getTypeParser: (oid, format) =>
		oid === INT8 && format !== "binary" ? Number : pg.types.getTypeParser(oid, format),
};

/**
 * The columns a migration declares, as Postgres must create them to store and compare what SQLite
 * does. The migrations are written once, in the types both databases know:
 *
 * - `text` becomes `text collate "C"`. Ids, timestamps, dates and keys are compared and sorted as
 *   text everywhere, and SQLite does that byte by byte. A Postgres database sorts by the rules of
 *   its locale instead (most of them ignore case and punctuation at first), which would order
 *   lists differently, move the pages of a cursor, and change the checksum of a backup.
 * - `real` becomes `double precision`: SQLite's `REAL` has eight bytes, Postgres's `real` four,
 *   and a number that went through four comes back changed.
 */
class PortableColumnTypes extends OperationNodeTransformer {
	protected override transformColumnDefinition(
		node: ColumnDefinitionNode,
		queryId?: QueryId,
	): ColumnDefinitionNode {
		const column = super.transformColumnDefinition(node, queryId);
		if (!DataTypeNode.is(column.dataType)) return column;
		switch (column.dataType.dataType) {
			case "text":
				return { ...column, dataType: sql`text collate "C"`.toOperationNode() };
			case "real":
				return { ...column, dataType: DataTypeNode.create("double precision") };
			default:
				return column;
		}
	}
}

/** Applies `PortableColumnTypes` to every statement of a migration. For Postgres only. */
export class PostgresColumnTypesPlugin implements KyselyPlugin {
	readonly #types = new PortableColumnTypes();

	transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
		return this.#types.transformNode(args.node, args.queryId);
	}

	async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
		return args.result;
	}
}

const NUL = "\u0000";

function storable(value: unknown): unknown {
	return typeof value === "string" && value.includes(NUL) ? value.replaceAll(NUL, "") : value;
}

class StorableText extends OperationNodeTransformer {
	protected override transformValue(node: ValueNode): ValueNode {
		const value = storable(node.value);
		return value === node.value ? node : { ...node, value };
	}

	protected override transformPrimitiveValueList(
		node: PrimitiveValueListNode,
	): PrimitiveValueListNode {
		return node.values.some((value) => storable(value) !== value)
			? PrimitiveValueListNode.create(node.values.map(storable))
			: node;
	}
}

/**
 * Drops U+0000 from every text value a statement carries, on both databases. Postgres refuses the
 * character in text outright, SQLite stores it, and a QR code or the answer of a model can contain
 * one: the same card would be kept by one installation and fail on the other. It means nothing in
 * anything kept here, so neither stores it, and what is stored, searched and backed up is the
 * same on both. Bytes are not text and pass untouched; JSON spells the character as an escape.
 */
export class StorableTextPlugin implements KyselyPlugin {
	readonly #text = new StorableText();

	transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
		return this.#text.transformNode(args.node, args.queryId);
	}

	async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
		return args.result;
	}
}

/**
 * How many digits beyond fifteen a server prints of a `double precision`. With none
 * (`extra_float_digits = 0`: the default before Postgres 12, and what Supabase configures to this
 * day) a score stored as 0.8299999833106995 is handed over as 0.829999983310699, which is not
 * what was stored, not what SQLite gives, and not what a backup of the same records taken on
 * SQLite holds. With three, every version prints a number that reads back as the one stored.
 */
const EXACT_FLOATS = "3";

/**
 * Asked of every new connection. It is the state of a session, the only one kept here, so it holds
 * for a connection of our own and for a pooler that gives each client a session. A pooler in
 * transaction mode keeps none: there the transactions still ask for themselves (see
 * `SerialTransactionsDriver`), and a single statement outside one may read a fraction rounded in
 * its sixteenth digit.
 */
const exactFloats = CompiledQuery.raw(`set extra_float_digits = ${EXACT_FLOATS}`);
const exactLocalFloats = CompiledQuery.raw(`set local extra_float_digits = ${EXACT_FLOATS}`);

interface ColumnRow {
	table: string;
	table_type: string;
	column: string;
	type: string;
	type_schema: string;
	not_null: boolean;
	has_default: boolean;
	comment: string | null;
	sequence: string | null;
}

/**
 * Describes the tables of one schema: ours. Kysely's own introspector reads every schema of the
 * database, which is slow on a Supabase database (it carries a dozen schemas of its own), returns
 * tables that are not ours, and fails outright when somebody else drops a schema while it looks,
 * because it resolves each schema by name a second time. The migrator asks on every start.
 */
class SchemaIntrospector implements DatabaseIntrospector {
	readonly #db: Kysely<unknown>;
	readonly #schema: string;

	constructor(db: Kysely<unknown>, schema: string) {
		this.#db = db;
		this.#schema = schema;
	}

	getSchemas(): Promise<SchemaMetadata[]> {
		return new PostgresIntrospector(this.#db).getSchemas();
	}

	async getTables(
		options: DatabaseMetadataOptions = { withInternalKyselyTables: false },
	): Promise<TableMetadata[]> {
		const { rows } = await sql<ColumnRow>`
			select
				c.relname as "table",
				c.relkind as table_type,
				a.attname as "column",
				typ.typname as type,
				dtns.nspname as type_schema,
				a.attnotnull as not_null,
				a.atthasdef as has_default,
				col_description(a.attrelid, a.attnum) as comment,
				pg_get_serial_sequence(a.attrelid::regclass::text, a.attname) as sequence
			from pg_catalog.pg_attribute as a
			inner join pg_catalog.pg_class as c on c.oid = a.attrelid
			inner join pg_catalog.pg_namespace as ns on ns.oid = c.relnamespace
			inner join pg_catalog.pg_type as typ on typ.oid = a.atttypid
			inner join pg_catalog.pg_namespace as dtns on dtns.oid = typ.typnamespace
			where ns.nspname = ${this.#schema}
				and c.relkind in ('r', 'v', 'p', 'f')
				and a.attnum >= 0
				and not a.attisdropped
			order by c.relname, a.attnum
		`.execute(this.#db);

		const tables = new Map<string, TableMetadata>();
		for (const row of rows) {
			if (
				!options.withInternalKyselyTables &&
				(row.table === DEFAULT_MIGRATION_TABLE || row.table === DEFAULT_MIGRATION_LOCK_TABLE)
			) {
				continue;
			}
			let table = tables.get(row.table);
			if (table === undefined) {
				table = {
					name: row.table,
					schema: this.#schema,
					isView: row.table_type === "v",
					isForeign: row.table_type === "f",
					columns: [],
				};
				tables.set(row.table, table);
			}
			table.columns.push({
				name: row.column,
				dataType: row.type,
				dataTypeSchema: row.type_schema,
				isNullable: !row.not_null,
				hasDefaultValue: row.has_default,
				isAutoIncrementing: row.sequence !== null,
				...(row.comment === null ? {} : { comment: row.comment }),
			});
		}
		return [...tables.values()];
	}
}

/**
 * Advisory locks are numbered per database. One schema is one installation, and its migrations
 * take their own lock before the ordinary writer lock.
 */
function lockKey(purpose: "writer" | "migration", schema: string): bigint {
	return createHash("sha256").update(`my-network ${purpose} ${schema}`).digest().readBigInt64BE(0);
}

/**
 * Kysely reserves one client connection, calls acquire, then starts one transaction for the
 * history read and all migrations (Postgres supports transactional DDL). A transaction pooler
 * can switch backends before BEGIN and again before release. Mark the client for the driver
 * instead of asking either of those backends to own a lock.
 */
const migrationConnections = new WeakSet<DatabaseConnection>();

class SchemaPostgresAdapter extends PostgresAdapter {
	override async acquireMigrationLock(db: Kysely<unknown>): Promise<void> {
		await db.getExecutor().provideConnection(async (connection) => {
			migrationConnections.add(connection);
		});
	}

	override async releaseMigrationLock(db: Kysely<unknown>): Promise<void> {
		// COMMIT or ROLLBACK already released both locks. Drop the mark in case no transaction took it.
		await db.getExecutor().provideConnection(async (connection) => {
			migrationConnections.delete(connection);
		});
	}
}

/**
 * Makes the writers of one installation take turns, as SQLite does.
 *
 * SQLite runs one writer at a time, and everything above this layer was written, and is
 * tested, on that: a transaction reads, decides and writes, and nothing changes in between.
 * Postgres lets transactions run side by side, and at its default isolation each statement sees
 * what others have committed since the last one. Two requests that both read "no passphrase
 * yet" would then both set one; two that both read revision 3 of a card would both make it 4.
 *
 * Every transaction that can write takes one lock per installation until commit or rollback.
 * Explicit read-only snapshots can run alongside writers. Single statements outside a transaction
 * are atomic by themselves, and the job queue lives on that.
 *
 * It is a transaction-level advisory lock, which also works through a pooler in transaction
 * mode. A transaction that asked for a snapshot (repeatable read, serializable) gets its snapshot
 * when it starts to wait; should the transaction it waited for have changed a row it then writes,
 * Postgres fails it with a serialization error instead of letting it overwrite.
 *
 * Both paths ask for exact fractions for as long as the transaction lasts, whatever the
 * session it runs in was told. A backup has to be exact wherever it is taken.
 */
class SerialTransactionsDriver extends PostgresDriver {
	readonly #lock: CompiledQuery;
	readonly #migrationLock: CompiledQuery;

	constructor(config: PostgresDialectConfig, schema: string) {
		super(config);
		this.#lock = CompiledQuery.raw(
			`select pg_advisory_xact_lock('${lockKey("writer", schema)}'::bigint), set_config('extra_float_digits', '${EXACT_FLOATS}', true)`,
		);
		this.#migrationLock = CompiledQuery.raw(`
			with set_timeout as (select set_config('lock_timeout', '1h', true))
			select pg_advisory_xact_lock('${lockKey("migration", schema)}'::bigint) from set_timeout
		`);
	}

	override async beginTransaction(
		connection: DatabaseConnection,
		settings: TransactionSettings,
	): Promise<void> {
		const migrating = migrationConnections.delete(connection);
		const readOnly = settings.accessMode === "read only";
		// Read history on a fresh snapshot after waiting for the previous migration to commit.
		if (migrating) settings = { ...settings, isolationLevel: "read committed" };
		else if (readOnly && !settings.isolationLevel) {
			settings = { ...settings, isolationLevel: "repeatable read" };
		}
		await super.beginTransaction(connection, settings);
		try {
			if (migrating) await connection.executeQuery(this.#migrationLock);
			await connection.executeQuery(readOnly ? exactLocalFloats : this.#lock);
		} catch (error) {
			// The caller only rolls back what it knows has begun, and this has.
			await connection.executeQuery(CompiledQuery.raw("rollback"));
			throw error;
		}
	}
}

/**
 * Kysely's Postgres dialect for one installation in one schema: its writers and migrations
 * take turns, its connections hand fractions over exactly, and it describes that schema only.
 */
export class SchemaPostgresDialect extends PostgresDialect {
	readonly #config: PostgresDialectConfig;
	readonly #schema: string;

	constructor(config: PostgresDialectConfig, schema: string) {
		const configured: PostgresDialectConfig = {
			...config,
			onCreateConnection: async (connection, options) => {
				await connection.executeQuery(exactFloats);
				await config.onCreateConnection?.(connection, options);
			},
		};
		super(configured);
		this.#config = configured;
		this.#schema = schema;
	}

	override createAdapter(): PostgresAdapter {
		return new SchemaPostgresAdapter();
	}

	override createDriver(): Driver {
		return new SerialTransactionsDriver(this.#config, this.#schema);
	}

	override createIntrospector(db: Kysely<unknown>): DatabaseIntrospector {
		return new SchemaIntrospector(db, this.#schema);
	}
}
