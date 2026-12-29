import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, duringRead, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { AnyOrder, Hold, readsTable } from "../../../test/helpers/staging.ts";
import { organizationsQuerySchema, peopleQuerySchema } from "../../shared/api.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { AppContext } from "../context.ts";
import { archivePerson, deletePerson } from "./lifecycle.ts";
import { mergeOrganizations } from "./merge.ts";
import {
	deleteOrganization,
	getOrganization,
	listOrganizations,
	saveOrganization,
} from "./organizations.ts";
import { listPeople, savePerson } from "./people.ts";

describe("organisations", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const add = async (edit: PersonEdit) =>
		(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	const list = async (query: Record<string, unknown> = {}) =>
		(await listOrganizations(ctx.db, organizationsQuerySchema.parse(query))).items;
	const company = { local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." };

	const save = (id: string | null, local: string, latin: string, day = 1) =>
		saveOrganization(
			{ ...ctx, now: () => new Date(Date.UTC(2026, 1, day)) },
			id,
			{ name: { local, latin }, kind: "other", note: "", website: "", baseUpdatedAt: null },
			"owner",
		);

	it("rejects blank names and edits to an absorbed organisation", async () => {
		const one = await save(null, "甲社", "First");
		const two = await save(null, "乙社", "Second");
		for (const id of [null, one.id])
			await expect(save(id, " ", " ")).rejects.toMatchObject({ code: "bad_request" });
		expect((await getOrganization(ctx.db, one.id)).name).toEqual(one.name);
		await mergeOrganizations(ctx, one.id, two.id, "owner");
		await expect(save(two.id, "丙社", "")).rejects.toMatchObject({ code: "conflict" });
		expect((await save(one.id, "新社", "")).name).toEqual({ local: "新社", latin: "" });
		expect(await list({ q: "First" })).toEqual([]);
	});

	it("fills the kind of a single-script organisation without inventing a translation", async () => {
		const local = await save(null, "藍杉", "");
		const latin = await save(null, "", "Amber");
		await add(
			person(
				{ latin: "Bo Yu" },
				{ identities: [identity(local.name, []), identity(latin.name, [])] },
			),
		);
		expect(await list({ kind: "company" })).toMatchObject([
			{ id: local.id, name: local.name, personCount: 1 },
			{ id: latin.id, name: latin.name, personCount: 1 },
		]);
	});

	it("breaks ties by filing name and id across scripts, empty membership and dates", async () => {
		const a = await save(null, "", "Lab 02", 2);
		const b = await save(null, "木屋", "", 1);
		const c = await save(null, "", "Lab 2", 3);
		const d = await save(null, "", "Lab 1", 3);
		const db = ctx.db.withPlugin(new AnyOrder());
		const ids = async (sort: string, prefer: "local" | "latin") =>
			(await listOrganizations(db, organizationsQuerySchema.parse({ sort }), prefer)).items.map(
				(o) => o.id,
			);
		for (let i = 0; i < 8; i++) {
			expect(await ids("name", "local")).toEqual([b.id, d.id, a.id, c.id]);
			expect(await ids("people", "latin")).toEqual([d.id, a.id, c.id, b.id]);
			expect(await ids("recent", "local")).toEqual([d.id, c.id, a.id, b.id]);
		}
	});

	it("keeps tied roles and titles in creation order for the same member", async () => {
		await add(
			person(
				{ latin: "Yu Lin" },
				{
					identities: [
						identity(company, [{ latin: "Writer" }, { latin: "Editor" }]),
						identity(company, [{ latin: "Designer" }]),
					],
				},
			),
		);
		await ctx.db.updateTable("identity_title").set({ sort_order: 0 }).execute();
		const [org] = await list();
		if (!org) throw new Error("Missing organisation");
		const db = ctx.db.withPlugin(new AnyOrder());
		for (let i = 0; i < 8; i++) {
			const { members } = await getOrganization(db, org.id);
			expect(members.map((m) => m.titles.map((t) => t.title.latin))).toEqual([
				["Writer", "Editor"],
				["Designer"],
			]);
		}
	});

	it("returns the saved organisation with its member and titles from one read", async () => {
		const id = await add(
			person({ latin: "Yu Lin" }, { identities: [identity(company, [{ latin: "Editor" }])] }),
		);
		const [org] = await list();
		if (!org) throw new Error("Missing organisation");
		const result = await duringRead(
			runtime,
			new Hold(readsTable("identity")),
			(reader) =>
				saveOrganization(
					reader.ctx,
					org.id,
					{
						name: org.name,
						kind: org.kind,
						note: "Updated",
						website: "",
						baseUpdatedAt: org.updatedAt,
					},
					"owner",
				),
			() => deletePerson(ctx, id, { deleteCards: false }, "owner"),
		);
		expect(result.members).toMatchObject([
			{ person: { id }, titles: [{ title: { latin: "Editor" } }] },
		]);
	});

	it("omits a member deleted while the organisation is loading", async () => {
		const id = await add(person({ latin: "Yu Lin" }, { identities: [identity(company, [])] }));
		const [org] = await list();
		if (!org) throw new Error("Missing organisation");
		const hold = new Hold(readsTable("identity"));
		const detail = getOrganization(ctx.db.withPlugin(hold), org.id);
		await hold.reached;
		try {
			await deletePerson(ctx, id, { deleteCards: true }, "owner");
		} finally {
			hold.release();
		}
		expect(await detail).toMatchObject({ members: [], personCount: 0 });
	});

	it("lists organisations with how many people have a role there", async () => {
		await add(wangDaming());
		const lin = await add(
			person(
				{ local: "林小美" },
				{
					identities: [
						identity({ local: "範例科技(股)公司" }, [{ local: "工程師" }]),
						identity({ local: "範例科技" }, [{ local: "顧問" }], { isCurrent: false }),
					],
				},
			),
		);

		const all = await list();
		expect(all.map((org) => [org.name.local, org.personCount])).toEqual([
			["範例科技股份有限公司", 2],
			["台灣範例產業協會", 1],
		]);
		expect((await list({ kind: "association" })).map((org) => org.name.local)).toEqual([
			"台灣範例產業協會",
		]);
		expect((await list({ q: "example tech" })).map((org) => org.name.local)).toEqual([
			"範例科技股份有限公司",
		]);

		// Someone archived no longer counts.
		await archivePerson(ctx, lin, "owner");
		expect((await list())[0]?.personCount).toBe(1);
	});

	it("shows everyone at an organisation with the titles of that role, current roles first", async () => {
		await add(wangDaming());
		await add(
			person(
				{ local: "林小美" },
				{
					identities: [
						identity(company, [{ local: "前工程師" }], { isCurrent: false }),
						identity({ local: "別家公司" }, [{ local: "經理" }]),
					],
				},
			),
		);
		const [org] = await list({ q: "範例科技" });
		if (org === undefined) throw new Error("organisation missing");
		const detail = await getOrganization(ctx.db, org.id);
		expect(detail.personCount).toBe(2);
		expect(
			detail.members.map((member) => [
				member.person.name.local,
				member.isCurrent,
				member.titles.map((title) => title.title.local),
			]),
		).toEqual([
			["王大明", true, ["董事長", "執行長"]],
			["林小美", false, ["前工程師"]],
		]);
	});

	it("saves an edit, keeps member search in step, and refuses a name another one has", async () => {
		await add(wangDaming());
		const all = await list();
		const org = all.find((item) => item.kind === "company");
		const association = all.find((item) => item.kind === "association");
		if (org === undefined || association === undefined) throw new Error("organisation missing");

		const saved = await saveOrganization(
			ctx,
			org.id,
			{
				name: { local: "新名字科技股份有限公司", latin: "Newname Technology" },
				kind: "company",
				website: "https://newname.example",
				note: "2026 年改名",
				baseUpdatedAt: org.updatedAt,
			},
			"owner",
		);
		expect(saved.website).toBe("https://newname.example");
		const found = async (q: string) =>
			(await listPeople(ctx, peopleQuerySchema.parse({ q }))).items.map((item) => item.name.local);
		expect(await found("新名字")).toEqual(["王大明"]);
		expect(await found("範例科技")).toEqual([]);

		await expect(
			saveOrganization(
				ctx,
				association.id,
				{
					name: { local: "新名字科技(股)公司", latin: "" },
					kind: "association",
					website: "",
					note: "",
					baseUpdatedAt: null,
				},
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict", details: { organizationId: org.id } });
		await expect(
			saveOrganization(
				ctx,
				org.id,
				{ ...saved, name: saved.name, baseUpdatedAt: org.updatedAt },
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
	});

	it("follows a merged organisation to the one that absorbed it", async () => {
		await add(person({ local: "王大明" }, { identities: [identity({ local: "甲公司" }, [])] }));
		await add(person({ local: "林小美" }, { identities: [identity({ local: "甲企業" }, [])] }));
		const [first, second] = await list({ sort: "name" });
		if (first === undefined || second === undefined) throw new Error("organisation missing");
		await mergeOrganizations(ctx, first.id, second.id, "owner");
		const detail = await getOrganization(ctx.db, second.id);
		expect(detail.id).toBe(first.id);
		expect(detail.members).toHaveLength(2);
		expect(await list()).toHaveLength(1);
	});

	it("deletes only an organisation nobody belongs to", async () => {
		const wang = await add(
			person({ local: "王大明" }, { identities: [identity({ local: "甲公司" }, [])] }),
		);
		const [org] = await list();
		if (org === undefined) throw new Error("organisation missing");
		await expect(deleteOrganization(ctx, org.id, "owner")).rejects.toMatchObject({
			code: "conflict",
		});
		await savePerson(
			ctx,
			wang,
			{ edit: person({ local: "王大明" }), baseUpdatedAt: null },
			"owner",
		);
		await deleteOrganization(ctx, org.id, "owner");
		expect(await list()).toEqual([]);
		const created = await saveOrganization(
			ctx,
			null,
			{
				name: { local: "乙基金會", latin: "" },
				kind: "foundation",
				website: "",
				note: "",
				baseUpdatedAt: null,
			},
			"owner",
		);
		expect(created.members).toEqual([]);
		expect((await list())[0]?.kind).toBe("foundation");
	});
});
