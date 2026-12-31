import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COMPILE_CACHE, e2eWebDir, REPO_ROOT } from "./server.ts";

/**
 * Builds the web client once per run into its own folder, so the end-to-end run never depends on
 * (or overwrites) `dist/web`. `MYNETWORK_E2E_WEB_DIR` points at a build made beforehand instead.
 */
export default function globalSetup(): void {
	// Populate Node's versioned compile cache once, before several workers need the same modules.
	// --version loads the CLI, --import covers the dynamic serve import. Neither opens a database.
	execFileSync(
		process.execPath,
		["--import", "./src/server/main.ts", "src/cli/main.ts", "--version"],
		{
			cwd: REPO_ROOT,
			env: { ...process.env, NODE_COMPILE_CACHE: COMPILE_CACHE },
			stdio: ["ignore", "ignore", "inherit"],
		},
	);
	if (process.env.MYNETWORK_E2E_WEB_DIR !== undefined) {
		if (!existsSync(join(e2eWebDir(), "index.html"))) {
			throw new Error(`MYNETWORK_E2E_WEB_DIR has no index.html: ${e2eWebDir()}`);
		}
		return;
	}
	execFileSync(
		process.execPath,
		[
			join(REPO_ROOT, "node_modules/vite/bin/vite.js"),
			"build",
			"--mode",
			"e2e",
			"--outDir",
			e2eWebDir(),
			"--emptyOutDir",
			"--logLevel",
			"warn",
		],
		{ cwd: REPO_ROOT, stdio: "inherit" },
	);
}
