import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { type ServerEvent, serverEventSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { type AppEnv, buildProxyList, requireAuth } from "../auth.ts";
import { registerEventsRoutes } from "./events.ts";

describe("server-sent events", () => {
	let runtime: TestRuntime;
	let client: TestClient;
	const path = "/api/events";
	beforeEach(async () => {
		runtime = await createTestRuntime();
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await runtime.dispose();
	});

	function trackSubscriptions() {
		const bus = runtime.ctx.events;
		const subscribe = bus.subscribe.bind(bus);
		let active = 0;
		vi.spyOn(bus, "subscribe").mockImplementation((listener) => {
			const unsubscribe = subscribe(listener);
			active++;
			return () => {
				unsubscribe();
				active--;
			};
		});
		return () => active;
	}

	it("streams one named JSON event per publication and unsubscribes on request abort", async () => {
		const active = trackSubscriptions();
		const controller = new AbortController();
		const response = await client.request(path, { signal: controller.signal });
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/event-stream");
		const reader = response.body?.getReader();
		if (!reader) throw new Error("Expected an event stream");
		expect(active()).toBe(1);
		const events: ServerEvent[] = [
			{ type: "card", cardId: "a" },
			{ type: "person", personId: "b" },
			{ type: "organization", organizationId: "c" },
			{ type: "tags" },
			{ type: "review" },
			{ type: "job" },
			{ type: "system" },
		];
		try {
			for (const event of events) runtime.ctx.events.publish(event);
			for (const event of events) {
				const frame = new TextDecoder().decode((await reader.read()).value);
				expect(frame).toBe(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
				expect(serverEventSchema.parse(JSON.parse(frame.split("data: ")[1] ?? ""))).toEqual(event);
			}
		} finally {
			controller.abort();
		}
		expect((await reader.read()).done).toBe(true);
		expect(active()).toBe(0);
	});

	it("sends comments every 25 seconds and cleans up on reader cancellation", async () => {
		const active = trackSubscriptions();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const response = await client.request(path);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("Expected an event stream");
		try {
			for (let i = 0; i < 2; i++) {
				await vi.advanceTimersByTimeAsync(25_000);
				expect(new TextDecoder().decode((await reader.read()).value)).toBe(": heartbeat\n\n");
			}
		} finally {
			await reader.cancel();
		}
		expect(active()).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["session", "token"])("ends a revoked %s stream on the next heartbeat", async (kind) => {
		const { ctx } = runtime;
		const active = trackSubscriptions();
		const app = new Hono<AppEnv>();
		app.use("/api/*", requireAuth(ctx, buildProxyList([])));
		const heartbeatMs = 100;
		registerEventsRoutes(app, ctx, heartbeatMs);
		const headers = new Headers({ Cookie: client.cookie });
		let revoke = "/api/logout";
		if (kind === "token") {
			const { token, view } = await createApiToken(ctx.db, ctx.now().toISOString(), {
				name: "stream",
				scope: "read",
			});
			headers.set("Authorization", `Bearer ${token}`);
			revoke = `/api/tokens/${view.id}/revoke`;
		}
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const response = await app.request(path, { headers });
		const reader = response.body?.getReader();
		if (!reader) throw new Error("Expected an event stream");
		try {
			expect(active()).toBe(1);
			ctx.events.publish({ type: "review" });
			expect((await reader.read()).done).toBe(false);
			expect((await client.request(revoke, { method: "POST" })).ok).toBe(true);
			await vi.advanceTimersByTimeAsync(heartbeatMs);
			expect((await reader.read()).done).toBe(true);
			expect(active()).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			await reader.cancel();
		}
	});

	it("checks again before sending an event once a positive check is five seconds old", async () => {
		const active = trackSubscriptions();
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const reader = (await client.request(path)).body?.getReader();
		if (!reader) throw new Error("Expected an event stream");
		try {
			runtime.ctx.events.publish({ type: "review" });
			expect((await reader.read()).done).toBe(false);
			expect((await client.request("/api/logout", { method: "POST" })).status).toBe(204);
			await vi.advanceTimersByTimeAsync(5_000);
			runtime.ctx.events.publish({ type: "review" });
			expect((await reader.read()).done).toBe(true);
			expect(active()).toBe(0);
		} finally {
			await reader.cancel();
		}
	});

	it("requires authentication, allows read tokens and never keeps a HEAD subscription", async () => {
		const { ctx } = runtime;
		const active = trackSubscriptions();
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "reader",
			scope: "read",
		});
		expect((await client.anonymous(path)).status).toBe(401);
		expect((await client.request(path, { method: "HEAD" })).status).toBe(200);
		expect(active()).toBe(0);
		const response = await client.anonymous(path, {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(200);
		expect(active()).toBe(1);
		await response.body?.cancel();
		expect(active()).toBe(0);
	});
});
