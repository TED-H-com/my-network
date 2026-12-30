import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	cookieFrom,
	signedInApp,
	TEST_ORIGIN,
	TEST_PASSPHRASE,
	type TestClient,
} from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { held, useMockUpstream as mockUpstream } from "../../../../tools/mock-upstream/testkit.ts";
import { liffPendingSchema } from "../../../shared/line.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { readSetting, writeSetting } from "../../domain/settings.ts";
import { createLogger } from "../../log.ts";

const mock = mockUpstream();
const line = () => mock().control.line;
const sub = `U${"1".repeat(32)}`,
	other = `U${"2".repeat(32)}`;
const config = { enabled: true, loginChannelId: "456", liffId: "456-Abcd1234", userId: null };
const session = "/line/session",
	path = "/api/settings/line",
	link = `${path}/liff-link`,
	pending = `${path}/liff-pending`;
let runtime: TestRuntime, client: TestClient, log: string;
const stored = () => readSetting(runtime.ctx.db, "line");
async function configure(
	userId: string | null = null,
	overrides: Partial<typeof config> = {},
	enabled = true,
) {
	const s = await stored();
	await writeSetting(runtime.ctx.db, runtime.ctx.now().toISOString(), "line", {
		...s,
		enabled,
		liff: { ...config, ...overrides, userId },
	});
}
beforeEach(async () => {
	log = "";
	runtime = await createTestRuntime(
		{ MYNETWORK_TEST_LINE_ORIGIN: mock().url },
		{
			now: () => new Date(line().now),
			log: createLogger("debug", (s) => {
				log += s;
			}),
		},
	);
	client = await signedInApp(runtime);
	await configure();
});
afterEach(async () => runtime.dispose());

const token = (user = sub) => line().issueIdToken("456", user);
const headers = { Origin: TEST_ORIGIN };
function post(id: string = token(), key = "capture", extra: Record<string, string> = {}) {
	return client.anonymous(session, {
		method: "POST",
		headers: { ...headers, ...extra },
		body: new URLSearchParams({ id_token: id, key }),
	});
}
function redirect(response: Response, to: string) {
	expect(response.status).toBe(303);
	expect(response.headers.get("location")).toBe(to);
	expect(response.headers.get("cache-control")).toBe("no-store");
}
function refused(response: Response, reason: string, next = "&next=%2Fcapture") {
	redirect(response, `/login?notice=line_${reason}${next}`);
	expect(response.headers.getSetCookie()).toEqual([]);
}
const owner = (cookie: string, method = "GET", body?: string) =>
	client.anonymous(method === "GET" ? pending : link, {
		method,
		headers: { ...headers, Cookie: `${client.cookie}; ${cookie}` },
		body: body ?? null,
	});
async function start(user = sub, secure = false) {
	const response = await post(
		token(user),
		"people",
		secure ? { "X-Forwarded-Proto": "https" } : {},
	);
	redirect(response, "/login?notice=line_pending&next=%2Fpeople");
	expect(cookieFrom(response)).toBeNull();
	const [pair = "", ...attrs] = response.headers.getSetCookie()[0]?.split("; ") ?? [];
	expect(pair).toMatch(/^mn_liff_pending=[a-f0-9-]{36}$/);
	expect(attrs.sort()).toEqual(
		[
			`Path=${path}`,
			"Max-Age=600",
			"HttpOnly",
			"SameSite=Lax",
			...(secure ? ["Secure"] : []),
		].sort(),
	);
	return pair;
}
async function preview(cookie: string, name?: string) {
	const response = await owner(cookie);
	expect(response.headers.has("etag")).toBe(false);
	const body = await response.json();
	expect(body).toEqual({ pending: true, ...(name && { name }), tag: expect.any(String) });
	const entry = liffPendingSchema.parse(body);
	expect.assert(entry.pending);
	return entry.tag;
}
const confirm = (cookie: string, tag: string) => owner(cookie, "POST", JSON.stringify({ tag }));
async function conflict(cookie: string, tag: string) {
	const res = await confirm(cookie, tag);
	expect(res.status).toBe(409);
	expect(await res.json()).toMatchObject({
		error: { code: "conflict", details: { reason: "line_changed" } },
	});
	expect(await (await owner(cookie)).json()).toEqual({ pending: false });
}

