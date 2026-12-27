import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { newId } from "../../shared/ids.ts";
import { organizationSearchText } from "../domain/organizations.ts";
import { savePerson } from "../domain/people.ts";
import { personSearchRows, snapshotPersonEdit } from "../domain/people-read.ts";
import { deleteTag, ensureTag, listTags, updateTag } from "../domain/tags.ts";
import { rebuildSearchKeys, SEARCH_KEY_OPENCC_VERSION } from "./search-fold.ts";
import { chunk } from "./util.ts";

it("pins the installed opencc-js tables to the recorded search key version", async () => {
	const installed = JSON.parse(await readFile("node_modules/opencc-js/package.json", "utf8"));
	expect(
		installed.version,
		"opencc-js changed: bump SEARCH_KEY_VERSION and the recorded version",
	).toBe(SEARCH_KEY_OPENCC_VERSION);
});

describe("rebuilding search keys", () => {
	let runtime: TestRuntime;
	beforeEach(async () => {
		runtime = await createTestRuntime();
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	function rebuild() {
		return runtime.ctx.db
			.transaction()
			.execute((tx) => rebuildSearchKeys(tx, { organizationSearchText, personSearchRows }));
	}

	it("rebuilds the old keys twice without changing a byte of the originals", async () => {
		const { ctx } = runtime;
		const { db } = ctx;
		const edit = person(
			{ local: "張偉", latin: "Wei 張" },
			{
				note: "臺北 · Ａ１２  É",
				identities: [
					identity({ local: "臺灣積體電路股份有限公司", latin: "臺灣 Tech Ltd." }, [
						{ local: "董事長" },
					]),
				],
				contacts: [
					contact("address", "信義區７號"),
					contact("other", "", { valueLatin: "門號Ａ" }),
					contact("email", "Wei@Example.com"),
				],
				tags: [{ name: "半導體", category: "industry", source: "user" }],
			},
		);
		await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const snapshot = async () => ({
			person: await db.selectFrom("person").selectAll().executeTakeFirstOrThrow(),
			org: await db.selectFrom("organization").selectAll().executeTakeFirstOrThrow(),
			contacts: await db.selectFrom("contact_point").selectAll().orderBy("sort_order").execute(),
			tags: await db.selectFrom("tag").selectAll().execute(),
			links: await db.selectFrom("person_tag").selectAll().execute(),
			roles: await db.selectFrom("identity").selectAll().execute(),
			titles: await db.selectFrom("identity_title").selectAll().execute(),
			log: await db.selectFrom("change_log").selectAll().orderBy("id").execute(),
		});
		const expected = await snapshot();
		expect(expected.person).toMatchObject({
			name_key_local: "张伟",
			name_key_latin: "wei张",
			search_text: expect.stringContaining("董事长"),
		});
		expect(expected.org).toMatchObject({
			name_key_local: "台湾积体电路",
			name_key_latin: "台湾tech",
		});
		expect(expected.tags[0]?.name_key).toBe("半导体");
		expect(expected.contacts.map((row) => row.normalized)).toEqual([
			"信义区7号",
			"门号a",
			"wei@example.com",
		]);

		// Reproduce the pre-upgrade columns, including the original order of the search lines.
		await db
			.updateTable("person")
			.set({
				name_key_local: "張偉",
				name_key_latin: "wei張",
				search_text:
					"張偉\nwei張\n臺北a12é\n臺灣積體電路股份有限公司\n臺灣techltd\n董事長\n信義區7號\n門號a\nweiexamplecom\n半導體",
			})
			.execute();
		await db
			.updateTable("organization")
			.set({
				name_key_local: "臺灣積體電路",
				name_key_latin: "臺灣tech",
				search_text: "臺灣積體電路股份有限公司\n臺灣techltd",
			})
			.execute();
		await db
			.updateTable("contact_point")
			.set({ normalized: "信義區7號" })
			.where("kind", "=", "address")
			.execute();
		await db
			.updateTable("contact_point")
			.set({ normalized: "門號a" })
			.where("kind", "=", "other")
			.execute();
		await db.updateTable("tag").set({ name_key: "半導體" }).execute();
		await rebuild();
		expect(await snapshot()).toEqual(expected);
		await rebuild();
		expect(await snapshot()).toEqual(expected);
	});

	it("keeps colliding tags and links across batches, edits and a later deletion", async () => {
		const { ctx } = runtime;
		const { db } = ctx;
		const at = ctx.now().toISOString();
		const edit = person(
			{ local: "張偉" },
			{
				tags: [{ name: "客戶", category: "custom", source: "user" }],
			},
		);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		await db.updateTable("tag").set({ name_key: "客戶" }).execute();
		const more = Array.from({ length: 125 }, (_, i) => {
			const name = i === 124 ? "客户" : `產業${i}`;
			return { id: newId(), name, name_key: name, category: "custom" as const, created_at: at };
		});
		for (const part of chunk(more, 100)) await db.insertInto("tag").values(part).execute();
		const other = more.at(-1);
		if (!other) throw new Error("Missing tag");
		await db
			.insertInto("person_tag")
			.values({
				person_id: saved.id,
				tag_id: other.id,
				source: "ai",
				created_at: at,
			})
			.execute();
		const links = () => db.selectFrom("person_tag").selectAll().orderBy("tag_id").execute();
		const before = await links();
		const tags = await listTags(db);
		await rebuild();
		await rebuild();
		expect(await listTags(db)).toEqual(tags);
		expect(await links()).toEqual(before);
		const updated = await snapshotPersonEdit(db, saved.id);
		if (!updated) throw new Error("Missing person");
		await savePerson(
			ctx,
			saved.id,
			{ edit: { ...updated, note: "備註" }, baseUpdatedAt: saved.updatedAt },
			"owner",
		);
		expect(await links()).toEqual(before);
		await deleteTag(ctx, other.id, "owner");
		expect(await ensureTag(db, at, other)).toMatchObject({ id: saved.tags[0]?.id, name: "客戶" });
	});

	it("lets either colliding tag take a third spelling but not the other's exact name", async () => {
		const { ctx } = runtime;
		const { db } = ctx;
		const at = ctx.now().toISOString();
		const legacy = ["臺灣", "台灣"].map((name) => ({
			id: newId(),
			name,
			name_key: name,
			category: "region" as const,
			created_at: at,
		}));
		await db.insertInto("tag").values(legacy).execute();
		await rebuild();
		const keys = () => db.selectFrom("tag").select(["id", "name_key"]).orderBy("id").execute();
		const before = await keys();
		for (const tag of [...legacy, ...legacy.toReversed()]) {
			await expect(
				updateTag(ctx, tag.id, { base: tag, name: "台湾", category: tag.category }, "owner"),
			).resolves.toEqual({ id: tag.id, name: "台湾", category: tag.category });
			await updateTag(
				ctx,
				tag.id,
				{ ...tag, base: { name: "台湾", category: tag.category } },
				"owner",
			);
		}
		const [first, second] = legacy;
		if (!first || !second) throw new Error("Missing tag");
		for (const [tag, other] of [
			[first, second],
			[second, first],
		] as const) {
			await expect(
				updateTag(ctx, tag.id, { base: tag, name: other.name, category: tag.category }, "owner"),
			).rejects.toMatchObject({ code: "conflict", details: { tagId: other.id } });
		}
		expect(await keys()).toEqual(before);
	});
});
