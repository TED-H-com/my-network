import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	CallToolResultSchema,
	JSONRPCResultResponseSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lookupCards } from "../../../test/helpers/card-lookup.ts";
import { signedInApp, TEST_ORIGIN, type TestClient } from "../../../test/helpers/http.ts";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream, waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { cardListSchema } from "../../shared/api.ts";
import { localDate, newId } from "../../shared/ids.ts";
import { reviewSubject } from "../../shared/review.ts";
import { createApiToken } from "../auth/tokens.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { openReviewItem } from "../domain/review.ts";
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

	async function readTool(token: string, name: string, args: Record<string, unknown> = {}) {
		const response = await http.anonymous(path, {
			...request(name, args),
			headers: { ...headers, Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(200);
		const reply = JSONRPCResultResponseSchema.parse(await response.json());
		const result = CallToolResultSchema.parse(reply.result);
		expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
		const [item] = result.content;
		expect.assert(item?.type === "text");
		return JSON.parse(item.text) as unknown;
	}

	it.each(["read", "write"] as const)(
		"search_cards matches the wall for a %s token",
		async (scope) => {
			const { ctx } = runtime;
			const { query, older, newer, confirmed, archived, personId } = await lookupCards(ctx);
			const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
				name: "desk",
				scope,
			});
			expect(await readTool(token, "search_contacts", { query })).toMatchObject({ items: [] });
			const page = async (args: Record<string, unknown>, params: string) => {
				const response = await http.request(`/api/cards?q=${encodeURIComponent(query)}${params}`);
				const expected = cardListSchema.parse(await response.json());
				expect(await readTool(token, "search_cards", { query, ...args })).toEqual(expected);
				return expected;
			};
			const options = { status: "draft", limit: 1 };
			const params = "&status=draft&limit=1";
			const first = await page(options, params);
			expect(first).toMatchObject({ items: [{ id: newer, personId: null }], nextCursor: newer });
			const second = await page(
				{ ...options, cursor: first.nextCursor },
				`${params}&cursor=${first.nextCursor}`,
			);
			expect(second).toMatchObject({ items: [{ id: older, personId: null }], nextCursor: null });
			expect((await page({}, "")).items.map((c) => c.id)).toEqual([newer, older]);
			expect((await page({ status: "archived" }, "&status=archived")).items).toMatchObject([
				{ id: archived },
			]);
			const linked = await readTool(token, "search_cards", { contact: personId });
			expect(linked).toEqual(await (await http.request(`/api/cards?personId=${personId}`)).json());
			expect(linked).toMatchObject({ items: [{ id: confirmed }] });
			expect(mock().control.requests).toHaveLength(0);
		},
	);

	it("a read token sees the corrected MCP dashboard without changing questions or history", async () => {
		const { db, now } = runtime.ctx;
		const at = now().toISOString();
		const missing = newId();
		await openReviewItem(db, at, {
			kind: "duplicate_person",
			personId,
			subjectKey: reviewSubject.duplicatePair(personId, missing),
			payload: {
				scope: "pair",
				personIds: [personId, missing],
				reasons: ["email"],
				faceSimilarity: null,
			},
		});
		const { token } = await createApiToken(db, at, { name: "reader", scope: "read" });
		const rows = () => db.selectFrom("review_item").selectAll().orderBy("id").execute();
		const log = () => db.selectFrom("change_log").selectAll().orderBy("id").execute();
		const before = await rows();
		const history = await log();
		expect(await readTool(token, "get_dashboard")).toMatchObject({
			review: { total: 0, byKind: { duplicate_person: 0 } },
		});
		expect(await rows()).toEqual(before);
		expect(await log()).toEqual(history);
	});

	it.each(["HTTP", "MCP"])(
		"a read token counts stale AI reservations over %s without closing them",
		async (transport) => {
			const { db, now } = runtime.ctx;
			const at = now().toISOString();
			const { token } = await createApiToken(db, at, { name: "reader", scope: "read" });
			await db
				.insertInto("ai_usage")
				.values({
					id: newId(),
					at: new Date(Date.parse(at) - 16 * 60_000).toISOString(),
					month: localDate(runtime.ctx.config.timeZone, now()).slice(0, 7),
					provider: "openai-compatible",
					model: "mock-gpt-small",
					purpose: "tags",
					input_tokens: 0,
					output_tokens: 0,
					outcome: "pending",
					error_code: "",
				})
				.execute();
			const rows = () => db.selectFrom("ai_usage").selectAll().execute();
			const before = await rows();
			const url = "/api/settings/ai/usage";
			const usage =
				transport === "MCP"
					? await readTool(token, "get_ai_usage")
					: await (
							await http.anonymous(url, { headers: { Authorization: `Bearer ${token}` } })
						).json();
			expect(usage).toMatchObject({ totals: { calls: 1 } });
			expect(await rows()).toEqual(before);
			expect(await (await http.request(url)).json()).toEqual(usage);
			expect(await rows()).toMatchObject([{ outcome: "error", error_code: "abandoned" }]);
		},
	);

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