it("leaves the SPA fallback and unknown POST unchanged for every disabled or incomplete configuration", async () => {
	const dir = join(runtime.dataDir, "no-web-client");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "index.html"), "<p>ordinary app</p>");
	const read = async (p: string) => {
		const res = await client.anonymous(p);
		return [res.status, [...res.headers], await res.text()];
	};
	const fallback = await read("/unknown");
	expect(fallback[0]).toBe(200);
	expect(await read("/line/unknown")).toEqual(fallback);
	for (const [enabled, changes] of [
		[false, {}],
		[true, { enabled: false }],
		[true, { loginChannelId: "" }],
		[true, { liffId: "" }],
	] as const) {
		await configure(sub, changes, enabled);
		for (const url of ["/line", "/line/capture", "/line/cards", "/line/people"])
			expect(await read(url)).toEqual(fallback);
		const response = await post();
		expect(response.status).toBe(404);
		expect(await response.text()).toEqual(
			await (await client.anonymous("/unknown", { method: "POST" })).text(),
		);
	}
	expect(mock().control.requests).toEqual([]);
});

it("sets every policy directive and fresh matching nonces in both languages with emulator and published hosts", async () => {
	const origin = mock().url;
	const nonces = new Set<string>();
	for (const testOrigin of [origin, null]) {
		runtime.config.lineTestOrigin = testOrigin;
		for (const language of ["zh-TW", "en"] as const) {
			await writeSetting(runtime.ctx.db, runtime.ctx.now().toISOString(), "preferences", {
				language,
				defaultRegion: "TW",
				showLocalNumbers: false,
			});
			const response = await client.anonymous("/line/people?code=hidden");
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("referrer-policy")).toBe("no-referrer");
			const html = await response.text();
			expect(html).toContain(`lang="${language}"`);
			expect(html).toContain(language === "en" ? "Try again" : "再試一次");
			expect(html).not.toContain("code=hidden");
			const nonce = /<script nonce="([A-Za-z0-9+/]{24})">/.exec(html)?.[1];
			expect(nonce).toBeDefined();
			nonces.add(nonce ?? "");
			expect(html).toContain(`<style nonce="${nonce}">`);
			const script = testOrigin ?? "https://static.line-scdn.net";
			const connect =
				testOrigin ??
				"https://api.line.me https://liffsdk.line-scdn.net https://uts-front.line-apps.com";
			expect(html).toContain(`src="${script}/liff/edge/2/sdk.js"`);
			expect(response.headers.get("content-security-policy")?.split("; ").sort()).toEqual(
				[
					"default-src 'none'",
					`script-src ${script} 'nonce-${nonce}'`,
					`connect-src ${connect}`,
					`img-src ${testOrigin ?? `${script} ${connect}`} data:`,
					`style-src 'nonce-${nonce}'`,
					"form-action 'self'",
					...[
						"base-uri",
						"frame-src",
						"worker-src",
						"object-src",
						"manifest-src",
						"media-src",
						"font-src",
						"frame-ancestors",
					].map((k) => `${k} 'none'`),
				].sort(),
			);
		}
	}
	expect(nonces.size).toBe(4);
	expect(mock().control.requests).toEqual([]);
});

it("redirects existing sessions before serving the SDK for every destination", async () => {
	for (const suffix of ["", "/capture", "/cards", "/people"]) {
		const res = await client.request(`/line${suffix}?code=secret`);
		redirect(res, suffix || "/");
		expect(await res.text()).toBe("");
	}
	expect((await client.anonymous("/line", { headers: { Cookie: "mn_session=bad" } })).status).toBe(
		200,
	);
	expect(mock().control.requests).toEqual([]);
});

