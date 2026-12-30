import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import {
	chmod,
	link,
	lstat,
	mkdir,
	open,
	opendir,
	rename,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { AppError, notFound } from "../../shared/errors.ts";
import { scheduledAttempt, scheduledName } from "../../shared/scheduled-backups.ts";
import { openVerifiedBackup } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { writeInstallationBackup } from "./backup.ts";

const privateFile = { flag: "wx", mode: 0o600, flush: true } as const;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW;
function missing(error: unknown): undefined {
	if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

export async function directory(ctx: AppContext, create = false) {
	let path = ctx.config.dataDir;
	for (const part of ["backups", "scheduled"]) {
		path = join(path, part);
		if (create) await mkdir(path, { recursive: true, mode: 0o700 });
		const info = await lstat(path).catch(missing);
		if (!info) return;
		if (!info.isDirectory()) {
			if (!create) return;
			throw new AppError("internal", "Invalid backup directory.");
		}
	}
	if (create) await chmod(path, 0o700);
	return path;
}

// Only metadata ever fits in a single buffer. Never follow links to unrelated files.
async function metadata(path: string, limit: number) {
	const info = await lstat(path).catch(missing);
	if (!info?.isFile() || info.size > limit) return;
	const file = await open(path, readFlags).catch(missing);
	if (!file) return;
	try {
		const data = Buffer.alloc(info.size);
		const { bytesRead } = await file.read(data);
		return bytesRead === info.size ? data.toString("utf8") : undefined;
	} finally {
		await file.close();
	}
}

export async function pair(dir: string, name: string) {
	const period = scheduledName.exec(name)?.[1];
	if (!period) return;
	const path = join(dir, name);
	const info = await lstat(path).catch(missing);
	if (!info?.isFile()) return;
	const digest = await metadata(`${path}.sha256`, 65);
	if (!digest || !/^[0-9a-f]{64}\n$/.test(digest)) return;
	return {
		period,
		name,
		bytes: info.size,
		sha256: digest.slice(0, 64),
		createdAt: info.mtime.toISOString(),
	};
}

export async function listPairs(dir: string) {
	// Stream foreign entries past the filter. There are only 10,000 × 12 possible names.
	const pairs = [];
	for await (const entry of await opendir(dir)) {
		const item = await pair(dir, entry.name);
		if (item) pairs.push(item);
	}
	return pairs.sort((a, b) => b.period.localeCompare(a.period));
}

export async function download(ctx: AppContext, name: string) {
	const dir = await directory(ctx);
	if (dir && (await pair(dir, name))) {
		const file = await open(join(dir, name), readFlags).catch(missing);
		if (file) return file;
	}
	throw notFound("Scheduled backup");
}

export async function removePair(dir: string, name: string) {
	if (!(await pair(dir, name))) throw notFound("Scheduled backup");
	await unlink(join(dir, name));
	await unlink(join(dir, `${name}.sha256`));
}

// A manual failure preserves any earlier automatic wait without starting a new one.
const storedAttempt = scheduledAttempt.and(
	z.object({ automaticFailureAt: z.iso.datetime().nullable().optional() }),
);
export type StoredAttempt = z.infer<typeof storedAttempt>;

// Even a removal for every representable month fits in 1,200,000 bytes plus the envelope.
export async function readAttempt(dir: string) {
	const raw = await metadata(join(dir, "status.json"), 1200000 + 256);
	if (!raw) return;
	try {
		return storedAttempt.parse(JSON.parse(raw));
	} catch {
		return;
	}
}

export async function saveAttempt(dir: string, attempt: StoredAttempt) {
	const tmp = join(dir, `.status-${randomUUID()}`);
	try {
		await writeFile(tmp, JSON.stringify(attempt), privateFile);
		await rename(tmp, join(dir, "status.json"));
	} finally {
		await rm(tmp, { force: true });
	}
}

export async function takeLock(ctx: AppContext, dir: string) {
	const path = join(dir, ".lock");
	const now = ctx.now();
	const old = await lstat(path).catch(missing);
	if (old) {
		if (!old.isFile() || now.getTime() - old.mtimeMs <= 6 * 60 * 60_000) return;
		// Only one contender may unlink this abandoned inode. A late contender
		// must never unlink the new owner's lock after observing an old one.
		const claim = join(dir, `.reclaim-${old.ino}-${old.ctimeMs}`);
		try {
			await open(claim, "wx", 0o600).then((file) => file.close());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
			throw error;
		}
		try {
			const current = await lstat(path).catch(missing);
			if (current?.ino !== old.ino || current.ctimeMs !== old.ctimeMs) return;
			await unlink(path).catch(missing);
		} finally {
			await unlink(claim);
		}
	}
	const file = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EEXIST") throw error;
	});
	if (!file) return;
	const owned = async () => {
		const current = await lstat(path).catch(missing);
		return current?.ino === (await file.stat()).ino;
	};
	const release = async () => {
		try {
			if (await owned()) await unlink(path);
		} finally {
			await file.close();
		}
	};
	try {
		await file.writeFile(JSON.stringify({ pid: process.pid, startedAt: now.toISOString() }));
		await file.utimes(now, now);
		return { owned, release };
	} catch (error) {
		await release();
		throw error;
	}
}

