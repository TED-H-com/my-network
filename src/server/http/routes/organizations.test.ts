import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { identity, person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import {
	mergeResultSchema,
	organizationListSchema,
	type ServerEvent,
} from "../../../shared/api.ts";
import { organizationDetailSchema } from "../../../shared/model.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { savePerson } from "../../domain/people.ts";
import { writeSetting } from "../../domain/settings.ts";

describe("organizations over HTTP", () => {
	let runtime: TestRuntime;
	let client: TestClient;
	beforeEach(async () => {
		runtime = await createTestRuntime();
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		await runtime.dispose();
	});
	const root = "/api/organizations";
	const input = (latin: string, local = "") => ({
		name: { latin, local },
		kind: "company",
		note: "",
		website: "",
		baseUpdatedAt: null,
	});
	const send = (method: string, path: string, body: unknown) =>
		client.request(root + path, { method, body: JSON.stringify(body) });
	const add = async (latin: string, local = "") => {
		const response = await send("POST", "", input(latin, local));
		expect(response.status).toBe(201);
		return organizationDetailSchema.parse(await response.json());
	};
	const get = async (id: string) =>
		organizationDetailSchema.parse(await (await client.request(`${root}/${id}`)).json());
	const list = async (query: string) =>
		organizationListSchema.parse(await (await client.request(`${root}?${query}`)).json());

	it("sorts in the preferred script, pages and filters by name and kind", async () => {
		await add("Zebra", "A");
		await add("Bear", "Z");
		const query = "kind=company&sort=name&limit=1";
		expect((await list(query)).items[0]?.name.local).toBe("A");
		const { ctx } = runtime;
		await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
			showLocalNumbers: false,
			language: "en",
			defaultRegion: "US",
		});
		const page = await list(query);
		expect(page).toMatchObject({ items: [{ name: { latin: "Bear" } }], total: 2, nextCursor: "1" });
		expect((await list(`${query}&cursor=${page.nextCursor}`)).items[0]?.name.latin).toBe("Zebra");
		expect((await list("q=zebra")).total).toBe(1);
		expect((await list("kind=association")).total).toBe(0);
	});

	it("edits, reports the latest timestamp on stale writes and deletes an unused organization", async () => {
		const events: ServerEvent[] = [];
		const unsubscribe = runtime.ctx.events.subscribe((event) => events.push(event));
		const org = await add("Seahorse");
		const changed = { type: "organization", organizationId: org.id };
		expect(events.splice(0)).toEqual([changed]);
		const path = `/${org.id}`;
		const update = {
			...input("Seahorse Labs"),
			baseUpdatedAt: org.updatedAt,
			note: "  Meet in May  ",
		};
		const saved = organizationDetailSchema.parse(await (await send("PUT", path, update)).json());
		expect(saved).toMatchObject({ name: { latin: "Seahorse Labs" }, note: "Meet in May" });
		expect(events.splice(0)).toEqual([changed]);
		const stale = await send("PUT", path, {
			...update,
			note: "Discard",
			baseUpdatedAt: "2001-01-01T00:00:00.000Z",
		});
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			error: { details: { updatedAt: saved.updatedAt } },
		});
		expect(await get(org.id)).toEqual(saved);
		expect(events).toEqual([]);
		expect((await client.request(root + path, { method: "DELETE" })).status).toBe(204);
		unsubscribe();
		expect(events).toEqual([changed]);
		expect((await client.request(root + path)).status).toBe(404);
	});

	it("refuses to delete a merged organization and preserves the survivor's members and undo", async () => {
		const acorn = await add("Acorn");
		const oak = await add("Oak");
		const edit = person(
			{ latin: "Lee" },
			{ identities: [identity(acorn.name, [{ latin: "Designer" }], { organizationId: acorn.id })] },
		);
		await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const before = await get(acorn.id);
		expect(before.personCount).toBe(1);
		expect((await send("POST", `/${acorn.id}/merge`, { mergedId: oak.id })).status).toBe(200);
		const merged = await get(acorn.id);
		const refused = await client.request(`${root}/${oak.id}`, { method: "DELETE" });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ error: { code: "conflict" } });
		expect(await get(oak.id)).toEqual({ ...merged, mergeId: expect.any(String) });
		expect(await get(acorn.id)).toEqual(merged);
		expect((await send("POST", `/${oak.id}/unmerge`, {})).status).toBe(200);
		expect(await get(oak.id)).toMatchObject({ id: oak.id, name: oak.name, members: [] });
		expect(await get(acorn.id)).toMatchObject({ name: acorn.name, members: before.members });
	});

	it("keeps roles attached across a reversible merge and refuses to delete a member's organization", async () => {
		const { id: keptId } = await add("Acorn");
		const { id: mergedId, name } = await add("Oak");
		const edit = person(
			{ latin: "Jane" },
			{ identities: [identity(name, [{ latin: "Manager" }], { organizationId: mergedId })] },
		);
		await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const refused = await client.request(`${root}/${mergedId}`, { method: "DELETE" });
		expect(refused.status).toBe(409);
		const events: ServerEvent[] = [];
		const unsubscribe = runtime.ctx.events.subscribe((event) => events.push(event));
		const changes = [keptId, mergedId].map((organizationId) => ({
			type: "organization",
			organizationId,
		}));
		const merged = await send("POST", `/${keptId}/merge`, { mergedId });
		expect(events.splice(0)).toEqual(changes);
		expect(mergeResultSchema.parse(await merged.json())).toEqual({
			keptId,
			mergedId,
			mergeId: expect.any(String),
		});
		expect(await get(mergedId)).toMatchObject({
			id: keptId,
			members: [{ person: { name: { latin: "Jane" } } }],
		});
		const undone = await client.request(`${root}/${mergedId}/unmerge`, { method: "POST" });
		unsubscribe();
		expect(events).toEqual(changes);
		expect(mergeResultSchema.parse(await undone.json())).toEqual({ keptId, mergedId });
		expect(await get(mergedId)).toMatchObject({ id: mergedId, personCount: 1 });
		expect((await get(keptId)).members).toEqual([]);
	});

	it("rejects malformed queries and bodies and reports unknown organizations", async () => {
		for (const response of [
			await client.request(`${root}?sort=nonsense`),
			await send("POST", "", {}),
			await send("PUT", "/x", { ...input("Oak"), kind: "bad" }),
			await send("POST", "/x/merge", {}),
		]) {
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: { details: { issues: expect.any(Array) } },
			});
		}
		for (const [method, path, body] of [
			["GET", "/x"],
			["DELETE", "/x"],
			["PUT", "/x", input("Oak")],
			["POST", "/x/merge", { mergedId: "y" }],
			["POST", "/x/unmerge"],
		] as const) {
			const response = await client.request(root + path, {
				method,
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			expect(response.status, path).toBe(404);
		}
	});

	it("reserves deletion for the signed-in owner and lets a write token merge", async () => {
		const { ctx } = runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "writer",
			scope: "write",
		});
		const headers = { Authorization: `Bearer ${token}` };
		const kept = await add("Kept Optics");
		const unused = await add("Unused Optics");
		const refused = await client.anonymous(`${root}/${unused.id}`, { method: "DELETE", headers });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({
			error: { details: { reason: "session_required" } },
		});
		expect((await get(unused.id)).name.latin).toBe("Unused Optics");
		const merged = await client.anonymous(`${root}/${kept.id}/merge`, {
			method: "POST",
			headers,
			body: JSON.stringify({ mergedId: unused.id }),
		});
		expect(merged.status).toBe(200);
		const other = await add("Other Optics");
		expect((await send("DELETE", `/${other.id}`, undefined)).status).toBe(204);
	});

	it("allows a reader to browse and refuses every write", async () => {
		const { ctx } = runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "reader",
			scope: "read",
		});
		const headers = { Authorization: `Bearer ${token}` };
		expect((await client.anonymous(root, { headers })).status).toBe(200);
		for (const [method, path] of [
			["POST", ""],
			["PUT", "/x"],
			["DELETE", "/x"],
			["POST", "/x/merge"],
			["POST", "/x/unmerge"],
		] as const) {
			const response = await client.anonymous(root + path, { method, headers });
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				error: { details: { reason: "read_only_token" } },
			});
		}
	});
});
