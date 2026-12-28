import { once } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { newId } from "../../shared/ids.ts";
import { runMcpStdio } from "./stdio.ts";

let runtime: TestRuntime;
let stdin: PassThrough;
let stdout: PassThrough;
beforeEach(async () => {
	runtime = await createTestRuntime();
	stdin = new PassThrough();
	stdout = new PassThrough();
	return async () => {
		vi.useRealTimers();
		stdin.destroy();
		stdout.destroy();
		await runtime.dispose();
	};
});
function line(data: object) {
	return `${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`;
}
const tags = line({
	method: "tools/call",
	id: "tags",
	params: { name: "list_tags", arguments: {} },
});

it("returns immediately when the input was closed before the SDK connected", async () => {
	const closed = once(stdin, "close");
	stdin.destroy();
	await closed;
	await runMcpStdio(runtime.ctx, { stdin, stdout });
	expect(stdout.readableLength).toBe(0);
	expect(stdin.listenerCount("data")).toBe(0);
});

it("ignores malformed cancellation and drains both replies at EOF even if a lookup finishes first", async () => {
	const hold = new Hold(readsTable("tag"));
	const lookup = new Hold(readsTable("person"));
	const { ctx } = runtime;
	const running = runMcpStdio(
		{ ...ctx, db: ctx.db.withPlugin(hold).withPlugin(lookup) },
		{ stdin, stdout },
	);
	stdin.write(tags);
	await hold.reached;
	try {
		const ended = once(stdin, "end");
		stdin.end(
			line({ method: "notifications/cancelled", params: { requestId: "tags", reason: 42 } }) +
				line({
					id: "lookup",
					method: "tools/call",
					params: { name: "get_contact", arguments: { id: newId() } },
				}),
		);
		await Promise.all([ended, lookup.reached]);
		const ready = once(stdout, "readable");
		lookup.release();
		await ready;
		await setImmediate();
		expect(JSON.parse(stdout.read().toString())).toMatchObject({
			id: "lookup",
			result: { isError: true },
		});
		expect(stdin.listenerCount("data")).toBe(1);
	} finally {
		hold.release();
	}
	await running;
	expect(JSON.parse(stdout.read().toString())).toMatchObject({
		id: "tags",
		result: { content: [{ type: "text", text: expect.stringContaining('"items":[]') }] },
	});
	expect(stdin.listenerCount("data")).toBe(0);
});

it("skips the drain deadline when the SDK disconnects on an oversized unfinished line", async () => {
	const hold = new Hold(readsTable("tag"));
	const { ctx } = runtime;
	const running = runMcpStdio({ ...ctx, db: ctx.db.withPlugin(hold) }, { stdin, stdout });
	stdin.write(tags);
	await hold.reached;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		stdin.write(Buffer.alloc(10 * 1024 * 1024 + 1, 32));
		await setImmediate();
		expect(vi.getTimerCount()).toBe(0);
		expect(stdin.listenerCount("data")).toBe(0);
		expect(stdout.readableLength).toBe(0);
	} finally {
		hold.release();
		await vi.runAllTimersAsync();
		await running;
	}
});
