import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	MOCK_API_KEY,
	type MockUpstream,
	startMockUpstream,
} from "../../../tools/mock-upstream/server.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const COMPILE_CACHE = join(REPO_ROOT, "test-results", "e2e-compile-cache");

/** Where the end-to-end run finds the built web client (see `global-setup.ts`). */
export function e2eWebDir(): string {
	return process.env.MYNETWORK_E2E_WEB_DIR ?? join(REPO_ROOT, "test-results", "e2e-web");
}

export interface E2EServer {
	/** Origin of the running server, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	/** The one-time setup code it printed. */
	readonly setupCode: string;
	readonly dataDir: string;
	/** The local stand-in for the AI provider the server is configured with. */
	readonly mock: MockUpstream;
	/** Everything the server wrote to stdout and stderr, for failure reports. */
	output(): string;
	stop(): Promise<void>;
}

export interface E2EServerOptions {
	readonly google?: boolean;
	/** Extra environment for the server, such as `MYNETWORK_FACE_MODELS: "off"`. */
	readonly env?: Readonly<Record<string, string>>;
}

const START_TIMEOUT_MS = 30_000;
/** How many probed ports a Google server tries before the start fails (see `startE2EServer`). */
const PORT_ATTEMPTS = 5;

function waitForExit(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolveExit) => child.once("exit", () => resolveExit()));
}

/** A port that was free a moment ago. Another process can take it before the server binds it. */
async function probedPort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve, reject) =>
		probe.once("error", reject).listen(0, "127.0.0.1", resolve),
	);
	const address = probe.address();
	if (!address || typeof address === "string") throw new Error("No test port");
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return address.port;
}

/**
 * Starts the real server (`node src/cli/main.ts serve`) on a free port with a fresh data folder,
 * the built web client, the face models when they are present, and the mock AI provider.
 */
export async function startE2EServer(options: E2EServerOptions = {}): Promise<E2EServer> {
	const mock = await startMockUpstream();
	try {
		for (let attempt = 1; ; attempt++) {
			// Google's OAuth callback needs the server's origin before the server starts, so a Google
			// server gets a probed port; any other server listens on port 0 and the system chooses.
			const port = options.google ? await probedPort() : 0;
			const launched = await launch(options, mock, port);
			if (typeof launched !== "string") return launched;
			// Only a probed port can be taken between the probe and the server's listen.
			if (port === 0 || attempt === PORT_ATTEMPTS || !/\bEADDRINUSE\b/.test(launched))
				throw new Error(`The server did not start:\n${launched}`);
		}
	} catch (error) {
		await mock.close();
		throw error;
	}
}

/** Returns the running server, or everything a server that did not start wrote. */
async function launch(
	options: E2EServerOptions,
	mock: MockUpstream,
	port: number,
): Promise<E2EServer | string> {
	const dataDir = await mkdtemp(join(tmpdir(), "mn-e2e-"));
	const modelDir = join(REPO_ROOT, "models");
	const child = spawn(
		process.execPath,
		[
			"--import",
			"./test/e2e/support/preload.ts",
			join(REPO_ROOT, "src/cli/main.ts"),
			"serve",
			"--port",
			String(port),
			"--data-dir",
			dataDir,
		],
		{
			cwd: REPO_ROOT,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? dataDir,
				NODE_COMPILE_CACHE: COMPILE_CACHE,
				MYNETWORK_TEST_STARTUP: "1",
				MYNETWORK_HOST: "127.0.0.1",
				MYNETWORK_WEB_DIR: e2eWebDir(),
				MYNETWORK_MODEL_DIR: modelDir,
				MYNETWORK_FACE_MODELS: existsSync(join(modelDir, "face_detection_yunet_2023mar.onnx"))
					? "manual"
					: "off",
				MYNETWORK_LOG_LEVEL: "warn",
				MYNETWORK_TIME_ZONE: "Asia/Taipei",
				MYNETWORK_AI_PROVIDER: "gemini",
				MYNETWORK_AI_MODEL: "mock-gemini-large",
				MYNETWORK_AI_API_KEY: MOCK_API_KEY,
				MYNETWORK_AI_BASE_URL: mock.url,
				MYNETWORK_TEST_LINE_ORIGIN: mock.url,
				MYNETWORK_TEST_RELEASES_ORIGIN: mock.url,
				...(options.google
					? {
							MYNETWORK_TEST_GOOGLE_ORIGIN: mock.url,
							MYNETWORK_PUBLIC_URL: `http://127.0.0.1:${port}`,
						}
					: {}),
				...options.env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	const end = async () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
			const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
			await waitForExit(child);
			clearTimeout(timer);
		}
	};
	const stop = async () => {
		await end();
		await mock.close();
		await rm(dataDir, { recursive: true, force: true });
	};

	const result = await waitForStartup(child);
	if (typeof result !== "string") return { ...result, dataDir, mock, stop };
	await end();
	await rm(dataDir, { recursive: true, force: true });
	return result;
}

/** Wait for both lines on stdout. On early exit, "close" lets the pipes drain first. */
export function waitForStartup(
	child: ChildProcess,
	timeoutMs = START_TIMEOUT_MS,
): Promise<Pick<E2EServer, "url" | "setupCode" | "output"> | string> {
	const started = performance.now();
	return new Promise((resolveStart) => {
		let output = "";
		let stdout = "";
		let stderr = "";
		let waiting = true;
		const timer = setTimeout(() => fail("Timed out"), timeoutMs);

		function fail(reason: string) {
			if (!waiting) return;
			waiting = false;
			clearTimeout(timer);
			const elapsed = Math.round(performance.now() - started);
			const phase =
				[...stderr.matchAll(/^\[startup\] (.+)$/gm)].at(-1)?.[1] ??
				"starting Node (no phase received)";
			resolveStart(`${reason} after ${elapsed} ms. Last phase: ${phase}\n${output}`);
		}
		child.once("error", (error) => fail(error.message));
		child.once("close", (code, signal) => fail(`Server exited (${signal ?? code})`));
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
			if (waiting) stderr += chunk;
		});
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
			if (!waiting) return;
			stdout += chunk;
			const url = /My Network is running at (\S+)/.exec(stdout)?.[1];
			const setupCode = /enter this setup code[^\n]*\n\s*\n\s+(\S+)\s*\n/.exec(stdout)?.[1];
			if (url !== undefined && setupCode !== undefined) {
				waiting = false;
				clearTimeout(timer);
				resolveStart({ url, setupCode, output: () => output });
			}
		});
	});
}
