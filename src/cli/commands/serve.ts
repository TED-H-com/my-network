import { type Command, InvalidArgumentError } from "commander";
import { type ConfigOverrides, loadConfig } from "../../server/config.ts";
import { startupPhase } from "../../server/startup.ts";
import { dataOption, out, printSetupCode, warn } from "../common.ts";
import { withLock } from "../lock.ts";
import { formatSetupLink } from "../setup-link.ts";

export function parsePort(value: string): number {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new InvalidArgumentError("must be a port number between 0 and 65535");
	}
	return port;
}

export function serveCommand(program: Command) {
	program
		.command("serve")
		.description("start the web app and API")
		.option("-p, --port <port>", "port to listen on (default 8787, or MYNETWORK_PORT)", parsePort)
		.option("-H, --host <host>", "address to bind (default 127.0.0.1, or MYNETWORK_HOST)")
		.addOption(dataOption())
		.action(async (options: ConfigOverrides) => {
			startupPhase("reading configuration and locking data directory");
			const config = loadConfig(process.env, options);
			await withLock(config, async () => {
				startupPhase("loading server modules");
				const { startServer } = await import("../../server/main.ts");
				startupPhase("opening runtime");
				const server = await startServer(config);
				startupPhase("printing setup banner");
				out(`My Network is running at ${server.localUrl}`);
				out(`Data directory: ${config.dataDir}`);
				if (server.setupCode !== null) {
					let linked = false;
					// Only the installer knows the host port mapped to this container.
					if (config.webDir && process.env.MYNETWORK_CONTAINER !== "1") {
						try {
							out(formatSetupLink(server.localUrl, server.setupCode));
							linked = true;
						} catch {
							warn("Could not format a setup link. Use the code below.");
						}
					}
					printSetupCode(server.setupCode, linked);
				}
				const signal = await new Promise<NodeJS.Signals>((resolve) => {
					const stop = (signal: NodeJS.Signals) => {
						process.off("SIGINT", stop);
						process.off("SIGTERM", stop);
						resolve(signal);
					};
					process.once("SIGINT", stop);
					process.once("SIGTERM", stop);
				});
				server.runtime.ctx.log.info("shutting down", { signal });
				await server.close();
			});
		});
}
