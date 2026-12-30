import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MOCK_API_KEY, startMockUpstream } from "./server.ts";
import { dig, waitFor } from "./testkit.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const USAGE = "Usage: node tools/mock-upstream/main.ts [--port <0-65535>] [--host <address>]\n";

interface Exit {
	code: number | null;
	signal: NodeJS.Signals | null;
}

interface Running {
	child: ChildProcess;
	stdout(): string;
	stderr(): string;
	/** The exit, once it has happened. */
	exit(): Exit | null;
	exited: Promise<Exit>;
}

const children = new Set<ChildProcess>();

/** Starts the mock the way a developer would: `node tools/mock-upstream/main.ts ...`. */
function start(args: string[]): Running {
	const child = spawn(process.execPath, [MAIN, ...args], { stdio: ["ignore", "pipe", "pipe"] });
	children.add(child);
	let stdout = "";
	let stderr = "";
	let exit: Exit | null = null;
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const exited = new Promise<Exit>((resolve) => {
		child.once("close", (code, signal) => {
			children.delete(child);
			exit = { code, signal };
			resolve(exit);
		});
	});
	return { child, stdout: () => stdout, stderr: () => stderr, exit: () => exit, exited };
}

/** The base URL the process printed. Fails when it exits without printing one. */
async function printedUrl(running: Running): Promise<string> {
	await waitFor(() => running.stdout().includes("\n") || running.exit() !== null, 20_000);
	if (!running.stdout().includes("\n")) {
		throw new Error(`The mock exited without printing a URL: ${running.stderr()}`);
	}
	return running.stdout().trim();
}

async function probeLocalhost() {
	const probe = await startMockUpstream({ host: "localhost" });
	await probe.close();
	return probe.url;
}

async function startOnProbedPort(probe = probeLocalhost) {
	const attempts: string[] = [];
	for (let attempt = 1; attempt <= 3; attempt++) {
		const expected = await probe();
		const port = new URL(expected).port;
		const running = start(["--port", port, "--host", "localhost"]);
		attempts.push(`Attempt ${attempt}: localhost:${port}`);
		let url: string;
		try {
			url = await printedUrl(running);
		} catch (error) {
			// Only retry the child's bind failure in the gap between close and listen.
			if (
				running.exit()?.code === 1 &&
				running.stderr().includes(`The mock upstream could not listen on localhost:${port}.\n`)
			) {
				continue;
			}
			throw new Error(attempts.join("\n"), { cause: error });
		}
		expect(url, attempts.join("\n")).toBe(expected);
		return { running, url };
	}
	throw new Error(`The mock upstream could not listen after three probes.\n${attempts.join("\n")}`);
}

afterEach(() => {
	// Only a test that failed midway leaves a process behind.
	for (const child of children) child.kill("SIGKILL");
	children.clear();
});

describe("node tools/mock-upstream/main.ts", () => {
	it("prints its base URL, serves the mock, and shuts down cleanly on SIGTERM", async () => {
		const running = start(["--port", "0"]);
		const url = await printedUrl(running);
		expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d{1,5}$/);
		expect(running.stdout()).toBe(`${url}\n`);

		const scripted = await fetch(`${url}/__mock/script`, {
			method: "POST",
			body: JSON.stringify([{ value: { from: "another process" } }]),
		});
		expect(await scripted.json()).toEqual({ queued: 1 });
		const answer = await fetch(`${url}/v1/chat/completions`, {
			method: "POST",
			headers: { authorization: `Bearer ${MOCK_API_KEY}`, "content-type": "application/json" },
			body: JSON.stringify({
				model: "mock-gpt-small",
				messages: [{ role: "user", content: "Answer as JSON." }],
				response_format: { type: "json_object" },
			}),
		});
		expect(answer.status).toBe(200);
		expect(dig(await answer.json(), "choices", 0, "message", "content")).toBe(
			'{"from":"another process"}',
		);
		const recorded = await (await fetch(`${url}/__mock/requests`)).json();
		expect(recorded).toMatchObject([
			{ provider: "openai-compatible", operation: "generate", responseStatus: 200 },
		]);

		running.child.kill("SIGTERM");
		expect(await running.exited).toEqual({ code: 0, signal: null });
		await expect(fetch(`${url}/__mock/requests`)).rejects.toBeInstanceOf(TypeError);
	});

	it("shuts down cleanly on SIGINT", async () => {
		const running = start([]);
		const url = await printedUrl(running);
		expect((await fetch(`${url}/__mock/requests`)).status).toBe(200);
		running.child.kill("SIGINT");
		expect(await running.exited).toEqual({ code: 0, signal: null });
	});

	it("listens on the port and host it is given", async () => {
		const { running, url } = await startOnProbedPort();
		expect((await fetch(`${url}/__mock/requests`)).status).toBe(200);
		running.child.kill("SIGTERM");
		expect(await running.exited).toEqual({ code: 0, signal: null });
	});

	it("reports all three attempts when each probed port is taken", async () => {
		const occupants = [];
		try {
			for (let i = 0; i < 3; i++) occupants.push(await startMockUpstream({ host: "localhost" }));
			const urls = occupants.map((mock) => mock.url);
			const attempts = urls.map((url, i) => `Attempt ${i + 1}: localhost:${new URL(url).port}`);
			await expect(startOnProbedPort(async () => urls.shift() ?? "")).rejects.toThrow(
				attempts.join("\n"),
			);
		} finally {
			await Promise.all(occupants.map((mock) => mock.close()));
		}
	});

	it("does not retry a child that rejected its arguments", async () => {
		// A URL without a port gives the child an empty --port argument.
		await expect(startOnProbedPort(async () => "http://localhost")).rejects.toMatchObject({
			message: "Attempt 1: localhost:",
			cause: { message: expect.stringContaining(USAGE) },
		});
	});

	it.each([
		[["--port", "abc"]],
		[["--port", "70000"]],
		[["--port", "-1"]],
		[["--port", "123456"]],
		[["--port"]],
		[["--host", " "]],
		[["--verbose"]],
		[["4010"]],
	])("rejects the arguments %j with the usage text and status 2", async (args) => {
		const running = start(args);
		expect(await running.exited).toEqual({ code: 2, signal: null });
		expect(running.stderr()).toContain(USAGE);
		expect(running.stdout()).toBe("");
	});

	it("reports a port that is taken on stderr and exits with status 1", async () => {
		const occupant = await startMockUpstream();
		try {
			const port = new URL(occupant.url).port;
			const running = start(["--port", port]);
			expect(await running.exited).toEqual({ code: 1, signal: null });
			expect(running.stderr()).toContain(
				`The mock upstream could not listen on 127.0.0.1:${port}.\n`,
			);
			expect(running.stdout()).toBe("");
		} finally {
			await occupant.close();
		}
	});
});
