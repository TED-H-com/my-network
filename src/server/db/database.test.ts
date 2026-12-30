import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { person } from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	TEST_PG_URL,
	type TestRuntime,
	testSchema,
} from "../../../test/helpers/runtime.ts";
import { peopleQuerySchema } from "../../shared/api.ts";
import { newId } from "../../shared/ids.ts";
import { BACKUP_TABLES } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { getPerson, listPeople, savePerson } from "../domain/people.ts";
import { type DatabaseHandle, openPostgres } from "./connect.ts";
import type { Queryable } from "./schema.ts";

/**
 * What the code above the database relies on without saying so, because SQLite does it that way.
 * Each of these has to hold on Postgres too, whatever the locale and defaults of the server.
 */
describe("the database, whichever one it is", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const bytewise = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
	const KEYS = ["中", "ab", "_", "Z", "a-b", "😀", "b", "é", "1", "ａ", "B", "a", "A b", "Ab"];

	async function keep(keys: readonly string[]): Promise<void> {
		const at = ctx.now().toISOString();
		await ctx.db.deleteFrom("setting").execute();
		await ctx.db
			.insertInto("setting")
			.values(keys.map((key) => ({ key, value_json: "null", updated_at: at })))
			.execute();
	}

	it("sorts text byte by byte", async () => {
		await keep(KEYS);
		const expected = KEYS.toSorted(bytewise);
		// What the bytes say, spelled out: capitals before the underscore before small letters,
		// punctuation counted, everything outside ASCII after it.
		expect(expected).toEqual([
			"1",
			"A b",
			"Ab",
			"B",
			"Z",
			"_",
			"a",
			"a-b",
			"ab",
			"b",
			"é",
			"中",
			"ａ",
			"😀",
		]);
		const up = await ctx.db.selectFrom("setting").select("key").orderBy("key").execute();
		expect(up.map((row) => row.key)).toEqual(expected);
		const down = await ctx.db.selectFrom("setting").select("key").orderBy("key", "desc").execute();
		expect(down.map((row) => row.key)).toEqual(expected.toReversed());
	});

	it("compares text byte by byte, so a list read page by page has no gaps", async () => {
		await keep(KEYS);
		const pages: string[] = [];
		let after: string | null = null;
		for (;;) {
			let query = ctx.db.selectFrom("setting").select("key").orderBy("key").limit(3);
			if (after !== null) query = query.where("key", ">", after);
			const page = await query.execute();
			pages.push(...page.map((row) => row.key));
			const last = page.at(-1);
			if (page.length < 3 || last === undefined) break;
			after = last.key;
		}
		expect(pages).toEqual(KEYS.toSorted(bytewise));
		const beyond = await ctx.db
			.selectFrom("setting")
			.select("key")
			.where("key", ">", "Z")
			.where("key", "<", "b")
			.orderBy("key")
			.execute();
		expect(beyond.map((row) => row.key)).toEqual(["_", "a", "a-b", "ab"]);
	});

	it("tells text apart by case and by trailing spaces", async () => {
		await keep(["Key", "key", "key "]);
		const exact = await ctx.db
			.selectFrom("setting")
			.select("key")
			.where("key", "=", "key")
			.execute();
		expect(exact.map((row) => row.key)).toEqual(["key"]);
		// A primary key is a comparison too: none of the three was taken for another.
		const all = await ctx.db.selectFrom("setting").select("key").orderBy("key").execute();
		expect(all.map((row) => row.key)).toEqual(["Key", "key", "key "]);
	});

	it("counts in numbers", async () => {
		await keep(["a", "b", "c"]);
		const { count } = await ctx.db
			.selectFrom("setting")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.executeTakeFirstOrThrow();
		expect(count).toBe(3);
		const grouped = await ctx.db
			.selectFrom("setting")
			.select(["updated_at", (eb) => eb.fn.count<number>("key").distinct().as("count")])
			.groupBy("updated_at")
			.execute();
		expect(grouped.map((row) => row.count)).toEqual([3]);
	});

	it("gives a number with a fraction, and bytes, back exactly as they went in", async () => {
		const id = newId();
		// A score as a detector gives it, 0.8299999833106995: four bytes, read as eight. A column of
		// four bytes would hand back 0.83, the shortest number that fits the same four.
		const score = Math.fround(0.83);
		const embedding = Buffer.from([0, 255, 1, 128, 0, 0, 92, 39, 10]);
		await ctx.db
			.insertInto("face")
			.values({
				id,
				person_photo_id: null,
				card_image_id: null,
				box_json: "{}",
				landmarks_json: "[]",
				score,
				embedding,
				model: "test-model",
				crop_sha: null,
				person_id: null,
				assigned_at: null,
				created_at: ctx.now().toISOString(),
			})
			.execute();
		const face = await ctx.db
			.selectFrom("face")
			.select(["score", "embedding"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(face.score).toBe(score);
		expect(face.embedding).toBeInstanceOf(Uint8Array);
		expect(Buffer.from(face.embedding).equals(embedding)).toBe(true);
	});

	it("keeps text without the one character Postgres cannot store", async () => {
		const at = ctx.now().toISOString();
		// One row at a time, several at once, and a change: each travels differently.
		await ctx.db
			.insertInto("setting")
			.values({ key: "one\u0000", value_json: '"a\u0000b"', updated_at: at })
			.execute();
		await ctx.db
			.insertInto("setting")
			.values([
				{ key: "two", value_json: "\u0000", updated_at: at },
				{ key: "three", value_json: "plain", updated_at: at },
			])
			.execute();
		await ctx.db
			.updateTable("setting")
			.set({ value_json: "\u0000changed\u0000\u0000" })
			.where("key", "=", "thr\u0000ee")
			.execute();
		const rows = await ctx.db
			.selectFrom("setting")
			.select(["key", "value_json"])
			.where("key", "in", ["one", "t\u0000wo", "three"])
			.orderBy("key")
			.execute();
		expect(rows).toEqual([
			{ key: "one", value_json: '"ab"' },
			{ key: "three", value_json: "changed" },
			{ key: "two", value_json: "" },
		]);
	});

	it("saves and finds a person whose name arrived with that character in it", async () => {
		const saved = await savePerson(
			ctx,
			null,
			{
				edit: person(
					{ local: "林\u0000雅婷", latin: "Lin Ya\u0000-ting" },
					{ note: "在展場\u0000認識" },
				),
				baseUpdatedAt: null,
			},
			"owner",
		);
		const detail = await getPerson(ctx.db, saved.id);
		expect(detail.name).toEqual({ local: "林雅婷", latin: "Lin Ya-ting" });
		expect(detail.note).toBe("在展場認識");
		const found = await listPeople(ctx, peopleQuerySchema.parse({ q: "林雅\u0000婷" }));
		expect(found.items.map((item) => item.id)).toEqual([saved.id]);
	});
});

// SQLite has no locale, no four-byte float and no neighbours in its file to get these wrong.
describe.skipIf(TEST_DIALECT !== "postgres")("a Postgres schema", () => {
	let runtime: TestRuntime;
	let neighbour: TestRuntime;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		neighbour = await createTestRuntime();
	});
	afterEach(async () => {
		await neighbour.dispose();
		await runtime.dispose();
	});

	it("declares every column in a type that stores and compares as SQLite does", async () => {
		const { rows } = await sql<{ table: string; column: string; type: string; collation: string }>`
			select
				c.relname as "table",
				a.attname as "column",
				t.typname as type,
				coalesce(l.collname, '') as collation
			from pg_catalog.pg_attribute as a
			inner join pg_catalog.pg_class as c on c.oid = a.attrelid
			inner join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
			inner join pg_catalog.pg_type as t on t.oid = a.atttypid
			left join pg_catalog.pg_collation as l on l.oid = a.attcollation
			where n.nspname = ${runtime.database.schema}
				and c.relkind = 'r'
				and c.relname not like 'kysely%'
				and a.attnum > 0
				and not a.attisdropped
		`.execute(runtime.ctx.db);
		expect(rows.length).toBeGreaterThan(150);
		// Text that sorts by the rules of a locale, and floats of four bytes, are the two defaults
		// that differ.
		expect(rows.filter((row) => row.type === "text" && row.collation !== "C")).toEqual([]);
		expect([...new Set(rows.map((row) => row.type))].sort()).toEqual([
			"bytea",
			"float8",
			"int4",
			"text",
		]);
	});

	it("describes its own tables and nobody else's", async () => {
		const ours = [
			...BACKUP_TABLES.map((table) => table.name),
			"auth_secret",
			"job",
			"session",
			"google_import",
			"reading_compare",
		];
		const tables = await runtime.ctx.db.introspection.getTables();
		// The neighbour has the same tables under the same names, in the same database.
		expect(tables.map((table) => table.name).sort()).toEqual(ours.toSorted());
		expect(new Set(tables.map((table) => table.schema))).toEqual(
			new Set([runtime.database.schema]),
		);
		const withKysely = await runtime.ctx.db.introspection.getTables({
			withInternalKyselyTables: true,
		});
		expect(withKysely).toHaveLength(ours.length + 2);
	});
});

