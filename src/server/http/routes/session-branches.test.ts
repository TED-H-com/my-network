import { EventEmitter, once } from "node:events";
import { DeleteQueryNode } from "kysely";
import { beforeEach, expect, it } from "vitest";
import {
	TEST_PASSPHRASE as passphrase,
	signedInApp,
	TEST_COST,
} from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../../test/helpers/staging.ts";
import { deviceSessionListSchema } from "../../../shared/api.ts";
import { issueDeviceCookie } from "../../auth/device.ts";
import { createLoginLimiter } from "../../auth/ratelimit.ts";
import { issueSetupCode } from "../../auth/setup.ts";
import { createApp } from "../app.ts";

const now = () => new Date("2026-12-27T10:00:00Z");
let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now });
	return () => runtime.dispose();
});
const post = (data: unknown) => ({ method: "POST", body: JSON.stringify(data) });
async function cancelled(response: Response) {
	expect(response.status).toBe(400);
	expect(response.headers.getSetCookie()).toEqual([]);
	expect(await response.json()).toEqual({ error: { code: "bad_request", message: "Cancelled" } });
}

it("releases a pre-cancelled setup attempt without spending the last guess", async () => {
	const app = createApp(runtime.ctx, {
		limiter: createLoginLimiter({ overall: 1 }),
		scryptCost: TEST_COST,
	});
	const code = await issueSetupCode(runtime.ctx.db, now().toISOString());
	// With a valid code, attempting verification would expose the length error instead.
	await cancelled(
		await app.request("/api/setup", {
			...post({ code, passphrase: "short" }),
			signal: AbortSignal.abort(),
		}),
	);
	const input = post({ passphrase, code: "expired" });
	expect((await app.request("/api/setup", input)).status).toBe(401);
	const locked = await app.request("/api/setup", input);
	expect(locked.status).toBe(429);
	expect(locked.headers.get("Retry-After")).toBe("900");
});

it("skips a cancelled device check in the queue without poisoning the next login", async () => {
	const { ctx } = runtime;
	await signedInApp(runtime);
	const headers = { Cookie: `mn_device=${await issueDeviceCookie(ctx.db, now())}` };
	let reads = 0;
	const hold = new Hold((node) => readsTable("auth_secret")(node) && ++reads === 2);
	// Each request reads the clock for device verification and again for the reservation.
	let calls = 0;
	const reservations = new EventEmitter();

	const app = createApp(
		{
			...ctx,
			db: ctx.db.withPlugin(hold),
			now: () => {
				calls++;
				if (calls % 2 === 0) reservations.emit("reserved");

				return now();
			},
		},
		{ limiter: createLoginLimiter({ perDevice: 3 }) },
	);
	const login = { ...post({ passphrase }), headers };
	const first = app.request("/api/login", login);
	await hold.reached;
	const cancel = new AbortController();
	// A setup request would ordinarily conflict, and the following login must still run.
	const second = app.request("/api/setup", {
		...post({ code: "expired", passphrase }),
		headers,
		signal: cancel.signal,
	});
	await once(reservations, "reserved");
	const third = app.request("/api/login", login);
	await once(reservations, "reserved");
	try {
		const full = await app.request("/api/login", login);
		expect(full.status).toBe(429);
		expect(full.headers.get("Retry-After")).toBe("3");
		cancel.abort();
	} finally {
		hold.release();
	}
	expect((await first).status).toBe(200);
	await cancelled(await second);
	const accepted = await third;
	expect(accepted.status).toBe(200);
	expect(await accepted.json()).toMatchObject({ authenticated: true, via: "session" });
});