export function diskFull(error: unknown) {
	// The ZIP reader and writer can wrap a filesystem error in an AppError.
	const seen = new Set<object>();
	while (error && typeof error === "object" && !seen.has(error)) {
		seen.add(error);
		const code = "code" in error ? error.code : undefined;
		if (code === "ENOSPC" || code === "EDQUOT") return true;
		error = "cause" in error ? error.cause : undefined;
	}
	return false;
}

async function streamZip(
	ctx: AppContext,
	path: string,
	includePhotos: boolean,
	signal: AbortSignal,
) {
	const hash = createHash("sha256");
	const output = new Transform({
		transform(chunk, _encoding, callback) {
			hash.update(chunk);
			callback(null, chunk);
		},
	});
	const failed = new AbortController();
	const writing = pipeline(
		output,
		createWriteStream(path, { flags: "wx", mode: 0o600, flush: true }),
		{ signal },
	);
	const producing = writeInstallationBackup(ctx, output, {
		includePhotos,
		signal: AbortSignal.any([signal, failed.signal]),
	});
	try {
		await Promise.all([writing, producing]);
	} catch (error) {
		failed.abort();
		output.destroy();
		// Cancellation on one side can arrive before the disk error on the other.
		for (const result of await Promise.allSettled([writing, producing])) {
			if (result.status === "rejected" && diskFull(result.reason)) throw result.reason;
		}
		throw error;
	}
	return hash.digest("hex");
}

async function publish(path: string, partial: string, sha256: string, signal: AbortSignal) {
	const digest = `${path}.sha256`;
	const next = `${digest}.${randomUUID()}`;
	const previous = `${next}.old`;
	try {
		await writeFile(next, `${sha256}\n`, privateFile);
		// Keep the previous digest available for rollback even on a full disk.
		const saved = await link(digest, previous).then(() => true, missing);
		signal.throwIfAborted();
		await rename(next, digest);
		try {
			signal.throwIfAborted();
			await rename(partial, path);
		} catch (error) {
			if (saved) await rename(previous, digest);
			else await unlink(digest);
			throw error;
		}
	} finally {
		await Promise.all([rm(next, { force: true }), rm(previous, { force: true })]);
	}
}

export async function writePair(
	ctx: AppContext,
	dir: string,
	name: string,
	includePhotos: boolean,
	signal: AbortSignal,
	owned: () => Promise<boolean>,
) {
	const partial = join(dir, `.${name}.partial`);
	// A crash can leave an unpublished ZIP. Only the lock holder can start over.
	await unlink(partial).catch(missing);
	try {
		const digest = await streamZip(ctx, partial, includePhotos, signal);
		const disk = createHash("sha256");
		for await (const chunk of createReadStream(partial, { signal })) disk.update(chunk);
		if (disk.digest("hex") !== digest) throw new AppError("internal", "Backup checksum mismatch.");
		const archive = await openVerifiedBackup(
			partial,
			signal,
			ctx.dialect,
			ctx.config.maxRestoreBytes,
		);
		archive.zip.close();
		if (!(await owned())) throw new AppError("internal", "Backup lock expired.");
		await publish(join(dir, name), partial, digest, signal);
	} finally {
		if (await owned()) await unlink(partial).catch(missing);
	}
}
