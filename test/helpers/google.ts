import { afterEach, beforeEach, expect, vi } from "vitest";
import { z } from "zod";
import { peopleApi } from "../../src/server/google/people.ts";
import { useMockUpstream as mockUpstream } from "../../tools/mock-upstream/testkit.ts";
import { signedInApp, TEST_ORIGIN, type TestClient } from "./http.ts";
import { createTestRuntime, type TestRuntime } from "./runtime.ts";

export const googleCredentials = {
	clientId: "local-client-id",
	clientSecret: "local-client-secret",
};

interface GoogleFixtureOptions {
	clock?: () => number;
	publicUrl?: string;
	restoreMocks?: boolean;
}

/**
 * A fresh owner session per test. Call the getter for the current runtime, client and emulator
 * (url and control). Reopening the runtime refreshes the session and transfers cleanup to it.
 * Override publicUrl or supply a clock in milliseconds. advance adds a per-test offset to that
 * clock or the fixed default. Set restoreMocks to restore spies before disposing of the runtime.
 *
 * authorization(true) reuses stored credentials. Both redirects run so the emulator checks PKCE.
 * authorization returns the callback URL and connect completes it and returns the People API.
 * authorizationPath and connectPath return the callback path and query at the same two stages.
 */
export function googleFixture(options: GoogleFixtureOptions = {}) {
	const mock = mockUpstream();
	const publicUrl = options.publicUrl ?? TEST_ORIGIN;
	const defaultTime = Date.parse("2026-05-01T12:00:00Z");
	let runtime: TestRuntime;
	let client: TestClient;
	let offset: number;

	async function signIn(current: TestRuntime): Promise<TestRuntime> {
		runtime = { ...current, reopen: async () => signIn(await current.reopen()) };
		client = await signedInApp(runtime);
		return runtime;
	}
	beforeEach(async () => {
		offset = 0;
		const initial = await createTestRuntime(
			{ MYNETWORK_PUBLIC_URL: publicUrl, MYNETWORK_TEST_GOOGLE_ORIGIN: mock().url },
			{ now: () => new Date((options.clock?.() ?? defaultTime) + offset) },
		);
		await signIn(initial);
	});
	afterEach(async () => {
		if (options.restoreMocks) vi.restoreAllMocks();
		await runtime.dispose();
	});

	async function authorization(reuse = false) {
		const start = await client.request("/api/google/start", {
			method: "POST",
			body: JSON.stringify(reuse ? null : googleCredentials),
		});
		expect(start.status).toBe(200);
		const { url } = z.object({ url: z.string() }).parse(await start.json());
		const redirect = await client.request(url);
		const target = new URL(redirect.headers.get("location") ?? "");
		expect(target.origin).toBe(mock().url);
		expect(target.searchParams.get("scope")).toBe(
			"openid email https://www.googleapis.com/auth/contacts",
		);
		expect(target.searchParams.get("code_challenge_method")).toBe("S256");
		expect(target.searchParams.get("redirect_uri")).toBe(
			new URL("/api/google/callback", publicUrl).href,
		);
		expect(target.href).not.toContain(googleCredentials.clientSecret);
		const approved = await fetch(target, { redirect: "manual" });
		return new URL(approved.headers.get("location") ?? "");
	}
	async function authorizationPath(reuse = false) {
		const callback = await authorization(reuse);
		return callback.pathname + callback.search;
	}
	async function connectPath() {
		const callback = await authorizationPath();
		const response = await client.request(callback);
		expect(response.status, await response.text()).toBe(302);
		return callback;
	}
	async function connect() {
		await connectPath();
		return peopleApi(runtime.ctx);
	}
	return () => ({
		runtime,
		ctx: runtime.ctx,
		close: runtime.close,
		client,
		url: mock().url,
		control: mock().control,
		authorization,
		authorizationPath,
		connect,
		connectPath,
		advance(ms: number) {
			offset += ms;
		},
	});
}
