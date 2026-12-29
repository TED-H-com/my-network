import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { identity, person, personWithTags } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../../tools/mock-upstream/testkit.ts";
import {
	bulkTagResultSchema,
	type ServerEvent,
	tagListSchema,
	tagSuggestClearedSchema,
	tagSuggestionStatusSchema,
	tagSuggestQueuedSchema,
} from "../../../shared/api.ts";
import { tagSchema } from "../../../shared/model.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { savePerson } from "../../domain/people.ts";
import { createCardWork } from "../../domain/pipeline.ts";
import { saveAiSettings, writeSetting } from "../../domain/settings.ts";

describe("tags over HTTP", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let client: TestClient;
	beforeEach(async () => {
		runtime = await createTestRuntime();
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const root = "/api/tags";
	const tag = { name: "Optics", category: "industry" };
	const send = (path: string, body: unknown, method = "POST") =>
		client.request(root + path, { method, body: JSON.stringify(body) });
	const add = async (name: string) => {
		const response = await send("", { ...tag, name });
		expect(response.status).toBe(201);
		return tagSchema.parse(await response.json());
	};
	const list = async () => tagListSchema.parse(await (await client.request(root)).json()).items;
	const addPerson = async (latin: string) =>
		(
			await savePerson(
				runtime.ctx,
				null,
				{
					edit: person(
						{ latin },
						{ identities: [identity({ latin: "Example Labs" }, [{ latin: "Designer" }])] },
					),
					baseUpdatedAt: null,
				},
				"owner",
			)
		).id;
	const configure = () =>
		saveAiSettings(runtime.ctx, {
			provider: "openai",
			model: "mock-gpt-small",
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
		});

	it("renames a tag, refuses a name conflict, merges and deletes", async () => {
		const events: ServerEvent[] = [];
		const unsubscribe = runtime.ctx.events.subscribe((event) => events.push(event));
		const changed = { type: "tags" };
		const kept = await add("Optics");
		const other = await add("Lenses");
		expect(events.splice(0)).toEqual([changed, changed]);
		const clash = await send(`/${other.id}`, { ...tag, base: other }, "PUT");
		expect(clash.status).toBe(409);
		expect(events).toEqual([]);
		expect(await clash.json()).toMatchObject({ error: { details: { tagId: kept.id } } });
		const updated = await send(`/${other.id}`, { ...tag, base: other, name: "  Lens  " }, "PUT");
		expect(tagSchema.parse(await updated.json())).toMatchObject({ name: "Lens" });
		expect(events.splice(0)).toEqual([changed]);
		const id = await addPerson("Lee");
		await send("/bulk", { personIds: [id], tag: { ...tag, name: "Lens" }, action: "add" });
		expect(events.splice(0)).toEqual([changed, { type: "person", personId: id }]);
		const merged = await send(`/${kept.id}/merge`, { mergedId: other.id });
		expect(events.splice(0)).toEqual([changed]);
		expect(tagSchema.parse(await merged.json())).toEqual(kept);
		const tags = await list();
		expect(tags).toContainEqual({ ...kept, personCount: 1 });
		expect(tags.map((t) => t.id)).not.toContain(other.id);
		expect((await client.request(`${root}/${kept.id}`, { method: "DELETE" })).status).toBe(204);
		unsubscribe();
		expect(events).toEqual([changed]);
		expect((await list()).map((t) => t.id)).not.toContain(kept.id);
	});

	it("requires a tag base, reports stale edits without events and accepts explicit null", async () => {
		const base = await add("Alpha");
		const put = (body: unknown) => send(`/${base.id}`, body, "PUT");
		const events: ServerEvent[] = [];
		const unsubscribe = runtime.ctx.events.subscribe((event) => events.push(event));
		expect((await put(tag)).status).toBe(400);
		expect((await put({ ...tag, base: { name: base.name } })).status).toBe(400);
		const stored = tagSchema.parse(await (await put({ ...tag, base })).json());
		expect(stored).toEqual({ ...tag, id: base.id });
		for (const edit of [{ name: "Local" }, { category: "custom" }]) {
			const response = await put({ ...base, base, ...edit });
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", details: { reason: "tag_changed", stored } },
			});
		}
		expect(events).toEqual([{ type: "tags" }]);
		expect(await list()).toContainEqual({ ...stored, personCount: 0 });
		expect(await (await put({ ...base, base: null })).json()).toEqual(base);
		unsubscribe();
	});

	it("reserves tag merge and deletion for the signed-in owner", async () => {
		const { ctx } = runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "writer",
			scope: "write",
		});
		const kept = await add("Optics");
		const other = await add("Lens");
		const merge = { method: "POST", body: JSON.stringify({ mergedId: other.id }) };
		const remove = { method: "DELETE" };
		const path = `${root}/${kept.id}`;
		for (const [url, init] of [
			[`${path}/merge`, merge],
			[path, remove],
		] as const) {
			const response = await client.anonymous(url, {
				...init,
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				error: { details: { reason: "session_required" } },
			});
		}
		expect((await client.request(`${path}/merge`, merge)).status).toBe(200);
		expect((await client.request(path, remove)).status).toBe(204);
	});

	it("adds and removes one tag for several people and returns only the changed ids", async () => {
		const personIds = [await addPerson("Ann"), await addPerson("Bob")];
		const bulk = async (action: string) =>
			bulkTagResultSchema.parse(await (await send("/bulk", { personIds, tag, action })).json());
		const added = await bulk("add");
		expect(added.changed.sort()).toEqual([...personIds].sort());
		expect(await list()).toContainEqual({ ...added.tag, personCount: 2 });
		expect((await bulk("add")).changed).toEqual([]);
		expect((await bulk("remove")).changed.sort()).toEqual([...personIds].sort());
		expect(await list()).toContainEqual({ ...added.tag, personCount: 0 });
	});

	it("returns a 409 tag_limit conflict without contact data or events", async () => {
		const { ctx } = runtime;
		const edit = personWithTags("Ana", 200);
		const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const events: ServerEvent[] = [];
		const unsubscribe = ctx.events.subscribe((event) => events.push(event));
		const response = await send("/bulk", { personIds: [id], tag, action: "add" });
		unsubscribe();
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			error: {
				code: "conflict",
				message: "Each person can have up to 200 tags.",
				details: { reason: "tag_limit", limit: 200, atLimit: 1 },
			},
		});
		expect(events).toEqual([]);
	});

	it("refuses an over-quota batch and reports exhausted quota for already queued tags", async () => {
		const id = await addPerson("Jane");
		const queue = () => send("/suggestions", { personIds: [id] });
		await configure();
		await queue();
		const { ctx } = runtime;
		await writeSetting(ctx.db, ctx.now().toISOString(), "aiLimits", {
			monthlyCalls: 0,
			monthlyTokens: null,
			warningPercent: 80,
		});
		expect((await queue()).status).toBe(429);
		const work = createCardWork(ctx);
		try {
			await work.start();
			await work.idle();
			const status = await (await client.request(`${root}/suggestions`)).json();
			expect(status).toMatchObject({
				failed: [{ personId: id, error: expect.stringMatching(/^quota_exceeded:/) }],
			});
			expect(mock().control.requests).toHaveLength(0);
		} finally {
			await work.stop();
		}
	});

	it("queues only once, shows the worker's failure and clears it", async () => {
		const id = await addPerson("Jane");
		const queue = () => send("/suggestions", { personIds: [id] });
		const status = async () =>
			tagSuggestionStatusSchema.parse(await (await client.request(`${root}/suggestions`)).json());
		expect(await (await queue()).json()).toMatchObject({ error: { code: "not_configured" } });
		await configure();
		expect(tagSuggestQueuedSchema.parse(await (await queue()).json())).toEqual({
			queued: 1,
			alreadyQueued: 0,
			skipped: 0,
		});
		expect(tagSuggestQueuedSchema.parse(await (await queue()).json()).alreadyQueued).toBe(1);
		expect((await status()).waiting).toBe(1);
		mock().control.enqueue({ status: 401 });
		const work = createCardWork(runtime.ctx);
		try {
			await work.start();
			await work.idle();
			expect(await status()).toMatchObject({
				waiting: 0,
				failedCount: 1,
				failed: [{ personId: id, error: expect.stringContaining("401") }],
			});
			const cleared = await client.request(`${root}/suggestions/failed`, { method: "DELETE" });
			expect(tagSuggestClearedSchema.parse(await cleared.json())).toEqual({ cleared: 1 });
			expect((await status()).failedCount).toBe(0);
		} finally {
			await work.stop();
		}
	});

	it("reports validation issues and missing tag or person ids", async () => {
		for (const response of [
			await send("", { ...tag, name: " " }),
			await send("/x", {}, "PUT"),
			await send("/x/merge", {}),
			await send("/bulk", { tag, personIds: [], action: "add" }),
			await send("/suggestions", { personIds: [] }),
		]) {
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: { details: { issues: expect.any(Array) } },
			});
		}
		await configure();
		for (const response of [
			await send("/x", { ...tag, base: null }, "PUT"),
			await send("/x/merge", { mergedId: "y" }),
			await client.request(`${root}/x`, { method: "DELETE" }),
			await send("/bulk", { tag, personIds: ["x"], action: "remove" }),
			await send("/suggestions", { personIds: ["x"] }),
		]) {
			expect(response.status).toBe(404);
		}
	});

	it("allows read tokens to see status but never mutate tags or queue requests", async () => {
		const { ctx } = runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "reader",
			scope: "read",
		});
		const headers = { Authorization: `Bearer ${token}` };
		expect((await client.anonymous(`${root}/suggestions`, { headers })).status).toBe(200);
		for (const [method, path] of [
			["POST", ""],
			["PUT", "/x"],
			["DELETE", "/x"],
			["POST", "/x/merge"],
			["POST", "/bulk"],
			["POST", "/suggestions"],
			["DELETE", "/suggestions/failed"],
		] as const) {
			const response = await client.anonymous(root + path, { method, headers });
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				error: { details: { reason: "read_only_token" } },
			});
		}
	});
});