it("signs in only the linked subject with normal session and device cookies and fixed destinations", async () => {
	await configure(sub);
	const fetch = vi.spyOn(globalThis, "fetch");
	try {
		for (const key of ["capture", "cards", "people", "", "//example.org", "constructor"]) {
			const secure = key === "cards";
			const res = await post(token(), key, secure ? { "X-Forwarded-Proto": "https" } : {});
			redirect(res, ["capture", "cards", "people"].includes(key) ? `/${key}` : "/");
			const [sessionCookie, device] = res.headers.getSetCookie();
			expect(sessionCookie).toMatch(/^mn_session=[A-Za-z0-9_-]{43};/);
			expect(device).toMatch(/^mn_device=.+;/);
			const tls = secure ? ["Secure"] : [];
			expect(sessionCookie?.split("; ").slice(1).sort()).toEqual(
				["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=7776000", ...tls].sort(),
			);
			expect(device?.split("; ").slice(1).sort()).toEqual(
				["Path=/api", "HttpOnly", "SameSite=Strict", "Max-Age=31536000", ...tls].sort(),
			);
			expect(
				(await client.anonymous("/api/cards", { headers: { Cookie: cookieFrom(res) ?? "" } }))
					.status,
			).toBe(200);
		}
		for (const [url, init] of fetch.mock.calls) {
			expect(url).toBe(`${mock().url}/oauth2/v2.1/verify`);
			expect(new Headers(init?.headers).has("authorization")).toBe(false);
			expect([...new URLSearchParams(String(init?.body)).keys()].sort()).toEqual([
				"client_id",
				"id_token",
			]);
		}
	} finally {
		fetch.mockRestore();
	}
});

const passphrase = (value: string) =>
	client.anonymous("/api/login", { method: "POST", body: JSON.stringify({ passphrase: value }) });

it("sends the sixth LINE failure to ordinary sign-in without asking LINE, and the passphrase still works", async () => {
	await configure(sub);
	refused(await post(line().issueIdToken("456", sub, undefined, line().now)), "refused");
	refused(await post(line().issueIdToken("789", sub)), "refused");
	refused(await post(token(other)), "mismatch");
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	using deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
	mock().control.enqueue({ delayMs: 500 });
	refused(await post(), "unavailable");
	expect(deadline).toHaveBeenCalledWith(10000);
	using asked = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("private"));
	refused(await post(), "unavailable");
	expect(asked).toHaveBeenCalledTimes(1);
	// The owner's own token is not looked at any more: the limit answers, like any other LINE failure.
	refused(await post(), "unavailable");
	refused(await post(token(), ""), "unavailable", "");
	expect(asked).toHaveBeenCalledTimes(1);
	expect(await runtime.ctx.db.selectFrom("session").selectAll().execute()).toHaveLength(1);
	// Trouble on the LINE route never uses up the ordinary sign-in.
	expect((await passphrase(TEST_PASSPHRASE)).status).toBe(200);
	expect(await runtime.ctx.db.selectFrom("session").selectAll().execute()).toHaveLength(2);
});

it("still signs the linked LINE account in after five wrong passphrases", async () => {
	await configure(sub);
	for (let n = 0; n < 5; n++) expect((await passphrase("not the passphrase")).status).toBe(401);
	expect((await passphrase(TEST_PASSPHRASE)).status).toBe(429);
	const response = await post();
	redirect(response, "/capture");
	expect(cookieFrom(response)).not.toBeNull();
});

