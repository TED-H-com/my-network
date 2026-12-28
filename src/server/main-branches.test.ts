import { once } from "node:events";
import { createServer } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { photoBytes } from "../../test/helpers/faces.ts";
import {
	createTestRuntime,
	openSecondDatabase,
	type TestRuntime,
} from "../../test/helpers/runtime.ts";
import { saveBlob } from "./blobs/blobs.ts";
import { sweepUnreferencedBlobs } from "./domain/lifecycle.ts";
import { createLogger } from "./log.ts";
import { type RunningServer, startServer } from "./main.ts";

let runtime: TestRuntime;
let server: RunningServer | undefined;
beforeEach(async () => {
	runtime = await createTestRuntime();
	await runtime.close();
	server = undefined;
});
afterEach(async () => {
	await server?.close();
	vi.useRealTimers();
	await runtime.dispose();
});

it("closes storage before surfacing an occupied listen port", async () => {
	const listener = createServer().listen(0, "127.0.0.1");
	await once(listener, "listening");
	const database = await openSecondDatabase(runtime.dataDir);
	try {
		const addr = listener.address();
		if (!addr || typeof addr === "string") throw new Error("Missing TCP address");
		await expect(
			startServer({ ...runtime.config, port: addr.port }, { database: async () => database }),
		).rejects.toMatchObject({ code: "EADDRINUSE" });
		await expect(database.db.selectFrom("tag").selectAll().execute()).rejects.toThrow();
	} finally {
		listener.close();
		await database.close();
	}
});

it.for([
	["0.0.0.0", "127.0.0.1"],
	["::1", "[::1]"],
] as const)("advertises a browsable local URL for %s", async ([host, address]) => {
	server = await startServer({ ...runtime.config, host }, runtime.storage);
	expect(server.localUrl).toBe(`http://${address}:${server.port}`);
	const response = await fetch(`${server.localUrl}/api/health`);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ status: "ok" });
});

it("keeps an empty sweep quiet and waits a day before removing newly orphaned pictures", async () => {
	const logs: string[] = [];
	const day = 86_400_000;
	let time = Date.parse("2026-12-27T00:00:00Z");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	server = await startServer(
		runtime.config,
		{
			...runtime.storage,
			now: () => new Date(time),
			log: createLogger("info", (line) => logs.push(line)),
		},
		{ sweepInitialDelayMs: 1 },
	);
	const { ctx } = server.runtime;
	await vi.advanceTimersByTimeAsync(1);
	// Sweeps queue on the same store. This call waits out the scheduled one on either database.
	await sweepUnreferencedBlobs(ctx);
	const removed = () =>
		logs
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.message === "unreferenced images removed");
	expect(removed()).toEqual([]);
	const bytes = await photoBytes();
	const key = await saveBlob(ctx, ctx.db, { bytes, mime: "image/jpeg" });
	time += day;
	await vi.advanceTimersByTimeAsync(day - 1);
	// Waits out any sweep the timer started. The long grace keeps this call from removing the picture itself.
	await sweepUnreferencedBlobs(ctx, { graceMs: 2 * day });
	expect(await ctx.blobs.exists(key)).toBe(true);
	await vi.advanceTimersByTimeAsync(1);
	await server.close();
	expect(await ctx.blobs.exists(key)).toBe(false);
	expect(removed()).toMatchObject([{ blobs: 1, bytes: bytes.length }]);
});
