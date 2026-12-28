import { copyFile, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { packageRoot } from "./config.ts";

it("uses and caches the unknown version in an installation without package version metadata", async ({
	onTestFinished,
}) => {
	// Isolate the real package lookup and module cache from the checkout's package.json.
	const dir = await mkdtemp(join(tmpdir(), "mn-package-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const root = packageRoot();
	await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir");
	await symlink(join(root, "src/shared"), join(dir, "shared"), "dir");
	const server = await mkdtemp(join(dir, "server-"));
	for (const name of ["version.ts", "config.ts", "container-gateways.ts"]) {
		await copyFile(join(root, "src/server", name), join(server, name));
	}
	const manifest = join(dir, "package.json");
	await writeFile(manifest, JSON.stringify({ type: "module" }));
	const { appVersion } = await import(join(server, "version.ts"));
	expect(appVersion()).toBe("0.0.0");
	await writeFile(manifest, JSON.stringify({ type: "module", version: "1.0.0" }));
	expect(appVersion()).toBe("0.0.0");
});
