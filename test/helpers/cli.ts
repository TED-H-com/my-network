import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { expect, onTestFinished, vi } from "vitest";
import { createRuntime } from "../../src/server/bootstrap.ts";
import { loadConfig } from "../../src/server/config.ts";
import { FACE_MODEL_FILES } from "../../src/server/face/models.ts";
import { MOCK_API_KEY } from "../../tools/mock-upstream/server.ts";
import { TEST_PG_URL, testSchema } from "./runtime.ts";

/** Let a separate command join a createTestRuntime database. Picture files need the local backend. */
export function cliStorage(dir: string): Record<string, string> {
	return TEST_PG_URL === null
		? {}
		: {
				MYNETWORK_BACKEND: "supabase",
				MYNETWORK_SUPABASE_URL: "http://127.0.0.1",
				MYNETWORK_SUPABASE_SERVICE_KEY: "test",
				MYNETWORK_SUPABASE_DB_URL: TEST_PG_URL,
				MYNETWORK_SUPABASE_SCHEMA: testSchema(dir),
			};
}

export function cliEnv(env: Record<string, string> = {}) {
	return {
		...Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.startsWith("MYNETWORK_")),
		),
		MYNETWORK_FACE_MODELS: "off",
		MYNETWORK_LOG_LEVEL: "silent",
		...env,
	};
}

/** Run the actual Commander action, retaining diagnostics even for rejected commands. */
export async function runCli(
	register: (program: Command) => void,
	dir: string,
	args: string[],
	env: Record<string, string> = {},
	failure?: { code: string; message: string },
) {
	const program = new Command().exitOverride();
	register(program);
	using output = vi.spyOn(process.stdout, "write");
	output.mockReturnValue(true);
	using warnings = vi.spyOn(process.stderr, "write");
	warnings.mockReturnValue(true);
	const original = process.env;
	process.env = cliEnv(env);
	try {
		const result = program.parseAsync([...args, "-d", dir], { from: "user" });
		if (failure) await expect(result).rejects.toMatchObject(failure);
		else await result;
	} finally {
		process.env = original;
	}
	const lines = (calls: readonly [unknown, ...unknown[]][]) =>
		calls
			.map(([chunk]) => String(chunk))
			.join("")
			.split("\n")
			.slice(0, -1);
	return { stdout: lines(output.mock.calls), stderr: lines(warnings.mock.calls) };
}

export async function cliDir() {
	const dir = await mkdtemp(join(tmpdir(), "mn-cli-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

export const installed = resolve(process.env.MYNETWORK_MODEL_DIR ?? "models");
export const haveModels = FACE_MODEL_FILES.every((f) => existsSync(join(installed, f.name)));

export async function localCliRuntime(dataDir?: string) {
	const runtime = await createRuntime(
		loadConfig(cliEnv(), { dataDir: dataDir ?? (await cliDir()) }),
	);
	onTestFinished(() => runtime.close());
	return runtime.ctx;
}

export function cliProvider(url: string) {
	return {
		MYNETWORK_AI_PROVIDER: "openai-compatible",
		MYNETWORK_AI_MODEL: "mock-gpt-small",
		MYNETWORK_AI_API_KEY: MOCK_API_KEY,
		MYNETWORK_AI_BASE_URL: url,
	};
}
