import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { organizationsQuerySchema, peopleQuerySchema } from "../../shared/api.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { AppContext } from "../context.ts";
import { archivePerson } from "./lifecycle.ts";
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
