import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { identity, person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../../tools/mock-upstream/testkit.ts";
import {
	bulkTagResultSchema,
	tagListSchema,
	tagSuggestClearedSchema,
	tagSuggestionStatusSchema,
	tagSuggestQueuedSchema,
} from "../../../shared/api.ts";
import { tagSchema } from "../../../shared/model.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { savePerson } from "../../domain/people.ts";
import { createCardWork } from "../../domain/pipeline.ts";
import { saveAiSettings } from "../../domain/settings.ts";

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
		const kept = await add("Optics");
		const other = await add("Lenses");
		const clash = await send(`/${other.id}`, tag, "PUT");
		expect(clash.status).toBe(409);
		expect(await clash.json()).toMatchObject({ error: { details: { tagId: kept.id } } });
		const updated = await send(`/${other.id}`, { ...tag, name: "  Lens  " }, "PUT");
		expect(tagSchema.parse(await updated.json())).toMatchObject({ name: "Lens" });
		const id = await addPerson("Lee");
		await send("/bulk", { personIds: [id], tag: { ...tag, name: "Lens" }, action: "add" });
		const merged = await send(`/${kept.id}/merge`, { mergedId: other.id });
		expect(tagSchema.parse(await merged.json())).toEqual(kept);
		const tags = await list();
		expect(tags).toContainEqual({ ...kept, personCount: 1 });
		expect(tags.map((t) => t.id)).not.toContain(other.id);
		expect((await client.request(`${root}/${kept.id}`, { method: "DELETE" })).status).toBe(204);
		expect((await list()).map((t) => t.id)).not.toContain(kept.id);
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
			await send("/x", tag, "PUT"),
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
