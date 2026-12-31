import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { startupPhase } from "../../src/server/startup.ts";
import { startE2EServer, waitForStartup } from "../e2e/support/server.ts";

it("reports the last phase and elapsed time when a child hangs", async () => {
	const child = spawn(process.execPath, [
		"-e",
		`console.error("[startup] opening database");
		console.error("[startup] running migrations");
		setInterval(() => {}, 1000);`,
	]);
	try {
		const report = await waitForStartup(child, 2000);
		const match = /^Timed out after (\d+) ms\. Last phase: running migrations\n/.exec(
			String(report),
		);
		expect(Number(match?.[1]), String(report)).toBeGreaterThanOrEqual(1900);
	} finally {
		child.kill();
		await once(child, "close");
	}
});

it("explains a timeout before the first child message", async () => {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
	try {
		expect(await waitForStartup(child, 50)).toMatch(
			/^Timed out after \d+ ms\. Last phase: starting Node \(no phase received\)/,
		);
	} finally {
		child.kill();
		await once(child, "close");
	}
});

it("keeps both streams and the exit code when the CLI stops early", async () => {
	const child = spawn(process.execPath, [
		"-e",
		`
		console.log("My Network is running at http://127.0.0.1:1234");
		process.stderr.write("mynetwork: EADDRINUSE");
		process.exitCode = 1;`,
	]);
	const report = await waitForStartup(child);
	expect(report).toMatch(/^Server exited \(1\) after \d+ ms/);
	expect(report).toContain("My Network is running at http://127.0.0.1:1234");
	expect(report).toContain("mynetwork: EADDRINUSE");
});

it("reports what is written after the exit, until the output pipes close", async () => {
	// A process that still holds the CLI's stderr writes after the CLI itself has exited.
	const child = spawn(process.execPath, [
		"-e",
		`
		const { spawn } = require("node:child_process");
		spawn(process.execPath, ["-e", "setTimeout(() => process.stderr.write('mynetwork: late tail'), 1000)"], {
			detached: true,
			stdio: ["ignore", "ignore", "inherit"],
		}).unref();
		process.exitCode = 1;`,
	]);
	const report = await waitForStartup(child);
	expect(report).toMatch(/^Server exited \(1\) after \d+ ms/);
	expect(report).toContain("mynetwork: late tail");
});

it("keeps startup phases out of ordinary CLI output", () => {
	const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		vi.stubEnv("MYNETWORK_TEST_STARTUP", undefined);
		startupPhase("opening database");
		vi.stubEnv("MYNETWORK_TEST_STARTUP", "0");
		startupPhase("opening database");
		expect(write).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllEnvs();
		write.mockRestore();
	}
});

it("starts the real CLI with phase reporting and a working setup code", async () => {
	const server = await startE2EServer({ env: { MYNETWORK_FACE_MODELS: "off" } });
	try {
		const response = await fetch(`${server.url}/api/setup`, {
			method: "POST",
			headers: { Origin: server.url, "Content-Type": "application/json" },
			body: JSON.stringify({ code: server.setupCode, passphrase: "test setup passphrase" }),
		});
		expect(response.status).toBe(200);
		const phases = [...server.output().matchAll(/^\[startup\] (.+)$/gm)].map((match) => match[1]);
		expect(phases).toEqual([
			"loading CLI modules",
			"registering CLI commands",
			"reading configuration and locking data directory",
			"loading server modules",
			"opening runtime",
			"opening database",
			"running migrations",
			"initializing runtime services",
			"registering routes",
			"preparing setup code and tags",
			"loading face models",
			"reconciling cards",
			"binding HTTP listener",
			"starting workers",
			"printing setup banner",
		]);
	} finally {
		await server.stop();
	}
});
