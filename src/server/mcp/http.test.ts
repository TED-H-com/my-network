import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, TEST_ORIGIN, type TestClient } from "../../../test/helpers/http.ts";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream, waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { createApiToken } from "../auth/tokens.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { createLogger } from "../log.ts";

const path = "/api/mcp";
const headers = {
	"Content-Type": "application/json",
	Accept: "application/json, text/event-stream",
};
const request = (name: string, args: Record<string, unknown>) => ({
	method: "POST",
	headers,
	body: JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name, arguments: args },
	}),
});

describe("stateless MCP through the authenticated app", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let http: TestClient;
	let personId: string;
	beforeEach(async () => {
		runtime = await createTestRuntime({
			MYNETWORK_AI_PROVIDER: "openai-compatible",
			MYNETWORK_AI_MODEL: "mock-gpt-small",
			MYNETWORK_AI_API_KEY: MOCK_API_KEY,
			MYNETWORK_AI_BASE_URL: mock().url,
		});
		http = await signedInApp(runtime);
		personId = (
			await savePerson(runtime.ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner")
		).id;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it.each(["read", "write"] as const)(
		"initializes, lists and calls tools with a %s token",
		async (scope) => {
			const { ctx } = runtime;
			const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
				name: "desk",
				scope,
			});
			const transport = new StreamableHTTPClientTransport(new URL(path, TEST_ORIGIN), {
				requestInit: { headers: { Authorization: `Bearer ${token}` } },
				fetch: async (url, init) => http.app.request(new Request(url, init)),
			});
			const client = new Client({ name: "test", version: "1" });
			try {
				await client.connect(transport);
				expect(client.getServerVersion()?.name).toBe("mynetwork");
				expect(transport.sessionId).toBeUndefined();
				expect((await client.listTools()).tools.map((t) => t.name)).toContain("log_contact");
				const search = await client.callTool({
					name: "search_contacts",
					arguments: { query: "Wang" },
				});
				expect(search.content).toMatchObject([
					{ type: "text", text: expect.stringContaining("王大明") },
				]);
				const log = await client.callTool({
					name: "log_contact",
					arguments: { personId, date: "2026-08-15" },
				});
				expect(log.isError ?? false).toBe(scope === "read");
				if (scope === "read") expect(JSON.stringify(log.content)).toContain("can only read");
				expect((await getPerson(ctx.db, personId)).lastContactedDate).toBe(
					scope === "write" ? "2026-08-15" : null,
				);
				const changes = await ctx.db
					.selectFrom("change_log")
					.select("actor")
					.where("action", "=", "contacted")
					.execute();
				expect(changes).toEqual(scope === "write" ? [{ actor: "token:desk" }] : []);
			} finally {
				await client.close();
			}
		},
	);

	it("requires authentication, checks the session origin and records same-origin edits as owner", async () => {
		const init = request("log_contact", { personId });
		expect((await http.anonymous(path, init)).status).toBe(401);
		expect(
			(
				await http.request(path, {
					...init,
					headers: { ...headers, Origin: "https://elsewhere.example" },
				})
			).status,
		).toBe(403);
		const response = await http.request(path, init);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			id: 1,
			result: { content: [{ type: "text", text: expect.stringContaining(personId) }] },
		});
		expect(
			await runtime.ctx.db
				.selectFrom("change_log")
				.select("actor")
				.where("action", "=", "contacted")
				.execute(),
		).toEqual([{ actor: "owner" }]);
	});

	it.each(["GET", "DELETE"])("does not open a stream or a session for %s", async (method) => {
		expect((await http.anonymous(path, { method })).status).toBe(401);
		const response = await http.request(path, { method });
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("POST");
		expect(await response.json()).toMatchObject({
			jsonrpc: "2.0",
			id: null,
			error: { code: -32000 },
		});
	});

	it("cancels a pending provider request when HTTP disconnects", async () => {
		const errors: string[] = [];
		runtime.ctx.log = createLogger("error", (line) => errors.push(line));
		mock().control.enqueue({ delayMs: 10000 });
		const controller = new AbortController();
		const pending = http.request(path, {
			...request("ask_contacts", { question: "Anyone in Taipei?" }),
			signal: controller.signal,
		});
		await waitFor(() => mock().control.requests.length === 1);
		controller.abort();
		expect((await pending).status).toBe(499);
		await waitFor(() => mock().control.requests[0]?.abandoned === true);
		expect(errors).toEqual([]);
	});
});
