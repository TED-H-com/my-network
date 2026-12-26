#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import { type ConfigOverrides, loadConfig } from "../server/config.ts";
import { startServer } from "../server/main.ts";
import { appVersion } from "../server/version.ts";
import { AppError } from "../shared/errors.ts";

function parsePort(value: string): number {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new InvalidArgumentError("must be a port number between 0 and 65535");
	}
	return port;
}

function out(line: string): void {
	process.stdout.write(`${line}\n`);
}

const program = new Command();

program
	.name("mynetwork")
	.description("My Network 我的人脈 — a private business card manager you host yourself")
	.version(appVersion(), "-v, --version");

program
	.command("serve")
	.description("start the web app and API")
	.option("-p, --port <port>", "port to listen on (default 8787, or MYNETWORK_PORT)", parsePort)
	.option("-H, --host <host>", "address to bind (default 127.0.0.1, or MYNETWORK_HOST)")
	.option("-d, --data-dir <dir>", "where data is stored (default ./data, or MYNETWORK_DATA_DIR)")
	.action(async (options: { port?: number; host?: string; dataDir?: string }) => {
		const overrides: ConfigOverrides = {};
		if (options.port !== undefined) overrides.port = options.port;
		if (options.host !== undefined) overrides.host = options.host;
		if (options.dataDir !== undefined) overrides.dataDir = options.dataDir;

		const server = await startServer(loadConfig(process.env, overrides));
		out(`My Network is running at ${server.localUrl}`);
		out(`Data directory: ${server.runtime.ctx.config.dataDir}`);
		if (server.setupCode !== null) {
			out("");
			out("First run. Open the address above and enter this setup code to choose your passphrase:");
			out("");
			out(`    ${server.setupCode}`);
			out("");
			out("The code works once. Restarting the server issues a new one.");
		}

		const stop = (signal: NodeJS.Signals) => {
			server.runtime.ctx.log.info("shutting down", { signal });
			server.close().then(
				() => process.exit(0),
				() => process.exit(1),
			);
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	});

program.parseAsync(process.argv).catch((error: unknown) => {
	const message =
		error instanceof AppError || error instanceof Error ? error.message : String(error);
	process.stderr.write(`mynetwork: ${message}\n`);
	process.exit(1);
});