it("rejects stale, malformed or reflected success responses and logs only the path", async () => {
	line().now = Math.floor(line().now / 1000) * 1000;
	const id = token(),
		iat = Math.floor(line().now / 1000);
	await client.anonymous("/line?liff.state=private-query");
	for (const patch of [
		{ exp: iat },
		{ aud: "789" },
		{ iss: "fake" },
		{ sub: "bad" },
		{ name: id },
	]) {
		mock().control.enqueue({
			value: { iss: "https://access.line.me", sub, aud: "456", iat, exp: iat + 60, ...patch },
		});
		const res = await client.anonymous(`${session}?code=private-query`, {
			method: "POST",
			headers,
			body: new URLSearchParams({ id_token: id, key: "private-form" }),
		});
		refused(res, "exp" in patch ? "refused" : "unavailable", "");
	}
	expect(log).toContain('"path":"/line"');
	expect(log).toContain('"path":"/line/session"');
	for (const secret of [id, "private-form", "private-query", "liff.state", "?code", sub])
		expect(log).not.toContain(secret);
});

it("requires same origin, form media type and token and caps fixed and streamed bodies at 16 KiB", async () => {
	for (const extra of [{ "Sec-Fetch-Site": "cross-site" }, { Origin: "https://example.org" }])
		expect((await post(token(), "cards", extra)).status).toBe(403);
	expect(
		(await client.anonymous(session, { method: "POST", headers, body: "id_token=bad" })).status,
	).toBe(400);
	expect((await post("")).status).toBe(400);
	expect(mock().control.requests).toEqual([]);
	const form = `id_token=${token()}&key=`;
	for (const length of [16384, 16385]) {
		for (const fixed of [true, false]) {
			const res = await client.anonymous(session, {
				method: "POST",
				headers: {
					...headers,
					"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
					...(fixed ? { "Content-Length": String(length) } : {}),
				},
				body: form.padEnd(length, "x"),
			});
			expect(res.status).toBe(length === 16384 ? 303 : 413);
		}
	}
	expect(mock().control.requests).toHaveLength(2);
});

it("requires an owner session to see, confirm or remove a pending identity, even with a write token", async () => {
	const cookie = await start();
	const { token } = await createApiToken(runtime.ctx.db, runtime.ctx.now().toISOString(), {
		scope: "write",
		name: "test",
	});
	for (const method of ["GET", "POST", "DELETE"]) {
		for (const auth of ["", `Bearer ${token}`]) {
			const res = await client.anonymous(method === "GET" ? pending : link, {
				method,
				headers: { ...headers, Cookie: cookie, ...(auth ? { Authorization: auth } : {}) },
			});
			expect(res.status).toBe(auth ? 403 : 401);
		}
	}
	expect((await stored()).liff.userId).toBeNull();
	await preview(cookie);
});

it("replaces the browser cookie, links only after passphrase confirmation, consumes once and unlinks without editing version", async () => {
	line().state.users.set(other, { name: "Example Fern", email: "fern@example.org" });
	const first = await start();
	const firstTag = await preview(first);
	const second = await start(other, true);
	expect(first).not.toBe(second);
	const login = await client.anonymous("/api/login", {
		method: "POST",
		body: JSON.stringify({ passphrase: TEST_PASSPHRASE }),
	});
	client.cookie = cookieFrom(login) ?? "";
	const tag = await preview(second, "Example Fern");
	const before = await stored();
	expect(before.liff.userId).toBeNull();
	// Other open screens hear each change of the link, and nothing for a refusal.
	const announced: string[] = [];
	runtime.ctx.events.subscribe((event) => announced.push(event.type));
	const res = await confirm(second, tag);
	expect(res.status).toBe(204);
	expect(announced).toEqual(["system"]);
	expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
	expect(await (await owner(second)).json()).toEqual({ pending: false });
	await conflict(second, tag);
	await conflict(first, firstTag);
	expect(announced).toEqual(["system"]);
	expect(await stored()).toEqual({ ...before, liff: { ...before.liff, userId: other } });
	redirect(await post(token(other)), "/capture");
	expect((await owner("", "DELETE")).status).toBe(204);
	expect(announced).toEqual(["system", "system"]);
	expect(await stored()).toEqual(before);
});

