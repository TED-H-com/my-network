import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { savePerson } from "../domain/people.ts";
import { runMcpStdio } from "./stdio.ts";

it.each(["read", "write"] as const)("serves MCP lines until EOF with %s access", async (scope) => {
	const runtime = await createTestRuntime();
	const { ctx } = runtime;
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const lines = createInterface({ input: stdout });
	const replies = lines[Symbol.asyncIterator]();
	async function reply(): Promise<unknown> {
		const line = await replies.next();
		if (line.done) throw new Error("Missing response");
		return JSON.parse(line.value);
	}
	function send(method: string, params: Record<string, unknown>, id?: number) {
		stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
	}
	const running = runMcpStdio(ctx, { stdin, stdout, ...(scope === "write" ? { scope } : {}) });
	try {
		const { id: personId } = await savePerson(
			ctx,
			null,
			{ edit: wangDaming(), baseUpdatedAt: null },
			"owner",
		);
		send(
			"initialize",
			{
				protocolVersion: LATEST_PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "test", version: "1" },
			},
			1,
		);
		expect(await reply()).toMatchObject({ id: 1, result: { serverInfo: { name: "mynetwork" } } });
		send("notifications/initialized", {});
		send("tools/call", { name: "search_contacts", arguments: { query: "王大明" } }, 2);
		expect(await reply()).toMatchObject({
			id: 2,
			result: { content: [{ type: "text", text: expect.stringContaining("David Wang") }] },
		});
		send("tools/call", { name: "log_contact", arguments: { personId, date: "2026-08-15" } }, 3);
		const response = await reply();
		if (scope === "read") expect(response).toMatchObject({ id: 3, result: { isError: true } });
		else
			expect(response).toMatchObject({
				id: 3,
				result: { content: [{ text: expect.stringContaining("2026-08-15") }] },
			});
		const log = await ctx.db
			.selectFrom("change_log")
			.select("actor")
			.where("action", "=", "contacted")
			.execute();
		expect(log).toEqual(scope === "write" ? [{ actor: "mcp:stdio" }] : []);
	} finally {
		stdin.end();
		await running;
		lines.close();
		await runtime.dispose();
	}
	expect(stdin.listenerCount("data")).toBe(0);
});
