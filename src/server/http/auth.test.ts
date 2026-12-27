import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	cookieFrom,
	from,
	signedInApp,
	TEST_COST,
	TEST_ORIGIN,
	TEST_PASSPHRASE,
	type TestClient,
} from "../../../test/helpers/http.ts";
import {
	createTestRuntime,
	openSecondDatabase,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import {
	apiTokenCreatedSchema,
	apiTokenListSchema,
	deviceSessionListSchema,
	sessionStateSchema,
} from "../../shared/api.ts";
import { createLoginLimiter } from "../auth/ratelimit.ts";
import { issueSetupCode, resetPassphrase, setPassphrase } from "../auth/setup.ts";
import { createApiToken, revokeApiToken } from "../auth/tokens.ts";
import { startServer } from "../main.ts";
import { createApp } from "./app.ts";

const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
	method: "POST",
	headers: { "Content-Type": "application/json", ...headers },
	body: JSON.stringify(body),
});
const errorOf = async (response: Response) =>
	((await response.json()) as { error: { code: string; details?: Record<string, unknown> } }).error;

function deviceCookie(response: Response, secure = false): string {
	const header = response.headers.getSetCookie().find((value) => value.startsWith("mn_device="));
	const [pair = "", ...attributes] = header?.split("; ") ?? [];
	expect(pair).toMatch(/^mn_device=.+/);
	expect(attributes.sort()).toEqual(
		[
			"Path=/api",
			"HttpOnly",
			"SameSite=Strict",
			"Max-Age=31536000",
			...(secure ? ["Secure"] : []),
		].sort(),
	);
	return pair;
}

let runtime: TestRuntime;
let clock: number;

beforeEach(async () => {
	clock = Date.parse("2026-12-26T00:00:00.000Z");
	runtime = await createTestRuntime({}, { now: () => new Date(clock) });
});
afterEach(async () => {
	await runtime.dispose();
});

describe("before anyone has signed in", () => {
	it.each(["login", "setup", "logout"])(
		"rejects oversized %s before reading the body",
		async (route) => {
			const app = createApp(runtime.ctx);
			const body = new ReadableStream<Uint8Array>({}, { highWaterMark: 0 });
			const init = {
				method: "POST",
				headers: { "Content-Length": "1048576" },
				body,
				duplex: "half" as const,
			};
			const response = await app.request(`/api/${route}`, init);
			expect(body.locked).toBe(false);
			expect(response.status).toBe(413);
			expect(await errorOf(response)).toMatchObject({
				code: "payload_too_large",
				details: { maxBytes: 16384 },
			});
		},
		1500,
	);

	it("limits public bodies without Content-Length to 16 KiB", async () => {
		const client = await signedInApp(runtime);
		const body = JSON.stringify({ passphrase: TEST_PASSPHRASE }).padEnd(16384);
		expect((await client.anonymous("/api/login", { method: "POST", body })).status).toBe(200);
		for (const path of ["/api/login", "/api/setup", "/api/logout"]) {
			expect(
				(await client.anonymous(path, { method: "POST", body: `${body} ` })).status,
				path,
			).toBe(413);
		}
	});

	it("answers health and the session question, and nothing else", async () => {
		const app = createApp(runtime.ctx, { scryptCost: TEST_COST });
		expect((await app.request("/api/health")).status).toBe(200);

		const state = sessionStateSchema.parse(await (await app.request("/api/session")).json());
		expect(state).toEqual({
			authenticated: false,
			setupRequired: true,
			loginMethod: "passphrase",
			passphraseMinLength: 10,
			via: null,
			scope: null,
		});

		for (const path of ["/api/cards", `/api/blobs/${"0".repeat(64)}`, "/api/tokens"]) {
			const response = await app.request(path);
			expect(response.status, path).toBe(401);
			expect(await errorOf(response)).toMatchObject({
				code: "unauthorized",
				details: { reason: "login_required" },
			});
		}
		// A route that does not exist looks the same from outside as one that does.
		expect((await app.request("/api/no-such-route")).status).toBe(401);
		expect((await app.request("/api/cards", { method: "POST" })).status).toBe(401);
	});

	it("refuses a sign-in until the first-run setup is done", async () => {
		const app = createApp(runtime.ctx, { scryptCost: TEST_COST });
		const response = await app.request("/api/login", json({ passphrase: TEST_PASSPHRASE }));
		expect(response.status).toBe(409);
		expect(await errorOf(response)).toMatchObject({
			code: "not_configured",
			details: { reason: "setup_required" },
		});
	});
});

