import { randomUUID } from "node:crypto";
import { link, lstat, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import type { Command } from "commander";
import { AppError } from "../shared/errors.ts";
import { out } from "./common.ts";

export type OutputOptions = { out?: string; force?: boolean };

export function outputOptions(command: Command, defaultFile: string) {
	return command
		.option("--out <file>", `save to a file or use - for stdout (default ${defaultFile})`)
		.option("--force", "replace an existing output file");
}

export async function writeOutput(
	options: OutputOptions,
	defaultFile: string,
	write: (stream: Writable) => Promise<void>,
) {
	const file = options.out ?? defaultFile;
	if (file === "-") return write(process.stdout);
	const exists = new AppError("conflict", `${file} already exists. Use --force to replace it.`);
	if (
		!options.force &&
		(await lstat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		}))
	)
		throw exists;
	// Finish the stream before publishing. A failed export must leave even a forced target intact.
	const temp = join(dirname(file), `.mynetwork-${randomUUID()}.part`);
	const handle = await open(temp, "wx", 0o600);
	try {
		try {
			await write(handle.createWriteStream());
		} finally {
			await handle.close();
		}
		if (options.force) await rename(temp, file);
		else
			await link(temp, file).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "EEXIST") throw exists;
				throw error;
			});
	} finally {
		await rm(temp, { force: true });
	}
	out(`Wrote ${file}`);
}
