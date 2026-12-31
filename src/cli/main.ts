#!/usr/bin/env node
import { Command } from "commander";
import { ZodError } from "zod";
import { databaseBusyError } from "../server/db/errors.ts";
import { startupPhase } from "../server/startup.ts";
import { appVersion } from "../server/version.ts";
import { AppError } from "../shared/errors.ts";
import { backupWriterLimit } from "../shared/scheduled-backups.ts";
import { aiCommands } from "./commands/ai.ts";
import { authCommands } from "./commands/auth.ts";
import { backupCommands } from "./commands/backup.ts";
import { cardsCommand } from "./commands/cards.ts";
import { doctorCommand } from "./commands/doctor.ts";
import { evalCommand } from "./commands/eval.ts";
import { exportCommand } from "./commands/export.ts";
import { googleCommands } from "./commands/google.ts";
import { importCommand } from "./commands/import.ts";
import { importWalletCommand } from "./commands/import-wallet.ts";
import { lineCommands } from "./commands/line.ts";
import { mcpCommand } from "./commands/mcp.ts";
import { modelCommands } from "./commands/models.ts";
import { releaseCheckCommand } from "./commands/release-check.ts";
import { scanDuplicatesCommand } from "./commands/scan-duplicates.ts";
import { serveCommand } from "./commands/serve.ts";
import { tokenCommands } from "./commands/token.ts";

startupPhase("registering CLI commands");
const program = new Command()
	.name("mynetwork")
	.description("My Network 我的人脈 — a private business card manager you host yourself")
	.version(appVersion(), "-v, --version")
	.configureOutput({
		writeErr: (text) => process.stderr.write(`mynetwork: ${text.replace(/^error: /, "")}`),
	});

serveCommand(program);
authCommands(program);
aiCommands(program);
googleCommands(program);
lineCommands(program);
tokenCommands(program);
mcpCommand(program);
cardsCommand(program);
exportCommand(program);
importCommand(program);
importWalletCommand(program);
scanDuplicatesCommand(program);
backupCommands(program);
evalCommand(program);
modelCommands(program);
releaseCheckCommand(program);
doctorCommand(program);

program.parseAsync(process.argv).catch((cause: unknown) => {
	const error = databaseBusyError(cause) ?? cause;
	const message =
		error instanceof ZodError
			? error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ")
			: error instanceof Error
				? error.message
				: String(error);
	const limit =
		error instanceof AppError && error.code === "payload_too_large"
			? backupWriterLimit.safeParse(error.details).data
			: undefined;
	process.stderr.write(`mynetwork: ${message}${limit ? ` [${limit.reason}]` : ""}\n`);
	// Let pending writes finish, including JSON reports with failed cases.
	process.exitCode = 1;
});
