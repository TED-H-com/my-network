import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertLegacyTag } from "../../../test/helpers/legacy-tags.ts";
import { person, personWithTags } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { peopleQuerySchema } from "../../shared/api.ts";
import type { AppContext } from "../context.ts";
import { getPerson, listPeople, savePerson } from "./people.ts";
import {
	bulkTag,
	createTag,
	deleteTag,
	listTags,
	mergeTags,
	seedDefaultTags,
	updateTag,
} from "./tags.ts";

describe("tags", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const add = async (name: string, tags: Array<[string, "industry" | "relationship"]> = []) =>
		(
			await savePerson(
				ctx,
				null,
				{
					edit: person(
						{ local: name },
						{ tags: tags.map(([tag, category]) => ({ name: tag, category, source: "user" })) },
					),
					baseUpdatedAt: null,
				},
				"owner",
			)
		).id;
	const tagNames = async (id: string) => (await getPerson(ctx.db, id)).tags.map((tag) => tag.name);
	const found = async (q: string) =>
		(await listPeople(ctx, peopleQuerySchema.parse({ q }))).items.map((item) => item.name.local);

	it("offers the usual relationship tags once, and leaves a deleted one deleted", async () => {
		const at = ctx.now().toISOString();
		await seedDefaultTags(ctx.db, at);
		const seeded = await listTags(ctx.db);
		expect(seeded.map((tag) => tag.name).sort()).toEqual(
			["供應商", "合作夥伴", "客戶", "朋友"].sort(),
		);
		expect(seeded.every((tag) => tag.category === "relationship" && tag.personCount === 0)).toBe(
			true,
		);
		const friend = seeded.find((tag) => tag.name === "朋友");
		if (friend === undefined) throw new Error("seed tag missing");
		await deleteTag(ctx, friend.id, "owner");
		await seedDefaultTags(ctx.db, at);
		expect((await listTags(ctx.db)).map((tag) => tag.name)).not.toContain("朋友");
	});

	it("leaves a tag the owner already has under one of the usual names as they wrote it", async () => {
		const at = ctx.now().toISOString();
		// Made before the first start, by an import for one. The same word, spaced differently.
		const own = await createTag(ctx, { name: "客 戶", category: "relationship" }, "owner");
		// The same word as another kind of tag is another tag.
		await createTag(ctx, { name: "朋友", category: "custom" }, "owner");

		await seedDefaultTags(ctx.db, at);

		const tags = await listTags(ctx.db);
		expect(
			tags
				.filter((tag) => tag.category === "relationship")
				.map((tag) => tag.name)
				.sort(),
		).toEqual(["供應商", "合作夥伴", "客 戶", "朋友"].sort());
		expect(tags.find((tag) => tag.name === "客 戶")?.id).toBe(own.id);
		expect(
			tags
				.filter((tag) => tag.name === "朋友")
				.map((tag) => tag.category)
				.sort(),
		).toEqual(["custom", "relationship"]);
	});

	it("treats the same name in different writing as one tag, per category", async () => {
		const tag = await createTag(ctx, { name: "AI 晶片", category: "industry" }, "owner");
		await expect(
			createTag(ctx, { name: "ai晶片", category: "industry" }, "owner"),
		).rejects.toMatchObject({ code: "conflict", details: { tagId: tag.id } });
		// The same word may exist as another kind of tag.
		await createTag(ctx, { name: "AI 晶片", category: "expertise" }, "owner");
		expect(await listTags(ctx.db)).toHaveLength(2);
	});

	it("renames a tag for everyone and keeps search in step", async () => {
		const wang = await add("王大明", [["半導體", "industry"]]);
		const [tag] = await listTags(ctx.db);
		if (tag === undefined) throw new Error("tag missing");
		expect(await found("半導體")).toEqual(["王大明"]);
		const renamed = await updateTag(
			ctx,
			tag.id,
			{ base: tag, name: "IC 設計", category: "industry" },
			"owner",
		);
		expect(await tagNames(wang)).toEqual(["IC 設計"]);
		expect(await found("半導體")).toEqual([]);
		expect(await found("ic設計")).toEqual(["王大明"]);

		const other = await createTag(ctx, { name: "封測", category: "industry" }, "owner");
		await expect(
			updateTag(ctx, tag.id, { base: renamed, name: "封測", category: "industry" }, "owner"),
		).rejects.toMatchObject({ code: "conflict", details: { tagId: other.id } });
	});

	it("rejects stale names and categories without changing the tag, its carriers or the log", async () => {
		const id = await add("Pat", [["Alpha", "industry"]]);
		const [base] = await listTags(ctx.db);
		if (!base) throw new Error("Missing tag");
		const renamed = await updateTag(ctx, base.id, { ...base, base, name: "ALPHA" }, "owner");
		const snapshot = async () => ({
			tags: await listTags(ctx.db),
			person: await getPerson(ctx.db, id),
			log: await ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute(),
		});
		const before = await snapshot();
		for (const edit of [
			{ name: "Local" },
			{ category: "custom" },
			{ name: renamed.name },
		] as const) {
			await expect(
				updateTag(ctx, base.id, { ...base, base, ...edit }, "owner"),
			).rejects.toMatchObject({
				code: "conflict",
				details: { reason: "tag_changed", stored: renamed },
			});
		}
		expect(await snapshot()).toEqual(before);
		const moved = await updateTag(
			ctx,
			base.id,
			{ ...renamed, base: renamed, category: "custom" },
			"owner",
		);
		await expect(
			updateTag(ctx, base.id, { ...renamed, base: renamed, name: "Local" }, "owner"),
		).rejects.toMatchObject({
			code: "conflict",
			details: { stored: moved },
		});
		expect(await listTags(ctx.db)).toEqual([{ ...moved, personCount: 1 }]);
	});

	it("accepts only one of two simultaneous renames from the same base", async () => {
		const base = await createTag(ctx, { name: "Alpha", category: "custom" }, "owner");
		const results = await Promise.allSettled(
			["First", "Second"].map((name) => updateTag(ctx, base.id, { ...base, name, base }, "owner")),
		);
		const saved = results.find((r) => r.status === "fulfilled");
		expect(saved).toBeDefined();
		expect(results.find((r) => r.status === "rejected")?.reason).toMatchObject({
			code: "conflict",
			details: { reason: "tag_changed", stored: saved?.value },
		});
	});

	it("merges two tags without tagging anyone twice, and logs who carried the merged one", async () => {
		const both = await add("王大明", [
			["客戶", "relationship"],
			["顧客", "relationship"],
		]);
		const onlyMerged = await add("林小美", [["顧客", "relationship"]]);
		const tags = await listTags(ctx.db);
		const kept = tags.find((tag) => tag.name === "客戶");
		const merged = tags.find((tag) => tag.name === "顧客");
		if (kept === undefined || merged === undefined) throw new Error("tags missing");

		await mergeTags(ctx, kept.id, merged.id, "owner");
		expect(await tagNames(both)).toEqual(["客戶"]);
		expect(await tagNames(onlyMerged)).toEqual(["客戶"]);
		expect(await listTags(ctx.db)).toEqual([{ ...kept, personCount: 2 }]);
		const log = await ctx.db
			.selectFrom("change_log")
			.select("before_json")
			.where("entity_type", "=", "tag")
			.where("action", "=", "merge")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(log.before_json ?? "{}").personIds.sort()).toEqual([both, onlyMerged].sort());
	});

	it("tags and untags many people at once, changing only those it has to", async () => {
		const a = await add("王大明", [["客戶", "relationship"]]);
		const b = await add("林小美");
		const c = await add("陳志明");
		const tag = { name: "客戶", category: "relationship" } as const;

		const added = await bulkTag(ctx, [a, b, c], tag, "add", "owner");
		expect(added.changed.sort()).toEqual([b, c].sort());
		expect(await found("客戶")).toHaveLength(3);

		const removed = await bulkTag(ctx, [a, b], tag, "remove", "owner");
		expect(removed.changed.sort()).toEqual([a, b].sort());
		expect(await found("客戶")).toEqual(["陳志明"]);
		// Removing a tag that does not exist changes nothing and creates nothing.
		const none = await bulkTag(
			ctx,
			[a],
			{ name: "沒有這個", category: "custom" },
			"remove",
			"owner",
		);
		expect(none.changed).toEqual([]);
		expect((await listTags(ctx.db)).map((item) => item.name)).toEqual(["客戶"]);
		await expect(bulkTag(ctx, [a, "missing"], tag, "add", "owner")).rejects.toMatchObject({
			code: "not_found",
		});
	});

	const fullContact = (name: string) =>
		savePerson(ctx, null, { edit: personWithTags(name, 200), baseUpdatedAt: null }, "owner");
	const tagState = async () => ({
		tags: await listTags(ctx.db),
		links: await ctx.db
			.selectFrom("person_tag")
			.selectAll()
			.orderBy("person_id")
			.orderBy("tag_id")
			.execute(),
		log: await ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute(),
	});

	it("retains links in an over-limit bulk no-op, then permits removal", async () => {
		const { id } = await fullContact("Ana");
		await insertLegacyTag(ctx.db, id);
		const person = await getPerson(ctx.db, id);
		const tag = { category: "custom" as const, name: "Group 201" };
		expect((await bulkTag(ctx, [person.id], tag, "add", "owner")).changed).toEqual([]);
		await expect(
			bulkTag(ctx, [person.id], { ...tag, name: "New" }, "add", "owner"),
		).rejects.toMatchObject({ details: { reason: "tag_limit" } });
		expect(await getPerson(ctx.db, person.id)).toEqual(person);
		await bulkTag(ctx, [person.id], tag, "remove", "owner");
		expect((await getPerson(ctx.db, person.id)).tags).toHaveLength(200);
	});

	it("refuses a new tag at 200 without creating a tag, link or change record", async () => {
		const saved = await fullContact("Ana");
		const before = await tagState();
		const tag = { name: "Optics", category: "industry" } as const;
		await expect(bulkTag(ctx, [saved.id], tag, "add", "owner")).rejects.toMatchObject({
			code: "conflict",
			details: { reason: "tag_limit", limit: 200, atLimit: 1 },
		});
		expect(await tagState()).toEqual(before);
		expect(await getPerson(ctx.db, saved.id)).toEqual(saved);
	});

	it("leaves an existing holder at 200 unchanged and still allows removal", async () => {
		const { id } = await fullContact("Ana");
		const tag = { name: "group1", category: "custom" } as const;
		const before = await tagState();
		expect((await bulkTag(ctx, [id], tag, "add", "owner")).changed).toEqual([]);
		expect(await tagState()).toEqual(before);
		const other = await add("Bo");
		expect((await bulkTag(ctx, [id, other], tag, "add", "owner")).changed).toEqual([other]);
		expect((await bulkTag(ctx, [id], tag, "remove", "owner")).changed).toEqual([id]);
		expect(await tagNames(id)).toHaveLength(199);
	});

	it("refuses a mixed selection as a whole and counts each full recipient once", async () => {
		const under = await add("Bo");
		const a = await fullContact("Ana");
		const b = await fullContact("Cal");
		const tag = await createTag(ctx, { name: "Optics", category: "industry" }, "owner");
		const before = await tagState();
		await expect(
			bulkTag(ctx, [under, a.id, b.id, a.id], tag, "add", "owner"),
		).rejects.toMatchObject({
			code: "conflict",
			details: { reason: "tag_limit", limit: 200, atLimit: 2 },
		});
		expect(await tagState()).toEqual(before);
		expect(await tagNames(under)).toEqual([]);
	});

	it("deletes a tag from everyone", async () => {
		const wang = await add("王大明", [["半導體", "industry"]]);
		const [tag] = await listTags(ctx.db);
		if (tag === undefined) throw new Error("tag missing");
		await deleteTag(ctx, tag.id, "owner");
		expect(await tagNames(wang)).toEqual([]);
		expect(await found("半導體")).toEqual([]);
		expect(await listTags(ctx.db)).toEqual([]);
	});
});
