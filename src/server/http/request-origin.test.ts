import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { from, signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { createLoginLimiter } from "../auth/ratelimit.ts";
import * as routes from "../container-gateways.ts";
import { buildProxyList, requestOrigin } from "./auth.ts";

describe("requestOrigin", () => {
	const trusted = buildProxyList(["127.0.0.1", "::1"]);
	const app = new Hono().get("/", (c) => c.json(requestOrigin(c, trusted)));
	it("walks trusted IPv4 and IPv6 subnets only from a trusted peer", async () => {
		const networks = buildProxyList(["10.0.0.0/24", "2001:db8:1::/48"]);
		const proxy = new Hono().get("/", (c) => c.json(requestOrigin(c, networks)));
		const headers = { "X-Forwarded-For": "192.0.2.1, 10.0.1.2:443, [2001:db8:1::2]:443, 10.0.0.5" };
		for (const peer of ["10.0.0.255", "2001:db8:1::1"]) {
			expect(await (await proxy.request("/", { headers }, from(peer))).json()).toEqual({
				client: "10.0.1.2",
				viaTrustedProxy: true,
			});
		}
		const external = "2001:db8:2::1";
		expect(await (await proxy.request("/", { headers }, from(external))).json()).toEqual({
			client: external,
			viaTrustedProxy: false,
		});
		expect(await (await proxy.request("/", {}, from("10.0.0.1"))).json()).toEqual({
			client: "10.0.0.1",
			viaTrustedProxy: true,
		});
	});
	it.each([
		["203.0.113.7, 300.0.0.1:443", "127.0.0.1"],
		["203.0.113.7, [127.0.0.1]:80", "127.0.0.1"],
		["203.0.113.7, [invalid]:443", "127.0.0.1"],
		["203.0.113.7:51234", "203.0.113.7"],
		["[2001:db8::1]:443, 127.0.0.1:80", "2001:db8::1"],
		["2001:db8::1:443", "2001:db8::1:443"],
		["[::ffff:203.0.113.7]:80, [::1]:123", "203.0.113.7"],
		["203.0.113.7, garbage, ::1", "::1"],
		["203.0.113.7, , ::1", "::1"],
		["203.0.113.7, 127.0.0.1:65536", "127.0.0.1"],
		["203.0.113.7, [::1]:abc", "127.0.0.1"],
	])("walks %s from an IPv4-mapped peer", async (forwarded, client) => {
		const response = await app.request(
			"/",
			{ headers: { "X-Forwarded-For": forwarded } },
			from("::ffff:127.0.0.1"),
		);
		expect(await response.json()).toEqual({ client, viaTrustedProxy: true });
	});
});

it("separates clients behind the container gateway and counts other peers directly", async () => {
	using gateways = vi.spyOn(routes, "containerGateways");
	gateways.mockReturnValue(["172.21.0.1"]);
	const runtime = await createTestRuntime({ MYNETWORK_CONTAINER: "1" });
	try {
		const { app } = await signedInApp(runtime, { limiter: createLoginLimiter({ perClient: 1 }) });
		const attempt = async (peer: string, forwarded: string) => {
			const response = await app.request(
				"/api/login",
				{
					method: "POST",
					headers: { "Content-Type": "application/json", "X-Forwarded-For": forwarded },
					body: JSON.stringify({ passphrase: "a wrong passphrase" }),
				},
				from(peer),
			);
			return response.status;
		};
		expect(await attempt("172.21.0.1", "203.0.113.7:51234")).toBe(401);
		expect(await attempt("::ffff:172.21.0.1", "203.0.113.7:51235")).toBe(429);
		expect(await attempt("172.21.0.1", "[2001:db8::1]:443")).toBe(401);
		expect(await attempt("172.21.0.1", "2001:db8::1")).toBe(429);
		expect(await attempt("172.21.0.2", "203.0.113.7")).toBe(401);
		expect(await attempt("172.21.0.2", "203.0.113.8")).toBe(429);
		expect(await attempt("172.21.0.1", "172.21.0.2")).toBe(429);
	} finally {
		await runtime.dispose();
	}
});
