import { appendFileSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestRuntime } from "../../test/helpers/runtime.ts";
import { loadConfig } from "./config.ts";
import { containerGateways } from "./container-gateways.ts";
import { createLogger } from "./log.ts";

it("collects shutdown failures once, closes storage and refuses new cleanup hooks", async ({
	onTestFinished,
}) => {
	// A missing log directory makes even the warning about a failed cleanup fail.
	const runtime = await createTestRuntime(
		{},
		{
			log: createLogger("warn", (line) =>
				appendFileSync(join(runtime.dataDir, "gone", "runtime.log"), line),
			),
		},
	);
	onTestFinished(() => runtime.dispose());
	for (const name of ["first", "second"]) {
		runtime.ctx.onClose(() => rm(join(runtime.dataDir, name)));
	}
	const closing = runtime.close();
	const again = runtime.close();
	await expect(closing).rejects.toMatchObject({
		name: "AggregateError",
		errors: [{ code: "ENOENT" }, { code: "ENOENT" }],
	});
	await expect(again).resolves.toBeUndefined();
	expect(() => runtime.ctx.onClose(() => rm(join(runtime.dataDir, "late")))).toThrow(
		"The runtime is already closed",
	);
	expect(runtime.ctx.imaging.closed).toBe(true);
	await expect(runtime.ctx.db.selectFrom("tag").selectAll().execute()).rejects.toThrow();
});

it("writes one JSON line without fields and preserves a non-Error cause", () => {
	const lines: string[] = [];
	const log = createLogger("info", (line) => lines.push(line));
	log.info("stopping");
	log.error("cleanup failed", { error: new Error("storage", { cause: "disconnected" }) });
	expect(lines.every((line) => line.endsWith("\n"))).toBe(true);
	expect(lines.map((line) => JSON.parse(line))).toEqual([
		{ time: expect.any(String), level: "info", message: "stopping" },
		{
			time: expect.any(String),
			level: "error",
			message: "cleanup failed",
			error: {
				name: "Error",
				message: "storage",
				stack: expect.any(String),
				cause: "disconnected",
			},
		},
	]);
});

it("adds the system's readable default gateways to container loopback trust", () => {
	const gateways = containerGateways((path) => readFileSync(path, "utf8"));
	const config = loadConfig({ MYNETWORK_CONTAINER: "1" });
	expect(config.trustedProxies).toEqual([...new Set(["127.0.0.1", "::1", ...gateways])]);
	expect(config.trustedProxiesSource).toBe(gateways.length ? "container gateway" : "default");
});
