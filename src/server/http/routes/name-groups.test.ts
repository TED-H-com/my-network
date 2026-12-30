import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { contact, identity, person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import {
	organizationListSchema,
	personListSchema,
	preferencesSchema,
} from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { saveOrganization } from "../../domain/organizations.ts";
import { savePerson } from "../../domain/people.ts";
import { writeSetting } from "../../domain/settings.ts";

let runtime: TestRuntime;
let client: TestClient;
beforeEach(async () => {
	runtime = await createTestRuntime();
	client = await signedInApp(runtime);
});
afterEach(async () => {
	await runtime.dispose();
});

const strokes = (count: number) => ({ kind: "strokes", count });
const letter = (letter: string) => ({ kind: "letter", letter });
const other = { kind: "other" };
const add = (edit: ReturnType<typeof person>) =>
	savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
async function refuse(url: string) {
	const response = await client.request(url);
	expect(response.status, url).toBe(400);
	expect(await response.json()).toMatchObject({ error: { code: "bad_request" } });
}

for (const path of ["people", "organizations"] as const) {
	it(`${path} lists the entire filtered index, jumps and continues with absolute cursors for owner and reader`, async () => {
		const { ctx } = runtime;
		const base = `/api/${path}?sort=name`;
		const get = async (query = "", token?: string) => {
			const res = token
				? await client.anonymous(base + query, { headers: { Authorization: `Bearer ${token}` } })
				: await client.request(base + query);
			expect(res.status).toBe(200);
			return (path === "people" ? personListSchema : organizationListSchema).parse(
				await res.json(),
			);
		};
		expect(await get()).toEqual({ items: [], groups: [], total: 0, nextCursor: null });
		await refuse(`${base}&from=A`);
		const insert = async (local: string, latin = "", keep = false) => {
			const name = { local, latin };
			const note = keep ? "orbit" : "";
			return path === "people"
				? add(person(name, { note }))
				: saveOrganization(
						ctx,
						null,
						{
							name,
							kind: keep ? "guild" : "company",
							note,
							website: "",
							baseUpdatedAt: null,
						},
						"owner",
					);
		};
		const end = await insert("5測試");
		const z = await insert("", "Zed Test");
		const ten = await insert("", "Écho 10", true);
		const second = await insert("陳測", "B Test", true);
		const first = await insert("𠀀測");
		const two = await insert("", "Echo 2");
		const again = await insert("", "Echo 02", true);
		const groups = [
			{ key: "s2", group: strokes(2), count: 1 },
			{ key: "s10", group: strokes(10), count: 1 },
			{ key: "E", group: letter("E"), count: 3 },
			{ key: "Z", group: letter("Z"), count: 1 },
			{ key: "other", group: other, count: 1 },
		];
		const all = await get();
		expect(all.groups).toEqual(groups);
		expect(all.items.map((i) => i.id)).toEqual([
			first.id,
			second.id,
			two.id,
			again.id,
			ten.id,
			z.id,
			end.id,
		]);
		expect(all.items.map((i) => i.group)).toEqual(
			groups.flatMap((g) => Array(g.count).fill(g.group)),
		);
		expect(await get("&limit=1&from=s2")).toMatchObject({
			groups,
			total: 7,
			items: [{ id: first.id }],
			nextCursor: "1",
		});
		const mid = await get("&limit=1&from=E");
		expect(mid).toMatchObject({ groups, total: 7, items: [{ id: two.id }], nextCursor: "3" });
		const next = await get(`&limit=3&from=E&cursor=${mid.nextCursor}`);
		expect(next).toMatchObject({
			groups,
			items: [{ id: again.id }, { id: ten.id }, { id: z.id }],
			nextCursor: "6",
		});
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			scope: "read",
			name: "index",
		});
		expect(await get("&from=other", token)).toMatchObject({
			groups,
			total: 7,
			items: [{ id: end.id, group: other }],
			nextCursor: null,
		});
		expect(await get("&cursor=6")).toEqual(await get("&from=other"));
		const subset = [groups[1], { ...groups[2], count: 2 }];
		expect((await get("&q=orbit&limit=1")).groups).toEqual(subset);
		if (path === "organizations") expect((await get("&kind=guild")).groups).toEqual(subset);
		for (const query of [
			"&from=X",
			"&from=s4",
			"&from=",
			"&from=e",
			"&from=Z&q=orbit",
			"&cursor=1&from=X",
		])
			await refuse(base + query);
		for (const sort of path === "people"
			? ["recent", "added", "followup", "last_contacted"]
			: ["recent", "people"]) {
			const url = `/api/${path}?sort=${sort}`;
			await refuse(`${url}&from=E`);
			const page = await (await client.request(url)).json();
			expect(page).not.toHaveProperty("groups");
			expect(page).not.toHaveProperty("items.0.group");
		}
		await writeSetting(
			ctx.db,
			ctx.now().toISOString(),
			"preferences",
			preferencesSchema.parse({ language: "en" }),
		);
		const english = await get();
		expect(english.groups).toEqual([
			groups[0],
			{ key: "B", group: letter("B"), count: 1 },
			...groups.slice(2),
		]);
		expect(english.items[0]?.id).toBe(first.id);
	});
}

it("counts tags, organization IDs and kinds before grouping and ignores separate family names", async () => {
	const role = identity({ local: "林測試社" }, [], { organizationKind: "association" });
	const saved = await add(
		person(
			{ latin: "Łuna Zed" },
			{
				familyName: { local: "", latin: "Zed" },
				givenName: { local: "", latin: "Łuna" },
				tags: [{ name: "Orbit", category: "custom", source: "user" }],
				identities: [role],
			},
		),
	);
	await add(
		person(
			{ local: "林測試" },
			{ identities: [identity({ local: "林測試二社" }, [], { organizationKind: "association" })] },
		),
	);
	await add(person({}, { nickname: "Bee", contacts: [contact("email", "no-name@example.org")] }));
	const get = async (query = "") =>
		personListSchema.parse(await (await client.request(`/api/people?${query}`)).json());
	expect((await get()).items.map((row) => row.group)).toEqual([strokes(8), letter("L"), other]);
	const only = { key: "L", group: letter("L"), count: 1 };
	for (const param of [
		`tagIds=${saved.tags[0]?.id}`,
		`organizationId=${saved.identities[0]?.organization?.id}`,
	]) {
		expect((await get(param)).groups).toEqual([only]);
		await refuse(`/api/people?${param}&from=other`);
	}
	expect((await get("orgKinds=association")).groups).toEqual([
		{ key: "s8", group: strokes(8), count: 1 },
		only,
	]);
	await refuse("/api/people?tagIds=invalid&from=L");
});

it("sorts recently added by creation time then ungrouped name and ID even after edits", async () => {
	const old = await add(person({ latin: "A Test" }));
	const z = await add(person({ latin: "Z Test" }));
	const a = await add(person({ latin: "Echo" }));
	const b = await add(person({ latin: "Écho" }));
	const other = await add(person({ local: "1 Test" }));
	const db = runtime.ctx.db;
	await db
		.updateTable("person")
		.set({ created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" })
		.execute();
	await db
		.updateTable("person")
		.set({ created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-02-01T00:00:00.000Z" })
		.where("id", "=", old.id)
		.execute();
	const ids = async (sort: string) =>
		personListSchema
			.parse(await (await client.request(`/api/people?sort=${sort}`)).json())
			.items.map((i) => i.id);
	expect(await ids("added")).toEqual([other.id, a.id, b.id, z.id, old.id]);
	expect(await ids("recent")).toEqual([old.id, other.id, a.id, b.id, z.id]);
});
