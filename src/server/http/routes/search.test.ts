import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { ouyang, wangDaming } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../../tools/mock-upstream/server.ts";
import { useMockUpstream, waitFor } from "../../../../tools/mock-upstream/testkit.ts";
import { askResultSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { savePerson } from "../../domain/people.ts";
import { saveAiSettings } from "../../domain/settings.ts";

describe("natural language search over HTTP", () => {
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
	const configure = () =>
		saveAiSettings(runtime.ctx, {
			provider: "openai",
			model: "mock-gpt-small",
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
		});
	const path = "/api/search/ask";
	const request = { method: "POST", body: JSON.stringify({ question: "誰在協會？", limit: 10 }) };

	it("returns the interpreted filters and the contacts they select", async () => {
		await configure();
		for (const edit of [wangDaming(), ouyang()])
			await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
		mock().control.enqueue({
			value: {
				isSearch: true,
				understood: "協會會員",
				organizationKinds: ["association"],
				keywords: [],
				tags: [],
				receivedFrom: "",
				receivedTo: "",
				contactedFrom: "",
				contactedTo: "",
				notContactedSince: "",
				followup: "any",
				face: "any",
				sort: "name",
			},
		});
		const response = await client.request(path, request);
		expect(response.status).toBe(200);
		const result = askResultSchema.parse(await response.json());
		expect(result).toMatchObject({
			query: { limit: 10, orgKinds: ["association"] },
			understood: "協會會員",
			fallback: false,
			people: { total: 1, items: [{ name: { local: "王大明" } }] },
		});
		expect(mock().control.requests).toHaveLength(1);
	});

	it("refuses invalid questions, missing providers and read tokens without spending a call", async () => {
		const missing = await client.request(path, request);
		expect(missing.status).toBe(409);
		expect(await missing.json()).toMatchObject({ error: { code: "not_configured" } });
		await configure();
		const invalid = await client.request(path, {
			method: "POST",
			body: JSON.stringify({ question: " " }),
		});
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toMatchObject({
			error: { details: { issues: [{ path: "question" }] } },
		});
		const { ctx } = runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "reader",
			scope: "read",
		});
		const response = await client.anonymous(path, {
			...request,
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: { details: { reason: "read_only_token" } },
		});
		expect(mock().control.requests).toHaveLength(0);
	});

	it("cancels an in-flight search when the client disconnects", async () => {
		await configure();
		const { control } = mock();
		control.enqueue({ delayMs: 10000 });
		const controller = new AbortController();
		const pending = client.request(path, { ...request, signal: controller.signal });
		await waitFor(() => control.requests.length === 1);
		controller.abort();
		expect((await pending).status).toBe(499);
		await waitFor(() => control.requests[0]?.abandoned === true);
		expect(control.requests).toHaveLength(1);
	});
});
