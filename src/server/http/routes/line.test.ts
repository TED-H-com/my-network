import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import {
	held,
	lineChannel,
	useMockUpstream as mockUpstream,
} from "../../../../tools/mock-upstream/testkit.ts";
import { lineCheckSchema } from "../../../shared/line.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { readSetting, writeSetting } from "../../domain/settings.ts";
import { decryptSecret } from "../../secrets.ts";

const mock = mockUpstream();
const path = "/api/settings/line",
	check = `${path}/check`;
const input = {
	enabled: true,
	channelId: "123",
	channelSecret: "test-credential",
	webhook: { enabled: true },
	liff: { enabled: true, loginChannelId: "456", liffId: "456-Abcd1234" },
	base: { version: null },
};
const owner = `U${"1".repeat(32)}`,
	sub = `U${"2".repeat(32)}`;
let runtime: TestRuntime, client: TestClient;
beforeEach(async () => {
	lineChannel(mock(), input.channelId, input.channelSecret);
	runtime = await createTestRuntime({ MYNETWORK_TEST_LINE_ORIGIN: mock().url });
	client = await signedInApp(runtime);
});
afterEach(async () => runtime.dispose());
const put = (body: unknown) => client.request(path, { method: "PUT", body: JSON.stringify(body) });
const remove = (body: unknown) =>
	client.request(path, { method: "DELETE", body: JSON.stringify(body) });