// A SQLite file has no server whose settings could round what it hands over.
describe.skipIf(TEST_PG_URL === null)("a Postgres server set to print fifteen digits", () => {
	// 0.8299999833106995, which such a server hands over as 0.829999983310699.
	const score = Math.fround(0.83);
	let runtime: TestRuntime;
	let rounding: DatabaseHandle;

	const scoreIn = async (db: Queryable): Promise<number> =>
		(await db.selectFrom("face").select("score").executeTakeFirstOrThrow()).score;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		// What Supabase sets for every database it runs, asked for here by the connection itself.
		const url = new URL(TEST_PG_URL ?? "");
		url.searchParams.set("options", "-c extra_float_digits=0");
		rounding = await openPostgres(url.href, testSchema(runtime.dataDir));
		await rounding.db
			.insertInto("face")
			.values({
				id: newId(),
				person_photo_id: null,
				card_image_id: null,
				box_json: "{}",
				landmarks_json: "[]",
				score,
				embedding: Buffer.alloc(4),
				model: "test-model",
				crop_sha: null,
				person_id: null,
				assigned_at: null,
				created_at: runtime.ctx.now().toISOString(),
			})
			.execute();
	});
	afterEach(async () => {
		await rounding.close();
		await runtime.dispose();
	});

	it("is asked for every digit by each connection, so a fraction comes back as it was stored", async () => {
		expect(await scoreIn(rounding.db)).toBe(score);
		// Several readers at once, so that more connections than the first are opened.
		const read = await Promise.all(Array.from({ length: 6 }, () => scoreIn(rounding.db)));
		expect(read).toEqual(Array.from({ length: 6 }, () => score));
	});

	it("is asked again by every transaction, for the session that never heard the first request", async () => {
		await rounding.db.connection().execute(async (connection) => {
			// What a pooler in transaction mode may hand out: a session nobody has prepared.
			await sql`set extra_float_digits = 0`.execute(connection);
			expect(await scoreIn(connection)).toBe(0.829999983310699);
			expect(await connection.transaction().execute(scoreIn)).toBe(score);
			expect(await connection.transaction().setAccessMode("read only").execute(scoreIn)).toBe(
				score,
			);
		});
	});
});
