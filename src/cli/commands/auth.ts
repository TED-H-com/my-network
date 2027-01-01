import { createInterface } from "node:readline";
import type { Command } from "commander";
import { assertAcceptablePassphrase, PASSPHRASE_MIN_LENGTH } from "../../server/auth/passphrase.ts";
import {
	hasPassphrase,
	loginMethod,
	resetPassphrase,
	setPassphrase,
} from "../../server/auth/setup.ts";
import type { Queryable } from "../../server/db/schema.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import {
	appUrl,
	config,
	confirm,
	dataOption,
	type Installation,
	out,
	printSetupCode,
	withRuntime,
} from "../common.ts";
import { formatSetupLink } from "../setup-link.ts";

async function readSetupCode() {
	const input = createInterface({ input: process.stdin, terminal: !!process.stdin.isTTY });
	input.on("SIGINT", () => input.close());
	try {
		if (process.stdin.isTTY) process.stderr.write("Current setup code: ");
		const line = await input[Symbol.asyncIterator]().next();
		if (process.stdin.isTTY) process.stderr.write("\n");
		if (line.done) throw badRequest("No setup code received on stdin.");
		return line.value;
	} finally {
		input.close();
	}
}

async function readPassphrase(fromStdin: boolean) {
	if (!fromStdin && !process.stdin.isTTY)
		throw badRequest("Use --passphrase-stdin when reading from a pipe");
	// Terminal mode enables raw input and editing. With no output stream readline cannot echo.
	const input = createInterface({ input: process.stdin, terminal: !!process.stdin.isTTY });
	const lines = input[Symbol.asyncIterator]();
	input.on("SIGINT", () => input.close());
	async function ask(prompt: string) {
		if (!fromStdin) process.stderr.write(prompt);
		const line = await lines.next();
		if (!fromStdin) process.stderr.write("\n");
		if (line.done) throw badRequest("No passphrase received");
		return line.value;
	}
	try {
		const value = await ask(`New passphrase (at least ${PASSPHRASE_MIN_LENGTH} characters): `);
		assertAcceptablePassphrase(value);
		if (!fromStdin && value !== (await ask("Repeat passphrase: ")))
			throw badRequest("Passphrases do not match");
		return value;
	} finally {
		input.close();
	}
}

function requirePassphraseLogin(options: Installation) {
	if (loginMethod(config(options)) === "supabase")
		throw new AppError(
			"not_configured",
			"Sign in with your Supabase account. Manage its password in Supabase.",
		);
}

async function requireUnset(db: Queryable) {
	if (await hasPassphrase(db))
		throw new AppError("conflict", "A passphrase already exists. Use mynetwork passphrase reset.");
}

export function authCommands(program: Command) {
	program
		.command("setup-link <origin>")
		.description("read the current setup code from stdin and print a private link and optional QR")
		.action(async (origin: string) => {
			out(formatSetupLink(origin, await readSetupCode()));
		});
	program
		.command("setup")
		.description("set the first passphrase on this host")
		.addOption(dataOption())
		.option("--passphrase-stdin", "read one line from stdin instead of prompting twice")
		.action(async (options: Installation & { passphraseStdin?: boolean }) => {
			requirePassphraseLogin(options);
			await withRuntime(options, async (ctx) => {
				await requireUnset(ctx.db);
				const value = await readPassphrase(options.passphraseStdin === true);
				await ctx.db
					.transaction()
					.setIsolationLevel("serializable")
					.execute(async (tx) => {
						await requireUnset(tx);
						await setPassphrase(tx, ctx.now().toISOString(), value);
					});
				out(`Passphrase set. Open ${appUrl(ctx.config)} while the server is running.`);
			});
		});
	program
		.command("passphrase")
		.description("manage owner sign-in")
		.command("reset")
		.description("remove the passphrase, sign out all devices and issue a setup code")
		.addOption(dataOption())
		.option("--yes", "skip confirmation")
		.action(async (options: Installation & { yes?: boolean }) => {
			requirePassphraseLogin(options);
			if (!options.yes) await confirm("Remove the passphrase and sign out all devices?");
			await withRuntime(options, async (ctx) => {
				const code = await resetPassphrase(ctx.db, ctx.now().toISOString());
				out(`Open ${appUrl(ctx.config)} while the server is running.`);
				printSetupCode(code);
			});
		});
}
