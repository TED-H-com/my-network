import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TEST_COST } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { AppError } from "../../shared/errors.ts";
import type { SupabaseConfig } from "../config.ts";
import { issueDeviceCookie, verifiedDeviceId } from "./device.ts";
import {
	assertAcceptablePassphrase,
	DEFAULT_COST,
	hashPassphrase,
	verifyPassphrase,
} from "./passphrase.ts";
import { createLoginLimiter } from "./ratelimit.ts";
import {
	createSession,
	deleteSession,
	deleteSessions,
	findSession,
	listSessions,
	pruneSessions,
	SESSION_IDLE_MS,
	SESSION_MAX_MS,
} from "./sessions.ts";
import {
	changePassphrase,
	checkPassphrase,
	completeSetup,
	hasPassphrase,
	issueSetupCode,
	loginMethod,
	normalizeSetupCode,
	resetPassphrase,
	setPassphrase,
} from "./setup.ts";
import { verifySupabaseOwner } from "./supabase.ts";
import {
	createApiToken,
	deleteApiToken,
	findApiToken,
	listApiTokens,
	revokeApiToken,
} from "./tokens.ts";

const DAY = 86_400_000;

describe("passphrase", () => {
	it("accepts the right passphrase and nothing else", async () => {
		const stored = await hashPassphrase("correct horse battery", TEST_COST);
		expect(stored).toMatchObject({ algorithm: "scrypt", N: TEST_COST.N, r: 8, p: 1 });
		expect(await verifyPassphrase(stored, "correct horse battery")).toBe(true);
		expect(await verifyPassphrase(stored, "correct horse batterz")).toBe(false);
		expect(await verifyPassphrase(stored, "")).toBe(false);
		expect(await verifyPassphrase(stored, "x".repeat(5000))).toBe(false);
	});

	it("never stores the same hash twice for one passphrase", async () => {
		const [a, b] = await Promise.all([
			hashPassphrase("correct horse battery", TEST_COST),
			hashPassphrase("correct horse battery", TEST_COST),
		]);
		expect(a.salt).not.toBe(b.salt);
		expect(a.hash).not.toBe(b.hash);
	});

	it("treats full-width and half-width typing as the same passphrase", async () => {
		const stored = await hashPassphrase("我的人脈 passphrase 2026", TEST_COST);
		expect(await verifyPassphrase(stored, "我的人脈　ｐａｓｓｐｈｒａｓｅ　２０２６")).toBe(true);
	});

	it("asks for length and nothing else", () => {
		expect(() => assertAcceptablePassphrase("123456789")).toThrow(/at least 10/);
		expect(() => assertAcceptablePassphrase("一二三四五六七八九")).toThrow(AppError);
		expect(() => assertAcceptablePassphrase("一二三四五六七八九十")).not.toThrow();
		expect(() => assertAcceptablePassphrase("aaaaaaaaaa")).not.toThrow();
		expect(() => assertAcceptablePassphrase("x".repeat(1025))).toThrow(/too long/);
	});

	it("hashes at the recommended cost by default", async () => {
		const stored = await hashPassphrase("a real cost check");
		expect(stored).toMatchObject({ N: DEFAULT_COST.N, r: DEFAULT_COST.r, p: DEFAULT_COST.p });
		expect(DEFAULT_COST).toEqual({ N: 131072, r: 8, p: 1 });
		expect(await verifyPassphrase(stored, "a real cost check")).toBe(true);
	});
});

