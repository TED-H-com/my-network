import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AppRuntime,
	createRuntime,
	type RuntimeOverrides,
} from "../../src/server/bootstrap.ts";
import { type AppConfig, loadConfig } from "../../src/server/config.ts";

export interface TestRuntime extends AppRuntime {
	config: AppConfig;
	dataDir: string;
	/** Closes storage and deletes the temporary data directory. */
	dispose(): Promise<void>;
	/** Closes and reopens storage on the same data directory, as a restart would. */
	reopen(): Promise<TestRuntime>;
}

/**
 * A real runtime on a fresh temporary directory: real SQLite file, real blob files. Nothing is
 * mocked, so what a test observes is what a user's installation would do.
 */
export async function createTestRuntime(
	env: Record<string, string | undefined> = {},
	overrides: RuntimeOverrides = {},
	existingDir?: string,
): Promise<TestRuntime> {
	const dataDir = existingDir ?? (await mkdtemp(join(tmpdir(), "mynetwork-test-")));
	const config = loadConfig(
		// `manual`: a test never fetches face models by itself. One that wants an engine passes it.
		{ MYNETWORK_LOG_LEVEL: "silent", MYNETWORK_FACE_MODELS: "manual", ...env },
		{ dataDir, port: 0, webDir: join(dataDir, "no-web-client") },
	);
	const runtime = await createRuntime(config, overrides);
	return {
		...runtime,
		config,
		dataDir,
		async dispose() {
			await runtime.close();
			await rm(dataDir, { recursive: true, force: true });
		},
		async reopen() {
			await runtime.close();
			return createTestRuntime(env, overrides, dataDir);
		},
	};
}
