import { copyFile, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDirectory } from "../../test/helpers/temp-directory.ts";
import { loadConfig, packageRoot } from "./config.ts";

it("accepts the full IPv6 prefix range and rejects malformed proxy entries", () => {
	const proxies = (value: string) => loadConfig({ MYNETWORK_TRUSTED_PROXIES: value });
	expect(proxies(" ::/0, fd00::1/128 ")).toMatchObject({
		trustedProxies: ["::/0", "fd00::1/128"],
		trustedProxiesSource: "configured",
	});
	for (const bad of ["fd00::/129", "localhost", "10.0.0.1/8/8"]) {
		expect(() => proxies(`::1, ${bad}`)).toThrow(
			expect.objectContaining({
				code: "bad_request",
				message:
					"MYNETWORK_TRUSTED_PROXIES has an entry that is neither an address nor a CIDR range: " +
					bad,
			}),
		);
	}
});

it("discovers a built web client beside the installed package and fails outside a package", async () => {
	// Exercise the real installation layout without changing dist for any concurrent runtime.
	const root = await tempDirectory("mn-config-");
	const server = join(root, "src/server");
	const web = join(root, "dist/web");
	await mkdir(server, { recursive: true });
	await mkdir(web, { recursive: true });
	await symlink(join(packageRoot(), "node_modules"), join(root, "node_modules"), "dir");
	await symlink(join(packageRoot(), "src/shared"), join(root, "src/shared"), "dir");
	await symlink(
		join(import.meta.dirname, "container-gateways.ts"),
		join(server, "container-gateways.ts"),
	);
	await copyFile(join(import.meta.dirname, "config.ts"), join(server, "config.ts"));
	await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
	const installed: typeof import("./config.ts") = await import(join(server, "config.ts"));
	expect(installed.loadConfig({}).webDir).toBeNull();
	await writeFile(join(web, "index.html"), "<!doctype html>");
	expect(installed.loadConfig({}).webDir).toBe(web);
	await unlink(join(root, "package.json"));
	expect(installed.packageRoot).toThrow(
		expect.objectContaining({
			code: "internal",
			message: "Cannot locate the package root from the running file",
		}),
	);
});
