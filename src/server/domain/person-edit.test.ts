import { DeleteQueryNode, sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import {
	contact,
	identity,
	person,
	personWithTags,
	wangDaming,
} from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { Hold, Rendezvous, readsTable } from "../../../test/helpers/staging.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { mergeOrganizations, mergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { loadPersonDetails, loadPersonSummaries, snapshotPersonEdit } from "./people-read.ts";
import { type ApplyOptions, applyPersonEdit } from "./person-edit.ts";
import { tagRow } from "./tags.ts";

const OPTIONS: ApplyOptions = { actor: "owner", action: "update", defaultRegion: "TW" };

async function save(ctx: AppContext, id: string | null, edit: PersonEdit, options = OPTIONS) {
	return ctx.db
		.transaction()
		.execute((tx) => applyPersonEdit(tx, ctx.now().toISOString(), id, edit, options));
}

async function detail(ctx: AppContext, id: string): Promise<PersonDetail> {
	const [found] = await loadPersonDetails(ctx.db, [id]);
	if (found === undefined) throw new Error(`person ${id} not found`);
	return found;
}

describe("applyPersonEdit", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("removes 401 restored links in bounded batches and leaves the retained tag intact", async () => {
		const saved = await savePerson(
			ctx,
			null,
			{ edit: personWithTags("Ana", 1), baseUpdatedAt: null },
			"owner",
		);
		const at = ctx.now().toISOString();
		const rows = Array.from({ length: 401 }, (_, i) =>
			tagRow(at, { category: "custom", name: `Legacy ${i}` }),
		);
		await ctx.db.insertInto("tag").values(rows).execute();
		await ctx.db
			.insertInto("person_tag")
			.values(
				rows.map(({ id }) => ({
					tag_id: id,
					person_id: saved.id,
					source: "user" as const,
					created_at: at,
				})),
			)
			.execute();
		expect((await detail(ctx, saved.id)).tags).toHaveLength(402);
		let batches = 0;
		const db = ctx.db.withPlugin(
			new Rendezvous((node) => {
				if (DeleteQueryNode.is(node)) batches++;
				return false;
			}),
		);
		const result = await savePerson(
			{ ...ctx, db },
			saved.id,
			{ edit: personWithTags("Ana", 1), baseUpdatedAt: saved.updatedAt },
			"owner",
		);
		expect(result.tags).toEqual(saved.tags);
		expect(batches).toBe(2);
	});

	it("links distinct selected IDs even when a restore left two identical names", async () => {
		const at = ctx.now().toISOString();
		const choice = { category: "custom" as const, name: "Optics" };
		const first = tagRow(at, choice);
		const second = tagRow(at, choice);
		second.name_key += `\n${second.id}`;
		await ctx.db.insertInto("tag").values([first, second]).execute();
		const edit = person(
			{ latin: "Ana" },
			{ tags: [first, second].map(({ id }) => ({ ...choice, selectedId: id, source: "user" })) },
		);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		expect(saved.tags.map((tag) => tag.id).sort()).toEqual([first.id, second.id]);
	});

	it.each(["oldest first", "oldest last"])(
		"links a typed name to the oldest of two identical restored names, stored %s",
		async (order) => {
			const at = ctx.now().toISOString();
			const choice = { category: "custom" as const, name: "Optics" };
			const [oldest, newer] = [tagRow(at, choice), tagRow(at, choice)].sort((a, b) =>
				a.id < b.id ? -1 : 1,
			);
			if (!oldest || !newer) throw new Error("two rows expected");
			newer.name_key += `\n${newer.id}`;
			await ctx.db
				.insertInto("tag")
				.values(order === "oldest first" ? [oldest, newer] : [newer, oldest])
				.execute();
			const edit = person({ latin: "Ana" }, { tags: [{ ...choice, source: "user" }] });
			const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
			expect(saved.tags.map((tag) => tag.id)).toEqual([oldest.id]);
		},
	);

	it.each([
		["oldest first", "oldest"],
		["oldest first", "newer"],
		["oldest last", "oldest"],
		["oldest last", "newer"],
	] as const)(
		"links a typed spelling to its exact legacy tag, else to the oldest folded one (stored %s, suffix on the %s)",
		async (order, suffixed) => {
			const at = ctx.now().toISOString();
			const [oldest, newer] = [
				tagRow(at, { category: "custom", name: "optics" }),
				tagRow(at, { category: "custom", name: "optics" }),
			].sort((a, b) => (a.id < b.id ? -1 : 1));
			if (!oldest || !newer) throw new Error("two rows expected");
			newer.name = "Optics";
			// Either row may carry the suffix that kept both spellings when folding arrived.
			const marked = suffixed === "oldest" ? oldest : newer;
			marked.name_key += `\n${marked.id}`;
			await ctx.db
				.insertInto("tag")
				.values(order === "oldest first" ? [oldest, newer] : [newer, oldest])
				.execute();
			const typed = [
				["Optics", newer.id],
				["optics", oldest.id],
				["OPTICS", oldest.id],
			] as const;
			for (const [name, id] of typed) {
				const edit = person(
					{ latin: `Ana ${name}` },
					{ tags: [{ category: "custom", name, source: "user" }] },
				);
				const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
				expect(
					saved.tags.map((tag) => tag.id),
					name,
				).toEqual([id]);
			}
			const spellings = await ctx.db
				.selectFrom("tag")
				.select("id")
				.where("name", "in", ["optics", "Optics", "OPTICS"])
				.execute();
			expect(spellings.map((row) => row.id).sort()).toEqual([oldest.id, newer.id]);
		},
	);

	it.runIf(TEST_DIALECT === "sqlite")(
		"takes the SQLite writer before an update reads the contact, so a second runtime waits",
		async () => {
			const saved = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Ana" }), baseUpdatedAt: null },
				"owner",
			);
			const second = await createTestRuntime({}, {}, runtime.dataDir);
			const hold = new Hold(readsTable("person"));
			const update = savePerson(
				{ ...ctx, db: ctx.db.withPlugin(hold) },
				saved.id,
				{
					edit: person({ latin: "Ana" }, { nickname: "Annie" }),
					baseUpdatedAt: saved.updatedAt,
				},
				"owner",
			);
			try {
				await hold.reached;
				// A deferred transaction would let this commit and strand the update in a stale snapshot.
				await sql`pragma busy_timeout = 10`.execute(second.ctx.db);
				await expect(
					savePerson(
						second.ctx,
						null,
						{ edit: person({ latin: "Ben" }), baseUpdatedAt: null },
						"owner",
					),
				).rejects.toMatchObject({ code: "SQLITE_BUSY" });
			} finally {
				hold.release();
				expect((await update).nickname).toBe("Annie");
				await second.close();
			}
		},
	);

	it.each(["!!!", "🌈"])("rolls back savePerson when tag %s has no match key", async (name) => {
		const edit = wangDaming();
		edit.tags.push({ name, category: "custom", source: "user" });
		await expect(
			savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner"),
		).rejects.toMatchObject({
			code: "bad_request",
			message: "A tag needs a name",
		});
		expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
		expect(
			await ctx.db.selectFrom("tag").select("id").where("name_key", "=", "").execute(),
		).toEqual([]);
	});

	it("stores several identities, several titles each, and both scripts side by side", async () => {
		const result = await save(ctx, null, wangDaming(), { ...OPTIONS, action: "create" });
		expect(result.created).toBe(true);
		const wang = await detail(ctx, result.personId);

		expect(wang.name).toEqual({ local: "王大明", latin: "David Wang" });
		expect(wang.identities).toHaveLength(2);
		const [company, association] = wang.identities;
		expect(company?.isPrimary).toBe(true);
		expect(company?.organization).toMatchObject({
			name: { local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
			kind: "company",
		});
		expect(company?.department).toEqual({ local: "董事長室", latin: "Office of the Chairman" });
		expect(company?.titles.map((title) => title.title)).toEqual([
			{ local: "董事長", latin: "Chairman" },
			{ local: "執行長", latin: "CEO" },
		]);
		expect(association?.organization?.kind).toBe("association");
		expect(association?.titles.map((title) => title.title.local)).toEqual(["理事長"]);
		expect(association?.isPrimary).toBe(false);

		const phone = company?.contacts.find((item) => item.kind === "phone");
		expect(phone).toMatchObject({
			value: "(02) 2345-6789 分機 123",
			normalized: "+886223456789",
			extension: "123",
			label: "TEL",
		});
		expect(company?.contacts.find((item) => item.kind === "email")?.normalized).toBe(
			"david.wang@example.com",
		);
		const address = company?.contacts.find((item) => item.kind === "address");
		expect(address?.value).toBe("台北市信義區信義路五段7號89樓");
		expect(address?.valueLatin).toBe("89F, No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City");
		expect(wang.contacts.map((item) => item.normalized)).toEqual(["+886912345678"]);
		expect(wang.tags.map((tag) => `${tag.category}:${tag.name}`).sort()).toEqual([
			"industry:半導體",
			"relationship:客戶",
		]);

		const [summary] = await loadPersonSummaries(ctx.db, [result.personId]);
		expect(summary).toMatchObject({
			identityCount: 2,
			cardCount: 0,
			headline: {
				organization: { local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
				title: { local: "董事長", latin: "Chairman" },
			},
		});
	});

	it("updates in place, removes what the document drops, and logs before and after", async () => {
		const created = await save(ctx, null, wangDaming(), { ...OPTIONS, action: "create" });
		const before = await snapshotPersonEdit(ctx.db, created.personId);
		if (before === null) throw new Error("no snapshot");

		const edit = structuredClone(before);
		const company = edit.identities[0];
		if (company === undefined) throw new Error("no company identity");
		const keptTitleId = company.titles[0]?.id;
		company.titles = [
			...company.titles.slice(0, 1),
			{ id: null, title: { local: "總經理", latin: "President" }, isCurrent: true },
		];
		company.contacts = company.contacts.filter((item) => item.kind !== "email");
		edit.identities = [company];
		edit.note = "在 2026 年展覽認識";

		const base = (await detail(ctx, created.personId)).updatedAt;
		runtime.ctx.now = () => new Date(Date.parse(base) + 60_000);
		const updated = await save(ctx, created.personId, edit, { ...OPTIONS, baseUpdatedAt: base });
		expect(updated.created).toBe(false);
		expect(updated.identityIds).toEqual([company.id]);

		const wang = await detail(ctx, created.personId);
		expect(wang.identities).toHaveLength(1);
		expect(wang.identities[0]?.titles.map((title) => title.title.local)).toEqual([
			"董事長",
			"總經理",
		]);
		expect(wang.identities[0]?.titles[0]?.id).toBe(keptTitleId);
		expect(wang.identities[0]?.contacts.map((item) => item.kind)).toEqual(["phone", "address"]);
		expect(wang.note).toBe("在 2026 年展覽認識");

		const log = await ctx.db
			.selectFrom("change_log")
			.selectAll()
			.where("entity_type", "=", "person")
			.where("entity_id", "=", created.personId)
			.orderBy("id")
			.execute();
		expect(log.map((row) => row.action)).toEqual(["create", "update"]);
		expect(log[0]?.before_json).toBeNull();
		expect(JSON.parse(log[1]?.before_json ?? "null")).toEqual(before);
		expect(JSON.parse(log[1]?.after_json ?? "null").identities).toHaveLength(1);
	});

	it("restores all fields and child ids with fresh ids for deleted roles", async () => {
		const created = await save(ctx, null, wangDaming(), { ...OPTIONS, action: "create" });
		const original = await snapshotPersonEdit(ctx.db, created.personId);
		if (original === null) throw new Error("no snapshot");

		await save(ctx, created.personId, person({ local: "王大明" }, { nickname: "小明" }));
		expect((await detail(ctx, created.personId)).identities).toEqual([]);

		const restored = await save(ctx, created.personId, original, { ...OPTIONS, action: "restore" });
		for (const id of restored.identityIds) expect(created.identityIds).not.toContain(id);
		expect(await snapshotPersonEdit(ctx.db, created.personId)).toEqual({
			...original,
			identities: original.identities.map((role, index) => ({
				...role,
				id: restored.identityIds[index],
			})),
		});
	});

	it("refuses a save based on a stale copy", async () => {
		const created = await save(ctx, null, wangDaming());
		await expect(
			save(ctx, created.personId, person({ local: "王大明" }), {
				...OPTIONS,
				baseUpdatedAt: "2000-01-01T00:00:00.000Z",
			}),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await detail(ctx, created.personId)).identities).toHaveLength(2);
	});

	it("attaches to the organisation already stored under another spelling and fills its empty side", async () => {
		const first = await save(
			ctx,
			null,
			person(
				{ local: "陳小美" },
				{ identities: [identity({ local: "範例科技股份有限公司" }, [])] },
			),
		);
		const second = await save(
			ctx,
			null,
			person(
				{ local: "林志明" },
				{ identities: [identity({ local: "範例科技", latin: "Example Technology Inc." }, [])] },
			),
		);
		const a = await detail(ctx, first.personId);
		const b = await detail(ctx, second.personId);
		expect(b.identities[0]?.organization?.id).toBe(a.identities[0]?.organization?.id);
		expect(b.identities[0]?.organization?.name).toEqual({
			local: "範例科技股份有限公司",
			latin: "Example Technology Inc.",
		});
		const orgs = await ctx.db.selectFrom("organization").select("id").execute();
		expect(orgs).toHaveLength(1);
	});

	it("keeps exactly one main identity", async () => {
		const result = await save(
			ctx,
			null,
			person(
				{ local: "張三" },
				{
					identities: [
						identity({ local: "甲公司" }, [], { isCurrent: false }),
						identity({ local: "乙公司" }, []),
						identity({ local: "丙公司" }, []),
					],
				},
			),
		);
		const zhang = await detail(ctx, result.personId);
		expect(zhang.identities.filter((item) => item.isPrimary)).toHaveLength(1);
		// No identity was marked, so the first current one becomes the main one and sorts first.
		expect(zhang.identities.map((item) => item.organization?.name.local)).toEqual([
			"乙公司",
			"丙公司",
			"甲公司",
		]);
	});

	it("allows only one profile marked as the owner's own", async () => {
		await save(ctx, null, person({ local: "我" }, { isSelf: true }));
		await expect(
			save(ctx, null, person({ local: "另一個我" }, { isSelf: true })),
		).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("rejects documents that are empty, self-contradictory or reach into another person", async () => {
		await expect(save(ctx, null, person({}))).rejects.toMatchObject({ code: "bad_request" });

		const other = await save(ctx, null, wangDaming());
		const foreign = other.identityIds[0];
		if (foreign === undefined) throw new Error("no identity");
		await expect(
			save(
				ctx,
				null,
				person({ local: "李四" }, { identities: [identity({}, [], { id: foreign })] }),
			),
		).rejects.toMatchObject({ code: "bad_request" });

		const twice = contact("email", "a@example.com", { id: "same-id" });
		await expect(
			save(ctx, null, person({ local: "李四" }, { contacts: [twice, { ...twice }] })),
		).rejects.toMatchObject({ code: "bad_request" });

		await expect(save(ctx, "no-such-person", person({ local: "李四" }))).rejects.toMatchObject({
			code: "not_found",
		});
		// Nothing of the failed saves was kept.
		const people = await ctx.db.selectFrom("person").select("id").execute();
		expect(people).toHaveLength(1);
	});

	it("makes people findable by any stored text, folded for width and case", async () => {
		const created = await save(ctx, null, wangDaming());
		const row = await ctx.db
			.selectFrom("person")
			.select("search_text")
			.where("id", "=", created.personId)
			.executeTakeFirstOrThrow();
		const lines = row.search_text.split("\n");
		expect(lines).toContain("王大明");
		expect(lines).toContain("davidwang");
		expect(lines).toContain("范例科技股份有限公司");
		expect(lines).toContain("董事长");
		expect(lines).toContain("0912345678");
		expect(lines).toContain("886912345678");
		expect(lines).toContain("半导体");
	});

	describe("editing linked records", () => {
		it("drops blank rows but retains a role with only a contact", async () => {
			const edit = person(
				{},
				{
					identities: [
						identity({}, [{ latin: "  " }], { contacts: [contact("email", " ")] }),
						identity({}, [], { contacts: [contact("phone", "123")] }),
					],
				},
			);
			const { personId } = await save(ctx, null, edit);
			expect((await detail(ctx, personId)).identities).toMatchObject([
				{ isPrimary: true, titles: [], contacts: [{ value: "123" }] },
			]);
		});

		it("refuses missing and foreign links without changing either person", async () => {
			const { personId } = await save(ctx, null, wangDaming());
			const other = await save(ctx, null, person({ latin: "Lin" }));
			const before = await detail(ctx, personId);
			const original = await detail(ctx, other.personId);
			const card = await createCard(ctx, { front: await renderTestCard() });
			const foreignTitle = before.identities[0]?.titles[0];
			const foreignContact = before.contacts[0];
			expect.assert(foreignTitle && foreignContact);
			const changes: Partial<PersonEdit>[] = [
				{ identities: [identity({}, [], { cardIds: ["gone"] })] },
				{ identities: [identity({}, [], { cardIds: [card.id] })] },
				{ identities: [identity({}, [], { organizationId: "gone" })] },
				{
					identities: [
						identity({}, [], {
							titles: [{ id: foreignTitle.id, title: foreignTitle.title, isCurrent: true }],
						}),
					],
				},
				{ contacts: [contact("email", "other@example.test", { id: foreignContact.id })] },
			];
			for (const change of changes) {
				await expect(
					save(ctx, other.personId, person({ latin: "Changed" }, change)),
				).rejects.toMatchObject({ code: "bad_request" });
			}
			expect(await detail(ctx, personId)).toEqual(before);
			expect(await detail(ctx, other.personId)).toEqual(original);
		});

		it("accepts only a confirmed face of the person as the chosen avatar", async () => {
			const edit = person({ latin: "Lin" });
			const { personId } = await save(ctx, null, edit);
			const own = await insertFace(ctx, embedding({ 1: 1 }), { personId });
			const unclaimed = await insertFace(ctx, embedding({ 2: 1 }));
			await save(ctx, personId, { ...edit, avatarFaceId: own });
			for (const avatarFaceId of ["gone", unclaimed]) {
				await expect(save(ctx, personId, { ...edit, avatarFaceId })).rejects.toMatchObject({
					code: "bad_request",
				});
			}
			expect((await detail(ctx, personId)).avatarFaceId).toBe(own);
		});

		it("redirects a merged organisation selection and refuses edits to a merged person", async () => {
			const { personId } = await save(ctx, null, wangDaming());
			const [kept, other] = (await detail(ctx, personId)).identities.map((i) => i.organization?.id);
			expect.assert(kept && other);
			await mergeOrganizations(ctx, kept, other, "owner");
			const edit = person(
				{ latin: "Lin" },
				{ identities: [identity({}, [], { organizationId: other })] },
			);
			const created = await save(ctx, null, edit);
			expect((await detail(ctx, created.personId)).identities[0]?.organization?.id).toBe(kept);
			await mergePeople(ctx, personId, created.personId, "owner");
			await expect(save(ctx, created.personId, edit)).rejects.toMatchObject({ code: "conflict" });
		});
	});
});