describe("sign-in limiter", () => {
	it("keeps device failures and reservations independent of both unknown-client limits", () => {
		const limiter = createLoginLimiter({ overall: 1, perClient: 1, perDevice: 2 });
		const { devices } = limiter;
		devices.check("a", 0);
		devices.fail("a", 0);
		devices.check("a", 1);
		limiter.check("a", 1);
		expect(() => devices.check("a", 1)).toThrow(/Too many/);
		devices.release("a");
		devices.check("a", 2);
		expect(() => devices.check("a", 2)).toThrow(/Too many/);
		devices.succeed("a");
		devices.check("a", 3);
		devices.check("a", 3);
		expect(() => limiter.check("b", 3)).toThrow(/Too many/);
	});

	it("bounds device history without evicting pending attempts or active locks", () => {
		const { devices } = createLoginLimiter({ perDevice: 1, windowMs: 1000 });
		devices.check("pending", 0);
		for (let i = 1; i < 10_000; i++) {
			devices.check(String(i), 0);
			devices.fail(String(i), 0);
		}
		expect(() => devices.check("new", 999)).toThrow(/Too many/);
		expect(() => devices.check("1", 999)).toThrow(/Too many/);
		devices.check("new", 1000);
		expect(() => devices.check("pending", 1000)).toThrow(/Too many/);
	});

	it("reserves five of thirty attempts before any finish", () => {
		const limiter = createLoginLimiter();
		for (let i = 0; i < 5; i++) limiter.check("a", 0);
		for (let i = 5; i < 30; i++) expect(() => limiter.check("a", 0)).toThrow(/Too many/);
	});

	it("reserves the overall limit across clients until attempts finish", () => {
		const limiter = createLoginLimiter();
		for (let i = 0; i < 100; i++) limiter.check(String(i), 0);
		expect(() => limiter.check("other", 0)).toThrow(/Too many/);
	});

	it("releases a cancelled attempt without recording or clearing failures", () => {
		const limiter = createLoginLimiter({ perClient: 2, overall: 2 });
		limiter.check("a", 0);
		limiter.fail("a", 0);
		limiter.check("a", 1);
		limiter.release("a");
		limiter.check("a", 2);
		expect(() => limiter.check("a", 2)).toThrow(/Too many/);
		limiter.succeed("a");
		limiter.check("b", 3);
		expect(() => limiter.check("c", 3)).toThrow(/Too many/);
	});

	it("keeps other reservations when one attempt succeeds", () => {
		const limiter = createLoginLimiter({ perClient: 2 });
		limiter.check("a", 0);
		limiter.check("a", 0);
		limiter.succeed("a");
		limiter.check("a", 1);
		expect(() => limiter.check("a", 1)).toThrow(/Too many/);
	});

	it("stops one client after five failures and lets it back in when they age out", () => {
		const limiter = createLoginLimiter();
		let now = 1_000_000;
		for (let attempt = 0; attempt < 5; attempt++) {
			limiter.check("10.0.0.5", now);
			limiter.fail("10.0.0.5", now);
			now += 1000;
		}
		let refusal: unknown;
		try {
			limiter.check("10.0.0.5", now);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toMatchObject({ code: "rate_limited" });
		// The first failure was at 1 000 000 and leaves the window 15 minutes later.
		expect((refusal as AppError).details).toEqual({ retryAfterSeconds: 895 });
		// Another client is unaffected.
		expect(() => limiter.check("10.0.0.6", now)).not.toThrow();
		expect(() => limiter.check("10.0.0.5", 1_000_000 + 15 * 60_000 - 1)).toThrow();
		expect(() => limiter.check("10.0.0.5", 1_000_000 + 15 * 60_000)).not.toThrow();
	});

	it("forgets a client's failures once it signs in", () => {
		const limiter = createLoginLimiter();
		for (let attempt = 0; attempt < 4; attempt++) limiter.fail("a", 0);
		limiter.succeed("a");
		for (let attempt = 0; attempt < 4; attempt++) limiter.fail("a", 1);
		expect(() => limiter.check("a", 2)).not.toThrow();
	});

	it("caps failures across all clients together", () => {
		const limiter = createLoginLimiter({ perClient: 5, overall: 12, windowMs: 60_000 });
		for (let index = 0; index < 12; index++) limiter.fail(`client-${index}`, index);
		expect(() => limiter.check("someone-new", 20)).toThrow(/Too many/);
		expect(() => limiter.check("someone-new", 60_000)).not.toThrow();
	});
});

describe("stored login state", () => {
	let runtime: TestRuntime;
	let clock: number;
	const at = () => new Date(clock).toISOString();

	beforeEach(async () => {
		clock = Date.parse("2026-12-26T00:00:00.000Z");
		runtime = await createTestRuntime({}, { now: () => new Date(clock) });
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("shares one signing key across concurrent first sign-ins and restarts", async () => {
		const cookies = await Promise.all(
			Array.from({ length: 5 }, () => issueDeviceCookie(runtime.ctx.db, new Date(clock))),
		);
		runtime = await runtime.reopen();
		const ids = await Promise.all(
			cookies.map((cookie) => verifiedDeviceId(runtime.ctx.db, cookie, clock)),
		);
		expect(ids).not.toContain(null);
		expect(new Set(ids).size).toBe(cookies.length);
	});

	it("accepts a signed device only from issue time until its 365-day deadline", async () => {
		const { db } = runtime.ctx;
		const cookie = await issueDeviceCookie(db, new Date(clock));
		const expires = clock + 365 * DAY;
		expect(await verifiedDeviceId(db, cookie, clock - 1)).toBeNull();
		expect(await verifiedDeviceId(db, cookie, expires - 1)).toBe(cookie.split(".")[0]);
		expect(await verifiedDeviceId(db, cookie, expires)).toBeNull();
		expect(
			await verifiedDeviceId(db, cookie.replace(String(clock), String(clock + 1)), expires),
		).toBeNull();
	});

	it("sets up once with the code, and only with the code", async () => {
		const { db } = runtime.ctx;
		expect(await hasPassphrase(db)).toBe(false);
		const code = await issueSetupCode(db, at());
		expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

		const passphrase = "my first passphrase";
		expect(await completeSetup(db, at(), { code: "AAAA-BBBB-CCCC", passphrase }, TEST_COST)).toBe(
			false,
		);
		expect(await hasPassphrase(db)).toBe(false);
		await expect(
			completeSetup(db, at(), { code, passphrase: "short" }, TEST_COST),
		).rejects.toMatchObject({ code: "bad_request" });

		// Typed in lower case, without dashes: still the same code.
		const typed = code.toLowerCase().replace(/-/g, " ");
		expect(await completeSetup(db, at(), { code: typed, passphrase }, TEST_COST)).toBe(true);
		expect(await checkPassphrase(db, passphrase)).toBe(true);
		expect(await checkPassphrase(db, "not my passphrase")).toBe(false);

		// The code is spent, and cannot replace an existing passphrase.
		await expect(
			completeSetup(db, at(), { code, passphrase: "another passphrase" }, TEST_COST),
		).rejects.toMatchObject({ code: "conflict" });
		expect(await checkPassphrase(db, passphrase)).toBe(true);
	});

	it("reads the look-alike characters of a setup code as meant", () => {
		expect(normalizeSetupCode(" ab1o-il0z_9 ")).toBe("AB10110Z9");
	});

	it("keeps only the newest setup code valid and stores no code in the clear", async () => {
		const { db } = runtime.ctx;
		const first = await issueSetupCode(db, at());
		const second = await issueSetupCode(db, at());
		const rows = await db.selectFrom("auth_secret").selectAll().execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.value_json).not.toContain(second.replace(/-/g, ""));
		expect(
			await completeSetup(db, at(), { code: first, passphrase: "first passphrase" }, TEST_COST),
		).toBe(false);
		expect(
			await completeSetup(db, at(), { code: second, passphrase: "second passphrase" }, TEST_COST),
		).toBe(true);
	});

	it("gives two racing setups one winner", async () => {
		const { db } = runtime.ctx;
		const code = await issueSetupCode(db, at());
		const results = await Promise.allSettled([
			completeSetup(db, at(), { code, passphrase: "passphrase one" }, TEST_COST),
			completeSetup(db, at(), { code, passphrase: "passphrase two" }, TEST_COST),
		]);
		const won = results.filter((result) => result.status === "fulfilled" && result.value);
		expect(won).toHaveLength(1);
		const one = await checkPassphrase(db, "passphrase one");
		const two = await checkPassphrase(db, "passphrase two");
		expect([one, two].filter(Boolean)).toHaveLength(1);
	});

	it("changes the passphrase only with the current one, and signs other devices out", async () => {
		const { db } = runtime.ctx;
		await setPassphrase(db, at(), "the old passphrase", TEST_COST);
		const here = await createSession(db, at(), "this browser");
		const there = await createSession(db, at(), "another browser");

		expect(
			await changePassphrase(db, at(), { current: "wrong", next: "the new passphrase" }, TEST_COST),
		).toBe(false);
		expect(await checkPassphrase(db, "the old passphrase")).toBe(true);
		await expect(
			changePassphrase(db, at(), { current: "the old passphrase", next: "short" }, TEST_COST),
		).rejects.toMatchObject({ code: "bad_request" });

		expect(
			await changePassphrase(
				db,
				at(),
				{
					current: "the old passphrase",
					next: "the new passphrase",
					keepSessionId: here.session.id,
				},
				TEST_COST,
			),
		).toBe(true);
		expect(await checkPassphrase(db, "the old passphrase")).toBe(false);
		expect(await checkPassphrase(db, "the new passphrase")).toBe(true);
		expect(await findSession(db, at(), here.token)).not.toBeNull();
		expect(await findSession(db, at(), there.token)).toBeNull();
	});

	it("resets a forgotten passphrase from the server: everyone out, a new code, tokens kept", async () => {
		const { db } = runtime.ctx;
		await setPassphrase(db, at(), "the forgotten one", TEST_COST);
		const session = await createSession(db, at(), "browser");
		const api = await createApiToken(db, at(), { name: "assistant", scope: "read" });

		const code = await resetPassphrase(db, at());
		expect(await hasPassphrase(db)).toBe(false);
		expect(await findSession(db, at(), session.token)).toBeNull();
		expect(await findApiToken(db, at(), api.token)).not.toBeNull();
		expect(await completeSetup(db, at(), { code, passphrase: "a remembered one" }, TEST_COST)).toBe(
			true,
		);
	});

	it("keeps a session alive while it is used, but never past ninety days", async () => {
		const { db } = runtime.ctx;
		const start = clock;
		const { token, session } = await createSession(db, at(), "Mozilla/5.0");
		expect(session.expiresAt).toBe(new Date(start + SESSION_IDLE_MS).toISOString());
		const stored = await db.selectFrom("session").selectAll().execute();
		expect(stored).toHaveLength(1);
		expect(JSON.stringify(stored)).not.toContain(token);

		// Used every 20 days: the idle deadline keeps moving, capped by the absolute limit.
		clock = start + 20 * DAY;
		expect((await findSession(db, at(), token))?.expiresAt).toBe(
			new Date(start + 50 * DAY).toISOString(),
		);
		clock = start + 40 * DAY;
		expect((await findSession(db, at(), token))?.expiresAt).toBe(
			new Date(start + 70 * DAY).toISOString(),
		);
		clock = start + 65 * DAY;
		expect((await findSession(db, at(), token))?.expiresAt).toBe(
			new Date(start + SESSION_MAX_MS).toISOString(),
		);
		clock = start + SESSION_MAX_MS - 1;
		expect(await findSession(db, at(), token)).not.toBeNull();
		clock = start + SESSION_MAX_MS;
		expect(await findSession(db, at(), token)).toBeNull();
		expect(await db.selectFrom("session").selectAll().execute()).toEqual([]);
	});

	it("ends a session left unused for thirty days", async () => {
		const { db } = runtime.ctx;
		const { token } = await createSession(db, at(), "");
		clock += SESSION_IDLE_MS - 1;
		// Seen just before the deadline: alive, and renewed.
		expect(await findSession(db, at(), token)).not.toBeNull();
		clock += SESSION_IDLE_MS;
		expect(await findSession(db, at(), token)).toBeNull();
	});

	it("does not write on every request", async () => {
		const { db } = runtime.ctx;
		const { token } = await createSession(db, at(), "");
		clock += 9 * 60_000;
		expect((await findSession(db, at(), token))?.lastSeenAt).toBe("2026-12-26T00:00:00.000Z");
		clock += 60_000;
		expect((await findSession(db, at(), token))?.lastSeenAt).toBe("2026-12-26T00:10:00.000Z");
	});

	it("rejects tokens that are not sessions, lists devices, signs them out", async () => {
		const { db } = runtime.ctx;
		expect(await findSession(db, at(), "")).toBeNull();
		expect(await findSession(db, at(), "x".repeat(43))).toBeNull();
		const a = await createSession(db, at(), "phone");
		clock += 1000;
		const b = await createSession(db, at(), "laptop");
		clock += 1000;
		const c = await createSession(db, at(), "tablet");
		expect((await listSessions(db, at())).map((session) => session.userAgent).sort()).toEqual([
			"laptop",
			"phone",
			"tablet",
		]);
		expect(await deleteSession(db, a.session.id)).toBe(true);
		expect(await deleteSession(db, a.session.id)).toBe(false);
		expect(await findSession(db, at(), a.token)).toBeNull();
		expect(await deleteSessions(db, c.session.id)).toBe(1);
		expect(await findSession(db, at(), b.token)).toBeNull();
		expect(await findSession(db, at(), c.token)).not.toBeNull();

		clock += SESSION_IDLE_MS + 1;
		expect(await listSessions(db, at())).toEqual([]);
		expect(await pruneSessions(db, at())).toBe(1);
	});

	it("counts API token names in UTF-16 units after trimming", async () => {
		const name = "𠮷".repeat(40);
		const create = (input: string) =>
			createApiToken(runtime.ctx.db, at(), { name: input, scope: "read" });
		expect((await create(` ${name} `)).view.name).toBe(name);
		await expect(create(`${name}x`)).rejects.toMatchObject({ code: "bad_request" });
	});

	it("issues API tokens that are shown once and stored only as a hash", async () => {
		const { db } = runtime.ctx;
		const { token, view } = await createApiToken(db, at(), {
			name: "  Claude MCP ",
			scope: "read",
		});
		expect(token).toMatch(/^mn_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
		expect(view).toMatchObject({ name: "Claude MCP", scope: "read", lastUsedAt: null });
		expect(token.startsWith(`${view.prefix}_`)).toBe(true);
		const rows = await db.selectFrom("api_token").selectAll().execute();
		expect(JSON.stringify(rows)).not.toContain(token);
		expect(JSON.stringify(rows)).not.toContain(token.slice(12));

		clock += 5000;
		expect(await findApiToken(db, at(), token)).toMatchObject({ id: view.id, lastUsedAt: at() });
		const firstUse = at();
		clock += 30_000;
		// Used again within the minute: the time of last use is not rewritten.
		expect((await findApiToken(db, at(), token))?.lastUsedAt).toBe(firstUse);
		clock += 31_000;
		expect((await findApiToken(db, at(), token))?.lastUsedAt).toBe(at());

		expect(await findApiToken(db, at(), `${token}x`)).toBeNull();
		// One character off is a different token.
		const last = token.slice(-1) === "A" ? "B" : "A";
		expect(await findApiToken(db, at(), token.slice(0, -1) + last)).toBeNull();
		expect(await findApiToken(db, at(), "Bearer nonsense")).toBeNull();
		await expect(createApiToken(db, at(), { name: "  ", scope: "read" })).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("revokes a token for good, and removes it from the list only once revoked", async () => {
		const { db } = runtime.ctx;
		const kept = await createApiToken(db, at(), { name: "kept", scope: "write" });
		clock += 1000;
		const gone = await createApiToken(db, at(), { name: "gone", scope: "write" });
		expect((await listApiTokens(db)).map((token) => token.name)).toEqual(["gone", "kept"]);

		await expect(deleteApiToken(db, gone.view.id)).rejects.toMatchObject({ code: "conflict" });
		clock += 1000;
		expect(await revokeApiToken(db, at(), gone.view.id)).toMatchObject({ revokedAt: at() });
		const revokedAt = at();
		clock += 1000;
		// Revoking twice keeps the first time.
		expect((await revokeApiToken(db, at(), gone.view.id)).revokedAt).toBe(revokedAt);
		expect(await findApiToken(db, at(), gone.token)).toBeNull();
		expect(await findApiToken(db, at(), kept.token)).not.toBeNull();
		expect((await listApiTokens(db)).map((token) => token.revokedAt !== null)).toEqual([
			true,
			false,
		]);

		await deleteApiToken(db, gone.view.id);
		expect((await listApiTokens(db)).map((token) => token.name)).toEqual(["kept"]);
		await expect(revokeApiToken(db, at(), gone.view.id)).rejects.toMatchObject({
			code: "not_found",
		});
	});
});

describe("Supabase sign-in", () => {
	const calls: {
		url: string;
		apikey: string | undefined;
		auth: string | undefined;
		body: string;
	}[] = [];
	let server: Server;
	let supabase: SupabaseConfig;
	let answer: (email: string, password: string) => { status: number; body: unknown };

	beforeEach(async () => {
		calls.length = 0;
		answer = (email, password) =>
			password === "owner-password"
				? { status: 200, body: { access_token: "supabase-access-token", user: { email } } }
				: {
						status: 400,
						body: {
							code: 400,
							error_code: "invalid_credentials",
							msg: "Invalid login credentials",
						},
					};
		server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString("utf8");
			});
			request.on("end", () => {
				calls.push({
					url: request.url ?? "",
					apikey: request.headers.apikey as string | undefined,
					auth: request.headers.authorization,
					body,
				});
				if (request.url?.startsWith("/auth/v1/logout") === true) {
					response.writeHead(204).end();
					return;
				}
				const input = JSON.parse(body) as { email: string; password: string };
				const result = answer(input.email, input.password);
				response.writeHead(result.status, { "Content-Type": "application/json" });
				response.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		supabase = {
			url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			serviceKey: "service-key",
			dbUrl: "postgres://unused",
			schema: "mynetwork",
			bucket: "my-network",
			ownerEmail: "owner@example.com",
		};
	});
	afterEach(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	it("is the sign-in method only when an owner address is configured", () => {
		expect(loginMethod({ backend: "local", supabase: null })).toBe("passphrase");
		expect(loginMethod({ backend: "supabase", supabase: { ...supabase, ownerEmail: null } })).toBe(
			"passphrase",
		);
		expect(loginMethod({ backend: "supabase", supabase })).toBe("supabase");
	});

	it("accepts the owner's password and closes the Supabase session it opened", async () => {
		expect(await verifySupabaseOwner(supabase, " Owner@Example.com ", "owner-password")).toBe(true);
		expect(calls.map((call) => call.url)).toEqual([
			"/auth/v1/token?grant_type=password",
			"/auth/v1/logout?scope=local",
		]);
		expect(calls[0]).toMatchObject({ apikey: "service-key" });
		expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
			email: "owner@example.com",
			password: "owner-password",
		});
		expect(calls[1]?.auth).toBe("Bearer supabase-access-token");
	});

	it("refuses a wrong password", async () => {
		expect(await verifySupabaseOwner(supabase, "owner@example.com", "guess")).toBe(false);
		expect(calls).toHaveLength(1);
	});

	it("refuses any other account without asking Supabase", async () => {
		expect(await verifySupabaseOwner(supabase, "someone@example.com", "owner-password")).toBe(
			false,
		);
		expect(await verifySupabaseOwner(supabase, "owner@example.com", "")).toBe(false);
		expect(calls).toEqual([]);
	});

	it("refuses when Supabase answers for a different account than the owner", async () => {
		answer = () => ({
			status: 200,
			body: { access_token: "t", user: { email: "intruder@example.com" } },
		});
		expect(await verifySupabaseOwner(supabase, "owner@example.com", "owner-password")).toBe(false);
	});

	it("reports an unreachable, slow, busy or broken Supabase as such, not as a wrong password", async () => {
		answer = () => ({ status: 429, body: {} });
		await expect(verifySupabaseOwner(supabase, "owner@example.com", "x")).rejects.toMatchObject({
			code: "rate_limited",
		});
		answer = () => ({ status: 500, body: {} });
		await expect(verifySupabaseOwner(supabase, "owner@example.com", "x")).rejects.toMatchObject({
			code: "upstream_failed",
			details: { status: 500 },
		});
		answer = () => ({ status: 200, body: "not json" });
		await expect(verifySupabaseOwner(supabase, "owner@example.com", "x")).rejects.toMatchObject({
			code: "upstream_failed",
		});
		answer = () => ({ status: 200, body: { unexpected: true } });
		await expect(verifySupabaseOwner(supabase, "owner@example.com", "x")).rejects.toMatchObject({
			code: "upstream_failed",
		});

		const slow: typeof fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			});
		await expect(
			verifySupabaseOwner(supabase, "owner@example.com", "x", { fetch: slow, timeoutMs: 30 }),
		).rejects.toMatchObject({ code: "upstream_timeout" });

		const down = { ...supabase, url: "http://127.0.0.1:1" };
		await expect(verifySupabaseOwner(down, "owner@example.com", "x")).rejects.toMatchObject({
			code: "upstream_failed",
		});
		await expect(
			verifySupabaseOwner({ ...supabase, ownerEmail: null }, "owner@example.com", "x"),
		).rejects.toMatchObject({ code: "not_configured" });
	});
});