it("issues no session when setup commits after the browser disconnects", async () => {
	const { ctx } = runtime;
	const code = await issueSetupCode(ctx.db, now().toISOString());
	const hold = new Hold(DeleteQueryNode.is);
	const app = createApp(
		{ ...ctx, db: ctx.db.withPlugin(hold) },
		{ scryptCost: TEST_COST, limiter: createLoginLimiter({ overall: 1 }) },
	);
	const cancel = new AbortController();
	const setup = app.request("/api/setup", { ...post({ code, passphrase }), signal: cancel.signal });
	await hold.reached;
	cancel.abort();
	hold.release();
	await cancelled(await setup);
	expect(await ctx.db.selectFrom("session").selectAll().execute()).toEqual([]);
	expect((await app.request("/api/login", post({ passphrase }))).status).toBe(200);
});

it("rejects omitted Supabase email locally and uses the configured transport for the owner", async () => {
	const email = "owner@example.com";
	const app = createApp(
		{
			...runtime.ctx,
			config: {
				...runtime.config,
				backend: "supabase",
				supabase: {
					url: "http://127.0.0.1:1",
					serviceKey: "service-key",
					dbUrl: "postgres://unused",
					schema: "mynetwork",
					bucket: "my-network",
					ownerEmail: email,
				},
			},
		},
		{
			supabaseAuth: {
				fetch: (url, init) =>
					fetch(url, {
						...init,
						signal: AbortSignal.abort(new DOMException("Deadline", "TimeoutError")),
					}),
			},
		},
	);
	const missing = await app.request("/api/login", post({ passphrase }));
	expect(missing.status).toBe(401);
	expect(missing.headers.getSetCookie()).toEqual([]);
	expect(await missing.json()).toEqual({
		error: {
			code: "unauthorized",
			message: "Wrong email or password",
			details: { reason: "invalid_credentials" },
		},
	});
	const timedOut = await app.request("/api/login", post({ email, passphrase }));
	expect(timedOut.status).toBe(504);
	expect(await timedOut.json()).toMatchObject({ error: { code: "upstream_timeout" } });
});

it("counts an unavailable socket address as direct regardless of forwarded headers", async () => {
	const { app, anonymous } = await signedInApp(runtime, {
		limiter: createLoginLimiter({ perClient: 1 }),
	});
	const login = post({ passphrase: "wrong" });
	const failed = await app.request(
		"/api/login",
		{ ...login, headers: { "X-Forwarded-For": "192.0.2.1" } },
		{ incoming: { socket: {} } },
	);
	expect(failed.status).toBe(401);
	const locked = await anonymous("/api/login", post({ passphrase }));
	expect(locked.status).toBe(429);
	expect(locked.headers.get("Retry-After")).toBe("900");
	expect(await locked.json()).toMatchObject({ error: { code: "rate_limited" } });
});

it("clears only the session cookie and browser cache on same-origin self-revocation", async () => {
	const { request } = await signedInApp(runtime);
	const { items } = deviceSessionListSchema.parse(await (await request("/api/sessions")).json());
	const path = `/api/sessions/${items.find((s) => s.current)?.id}`;
	const blocked = await request(path, {
		method: "DELETE",
		headers: { "Sec-Fetch-Site": "cross-site" },
	});
	expect(blocked.status).toBe(403);
	expect(blocked.headers.getSetCookie()).toEqual([]);
	expect(await blocked.json()).toMatchObject({ error: { details: { reason: "cross_site" } } });
	const response = await request(path, { method: "DELETE" });
	expect(response.status).toBe(204);
	expect(await response.text()).toBe("");
	expect(response.headers.get("Clear-Site-Data")).toBe('"cache"');
	expect(response.headers.getSetCookie()).toEqual([
		expect.stringMatching(/^mn_session=;.*Max-Age=0/i),
	]);
	expect((await request("/api/sessions")).status).toBe(401);
});

it("returns not found when deleting a token that is no longer listed", async () => {
	const { request } = await signedInApp(runtime);
	const response = await request("/api/tokens/gone", { method: "DELETE" });
	expect(response.status).toBe(404);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({
		error: { code: "not_found", message: "API token gone not found" },
	});
});