describe("first-run setup and sign-in", () => {
	it("sets up with the printed code, then signs in with the passphrase", async () => {
		const app = createApp(runtime.ctx, { scryptCost: TEST_COST });
		const code = await issueSetupCode(runtime.ctx.db, runtime.ctx.now().toISOString());

		const wrong = await app.request(
			"/api/setup",
			json({ code: "0000-0000-0000", passphrase: TEST_PASSPHRASE }),
		);
		expect(wrong.status).toBe(401);
		expect(await errorOf(wrong)).toMatchObject({ details: { reason: "invalid_setup_code" } });
		expect(wrong.headers.getSetCookie()).toEqual([]);

		const weak = await app.request("/api/setup", json({ code, passphrase: "too short" }));
		expect(weak.status).toBe(400);
		expect(await errorOf(weak)).toMatchObject({
			details: { reason: "passphrase_too_short", minLength: 10 },
		});

		const done = await app.request("/api/setup", json({ code, passphrase: TEST_PASSPHRASE }));
		expect(done.status).toBe(200);
		expect(sessionStateSchema.parse(await done.json())).toMatchObject({
			authenticated: true,
			setupRequired: false,
			via: "session",
			scope: "write",
		});
		deviceCookie(done);
		const setCookie = done.headers.getSetCookie()[0];
		expect(setCookie).toMatch(/^mn_session=[A-Za-z0-9_-]{43};/);
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Lax");
		expect(setCookie).toContain("Path=/");
		expect(setCookie).toContain("Max-Age=7776000");
		expect(setCookie).not.toContain("Secure");

		const cookie = cookieFrom(done) ?? "";
		const cards = await app.request("/api/cards", { headers: { Cookie: cookie } });
		expect(cards.status).toBe(200);

		// Setting up twice is refused, even with what was the right code.
		const again = await app.request("/api/setup", json({ code, passphrase: "another passphrase" }));
		expect(again.status).toBe(409);

		const bad = await app.request("/api/login", json({ passphrase: "not the passphrase" }));
		expect(bad.status).toBe(401);
		expect(await errorOf(bad)).toMatchObject({ details: { reason: "invalid_credentials" } });

		const good = await app.request("/api/login", json({ passphrase: TEST_PASSPHRASE }));
		expect(good.status).toBe(200);
		const second = cookieFrom(good) ?? "";
		expect(second).not.toBe(cookie);
		const state = await app.request("/api/session", { headers: { Cookie: second } });
		expect(await state.json()).toMatchObject({ authenticated: true, setupRequired: false });
	});

	it("marks the cookie Secure when the browser is on HTTPS", async () => {
		const client = await signedInApp(runtime);
		const https = await client.app.request(
			"https://localhost/api/login",
			json({ passphrase: TEST_PASSPHRASE }),
		);
		deviceCookie(https, true);
		for (const [proto, secure] of [
			["HTTPS, http", true],
			["http, https", false],
		] as const) {
			const forwarded = await client.app.request(
				"/api/login",
				json({ passphrase: TEST_PASSPHRASE }, { "X-Forwarded-Proto": proto }),
			);
			deviceCookie(forwarded, secure);
		}
		const viaProxy = await client.app.request(
			"/api/login",
			json({ passphrase: TEST_PASSPHRASE }, { "X-Forwarded-Proto": "https" }),
			from("127.0.0.1"),
		);
		expect(viaProxy.headers.getSetCookie()[0]).toContain("Secure");
		deviceCookie(viaProxy, true);

		const configured = createApp(
			{ ...runtime.ctx, config: { ...runtime.ctx.config, publicUrl: "https://cards.example.net" } },
			{ scryptCost: TEST_COST },
		);
		const direct = await configured.request("/api/login", json({ passphrase: TEST_PASSPHRASE }));
		expect(direct.headers.getSetCookie()[0]).toContain("Secure");
		deviceCookie(direct, true);
	});

	it("renews a known device after 100 failures block even new addresses", async () => {
		await setPassphrase(
			runtime.ctx.db,
			runtime.ctx.now().toISOString(),
			TEST_PASSPHRASE,
			TEST_COST,
		);
		await runtime.close();
		const server = await startServer(runtime.config, runtime.storage);
		try {
			const login = async (address: string, passphrase: string, cookie = "") => {
				const response = await fetch(
					`${server.localUrl}/api/login`,
					json({ passphrase }, { Cookie: cookie, "X-Forwarded-For": address }),
				);
				await response.arrayBuffer();
				return response;
			};
			const owner = "203.0.113.1";
			const first = await login(owner, TEST_PASSPHRASE);
			const device = deviceCookie(first);
			const out = await fetch(`${server.localUrl}/api/logout`, {
				method: "POST",
				headers: { Cookie: `${cookieFrom(first)}; ${device}`, Origin: server.localUrl },
			});
			expect(out.status).toBe(204);
			expect(out.headers.getSetCookie().join(" ")).not.toContain("mn_device");
			const cards = await fetch(`${server.localUrl}/api/cards`, { headers: { Cookie: device } });
			expect(cards.status).toBe(401);

			for (let i = 0; i < 100; i++) {
				const address = `203.0.113.${1 + Math.floor(i / 5)}`;
				expect((await login(address, "wrong")).status).toBe(401);
			}
			const fresh = "198.51.100.8";
			expect((await login(fresh, TEST_PASSPHRASE)).status).toBe(429);
			const accepted = await login(owner, TEST_PASSPHRASE, device);
			expect(accepted.status).toBe(200);
			const renewed = deviceCookie(accepted);
			expect(renewed).not.toBe(device);
			expect((await login(fresh, TEST_PASSPHRASE, renewed)).status).toBe(200);
			expect((await login(fresh, TEST_PASSPHRASE)).status).toBe(429);
		} finally {
			await server.close();
		}
	});

	it("counts tampered, foreign, malformed and expired device cookies as unknown", async () => {
		const { app } = await signedInApp(runtime, { limiter: createLoginLimiter({ overall: 1 }) });
		const login = (cookie = "", passphrase = TEST_PASSPHRASE) =>
			app.request("/api/login", json({ passphrase }, { Cookie: cookie }));
		const expired = deviceCookie(await login());
		clock += 365 * 86_400_000;
		const valid = deviceCookie(await login());
		const tampered = valid.slice(0, -2) + (valid.endsWith("00") ? "01" : "00");
		const other = await createTestRuntime({}, { now: () => new Date(clock) });
		try {
			const client = await signedInApp(other);
			const foreign = deviceCookie(
				await client.anonymous("/api/login", json({ passphrase: TEST_PASSPHRASE })),
			);
			expect((await login("", "wrong")).status).toBe(401);
			for (const cookie of [tampered, foreign, "mn_device=broken", expired]) {
				expect((await login(cookie)).status).toBe(429);
			}
			expect((await login(valid)).status).toBe(200);
		} finally {
			await other.dispose();
		}
	});

	it("admits ten of thirty parallel guesses and locks only that device for the window", async () => {
		const { app } = await signedInApp(runtime);
		const login = (cookie = "", passphrase = TEST_PASSPHRASE, address = "203.0.113.1") =>
			app.request("/api/login", json({ passphrase }, { Cookie: cookie }), from(address));
		const phone = deviceCookie(await login());
		const laptop = deviceCookie(await login());
		const responses = await Promise.all(Array.from({ length: 30 }, () => login(phone, "wrong")));
		expect(responses.filter((r) => r.status === 401)).toHaveLength(10);
		expect(responses.filter((r) => r.status === 429)).toHaveLength(20);
		const blocked = await login(phone, TEST_PASSPHRASE, "198.51.100.5");
		expect(blocked.status).toBe(429);
		expect(blocked.headers.get("retry-after")).toBe("900");
		expect((await login(laptop)).status).toBe(200);
		expect((await login()).status).toBe(200);
		clock += 900_000 - 1;
		expect((await login(phone)).status).toBe(429);
		clock++;
		expect((await login(phone)).status).toBe(200);
	});

	it("keeps device trust on change but forgets it on a server-side passphrase reset", async () => {
		const { app } = await signedInApp(runtime, { limiter: createLoginLimiter({ overall: 1 }) });
		const login = (passphrase: string, cookie = "") =>
			app.request("/api/login", json({ passphrase }, { Cookie: cookie }));
		const first = await login(TEST_PASSPHRASE);
		const device = deviceCookie(first);
		const next = "a different passphrase";
		const changed = await app.request(
			"/api/passphrase",
			json(
				{ current: TEST_PASSPHRASE, next },
				{ Cookie: `${cookieFrom(first)}; ${device}`, Origin: TEST_ORIGIN },
			),
		);
		expect(changed.status).toBe(204);
		expect((await login("wrong")).status).toBe(401);
		expect((await login(next)).status).toBe(429);
		expect((await login(next, device)).status).toBe(200);

		const cli = await openSecondDatabase(runtime.dataDir);
		try {
			const code = await resetPassphrase(cli.db, runtime.ctx.now().toISOString());
			clock += 900_000;
			const setup = await app.request("/api/setup", json({ code, passphrase: TEST_PASSPHRASE }));
			const fresh = deviceCookie(setup);
			expect((await login("wrong")).status).toBe(401);
			expect((await login(TEST_PASSPHRASE, device)).status).toBe(429);
			expect((await login(TEST_PASSPHRASE, fresh)).status).toBe(200);
		} finally {
			await cli.close();
		}
	});

	it("admits only five of thirty concurrent sign-ins from one address", async () => {
		const { app } = await signedInApp(runtime);
		const responses = await Promise.all(
			Array.from({ length: 30 }, () =>
				app.request("/api/login", json({ passphrase: "wrong" }), from("203.0.113.9")),
			),
		);
		expect(responses.filter((r) => r.status === 401)).toHaveLength(5);
		expect(responses.filter((r) => r.status === 429)).toHaveLength(25);
	});

	it("releases reservations on unconfigured and invalid attempts", async () => {
		const app = createApp(runtime.ctx, {
			limiter: createLoginLimiter({ overall: 1 }),
			scryptCost: TEST_COST,
		});
		const code = await issueSetupCode(runtime.ctx.db, runtime.ctx.now().toISOString());
		expect((await app.request("/api/login", json({ passphrase: "wrong" }))).status).toBe(409);
		expect((await app.request("/api/setup", json({ code, passphrase: "short" }))).status).toBe(400);
		const setup = await app.request("/api/setup", json({ code, passphrase: TEST_PASSPHRASE }));
		expect(setup.status).toBe(200);
		const headers = { Cookie: cookieFrom(setup) ?? "", Origin: TEST_ORIGIN };
		for (const next of ["short", "another passphrase"]) {
			const changed = await app.request(
				"/api/passphrase",
				json({ current: TEST_PASSPHRASE, next }, headers),
			);
			expect(changed.status).toBe(next === "short" ? 400 : 204);
		}
		expect(
			(await app.request("/api/login", json({ passphrase: "another passphrase" }))).status,
		).toBe(200);
	});

	it("stops guessing after five wrong passphrases from one address", async () => {
		const client = await signedInApp(runtime, { limiter: createLoginLimiter() });
		const attempt = (passphrase: string, address: string) =>
			client.app.request("/api/login", json({ passphrase }), from(address));

		for (let index = 0; index < 5; index++) {
			expect((await attempt(`wrong guess ${index}`, "203.0.113.9")).status).toBe(401);
			clock += 1000;
		}
		const blocked = await attempt(TEST_PASSPHRASE, "203.0.113.9");
		expect(blocked.status).toBe(429);
		expect(blocked.headers.get("retry-after")).toBe("895");
		expect(await errorOf(blocked)).toMatchObject({
			code: "rate_limited",
			details: { retryAfterSeconds: 895 },
		});
		// The owner, elsewhere, still gets in.
		expect((await attempt(TEST_PASSPHRASE, "198.51.100.7")).status).toBe(200);
		clock += 15 * 60_000;
		expect((await attempt(TEST_PASSPHRASE, "203.0.113.9")).status).toBe(200);
	});

	it("believes X-Forwarded-For from a trusted proxy only", async () => {
		const client = await signedInApp(runtime, { limiter: createLoginLimiter() });
		const attempt = (address: string, forwardedFor: string) =>
			client.app.request(
				"/api/login",
				json({ passphrase: "a wrong passphrase" }, { "X-Forwarded-For": forwardedFor }),
				from(address),
			);

		// An outsider claiming a new address each time is still one client.
		for (let index = 0; index < 5; index++) {
			expect((await attempt("203.0.113.9", `10.1.1.${index}`)).status).toBe(401);
		}
		expect((await attempt("203.0.113.9", "10.1.1.99")).status).toBe(429);

		// Behind the local reverse proxy, each forwarded client is counted on its own.
		for (let index = 0; index < 5; index++) {
			expect((await attempt("127.0.0.1", "100.64.0.1")).status).toBe(401);
		}
		expect((await attempt("127.0.0.1", "100.64.0.1")).status).toBe(429);
		expect((await attempt("::ffff:127.0.0.1", "100.64.0.2")).status).toBe(401);
		// The entry a client put in front of the proxy's own is not the one counted.
		expect((await attempt("127.0.0.1", "8.8.8.8, 100.64.0.1")).status).toBe(429);
	});

	it("signs in through Supabase when the installation is set up that way", async () => {
		const asked: string[] = [];
		const gotrue: Server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString("utf8");
			});
			request.on("end", () => {
				asked.push(request.url ?? "");
				if (request.url?.startsWith("/auth/v1/logout") === true) {
					response.writeHead(204).end();
					return;
				}
				const input = JSON.parse(body) as { email: string; password: string };
				const ok = input.password === "supabase-password";
				response.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify(
						ok
							? { access_token: "access", user: { email: input.email } }
							: { error_code: "invalid_credentials" },
					),
				);
			});
		});
		await new Promise<void>((resolve) => gotrue.listen(0, "127.0.0.1", resolve));
		try {
			const app = createApp({
				...runtime.ctx,
				config: {
					...runtime.ctx.config,
					backend: "supabase",
					supabase: {
						url: `http://127.0.0.1:${(gotrue.address() as AddressInfo).port}`,
						serviceKey: "service-key",
						dbUrl: "postgres://unused",
						schema: "mynetwork",
						bucket: "my-network",
						ownerEmail: "owner@example.com",
					},
				},
			});
			const state = await (await app.request("/api/session")).json();
			expect(state).toMatchObject({ loginMethod: "supabase", setupRequired: false });

			const setup = await app.request("/api/setup", json({ code: "x", passphrase: "0123456789" }));
			expect(setup.status).toBe(409);

			const stranger = await app.request(
				"/api/login",
				json({ email: "other@example.com", passphrase: "supabase-password" }),
			);
			expect(stranger.status).toBe(401);
			expect(asked).toEqual([]);

			const wrong = await app.request(
				"/api/login",
				json({ email: "owner@example.com", passphrase: "nope" }),
			);
			expect(wrong.status).toBe(401);

			const good = await app.request(
				"/api/login",
				json({ email: "owner@example.com", passphrase: "supabase-password" }),
			);
			expect(good.status).toBe(200);
			const device = deviceCookie(good);
			const renewed = await app.request(
				"/api/login",
				json({ email: "owner@example.com", passphrase: "supabase-password" }, { Cookie: device }),
			);
			expect(deviceCookie(renewed)).not.toBe(device);
			const cookie = cookieFrom(good) ?? "";
			expect((await app.request("/api/cards", { headers: { Cookie: cookie } })).status).toBe(200);

			// The password lives in Supabase: there is none here to change.
			const change = await app.request("/api/passphrase", {
				...json({ current: "supabase-password", next: "a new passphrase" }),
				headers: { "Content-Type": "application/json", Cookie: cookie, Origin: TEST_ORIGIN },
			});
			expect(change.status).toBe(409);
		} finally {
			await new Promise((resolve) => gotrue.close(resolve));
		}
	});
});

