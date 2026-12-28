import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { signedInApp, TEST_ORIGIN, type TestClient } from "../../../test/helpers/http.ts";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { newId } from "../../shared/ids.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { savePerson } from "../domain/people.ts";
import { type AppEnv, buildProxyList, requireAuth } from "../http/auth.ts";
import { securityHeaders } from "../http/security.ts";
import { createLogger } from "../log.ts";
import { registerMcpRoutes } from "./http.ts";

let runtime: TestRuntime;
let client: TestClient;
let logs: string[];
const path = "/api/mcp";
const headers = {
	"Content-Type": "application/json",
	Accept: "application/json, text/event-stream",
};
beforeEach(async () => {
	logs = [];
	runtime = await createTestRuntime({}, { log: createLogger("error", (line) => logs.push(line)) });
	client = await signedInApp(runtime);
	return () => runtime.dispose();
});
function call(name: string, args: Record<string, unknown> = {}) {
	return {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	};
}
async function toolError(response: Response, code: string, message: string) {
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toMatchObject({
		id: 1,
		result: {
			isError: true,
			content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }],
		},
	});
}

it("returns a tool error for an edit of a missing contact", async () => {
	await toolError(
		await client.request(path, call("append_note", { personId: newId(), text: "Met at lunch" })),
		"not_found",
		"Person not found",
	);
	expect(logs).toEqual([]);
});

it("refuses an edit if deletion wins between version lookup and snapshot", async () => {
	const { ctx } = runtime;
	const { id } = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	const hold = new Hold(readsTable("person"));
	const held = await signedInApp({ ...runtime, ctx: { ...ctx, db: ctx.db.withPlugin(hold) } });
	const pending = held.request(path, call("set_followup", { personId: id, date: "2027-02-05" }));
	await hold.reached;
	try {
		await deletePerson(ctx, id, { deleteCards: true }, "owner");
	} finally {
		hold.release();
	}
	await toolError(await pending, "not_found", "Person not found");
	expect(await ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
	expect(logs).toEqual([]);
});

it("logs a failed MCP tool by name and keeps storage details out of its result", async () => {
	await runtime.ctx.db.schema.alterTable("tag").renameTo("unavailable_tag").execute();
	await toolError(
		await client.request(path, call("list_tags")),
		"internal",
		"Something went wrong on the server",
	);
	expect(logs.map((line) => JSON.parse(line))).toMatchObject([
		{
			message: "MCP tool failed",
			name: "list_tags",
			level: "error",
			error: { cause: { message: expect.stringContaining("tag") } },
		},
	]);
});

it.each(["before dispatch", "during connection"])(
	"leaves the MCP body unread on disconnect %s",
	async (when) => {
		const app = new Hono<AppEnv>();
		const cancel = new AbortController();
		app.use("*", securityHeaders());
		app.use(path, requireAuth(runtime.ctx, buildProxyList([])));
		app.use(path, async (_, next) => {
			if (when === "before dispatch") cancel.abort();
			// next enters the route synchronously up to its first await (the SDK connection).
			const pending = next();
			if (when === "during connection") cancel.abort();
			await pending;
		});
		registerMcpRoutes(app, runtime.ctx);
		const request = new Request(TEST_ORIGIN + path, {
			...call("list_tags"),
			headers: { ...headers, Cookie: client.cookie, Origin: TEST_ORIGIN },
			signal: cancel.signal,
		});
		const response = await app.request(request);
		expect(response.status).toBe(499);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.body).toBeNull();
		expect(request.bodyUsed).toBe(false);
	},
);
