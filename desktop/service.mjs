// Runs under the bundled Node binary. No credentials on the command line,
// stdout or disk. Closing the private IPC channel shuts down the service
// even if the Electron process died unexpectedly during startup.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withLock } from "./dist/cli/lock.js";
import { setupLink } from "./dist/cli/setup-link.js";
import { loadConfig } from "./dist/server/config.js";
import { startServer } from "./dist/server/main.js";

const dataDir = process.argv[2];
if (!process.send || !dataDir) throw new Error("This service is launched by My Network Desktop");
const closed = new Promise((resolve) => {
	process.once("disconnect", resolve);
	process.once("SIGTERM", resolve);
	process.once("SIGINT", resolve);
});
const portFile = join(dataDir, "desktop-port");
async function preferredPort() {
	try {
		const port = Number(await readFile(portFile, "utf8"));
		if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	return 0;
}

const config = loadConfig(
	{ MYNETWORK_TRUSTED_PROXIES: "" },
	{
		dataDir,
		host: "127.0.0.1",
		port: await preferredPort(),
		faceModels: "manual",
		modelDir: join(import.meta.dirname, "models"),
		logLevel: "silent",
	},
);
try {
	await withLock(config, async () => {
		// Keep the same origin across launches for preferences and queued captures.
		const server = await startServer(config).catch((error) => {
			if (!config.port || error.code !== "EADDRINUSE") throw error;
			return startServer({ ...config, port: 0 });
		});
		try {
			if (!process.connected) return;
			if (server.port !== config.port) {
				await writeFile(portFile, String(server.port), { mode: 0o600 });
			}
			const url = server.setupCode
				? setupLink(server.localUrl, server.setupCode).url
				: server.localUrl;
			if (process.connected) {
				process.send({ url, faces: server.runtime.ctx.faceModels.status().state });
			}
			await closed;
		} finally {
			await server.close();
		}
	});
} catch (error) {
	if (process.connected) process.send({ error: error.code === "conflict" ? "locked" : "startup" });
	process.exitCode = 1;
} finally {
	if (process.connected) process.disconnect();
}
