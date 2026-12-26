import { parseArgs } from "node:util";
import { startMockUpstream } from "./server.ts";

/**
 * Runs the mock upstream as a process of its own:
 *
 *   node tools/mock-upstream/main.ts --port 4010 [--host 127.0.0.1]
 *
 * The base URL is printed on stdout once the server is listening. Without `--port` the system
 * picks a free one. SIGINT and SIGTERM shut the server down and end the process with status 0.
 */

const USAGE = "Usage: node tools/mock-upstream/main.ts [--port <0-65535>] [--host <address>]\n";

function readOptions(argv: string[]): { port?: number; host?: string } | null {
	let port: string | undefined;
	let host: string | undefined;
	try {
		const parsed = parseArgs({
			args: argv,
			options: { port: { type: "string" }, host: { type: "string" } },
			strict: true,
			allowPositionals: false,
		});
		({ port, host } = parsed.values);
	} catch {
		return null;
	}
	const options: { port?: number; host?: string } = {};
	if (port !== undefined) {
		if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) return null;
		options.port = Number(port);
	}
	if (host !== undefined) {
		if (host.trim() === "") return null;
		options.host = host;
	}
	return options;
}

const options = readOptions(process.argv.slice(2));
if (options === null) {
	process.stderr.write(USAGE);
	process.exitCode = 2;
} else {
	try {
		const mock = await startMockUpstream(options);
		process.stdout.write(`${mock.url}\n`);
		// `once`, so that a second signal ends a shutdown that hangs.
		const shutdown = (): void => {
			mock.close().then(
				() => {
					process.exitCode = 0;
				},
				() => {
					process.exitCode = 1;
				},
			);
		};
		process.once("SIGINT", shutdown);
		process.once("SIGTERM", shutdown);
	} catch (error) {
		const reason = error instanceof Error ? error.message : "The mock upstream could not start.";
		process.stderr.write(`${reason}\n`);
		process.exitCode = 1;
	}
}