describe("a signed-in browser", () => {
	let client: TestClient;
	beforeEach(async () => {
		client = await signedInApp(runtime);
	});

	const post = (headers: Record<string, string>) =>
		client.app.request("/api/tokens", json({ name: "probe", scope: "read" }, headers));

	it("may change things only from the app's own pages", async () => {
		const { cookie } = client;
		// Reading needs no origin proof.
		expect((await client.app.request("/api/cards", { headers: { Cookie: cookie } })).status).toBe(
			200,
		);

		const bare = await post({ Cookie: cookie });
		expect(bare.status).toBe(403);
		expect(await errorOf(bare)).toMatchObject({ details: { reason: "cross_site" } });

		expect((await post({ Cookie: cookie, Origin: "https://evil.example" })).status).toBe(403);
		expect((await post({ Cookie: cookie, Origin: "null" })).status).toBe(403);
		expect((await post({ Cookie: cookie, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
		expect((await post({ Cookie: cookie, "Sec-Fetch-Site": "same-site" })).status).toBe(403);
		// The browser's own verdict wins over an Origin header that happens to match.
		expect(
			(await post({ Cookie: cookie, "Sec-Fetch-Site": "cross-site", Origin: TEST_ORIGIN })).status,
		).toBe(403);

		expect((await post({ Cookie: cookie, "Sec-Fetch-Site": "same-origin" })).status).toBe(201);
		expect((await post({ Cookie: cookie, Origin: TEST_ORIGIN })).status).toBe(201);
		expect(
			(
				await post({
					Cookie: cookie,
					Origin: "https://cards.example.net",
					Host: "cards.example.net",
				})
			).status,
		).toBe(201);
	});

	it.each(["cross-site", "same-site"])(
		"rejects %s downloads and expensive GETs before doing work",
		async (site) => {
			const headers = {
				Cookie: client.cookie,
				"Sec-Fetch-Site": site,
				"Sec-Fetch-Mode": "navigate",
			};
			for (const path of [
				"/api/backup?photos=1",
				"/api/export/contacts.csv",
				"/api/export/google.csv",
				"/api/export/contacts.vcf",
				"/api/export/contacts.json",
				"/api/people/p/contact.vcf",
				"/api/people/p/identities/i/contact.vcf",
				"/api/print/scan-sheet.pdf",
				"/api/people/p/identities/i/card.svg",
				"/api/people/p/identities/i/card.png",
				"/api/people/p/identities/i/card-sheet.pdf",
				"/api/blobs/image",
				`/api/calendar/${"a".repeat(43)}.ics`,
				"/api/cards/c",
				"/api/cards/c/candidates",
				"/api/settings/storage",
				"/api/dashboard",
				"/api/events",
			]) {
				const response = await client.app.request(path, { headers });
				if (response.ok) await response.body?.cancel();
				expect(response.status, path).toBe(403);
				expect(await errorOf(response)).toMatchObject({
					code: "forbidden",
					details: { reason: "cross_site" },
				});
			}
			expect(
				(await client.app.request("/api/export/contacts.csv", { method: "HEAD", headers })).status,
			).toBe(403);
		},
	);

	it("allows downloads from the app, direct navigation and clients without Fetch Metadata", async () => {
		for (const site of ["same-origin", "none", undefined]) {
			const headers = new Headers({ Cookie: client.cookie });
			if (site) headers.set("Sec-Fetch-Site", site);
			for (const path of ["/api/backup", "/api/export/contacts.csv"]) {
				const response = await client.app.request(path, { headers });
				expect(response.status).toBe(200);
				await response.arrayBuffer();
			}
		}
	});

	it("rejects hostless origins and ignores empty Host and forwarded host values", async () => {
		for (const origin of ["file:///local", "https://elsewhere.example"]) {
			const headers = {
				Cookie: client.cookie,
				Host: "",
				Origin: origin,
				"X-Forwarded-Host": ", elsewhere.example",
			};
			const response = await client.app.request(
				"/api/tokens",
				json({ name: "reader", scope: "read" }, headers),
				from("127.0.0.1"),
			);
			expect(response.status).toBe(403);
			expect(await errorOf(response)).toMatchObject({ details: { reason: "cross_site" } });
		}
	});

	it("accepts the public address and a trusted proxy's forwarded host as its own", async () => {
		const configured = createApp({
			...runtime.ctx,
			config: { ...runtime.ctx.config, publicUrl: "https://cards.example.net" },
		});
		const viaPublic = await configured.request(
			"/api/tokens",
			json(
				{ name: "probe", scope: "read" },
				{ Cookie: client.cookie, Origin: "https://cards.example.net" },
			),
		);
		expect(viaPublic.status).toBe(201);

		const forwarded = (address: string) =>
			client.app.request(
				"/api/tokens",
				json(
					{ name: "probe", scope: "read" },
					{
						Cookie: client.cookie,
						Origin: "https://box.tailnet.example",
						"X-Forwarded-Host": "box.tailnet.example",
					},
				),
				from(address),
			);
		expect((await forwarded("127.0.0.1")).status).toBe(201);
		expect((await forwarded("203.0.113.9")).status).toBe(403);
	});

	it("signs out, and cannot be signed out by another site", async () => {
		const forged = await client.anonymous("/api/logout", {
			method: "POST",
			headers: { Cookie: client.cookie, Origin: "https://evil.example" },
		});
		expect(forged.status).toBe(403);
		expect((await client.request("/api/cards")).status).toBe(200);

		const out = await client.request("/api/logout", { method: "POST" });
		expect(out.status).toBe(204);
		expect(out.headers.get("Clear-Site-Data")).toBe('"cache"');
		expect(out.headers.getSetCookie().join("\n")).not.toContain("mn_device=");
		expect(out.headers.getSetCookie().join("\n")).toMatch(/^mn_session=;.*Max-Age=0/);
		expect((await client.request("/api/cards")).status).toBe(401);
		expect(await runtime.ctx.db.selectFrom("session").selectAll().execute()).toEqual([]);
		// Signing out twice, or with no session at all, is not an error.
		expect((await client.anonymous("/api/logout", { method: "POST" })).status).toBe(204);
	});

	it("changes the passphrase with the current one and signs other devices out", async () => {
		const other = await client.anonymous("/api/login", json({ passphrase: TEST_PASSPHRASE }));
		const otherCookie = cookieFrom(other) ?? "";

		const wrong = await client.request(
			"/api/passphrase",
			json({ current: "not it at all", next: "a brand new passphrase" }),
		);
		expect(wrong.status).toBe(403);
		expect(await errorOf(wrong)).toMatchObject({ details: { reason: "wrong_passphrase" } });

		const weak = await client.request(
			"/api/passphrase",
			json({ current: TEST_PASSPHRASE, next: "short" }),
		);
		expect(weak.status).toBe(400);

		const changed = await client.request(
			"/api/passphrase",
			json({ current: TEST_PASSPHRASE, next: "a brand new passphrase" }),
		);
		expect(changed.status).toBe(204);
		expect((await client.request("/api/cards")).status).toBe(200);
		expect(
			(await client.app.request("/api/cards", { headers: { Cookie: otherCookie } })).status,
		).toBe(401);
		expect(
			(await client.anonymous("/api/login", json({ passphrase: TEST_PASSPHRASE }))).status,
		).toBe(401);
		expect(
			(await client.anonymous("/api/login", json({ passphrase: "a brand new passphrase" }))).status,
		).toBe(200);
	});

	it("lists the signed-in devices and signs them out one by one or all at once", async () => {
		const login = (agent: string) =>
			client.anonymous(
				"/api/login",
				json({ passphrase: TEST_PASSPHRASE }, { "User-Agent": agent }),
			);
		clock += 1000;
		const phone = cookieFrom(await login("Phone")) ?? "";
		clock += 1000;
		const laptop = cookieFrom(await login("Laptop")) ?? "";

		const list = deviceSessionListSchema.parse(
			await (await client.request("/api/sessions")).json(),
		);
		expect(list.items.map((item) => [item.userAgent, item.current])).toEqual([
			["Laptop", false],
			["Phone", false],
			["test-browser", true],
		]);

		const phoneId = list.items.find((item) => item.userAgent === "Phone")?.id ?? "";
		expect((await client.request(`/api/sessions/${phoneId}`, { method: "DELETE" })).status).toBe(
			204,
		);
		expect((await client.request(`/api/sessions/${phoneId}`, { method: "DELETE" })).status).toBe(
			404,
		);
		for (const path of ["/api/cards", "/api/session"]) {
			const expired = await client.app.request(path, { headers: { Cookie: phone } });
			expect(expired.status).toBe(path === "/api/session" ? 200 : 401);
			expect(expired.headers.get("Clear-Site-Data")).toBe('"cache"');
		}

		const others = await client.request("/api/sessions/revoke-others", { method: "POST" });
		expect(await others.json()).toEqual({ ended: 1 });
		expect((await client.app.request("/api/cards", { headers: { Cookie: laptop } })).status).toBe(
			401,
		);
		expect((await client.request("/api/cards")).status).toBe(200);
	});

	it("creates, lists, revokes and removes API tokens", async () => {
		const created = await client.request(
			"/api/tokens",
			json({ name: "Claude over MCP", scope: "read" }),
		);
		expect(created.status).toBe(201);
		const token = apiTokenCreatedSchema.parse(await created.json());
		expect(token.token.startsWith(token.prefix)).toBe(true);

		const list = apiTokenListSchema.parse(await (await client.request("/api/tokens")).json());
		expect(list.items).toHaveLength(1);
		// The list never repeats the token itself.
		expect(JSON.stringify(list)).not.toContain(token.token);

		const live = await client.request(`/api/tokens/${token.id}`, { method: "DELETE" });
		expect(live.status).toBe(409);
		const revoked = await client.request(`/api/tokens/${token.id}/revoke`, { method: "POST" });
		expect(await revoked.json()).toMatchObject({ id: token.id, revokedAt: expect.any(String) });
		expect((await client.request(`/api/tokens/${token.id}`, { method: "DELETE" })).status).toBe(
			204,
		);
		expect(
			(await client.request(`/api/tokens/${token.id}/revoke`, { method: "POST" })).status,
		).toBe(404);
		expect((await client.request("/api/tokens", json({ name: " ", scope: "read" }))).status).toBe(
			400,
		);
		expect((await client.request("/api/tokens", json({ name: "x", scope: "admin" }))).status).toBe(
			400,
		);
	});
});

describe("an API token", () => {
	let client: TestClient;
	let read: string;
	let write: string;
	const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

	beforeEach(async () => {
		client = await signedInApp(runtime);
		const at = runtime.ctx.now().toISOString();
		read = (await createApiToken(runtime.ctx.db, at, { name: "reader", scope: "read" })).token;
		write = (await createApiToken(runtime.ctx.db, at, { name: "writer", scope: "write" })).token;
	});

	it("is recognised without a cookie and without an origin", async () => {
		const state = await client.anonymous("/api/session", { headers: bearer(read) });
		expect(await state.json()).toMatchObject({ authenticated: true, via: "token", scope: "read" });
		expect(state.headers.getSetCookie()).toEqual([]);
		const login = await client.anonymous(
			"/api/login",
			json({ passphrase: TEST_PASSPHRASE }, bearer(write)),
		);
		expect(login.status).toBe(200);
		expect(login.headers.getSetCookie().join(" ")).not.toContain("mn_device");
		expect((await client.anonymous("/api/cards", { headers: bearer(read) })).status).toBe(200);
		expect((await client.anonymous("/api/cards", { headers: bearer(write) })).status).toBe(200);
	});

	it("uses the token principal even with an owner cookie and checks download metadata", async () => {
		const headers = bearer(write);
		const response = await client.request("/api/backup", { headers });
		expect(response.status).toBe(403);
		expect(await errorOf(response)).toMatchObject({ details: { reason: "session_required" } });
		const path = "/api/export/contacts.csv";
		const allowed = await client.anonymous(path, { headers: bearer(read) });
		expect(allowed.status).toBe(200);
		await allowed.arrayBuffer();
		const blocked = await client.anonymous(path, {
			headers: { ...headers, "Sec-Fetch-Site": "same-site" },
		});
		expect(blocked.status).toBe(403);
		expect(await errorOf(blocked)).toMatchObject({ details: { reason: "cross_site" } });
	});

	it("with read scope cannot change anything", async () => {
		const upload = await client.anonymous("/api/cards", {
			method: "POST",
			headers: bearer(read),
			body: new FormData(),
		});
		expect(upload.status).toBe(403);
		expect(await errorOf(upload)).toMatchObject({ details: { reason: "read_only_token" } });
		expect(
			(await client.anonymous("/api/cards/x", { method: "DELETE", headers: bearer(read) })).status,
		).toBe(403);

		// With write scope the same upload gets as far as the handler, which misses the photo.
		const allowed = await client.anonymous("/api/cards", {
			method: "POST",
			headers: bearer(write),
			body: new FormData(),
		});
		expect(allowed.status).toBe(400);
	});

	it("with read scope may ask questions that travel as POST, but not spend money", async () => {
		for (const path of [
			"/api/mcp",
			"/api/people/find-by-face",
			"/api/cards/abc/preview",
			"/api/export/contacts.vcf",
		]) {
			const response = await client.anonymous(path, { method: "POST", headers: bearer(read) });
			expect(response.status, path).not.toBe(403);
			expect(response.status, path).not.toBe(401);
		}
		// A natural-language question is a billed call to the AI provider: write scope only.
		for (const path of ["/api/search/ask", "/api/search/ai"]) {
			const response = await client.anonymous(path, { method: "POST", headers: bearer(read) });
			expect(response.status, path).toBe(403);
			expect(await errorOf(response), path).toMatchObject({
				details: { reason: "read_only_token" },
			});
		}
	});

	it("never manages tokens, devices or the passphrase, whatever its scope", async () => {
		for (const [method, path] of [
			["GET", "/api/tokens"],
			["POST", "/api/tokens"],
			["GET", "/api/sessions"],
			["POST", "/api/sessions/revoke-others"],
			["POST", "/api/passphrase"],
		] as const) {
			const response = await client.anonymous(path, { method, headers: bearer(write) });
			expect(response.status, `${method} ${path}`).toBe(403);
			expect(await errorOf(response)).toMatchObject({ details: { reason: "session_required" } });
		}
	});

	it("is judged alone: a bad token is refused even next to a good cookie", async () => {
		const response = await client.request("/api/cards", { headers: bearer("mn_nope") });
		expect(response.status).toBe(401);
		const empty = await client.request("/api/cards", { headers: { Authorization: "Basic abc" } });
		expect(empty.status).toBe(401);
	});

	it("stops working the moment it is revoked", async () => {
		const tokens = await runtime.ctx.db.selectFrom("api_token").select(["id", "name"]).execute();
		const reader = tokens.find((token) => token.name === "reader")?.id ?? "";
		await revokeApiToken(runtime.ctx.db, runtime.ctx.now().toISOString(), reader);
		expect((await client.anonymous("/api/cards", { headers: bearer(read) })).status).toBe(401);
		expect((await client.anonymous("/api/cards", { headers: bearer(write) })).status).toBe(200);
	});
});