const probe = () => client.request(check, { method: "POST" });
const stored = () => readSetting(runtime.ctx.db, "line");
async function json(response: Response, status = 200) {
	expect(response.status).toBe(status);
	const text = await response.text();
	for (const hidden of [
		input.channelSecret,
		owner,
		sub,
		mock().control.line.state.bot.userId,
		"userId",
		"channelSecretEncrypted",
		"installation",
	])
		expect(text).not.toContain(hidden);
	return JSON.parse(text);
}
async function linked() {
	const result = await json(await put(input));
	const s = await stored();
	await writeSetting(runtime.ctx.db, runtime.ctx.now().toISOString(), "line", {
		...s,
		webhook: { ...s.webhook, userId: owner },
		liff: { ...s.liff, userId: sub },
		richMenuId: "menu",
		unfinishedMenuId: "unfinished",
		richMenuTarget: "browser",
		richMenuLanguage: "en",
		richMenuCreatedAt: "2026-01-01T00:00:00.000Z",
		bot: mock().control.line.state.bot,
	});
	return result;
}
it("shows only safe settings to sessions and tokens and gates every mutation on a session", async () => {
	const { version } = await linked();
	const view = (await json(await client.request("/api/settings"))).line;
	expect(view).toEqual({
		version,
		enabled: true,
		channelId: "123",
		hasSecret: true,
		webhook: { enabled: true, linked: true },
		liff: { ...input.liff, linked: true },
		richMenuId: "menu",
		unfinishedMenuId: "unfinished",
		richMenuTarget: "browser",
		richMenuLanguage: "en",
		richMenuCreatedAt: "2026-01-01T00:00:00.000Z",
		bot: { basicId: "@example", displayName: "Example Cards" },
		webhookUrl: null,
		liffEndpointUrl: null,
		urlReason: "public_url_unset",
	});
	for (const scope of ["read", "write"] as const) {
		const { token } = await createApiToken(runtime.ctx.db, runtime.ctx.now().toISOString(), {
			scope,
			name: scope,
		});
		const headers = { Authorization: `Bearer ${token}` };
		expect((await json(await client.anonymous("/api/settings", { headers }))).line).toEqual(view);
		for (const method of ["PUT", "DELETE", "POST"]) {
			const route = method === "POST" ? check : path;
			expect((await client.anonymous(route, { method, headers })).status).toBe(403);
			expect((await client.anonymous(route, { method })).status).toBe(401);
		}
	}
	expect(mock().control.requests).toEqual([]);
});
it("requires a complete version base and catches stale PUT and DELETE after secret-only edits", async () => {
	const { version } = await json(await put(input));
	const encrypted = (await stored()).channelSecretEncrypted ?? "";
	expect(encrypted).not.toContain(input.channelSecret);
	expect(decryptSecret(runtime.ctx.masterKey, encrypted)).toBe(input.channelSecret);
	const next = await json(await put({ ...input, channelSecret: "replacement", base: { version } }));
	expect(next.version).not.toBe(version);
	for (const edit of [put, remove]) {
		for (const base of [undefined, {}, { version: "wrong" }])
			await json(await edit({ ...input, base }), 400);
		const response = await json(await edit({ ...input, base: { version } }), 409);
		expect(response.error.details).toEqual({ reason: "line_changed", stored: next });
	}
	await json(await put({ ...input, base: null }));
	await json(await remove({ base: null }));
});
it("rejects malformed and over-limit IDs and secrets before storage", async () => {
	for (const bad of [
		{ channelId: "12a" },
		{ channelId: "1".repeat(33) },
		{ channelSecret: "a".repeat(1025) },
		{ liff: { ...input.liff, loginChannelId: "a" } },
		...[
			"a-Abcd1234",
			"123-Abcd123",
			"123-Abcd12345",
			"123-Abcd-234",
			`${"1".repeat(33)}-Abcd1234`,
		].map((liffId) => ({ liff: { ...input.liff, liffId } })),
	]) {
		await json(await put({ ...input, ...bad }), 400);
	}
	const id = "1".repeat(32);
	await json(
		await put({
			...input,
			channelId: id,
			channelSecret: "a".repeat(1024),
			liff: { ...input.liff, loginChannelId: id, liffId: `${id}-Abcd1234` },
		}),
	);
	expect(mock().control.requests).toEqual([]);
});
it("refuses unconfigured switches and checks without dialing LINE", async () => {
	const off = {
		enabled: false,
		channelId: "",
		channelSecret: null,
		webhook: { enabled: false },
		liff: { enabled: false, liffId: "", loginChannelId: "" },
		base: null,
	};
	for (const patch of [
		{ enabled: true },
		{ webhook: { enabled: true }, channelId: "123" },
		{ webhook: { enabled: true }, channelSecret: "secret" },
	]) {
		expect((await json(await put({ ...off, ...patch }), 409)).error.details.reason).toBe(
			"line_credentials",
		);
	}
	for (const patch of [{ loginChannelId: "123" }, { liffId: "123-Abcd1234" }]) {
		expect(
			(await json(await put({ ...off, liff: { ...off.liff, enabled: true, ...patch } }), 409)).error
				.details.reason,
		).toBe("line_liff");
	}
	await json(await put({ ...off, channelSecret: "test" }));
	await json(await probe(), 409);
	await json(await put({ ...off, channelId: "123", enabled: true, liff: input.liff }));
	await json(await probe(), 409);
	expect(mock().control.requests).toEqual([]);
});
it("retains or clears secrets explicitly, and unlinks on channel and LIFF changes", async () => {
	await linked();
	const original = await stored();
	const keep = { ...input, base: null, channelSecret: null };
	await json(await put(keep));
	expect((await stored()).channelSecretEncrypted).toBe(original.channelSecretEncrypted);
	for (const patch of [{ loginChannelId: "789" }, { liffId: "456-Xxxx1234" }]) {
		await writeSetting(runtime.ctx.db, runtime.ctx.now().toISOString(), "line", original);
		const next = await json(await put({ ...keep, liff: { ...input.liff, ...patch } }));
		expect(next.liff.linked).toBe(false);
		expect(next.webhook.linked).toBe(true);
	}
	await json(await put({ ...keep, channelId: "999" }), 409);
	for (const channelSecret of [null, "new"]) {
		await writeSetting(runtime.ctx.db, runtime.ctx.now().toISOString(), "line", original);
		const next = await json(
			await put({ ...keep, channelId: "999", channelSecret, webhook: { enabled: false } }),
		);
		expect(next).toMatchObject({
			hasSecret: channelSecret !== null,
			bot: null,
			richMenuId: null,
			unfinishedMenuId: null,
			richMenuTarget: null,
			richMenuLanguage: null,
			richMenuCreatedAt: null,
			webhook: { linked: false },
			liff: { linked: false },
		});
	}
	await json(
		await put({ ...keep, channelId: "999", channelSecret: "", webhook: { enabled: false } }),
	);
	expect((await stored()).channelSecretEncrypted).toBeNull();
	expect(mock().control.requests).toEqual([]);
});
it("disconnects locally, removes both owner links and evicts cached authorization", async () => {
	const { version } = await linked();
	await json(await probe());
	const next = await json(await remove({ base: { version } }));
	expect(next).toMatchObject({
		enabled: false,
		hasSecret: false,
		channelId: "123",
		webhook: { enabled: false, linked: false },
		liff: { enabled: false, linked: false },
		bot: null,
		richMenuId: null,
		unfinishedMenuId: null,
		richMenuTarget: null,
		richMenuLanguage: null,
		richMenuCreatedAt: null,
	});
	expect(mock().control.requests).toHaveLength(2);
	await json(await put({ ...input, base: null }));
	await json(await probe());
	expect(mock().control.requests.map((r) => r.path)).toEqual([
		"/oauth2/v3/token",
		"/v2/bot/info",
		"/oauth2/v3/token",
		"/v2/bot/info",
	]);
});
it.each(["", "/app", "/nested/my%20network"])(
	"opens the advertised LIFF endpoint and posts its form with base path %s",
	async (prefix) => {
		const origin = "https://cards.example.test";
		runtime.config.publicUrl = origin + prefix;
		client = await signedInApp(runtime);
		const endpoint = `${prefix}/line`;
		const post = (action: string) =>
			client.anonymous(action, {
				method: "POST",
				headers: { Origin: origin },
				body: new URLSearchParams({
					key: "cards",
					id_token: mock().control.line.issueIdToken("456", sub),
				}),
			});
		expect((await client.anonymous(endpoint)).status).toBe(404);
		expect((await post(`${endpoint}/session`)).status).toBe(404);
		expect(mock().control.requests).toEqual([]);
		await linked();
		const { liffEndpointUrl } = (await json(await client.request("/api/settings"))).line;
		expect(liffEndpointUrl).toBe(origin + endpoint);
		const page = await client.anonymous(
			`${new URL(liffEndpointUrl).pathname}?liff.state=%2Fcards&code=once`,
		);
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain('name="key" value="cards"');
		expect(html).not.toContain("code=once");
		expect(html).toContain('id="regular" href="/login?next=%2Fcards"');
		const retry = new URL(/href="([^"]+)" id="retry"/.exec(html)?.[1] ?? "", liffEndpointUrl);
		expect(retry.href).toBe(`${liffEndpointUrl}/cards`);
		const action = new URL(/<form [^>]*action="([^"]+)"/.exec(html)?.[1] ?? "", liffEndpointUrl);
		expect(action.href).toBe(`${liffEndpointUrl}/session`);
		const stripped = await client.anonymous("/line/cards");
		const form = /<form [^>]*action="([^"]+)"/.exec(await stripped.text());
		expect(new URL(form?.[1] ?? "", retry).href).toBe(action.href);
		const response = await post(action.pathname);
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe("/cards");
		for (const path of new Set([endpoint, "/line"])) {
			for (const suffix of ["", "/capture", "/cards", "/people"]) {
				const redirect = await client.request(path + suffix);
				expect(redirect.status).toBe(303);
				expect(redirect.headers.get("location")).toBe(suffix || "/");
			}
		}
		expect((await client.anonymous("/other/line")).status).toBe(404);
		if (prefix) {
			expect((await client.anonymous(endpoint, { method: "HEAD" })).status).toBe(200);
			expect((await client.anonymous(endpoint, { method: "POST" })).status).toBe(404);
			expect((await client.anonymous(action.pathname)).status).toBe(404);
			expect((await client.anonymous(`${endpoint}/other`)).status).toBe(404);
			expect((await client.request(`${prefix}/api/settings`)).status).toBe(404);
			expect((await client.anonymous(`${prefix}/api/health`)).status).toBe(404);
		}
	},
);
it("leaves invalid LINE bases and the root API namespace alone", async () => {
	await linked();
	for (const [base, prefix, status] of [
		["http://cards.example.test/app", "/app", 404],
		["https://cards.example.test/api", "/api", 401],
	] as const) {
		runtime.config.publicUrl = base;
		const app = await signedInApp(runtime);
		expect((await app.anonymous(`${prefix}/line`)).status).toBe(status);
		expect((await app.anonymous(`${prefix}/api/line/webhook`, { method: "POST" })).status).toBe(
			status,
		);
		expect((await app.anonymous("/line")).status).toBe(200);
	}
	expect(mock().control.requests).toEqual([]);
});
it("checks saved credentials on demand and builds console URLs only for public HTTPS", async () => {
	runtime.config.publicUrl = "http://example.org";
	const local = await json(await put({ ...input, enabled: false }));
	expect(local).toMatchObject({
		webhookUrl: null,
		liffEndpointUrl: null,
		urlReason: "https_required",
	});
	for (const url of [
		"https://user@example.org",
		"https://:pass@example.org",
		"https://example.org?a",
		"https://example.org#fragment",
	]) {
		runtime.config.publicUrl = url;
		expect((await json(await client.request("/api/settings"))).line.webhookUrl).toBeNull();
	}
	runtime.config.publicUrl = "https://cards.example.org";
	expect(mock().control.requests).toEqual([]);
	const result = await json(await probe());
	expect(lineCheckSchema.parse(result)).toEqual(result);
	expect(result).toEqual({
		ok: true,
		bot: { basicId: "@example", displayName: "Example Cards" },
		webhookUrl: "https://cards.example.org/api/line/webhook",
		liffEndpointUrl: "https://cards.example.org/line",
	});
	expect((await stored()).bot?.userId).toBe(mock().control.line.state.bot.userId);
	mock().control.enqueue({ status: 500, value: { message: input.channelSecret } });
	expect((await json(await probe(), 502)).error.details.reason).toBe("server");
	expect((await stored()).bot?.displayName).toBe("Example Cards");
});
it("maps bad credentials, timeout and unreachable LINE to safe diagnostics", async () => {
	await json(await put({ ...input, channelSecret: "wrong" }));
	expect((await json(await probe(), 502)).error.details.reason).toBe("auth");
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	using _deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
	mock().control.enqueue({ delayMs: 500 });
	expect((await json(await probe(), 504)).error.code).toBe("upstream_timeout");
	using _fail = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError(input.channelSecret));
	expect((await json(await probe(), 502)).error.details.reason).toBe("server");
});
it("allows a credential edit during a check and discards its stale profile", async () => {
	await json(await put(input));
	mock().control.enqueue({}, { hold: "info" });
	const pending = probe();
	await held(mock().control, "info");
	await json(await put({ ...input, base: null, channelSecret: "new" }));
	mock().control.release("info");
	expect((await json(await pending, 409)).error.details.reason).toBe("line_changed");
	expect((await stored()).bot).toBeNull();
});
it("keeps an edit of the same channel made during a check and still stores the profile", async () => {
	await json(await put(input));
	mock().control.enqueue({}, { hold: "info" });
	const pending = probe();
	await held(mock().control, "info");
	const edited = await json(
		await put({ ...input, base: null, channelSecret: null, webhook: { enabled: false } }),
	);
	mock().control.release("info");
	await json(await pending);
	expect(await stored()).toMatchObject({
		version: edited.version,
		webhook: { enabled: false },
		bot: { displayName: "Example Cards" },
	});
});

it("keeps both links on a same-channel edit and checks channel identity as well as secret", async () => {
	await linked();
	const next = await json(await put({ ...input, base: null, channelSecret: null }));
	expect(next).toMatchObject({ webhook: { linked: true }, liff: { linked: true } });
	mock().control.enqueue({}, { hold: "profile" });
	const pending = probe();
	await held(mock().control, "profile");
	await writeSetting(runtime.ctx.db, runtime.ctx.now().toISOString(), "line", {
		...(await stored()),
		channelId: "999",
	});
	mock().control.release("profile");
	await json(await pending, 409);
});
