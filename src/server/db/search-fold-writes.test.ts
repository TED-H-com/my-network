import { type KyselyPlugin, type QueryId, TableNode } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { organizationSearchText } from "../domain/organizations.ts";
import { savePerson } from "../domain/people.ts";
import { personSearchRows } from "../domain/people-read.ts";
import { rebuildSearchKeys } from "./search-fold.ts";

let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime();
});
afterEach(async () => {
	await runtime.dispose();
});

/** Rebuild and list every UPDATE it sent, with the number of rows it changed. */
async function rebuildWrites() {
	const writes: { table: string; rows: number }[] = [];
	// Kysely transforms subqueries too. Count only the statements sent to the database.
	const tables = new WeakMap<QueryId, string>();
	const counter: KyselyPlugin = {
		transformQuery({ node, queryId }) {
			if (node.kind === "UpdateQueryNode" && node.table && TableNode.is(node.table)) {
				tables.set(queryId, node.table.table.identifier.name);
			}
			return node;
		},
		async transformResult({ result, queryId }) {
			const table = tables.get(queryId);
			if (table) writes.push({ table, rows: Number(result.numAffectedRows ?? 0n) });
			return result;
		},
	};
	await runtime.ctx.db
		.withPlugin(counter)
		.transaction()
		.execute((tx) => rebuildSearchKeys(tx, { organizationSearchText, personSearchRows }));
	return writes;
}

async function save(name: { local?: string; latin?: string }, extra: Parameters<typeof person>[1]) {
	return savePerson(runtime.ctx, null, { edit: person(name, extra), baseUpdatedAt: null }, "owner");
}

async function snapshot() {
	const { db } = runtime.ctx;
	return {
		people: await db.selectFrom("person").selectAll().orderBy("id").execute(),
		organizations: await db.selectFrom("organization").selectAll().orderBy("id").execute(),
		contacts: await db.selectFrom("contact_point").selectAll().orderBy("id").execute(),
		tags: await db.selectFrom("tag").selectAll().orderBy("id").execute(),
	};
}

it("writes nothing when every search key is already current", async () => {
	await save(
		{ local: "張偉", latin: "Wei 張" },
		{
			identities: [
				identity({ local: "臺灣積體電路股份有限公司", latin: "臺灣 Tech" }, [{ local: "董事長" }]),
			],
			contacts: [
				contact("address", "信義區７號"),
				contact("other", "", { valueLatin: "門號Ａ" }),
				contact("email", "Wei@Example.com"),
			],
			tags: [{ name: "半導體", category: "industry", source: "user" }],
		},
	);
	const before = await snapshot();
	expect(await rebuildWrites()).toEqual([]);
	expect(await snapshot()).toEqual(before);
});

it("rewrites only the stale rows, for every key it compares", async () => {
	const { db } = runtime.ctx;
	const people = [];
	for (const [name, organization, address, tag] of [
		[
			{ local: "林星羽", latin: "Mivo Quill" },
			{ local: "星雲工坊", latin: "Nebula Studio" },
			"臺中市西區５號",
			"夥伴",
		],
		[
			{ local: "陳靜怡", latin: "Jing Chen" },
			{ local: "海風書店", latin: "Sea Breeze Books" },
			"高雄市鹽埕區８號",
			"書店",
		],
		[
			{ local: "黃晴川", latin: "Rain Huang" },
			{ local: "雲端麵包", latin: "Cloud Bakery" },
			"臺南市中西區９號",
			"麵包",
		],
	] as const) {
		people.push(
			await save(name, {
				identities: [identity(organization, [{ local: "店長" }])],
				contacts: [contact("address", address), contact("email", "shop@example.test")],
				tags: [{ name: tag, category: "industry", source: "user" }],
			}),
		);
	}
	const expected = await snapshot();
	const [a, b, c] = people;
	const orgs = ["星雲工坊", "海風書店", "雲端麵包"].map(
		(name) => expected.organizations.find((row) => row.name_local === name)?.id ?? "",
	);
	const address = expected.contacts.find(
		(row) => row.person_id === b?.id && row.kind === "address",
	);
	const tag = expected.tags.find((row) => row.name === "書店");
	if (!a || !b || !c || !address || !tag || orgs.includes(""))
		throw new Error("Missing seeded rows");

	await db.updateTable("person").set({ search_text: "林星羽" }).where("id", "=", a.id).execute();
	await db
		.updateTable("person")
		.set({ name_key_latin: "Jing Chen" })
		.where("id", "=", b.id)
		.execute();
	await db.updateTable("person").set({ name_key_local: "黃晴川" }).where("id", "=", c.id).execute();
	await db
		.updateTable("organization")
		.set({ name_key_local: "星雲工坊舊" })
		.where("id", "=", orgs[0] ?? "")
		.execute();
	await db
		.updateTable("organization")
		.set({ name_key_latin: "Sea Breeze Books" })
		.where("id", "=", orgs[1] ?? "")
		.execute();
	await db
		.updateTable("organization")
		.set({ search_text: "雲端麵包" })
		.where("id", "=", orgs[2] ?? "")
		.execute();
	await db
		.updateTable("contact_point")
		.set({ normalized: "高雄市鹽埕區8號" })
		.where("id", "=", address.id)
		.execute();
	await db.updateTable("tag").set({ name_key: "書店" }).where("id", "=", tag.id).execute();

	expect(await rebuildWrites()).toEqual([
		{ table: "tag", rows: 1 },
		{ table: "contact_point", rows: 1 },
		{ table: "organization", rows: 3 },
		{ table: "person", rows: 3 },
	]);
	expect(await snapshot()).toEqual(expected);
	expect(await rebuildWrites()).toEqual([]);
});

it("reads every page of addresses, writes them in batches and never folds other kinds", async () => {
	const { db } = runtime.ctx;
	// 410 addresses take two pages of 400; the stale rows of a page are written 120 at a time.
	for (const [local, latin] of [
		["王小明", "Ming Wang"],
		["李大華", "Hua Li"],
		["張美玲", "Mei Chang"],
		["吳志強", "Chi Wu"],
		["周雅婷", "Ya Chou"],
	] as const) {
		await save(
			{ local, latin },
			{
				contacts: [
					...Array.from({ length: 82 }, (_, i) => contact("address", `台北市中山區${i + 1}號`)),
					contact("email", `${latin.split(" ")[0]?.toLowerCase()}@Example.test`),
					contact("phone", "+886 2 2345 6789"),
				],
			},
		);
	}
	const expected = await snapshot();
	expect(expected.contacts.filter((row) => row.kind === "address")).toHaveLength(410);
	// The email and phone keys differ from a fold of their value; the rebuild must keep them.
	for (const row of expected.contacts.filter((row) => row.kind !== "address")) {
		expect(row.normalized).not.toBe(row.value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ""));
	}
	await db
		.updateTable("contact_point")
		.set({ normalized: "臺北市中山區" })
		.where("kind", "=", "address")
		.execute();

	expect(await rebuildWrites()).toEqual(
		[120, 120, 120, 40, 10].map((rows) => ({ table: "contact_point", rows })),
	);
	expect(await snapshot()).toEqual(expected);
});
