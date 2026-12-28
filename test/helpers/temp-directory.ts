import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export async function tempDirectory(prefix: string) {
	const path = await mkdtemp(join(tmpdir(), prefix));
	onTestFinished(() => rm(path, { recursive: true, force: true }));
	return path;
}
