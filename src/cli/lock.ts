import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../server/config.ts";
import { processAlive, processStart } from "../server/process.ts";
import { AppError } from "../shared/errors.ts";

function readLock(path: string) {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	let pid: number;
	let started: unknown;
	try {
		({ pid, processStart: started } = JSON.parse(raw));
		if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) throw new RangeError();
	} catch {
		throw new AppError(
			"conflict",
			`Invalid lock at ${path}. Check for a running server before removing it.`,
		);
	}
	return { pid, raw, live: processAlive(pid, started) };
}

export function lockState(dataDir: string) {
	return readLock(join(dataDir, "mynetwork.lock"));
}

function acquire(path: string, raw: string) {
	for (;;) {
		try {
			writeFileSync(path, raw, { flag: "wx", mode: 0o600 });
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const lock = readLock(path);
		if (!lock) continue;
		if (lock.live)
			throw new AppError(
				"conflict",
				`Data directory locked by PID ${lock.pid}. Stop that process before starting another server or restoring.`,
			);
		// Only one contender may retire the stale file. Check again after taking the claim
		// in case another process has already replaced it.
		const claim = `${path}.stale-${lock.pid}`;
		try {
			linkSync(path, claim);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		try {
			if (readLock(path)?.raw === lock.raw) unlinkSync(path);
		} finally {
			unlinkSync(claim);
		}
	}
}

export async function withLock(config: AppConfig, work: () => Promise<void>) {
	if (config.backend !== "local") return work();
	mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
	const path = join(config.dataDir, "mynetwork.lock");
	const raw = JSON.stringify({
		pid: process.pid,
		processStart: processStart(process.pid),
		startedAt: new Date().toISOString(),
	});
	acquire(path, raw);
	try {
		await work();
	} finally {
		if (readLock(path)?.raw === raw) unlinkSync(path);
	}
}
