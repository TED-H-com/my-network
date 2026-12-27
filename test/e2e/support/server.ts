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

function waitForExit(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolveExit) => child.once("exit", () => resolveExit()));
}

/**
 * Starts the real server (`node src/cli/main.ts serve`) on a free port with a fresh data folder,
 * the built web client, the face models when they are present, and the mock AI provider.
 */
export async function startE2EServer(options: E2EServerOptions = {}): Promise<E2EServer> {
	const dataDir = await mkdtemp(join(tmpdir(), "mn-e2e-"));
	const mock = await startMockUpstream();
	const modelDir = join(REPO_ROOT, "models");
	let port = 0;
	if (options.google) {
		const probe = createServer();
		await new Promise<void>((resolve, reject) =>
			probe.once("error", reject).listen(0, "127.0.0.1", resolve),
		);
		const address = probe.address();
		if (!address || typeof address === "string") throw new Error("No test port");
		port = address.port;
		await new Promise<void>((resolve) => probe.close(() => resolve()));
	}
	const child = spawn(
		process.execPath,
		[join(REPO_ROOT, "src/cli/main.ts"), "serve", "--port", String(port), "--data-dir", dataDir],
		{
			cwd: REPO_ROOT,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? dataDir,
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
	let output = "";
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk;
	});
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk;
	});

	const stop = async () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
			const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
			await waitForExit(child);
			clearTimeout(timer);
		}
		await mock.close();
		await rm(dataDir, { recursive: true, force: true });
	};

	const started = Date.now();
	for (;;) {
		const url = /My Network is running at (\S+)/.exec(output)?.[1];
		const code = /enter this setup code[^\n]*\n\s*\n\s+(\S+)\s*\n/.exec(output)?.[1];
		if (url !== undefined && code !== undefined) {
			return { url, setupCode: code, dataDir, mock, output: () => output, stop };
		}
		if (child.exitCode !== null || Date.now() - started > START_TIMEOUT_MS) {
			await stop();
			throw new Error(`The server did not start:\n${output}`);
		}
		await new Promise((wait) => setTimeout(wait, 50));
	}
}
