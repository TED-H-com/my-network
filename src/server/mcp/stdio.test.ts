import { once } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import * as ask from "../domain/ask.ts";
import * as people from "../domain/people.ts";
import { runMcpStdio } from "./stdio.ts";

it("writes the reply to a pending contact update before closing at EOF", async () => {
	const runtime = await createTestRuntime();
	const { ctx } = runtime;
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	try {
		const { id: personId } = await people.savePerson(
			ctx,
			null,
			{ edit: wangDaming(), baseUpdatedAt: null },
			"owner",
		);
		const markContacted = people.markContacted;
		vi.spyOn(people, "markContacted").mockImplementationOnce(async (...args) => {
			const saved = await markContacted(...args);
			const ended = once(stdin, "end");
			stdin.end();
			await ended;
			await setImmediate();
			return saved;
		});
		const running = runMcpStdio(ctx, { scope: "write", stdin, stdout });
		const params = { name: "log_contact", arguments: { personId, date: "2026-08-15" } };
		stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: "last", method: "tools/call", params })}\n`,
		);
		await running;
		expect(JSON.parse(stdout.read().toString())).toMatchObject({
			id: "last",
			result: { content: [{ text: expect.stringContaining("2026-08-15") }] },
		});
		expect(stdin.listenerCount("data")).toBe(0);
	} finally {
		vi.restoreAllMocks();
		await runtime.dispose();
	}
});

it.each(["cancel", "timeout"])(
	"ends a stalled stdio request on %s without a reply",
	async (mode) => {
		const runtime = await createTestRuntime();
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const error = vi.spyOn(runtime.ctx.log, "error");
			const pending = vi
				.spyOn(ask, "askPeople")
				.mockImplementationOnce(async (_ctx, _request, options) => {
					const signal = options?.signal;
					if (!signal) throw new Error("Missing tool signal");
					await once(signal, "abort");
					throw signal.reason;
				});
			const running = runMcpStdio(runtime.ctx, { scope: "write", stdin, stdout });
			const params = { name: "ask_contacts", arguments: { question: "Anyone in Taipei?" } };
			stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`);
			await setImmediate();
			const signal = pending.mock.calls[0]?.[2]?.signal;
			expect(signal?.aborted).toBe(false);
			if (mode === "cancel") {
				stdin.write(
					'{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n',
				);
			}
			stdin.end();
			await setImmediate();
			if (mode === "timeout") {
				await vi.advanceTimersByTimeAsync(9_999);
				expect(signal?.aborted).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
			}
			expect(signal?.aborted).toBe(true);
			expect(stdin.listenerCount("data")).toBe(0);
			await running;
			await setImmediate();
			expect(stdout.readableLength).toBe(0);
			expect(error).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			await runtime.dispose();
		}
	},
);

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
		const { id: personId } = await people.savePerson(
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
