import { scrypt } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp, TEST_COST, TEST_PASSPHRASE } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { issueDeviceCookie } from "../auth/device.ts";
import * as passphrases from "../auth/passphrase.ts";
import { createLoginLimiter } from "../auth/ratelimit.ts";
import { issueSetupCode } from "../auth/setup.ts";
import { createApp } from "./app.ts";

vi.mock("node:crypto", async (original) => {
	const crypto = await original<typeof import("node:crypto")>();
	return { ...crypto, scrypt: vi.fn(crypto.scrypt) };
});

let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime();
});
afterEach(async () => {
	await runtime.dispose();
});

// Hold the first derivation until the HTTP assertions finish, regardless of CPU speed.
function holdScrypt() {
	let finish!: () => void;
	vi.mocked(scrypt)
		.mockClear()
		.mockImplementationOnce((_password, _salt, size, _options, done) => {
			finish = () => done(null, Buffer.alloc(size));
		});
	const active = passphrases.hashPassphrase("active", TEST_COST);
	return async () => {
		finish();
		await active;
	};
}

const login = { method: "POST", body: JSON.stringify({ passphrase: TEST_PASSPHRASE }) };

it.each(["login", "setup", "device login"])(
	"refuses %s immediately when the scrypt queue is full without spending a guess",
	async (scenario) => {
		const route = scenario === "setup" ? "setup" : "login";
		const limiter = createLoginLimiter({ overall: 1, perDevice: 1 });
		const headers = new Headers();
		if (scenario === "device login") {
			headers.set(
				"Cookie",
				`mn_device=${await issueDeviceCookie(runtime.ctx.db, runtime.ctx.now())}`,
			);
		}
		const app =
			route === "login"
				? (await signedInApp(runtime, { limiter })).app
				: createApp(runtime.ctx, { limiter, scryptCost: TEST_COST });
		const code = await issueSetupCode(runtime.ctx.db, runtime.ctx.now().toISOString());
		const attempt = (setupCode = code) =>
			app.request(
				`/api/${route}`,
				route === "login"
					? { ...login, headers }
					: {
							method: "POST",
							body: JSON.stringify({ code: setupCode, passphrase: TEST_PASSPHRASE }),
						},
			);
		const release = holdScrypt();
		const waiting = Array.from({ length: passphrases.MAX_SCRYPT_WAITING }, () =>
			passphrases.hashPassphrase("queued", TEST_COST),
		);
		try {
			const response = await Promise.race([
				attempt(),
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("Waited for scrypt")), 1500),
				),
			]);
			expect(response.status).toBe(429);
			expect(await response.json()).toMatchObject({
				error: { code: "rate_limited", details: { retryAfterSeconds: 3 } },
			});
			if (route === "setup") expect((await attempt("invalid")).status).toBe(429);
			expect(scrypt).toHaveBeenCalledTimes(1);
		} finally {
			await release();
			await Promise.all(waiting);
		}
		expect(scrypt).toHaveBeenCalledTimes(1 + passphrases.MAX_SCRYPT_WAITING);
		expect((await attempt()).status).toBe(200);
	},
);

it("skips a queued sign-in when the Node client disconnects and releases its reservation", async () => {
	const { app } = await signedInApp(runtime, { limiter: createLoginLimiter({ overall: 1 }) });
	using verify = vi.spyOn(passphrases, "verifyPassphrase");
	let signal: AbortSignal | undefined;
	let handled: Promise<Response> | undefined;
	const server = serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, env) {
			signal = request.signal;
			handled = Promise.resolve(app.fetch(request, env));
			return handled;
		},
	});
	await once(server, "listening");
	const release = holdScrypt();
	const controller = new AbortController();
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/login`;
	const pending = fetch(url, { ...login, signal: controller.signal }).catch(() => undefined);
	try {
		await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
		controller.abort();
		await vi.waitFor(() => expect(signal?.aborted).toBe(true));
	} finally {
		controller.abort();
		await release();
		await pending;
		await handled;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	expect(scrypt).toHaveBeenCalledTimes(1);
	expect((await app.request("/api/login", login)).status).toBe(200);
});
