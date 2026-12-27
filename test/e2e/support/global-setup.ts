import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { e2eWebDir, REPO_ROOT } from "./server.ts";

/**
 * Builds the web client once per run into its own folder, so the end-to-end run never depends on
 * (or overwrites) `dist/web`. `MYNETWORK_E2E_WEB_DIR` points at a build made beforehand instead.
 */
export default function globalSetup(): void {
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
