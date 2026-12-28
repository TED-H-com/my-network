import { sql } from "kysely";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createTestRuntime,
	TEST_PG_URL,
	type TestRuntime,
	testSchema,
} from "../../../test/helpers/runtime.ts";
import { AppError } from "../../shared/errors.ts";
import { migrateTo, migrateToLatest, openPostgres } from "./connect.ts";

let runtime: TestRuntime;

beforeEach(async () => {
	runtime = await createTestRuntime();
});

afterEach(async () => {
	await runtime.dispose();
});

it("names the failed migration even when an earlier migration succeeded", async () => {
	await runtime.database.withStaging(async (stage) => {
		// The first migration can run, but the second cannot create its table.
		await stage.db.schema.createTable("ai_usage").addColumn("id", "text").execute();
		const failure = await migrateToLatest(stage).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AppError);
		expect(failure).toMatchObject({
			code: "internal",
			message: "Database migration failed at 0002_ai_usage",
			cause: { message: expect.stringMatching(/ai_usage.*already exists/) },
		});
	});
});

it("omits the migration name when the target is unknown and no migration ran", async () => {
	await runtime.database.withStaging(async (stage) => {
		const failure = await migrateTo(stage, "unknown_version").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AppError);
		expect(failure).toMatchObject({
			code: "internal",
			message: "Database migration failed",
			cause: { message: 'migration "unknown_version" doesn\'t exist' },
		});
	});
});

describe.skipIf(TEST_PG_URL === null)("Postgres connections", () => {
	it("shows no port or credentials when the database authority has no port", async () => {
		expect.assert(TEST_PG_URL);
		const url = new URL(TEST_PG_URL);
		// pg also accepts the test server's port in the query string.
		if (url.port) url.searchParams.set("port", url.port);
		url.port = "";
		const schema = testSchema(runtime.dataDir);
		const handle = await openPostgres(url.href, schema);
		try {
			expect(handle.location).toBe(
				`${url.protocol}//${url.hostname}${url.pathname} (schema ${schema})`,
			);
		} finally {
			await handle.close();
		}
	});

	it("survives an idle client error and continues querying with a replacement", async () => {
		// Observe the real pool when Kysely checks out a connection.
		using connections = vi.spyOn(pg.Pool.prototype, "connect");
		const db = runtime.database.db;
		await sql`select 1`.execute(db);
		const pool = connections.mock.contexts[0];
		expect.assert(pool instanceof pg.Pool);
		const client = await pool.connect();
		client.release();
		// pg forwards an idle client's error to the pool synchronously.
		expect(() => client.emit("error", new Error("connection lost"))).not.toThrow();
		expect(pool.totalCount).toBe(0);
		expect((await sql`select 1 as ok`.execute(db)).rows).toEqual([{ ok: 1 }]);
	});

	it("includes the column comment only on the column it describes", async () => {
		const { db, schema } = runtime.database;
		expect.assert(schema);
		await sql`comment on column ${sql.id(schema, "blob", "sha256")} is 'Picture content hash'`.execute(
			db,
		);
		const tables = await db.introspection.getTables();
		const blob = tables.find((table) => table.name === "blob");
		expect.assert(blob);
		expect(blob.columns.filter((column) => "comment" in column)).toMatchObject([
			{ name: "sha256", comment: "Picture content hash" },
		]);
	});
});
