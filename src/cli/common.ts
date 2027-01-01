import { createInterface } from "node:readline";
import { Option } from "commander";
import { createRuntime } from "../server/bootstrap.ts";
import { type AppConfig, loadConfig } from "../server/config.ts";
import type { AppContext } from "../server/context.ts";
import { TOKEN_SCOPES } from "../shared/api.ts";
import { badRequest } from "../shared/errors.ts";

export type Installation = { dataDir?: string };

export function dataOption() {
	return new Option(
		"-d, --data-dir <dir>",
		"data directory (default ./data or MYNETWORK_DATA_DIR)",
	);
}

export function scopeOption() {
	return new Option("--scope <scope>", "access for this client")
		.choices(TOKEN_SCOPES)
		.default("read");
}

export function config({ dataDir }: Installation) {
	return loadConfig(process.env, dataDir === undefined ? {} : { dataDir });
}

export function appUrl(config: AppConfig) {
	return config.publicUrl ?? `http://127.0.0.1:${config.port}`;
}

export async function withRuntime(
	options: Installation,
	work: (ctx: AppContext) => Promise<void>,
	overrides: { inspectSearchKeys?: boolean } = {},
) {
	const runtime = await createRuntime(config(options), overrides);
	try {
		await work(runtime.ctx);
	} finally {
		await runtime.close();
	}
}

export function out(line: string) {
	process.stdout.write(`${line}\n`);
}

export function warn(line: string) {
	process.stderr.write(`mynetwork: ${line}\n`);
}

export async function confirm(question: string) {
	process.stderr.write(`${question} [y/N] `);
	const input = createInterface({ input: process.stdin });
	try {
		const reply = await input[Symbol.asyncIterator]().next();
		if (!process.stdin.isTTY) process.stderr.write("\n");
		if (reply.done || !/^y(es)?$/i.test(reply.value.trim())) throw badRequest("Cancelled");
	} finally {
		input.close();
	}
}

export function printSetupCode(code: string, linked = false) {
	out("");
	out(
		linked
			? "Open the private link to choose a passphrase, or enter this setup code manually:"
			: "First run. Open the address above and enter this setup code to choose your passphrase:",
	);
	out("");
	out(`    ${code}`);
	out("");
	out("The code works once. Restarting the server issues a new one.");
}
