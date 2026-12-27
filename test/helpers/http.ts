import type { Hono } from "hono";
import { createSession, SESSION_COOKIE } from "../../src/server/auth/sessions.ts";
import { setPassphrase } from "../../src/server/auth/setup.ts";
import { type AppOptions, createApp } from "../../src/server/http/app.ts";
import type { AppEnv } from "../../src/server/http/auth.ts";
import type { TestRuntime } from "./runtime.ts";

/** Fast to compute, for tests only. Production hashes use `DEFAULT_COST`. */
export const TEST_COST = { N: 2 ** 10, r: 8, p: 1 };
export const TEST_PASSPHRASE = "correct horse battery staple";
export const TEST_ORIGIN = "http://localhost";

/** Hands the app a request as if it arrived on a socket from this address. */
export const from = (address: string) => ({
	incoming: { socket: { remoteAddress: address, remotePort: 50000, remoteFamily: "IPv4" } },
});

export interface TestClient {
	app: Hono<AppEnv>;
	/** `Cookie` header value of the signed-in session. */
	cookie: string;
	/** A request as the signed-in owner, sent the way the app's own pages send it. */
	request(path: string, init?: RequestInit): Promise<Response>;
	/** A request with no credentials at all. */
	anonymous(path: string, init?: RequestInit): Promise<Response>;
}

/**
 * The HTTP app over a runtime, with a passphrase set and one browser already signed in. The
 * session is a real row made by the same code a sign-in uses; only the slow passphrase hash is
 * replaced by a cheap one.
 */
export async function signedInApp(
	runtime: TestRuntime,
	options: AppOptions = {},
): Promise<TestClient> {
	const { ctx } = runtime;
	const at = ctx.now().toISOString();
	const existing = await ctx.db
		.selectFrom("auth_secret")
		.select("key")
		.where("key", "=", "passphrase")
		.executeTakeFirst();
	if (existing === undefined) await setPassphrase(ctx.db, at, TEST_PASSPHRASE, TEST_COST);
	const { token } = await createSession(ctx.db, at, "test-browser");
	const cookie = `${SESSION_COOKIE}=${token}`;
	const app = createApp(ctx, { scryptCost: TEST_COST, ...options });
	return {
		app,
		cookie,
		request(path, init = {}) {
			const headers = new Headers(init.headers);
			headers.set("Cookie", cookie);
			if (!headers.has("Origin")) headers.set("Origin", TEST_ORIGIN);
			return Promise.resolve(app.request(path, { ...init, headers }));
		},
		anonymous(path, init) {
			return Promise.resolve(app.request(path, init));
		},
	};
}

/** The `name=value` pair of the session cookie a response sets, or null. */
export function cookieFrom(response: Response): string | null {
	for (const header of response.headers.getSetCookie()) {
		const pair = header.split(";")[0] ?? "";
		if (pair.startsWith(`${SESSION_COOKIE}=`) && pair.length > SESSION_COOKIE.length + 1) {
			return pair;
		}
	}
	return null;
}