it("keeps the same offer and publishes nothing until confirmation has a valid tag and no extra fields", async () => {
	const cookie = await start();
	const tag = await preview(cookie);
	const before = await stored();
	const announced: string[] = [];
	runtime.ctx.events.subscribe((event) => announced.push(event.type));
	for (const body of [
		undefined,
		"not JSON",
		"{}",
		"42",
		JSON.stringify({ tag: 42 }),
		JSON.stringify({ tag: "not a UUID" }),
		JSON.stringify({ tag, extra: true }),
	]) {
		const response = await owner(cookie, "POST", body);
		expect(response.status).toBe(400);
		expect(response.headers.getSetCookie()).toEqual([]);
		expect(await preview(cookie)).toBe(tag);
		expect(await stored()).toEqual(before);
		expect(announced).toEqual([]);
	}
	expect((await confirm(cookie, tag)).status).toBe(204);
	expect((await stored()).liff.userId).toBe(sub);
	expect(announced).toEqual(["system"]);
});

it("offers an identity whose LINE name is empty without a name", async () => {
	const iat = Math.floor(line().now / 1000);
	mock().control.enqueue({
		value: { iss: "https://access.line.me", sub, aud: "456", iat, exp: iat + 60, name: "" },
	});
	await preview(await start());
});

it("expires at exactly ten minutes on read and on confirmation without another read", async () => {
	const first = await start(),
		second = await start(other);
	const tag = await preview(second);
	line().now += 599999;
	await preview(first);
	line().now++;
	expect(await (await owner(first)).json()).toEqual({ pending: false });
	await conflict(second, tag);
	expect((await stored()).liff.userId).toBeNull();
});

it("rejects and consumes changed settings and a replacement while the dialog is open", async () => {
	for (const [enabled, changes] of [
		[false, {}],
		[true, { enabled: false }],
		[true, { loginChannelId: "789" }],
		[true, { liffId: "456-1234Abcd" }],
	] as const) {
		await configure();
		const cookie = await start();
		const tag = await preview(cookie);
		await configure(null, changes, enabled);
		await conflict(cookie, tag);
	}
	await configure();
	const tag = await preview(await start());
	await conflict(await start(other), tag);
	expect((await stored()).liff.userId).toBeNull();
});

it("rechecks the binding after verification without holding the writer lock during LINE I/O", async () => {
	for (const patch of [{}, { liffId: "456-1234Abcd" }, { loginChannelId: "123" }]) {
		await configure(sub);
		mock().control.enqueue({ hold: "verification" });
		const res = post();
		await held(mock().control, "verification");
		await configure("liffId" in patch || "loginChannelId" in patch ? sub : null, patch);
		mock().control.release("verification");
		refused(await res, "mismatch");
	}
});

it("keeps another account’s link offer available after 100 sign-ins by one account", async () => {
	const first = await start();
	const tag = await preview(first);
	for (let i = 1; i < 100; i++) await start();
	const cookie = await start(other);
	await conflict(first, tag);
	expect((await confirm(cookie, await preview(cookie))).status).toBe(204);
	expect((await stored()).liff.userId).toBe(other);
});

async function fillPendingLinks() {
	for (let i = 0; i < 100; i++) await start(`U${i.toString(16).padStart(32, "0")}`);
}

it("holds at most 100 pending identities and reclaims expired slots", async () => {
	await fillPendingLinks();
	refused(await post(), "unavailable");
	line().now += 600000;
	await start();
});

it("counts a full store against the LINE limit, so the sixth request no longer asks LINE", async () => {
	await fillPendingLinks();
	for (let n = 0; n < 5; n++) refused(await post(), "unavailable");
	const asked = mock().control.requests.length;
	refused(await post(), "unavailable");
	expect(mock().control.requests).toHaveLength(asked);
});

it("refuses a reflected subject or an invalid issue or expiry time even on HTTP success", async () => {
	const iat = Math.floor(line().now / 1000);
	for (const [patch, id] of [
		[{ iat }, sub],
		[{ iat: "invalid" }, token()],
		[{ iat, exp: iat + 100.5 }, token()],
	] as const) {
		mock().control.enqueue({
			value: { iss: "https://access.line.me", sub, aud: "456", exp: iat + 100, ...patch },
		});
		refused(await post(id), "unavailable");
	}
});

