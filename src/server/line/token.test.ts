import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import {
	held,
	lineChannel,
	useMockUpstream as mockUpstream,
} from "../../../tools/mock-upstream/testkit.ts";
import { botInfo } from "./info.ts";
import { endpoints, lineRequest } from "./transport.ts";

const mock = mockUpstream();
let runtime: TestRuntime;
const creds = { channelId: "12345", channelSecret: "test-secret" };
beforeEach(async () => {
	const { line } = lineChannel(mock(), creds.channelId, creds.channelSecret);
	runtime = await createTestRuntime(
		{ MYNETWORK_TEST_LINE_ORIGIN: mock().url },
		{ now: () => new Date(line.now) },
	);
});
afterEach(async () => runtime.dispose());
function info() {
	return botInfo(runtime.ctx, creds);
}
const token = "/oauth2/v3/token",
	bot = "/v2/bot/info";
const paths = () => mock().control.requests.map((r) => r.path);
it("switches all four endpoints together and defaults to the published hosts", () => {
	const { url } = mock();
	expect(endpoints(runtime.ctx)).toEqual({
		api: url,
		data: url,
		script: `${url}/liff/edge/2/sdk.js`,
		liff: `${url}/`,
	});
	runtime.config.lineTestOrigin = null;
	expect(endpoints(runtime.ctx)).toEqual({
		api: "https://api.line.me",
		data: "https://api-data.line.me",
		script: "https://static.line-scdn.net/liff/edge/2/sdk.js",
		liff: "https://liff.line.me/",
	});
});
it("shares one pending token, reuses it and refreshes exactly 30 seconds early", async () => {
	const { control } = mock();
	control.enqueue({ hold: "issue" });
	const calls = Promise.all([info(), info(), info()]);
	await held(control, "issue");
	expect(paths()).toEqual([token]);
	expect(JSON.stringify(control.requests)).not.toContain(creds.channelSecret);
	control.release("issue");
	await calls;
	control.line.now += 869999;
	await info();
	control.line.now++;
	await info();
	expect(paths()).toEqual([token, bot, bot, bot, bot, token, bot]);
});
it("reissues once on 401, evicts a refused retry and does not retry other failures", async () => {
	const { control } = mock();
	await info();
	control.enqueue({ status: 401 });
	await info();
	expect(paths()).toEqual([token, bot, bot, token, bot]);
	control.enqueue({ status: 401 }, {}, { status: 401 });
	await expect(info()).rejects.toMatchObject({
		code: "upstream_failed",
		details: { reason: "auth", status: 401 },
	});
	expect(paths().slice(5)).toEqual([bot, token, bot]);
	control.enqueue({}, { status: 503 });
	await expect(info()).rejects.toMatchObject({ details: { reason: "server", status: 503 } });
	expect(paths().slice(8)).toEqual([token, bot]);
});
it("shares refresh across concurrent 401s and detaches late results on rotation", async () => {
	const { control } = mock();
	await info();
	control.enqueue({ hold: "old", status: 401 }, { status: 401 }, { hold: "refresh" });
	const first = info();
	await held(control, "old");
	const second = info();
	await held(control, "refresh");
	control.release("old");
	control.release("refresh");
	await Promise.all([first, second]);
	expect(paths().filter((p) => p === token)).toHaveLength(2);
	control.enqueue({ hold: "stale", status: 401 });
	const stale = info();
	await held(control, "stale");
	const other = lineChannel(mock(), "678", creds.channelSecret);
	await botInfo(runtime.ctx, other);
	control.release("stale");
	await expect(stale).rejects.toMatchObject({ details: { status: 401 } });
	await botInfo(runtime.ctx, other);
	expect(paths().slice(-4)).toEqual([bot, token, bot, bot]);
});
it("keys by both ID and secret, forgets failed issues and hides error bodies", async () => {
	const { control } = mock();
	await info();
	const replacement = { ...creds, channelSecret: "different" };
	await expect(botInfo(runtime.ctx, replacement)).rejects.toMatchObject({
		details: { reason: "auth", status: 400 },
	});
	control.line.state.channels.set(creds.channelId, replacement.channelSecret);
	await botInfo(runtime.ctx, replacement);
	control.enqueue({ status: 429, value: { message: replacement.channelSecret } });
	const e = await botInfo(runtime.ctx, replacement).catch((error) => error);
	expect(e.code).toBe("rate_limited");
	expect(JSON.stringify(e) + e.message).not.toContain(replacement.channelSecret);
	expect(paths()).toEqual([token, bot, token, token, bot, bot]);
});
it("bounds decoded JSON at 64 KiB and rejects malformed or reflected fields", async () => {
	const { control } = mock();
	const value = { ...control.line.state.bot, extra: "" };
	const exact = "x".repeat(65536 - Buffer.byteLength(JSON.stringify(value)));
	control.enqueue(
		{},
		{ value: { ...value, extra: exact } },
		{ value: { ...value, extra: `${exact}x` } },
		{ body: "malformed" },
		{ value: { ...value, displayName: creds.channelSecret } },
		{ value: { ...value, userId: "bad" } },
		{ value: { ...value, basicId: "" } },
		{ value: { ...value, displayName: "" } },
	);
	await info();
	for (let i = 0; i < 6; i++)
		await expect(info()).rejects.toMatchObject({
			code: "upstream_failed",
			details: { reason: "malformed" },
		});
});
it("rejects incomplete, wrong-type or nonexpiring token responses", async () => {
	const valid = { token_type: "Bearer", access_token: "mock-bearer", expires_in: 10 };
	for (const wrong of [{ expires_in: 0 }, { access_token: "" }, { token_type: "Basic" }]) {
		mock().control.enqueue({ value: { ...valid, ...wrong } });
		await expect(info()).rejects.toMatchObject({ details: { reason: "malformed" } });
	}
	mock().control.enqueue(
		{ value: valid },
		{ value: { ...mock().control.line.state.bot, basicId: valid.access_token } },
	);
	await expect(info()).rejects.toMatchObject({ details: { reason: "malformed" } });
	expect(paths()).toEqual([token, token, token, token, bot]);
});
it("refuses redirects and maps connection failure and timeouts without diagnostics", async () => {
	const run = () => lineRequest(runtime.ctx, bot, {}, z.unknown(), 30);
	mock().control.enqueue({ delayMs: 500 });
	await expect(run()).rejects.toMatchObject({ code: "upstream_timeout" });
	using network = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new TypeError(creds.channelSecret));
	const failure = await run().catch((e) => e);
	expect(network).toHaveBeenCalledWith(
		mock().url + bot,
		expect.objectContaining({ redirect: "error" }),
	);
	expect(failure).toMatchObject({ code: "upstream_failed", details: { reason: "server" } });
	expect(JSON.stringify(failure) + String(failure)).not.toContain(creds.channelSecret);
});

it("requires a JSON response body and keeps a 400 on bot info distinct from token rejection", async () => {
	mock().control.enqueue({}, { status: 400 });
	await expect(info()).rejects.toMatchObject({ details: { status: 400, reason: "server" } });
	using _empty = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
	await expect(info()).rejects.toMatchObject({ details: { reason: "malformed" } });
});

it("does not let failed in-flight credentials evict the replacement", async () => {
	const { control } = mock();
	control.enqueue({ hold: "issue", status: 400 });
	const previous = info();
	await held(control, "issue");
	const next = lineChannel(mock(), "555", creds.channelSecret);
	await botInfo(runtime.ctx, next);
	control.release("issue");
	await expect(previous).rejects.toMatchObject({ details: { reason: "auth" } });
	await botInfo(runtime.ctx, next);
	expect(paths()).toEqual([token, token, bot, bot]);
});
