import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { allowSilentWork } from "./socket.ts";

describe("allowSilentWork", () => {
	let close: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await close?.();
		close = undefined;
	});

	async function start(app: Hono, idleTimeoutMs: number) {
		const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
		await once(server, "listening");
		server.setTimeout(idleTimeoutMs);
		close = () => new Promise<void>((resolve) => server.close(() => resolve()));
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}
	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	it("lets a route stay silent longer than the server's idle limit", async () => {
		const app = new Hono();
		app.get("/slow", async (c) => {
			allowSilentWork(c);
			await pause(400);
			return c.text("done");
		});
		const url = await start(app, 100);
		const response = await fetch(`${url}/slow`);
		expect(await response.text()).toBe("done");
	});

	it("leaves the idle limit on every other route", async () => {
		const app = new Hono();
		app.get("/slow", async (c) => {
			await pause(400);
			return c.text("done");
		});
		const url = await start(app, 100);
		await expect(fetch(`${url}/slow`)).rejects.toThrow();
	});

	it("does nothing for requests that have no socket", async () => {
		const app = new Hono();
		app.get("/", (c) => {
			allowSilentWork(c);
			return c.text("ok");
		});
		expect(await (await app.request("/")).text()).toBe("ok");
	});
});