it("does not clear prior failures on a pending sign-in or consume the last attempt", async () => {
	for (let n = 0; n < 4; n++) refused(await post("expired"), "refused");
	await start();
	refused(await post("expired"), "refused");
	// Without the limit this token would start another pending sign-in.
	refused(await post(), "unavailable");
});

it("issues no session or pending cookie after a cancelled verification", async () => {
	await configure(sub);
	const controller = new AbortController();
	mock().control.enqueue({ hold: "abort" });
	const result = client.anonymous(session, {
		method: "POST",
		headers,
		body: new URLSearchParams({ id_token: token() }),
		signal: controller.signal,
	});
	await held(mock().control, "abort");
	controller.abort();
	mock().control.release("abort");
	const response = await result;
	expect(response.status).toBe(400);
	expect(response.headers.getSetCookie()).toEqual([]);
	expect(await runtime.ctx.db.selectFrom("session").selectAll().execute()).toHaveLength(1);
});

it("accepts confirmation after an unrelated edit and refuses a missing cookie without unlinking", async () => {
	const cookie = await start();
	const tag = await preview(cookie);
	const data = {
		base: null,
		enabled: true,
		channelId: "",
		channelSecret: null,
		webhook: { enabled: false },
		liff: config,
	};
	expect((await client.request(path, { method: "PUT", body: JSON.stringify(data) })).status).toBe(
		200,
	);
	const before = await stored();
	expect(before.version).not.toBeNull();
	expect((await confirm(cookie, tag)).status).toBe(204);
	await conflict("", tag);
	expect(await stored()).toEqual({ ...before, liff: { ...before.liff, userId: sub } });
	expect((await owner("", "DELETE")).status).toBe(204);
	expect(await stored()).toEqual(before);
});

it("uses exact menu states only on the bare entry and strips one-time parameters", async () => {
	for (const state of [
		"/cards",
		"/capture",
		"/people",
		"capture",
		"/unknown",
		"//example.org",
		"/capture?code=once",
		"/people/",
	]) {
		const query = new URLSearchParams({ "liff.state": state, code: "once" });
		const target = ["/capture", "/cards", "/people"].includes(state) ? state : "/";
		redirect(await client.request(`/line?${query}`), target);
		redirect(await client.request(`/line/cards?${query}`), "/cards");
	}
	expect(mock().control.requests).toEqual([]);
});

it("withdraws and consumes an obsolete offer even if the original settings return", async () => {
	for (const [enabled, changes, user] of [
		[false, {}, null],
		[true, { enabled: false }, null],
		[true, { loginChannelId: "789" }, null],
		[true, { liffId: "456-1234Abcd" }, null],
		[true, {}, other],
	] as const) {
		const cookie = await start();
		const tag = await preview(cookie);
		await configure(user, changes, enabled);
		expect(await (await owner(cookie)).json()).toEqual({ pending: false });
		await configure();
		await conflict(cookie, tag);
	}
});

it("removes sessions that have ended when the linked LINE account signs in", async () => {
	await configure(sub);
	const sessions = () => runtime.ctx.db.selectFrom("session").selectAll().execute();
	expect(await sessions()).toHaveLength(1);
	line().now += 91 * 86400000;
	redirect(await post(), "/capture");
	expect(await sessions()).toHaveLength(1);
});

for (const visits of [[30], [25, 50, 75, 89, 90]]) {
	it(`LINE session ends on day ${visits.at(-1)} with the normal idle and absolute limits`, async () => {
		await configure(sub);
		const start = line().now;
		const response = await post();
		redirect(response, "/capture");
		const headers = { Cookie: cookieFrom(response) ?? "" };
		for (const elapsed of [0, ...visits]) {
			line().now = start + elapsed * 86400000;
			const status = await (await client.anonymous("/api/session", { headers })).json();
			expect(status).toMatchObject({ authenticated: elapsed !== visits.at(-1) });
		}
	});
}
