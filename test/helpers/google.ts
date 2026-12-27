import { afterEach, beforeEach, expect } from "vitest";
import { z } from "zod";
import { peopleApi } from "../../src/server/google/people.ts";
import { useMockUpstream as mockUpstream } from "../../tools/mock-upstream/testkit.ts";
import { signedInApp, TEST_ORIGIN, type TestClient } from "./http.ts";
import { createTestRuntime, type TestRuntime } from "./runtime.ts";

/** A fresh owner session per test. Follow both redirects so the emulator checks PKCE. */
export function googleFixture() {
	const mock = mockUpstream();
	let runtime: TestRuntime;
	let client: TestClient;
	let clock: number;
	beforeEach(async () => {
		clock = Date.parse("2026-05-01T12:00:00Z");
		runtime = await createTestRuntime(
			{ MYNETWORK_PUBLIC_URL: TEST_ORIGIN, MYNETWORK_TEST_GOOGLE_ORIGIN: mock().url },
			{ now: () => new Date(clock) },
		);
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	async function authorization() {
		const start = await client.request("/api/google/start", {
			method: "POST",
			body: JSON.stringify({ clientId: "local-client-id", clientSecret: "local-client-secret" }),
		});
		expect(start.status).toBe(200);
		const { url } = z.object({ url: z.string() }).parse(await start.json());
		const redirect = await client.request(url);
		const target = new URL(redirect.headers.get("location") ?? "");
		expect(target.origin).toBe(mock().url);
		const approved = await fetch(target, { redirect: "manual" });
		return new URL(approved.headers.get("location") ?? "");
	}
	async function connect() {
		const callback = await authorization();
		const response = await client.request(callback.pathname + callback.search);
		expect(response.status, await response.text()).toBe(302);
		return peopleApi(runtime.ctx);
	}
	return () => ({
		ctx: runtime.ctx,
		close: runtime.close,
		client,
		control: mock().control,
		authorization,
		connect,
		advance(ms: number) {
			clock += ms;
		},
	});
}
