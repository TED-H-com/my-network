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
import { openVerifiedBackup, readBackupManifest } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { writeInstallationBackup } from "./backup.ts";
import { archiveKey, statusCache } from "./scheduled-status-cache.ts";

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

async function readDigest(path: string) {
	const digest = await metadata(path, 65);
	return digest && /^[0-9a-f]{64}\n$/.test(digest) ? digest.slice(0, 64) : undefined;
}

// Hash through the descriptor we will serve. A concurrent rename cannot swap
// in different bytes between verification and download.
async function verified(path: string, digestPath: string, signal?: AbortSignal) {
	const sha256 = await readDigest(digestPath);
	if (!sha256 || !(await lstat(path).catch(missing))?.isFile()) return;
	const file = await open(path, readFlags).catch(missing);
	if (!file) return;
	try {
		const info = await file.stat({ bigint: true });
		const key = archiveKey(info, sha256);
		const hash = createHash("sha256");
		// A file handle's stream that starts with an aborted signal also throws an uncaught
		// AbortError (Node 22 and 24), so check the signal between chunks instead.
		signal?.throwIfAborted();
		for await (const chunk of file.createReadStream({ autoClose: false, start: 0 })) {
			signal?.throwIfAborted();
			hash.update(chunk);
		}
		if (hash.digest("hex") === sha256) return { file, sha256, info, key };
		await file.close();
		return { key };
	} catch (error) {
		await file.close();
		throw error;
	}
}

async function matches(path: string, digest: string, signal: AbortSignal) {
	const result = await verified(path, digest, signal);
	await result?.file?.close();
	return !!result?.file;
}

async function openPair(ctx: AppContext, dir: string, name: string, signal?: AbortSignal) {
	const period = scheduledName.exec(name)?.[1];
	if (!period) return;
	const path = join(dir, name);
	const item = await verified(path, `${path}.sha256`, signal);
	const cache = statusCache(ctx);
	if (!item) {
		cache.delete(name);
		return;
	}
	const { key } = item;
	if (!item.file) {
		cache.set(name, { key, backup: undefined });
		return;
	}
	try {
		const manifest = await readBackupManifest(path, ctx.dialect, ctx.config.maxRestoreBytes);
		// Do not attach a concurrent replacement's photo count to the original digest.
		if (archiveKey(await lstat(path, { bigint: true }), item.sha256) !== key)
			throw new AppError("conflict", "Scheduled backup changed during inspection.");
		const backup = {
			period,
			name,
			bytes: Number(item.info.size),
			sha256: item.sha256,
			createdAt: item.info.mtime.toISOString(),
			hasPhotos: manifest.blobs.count > 0,
			missingPhotos: manifest.missingBlobs.length,
		};
		cache.set(name, { key, backup });
		return { file: item.file, backup };
	} catch (error) {
		await item.file.close();
		// A smaller restore limit or a transient I/O error is not evidence of damage.
		if (
			error instanceof AppError &&
			error.code === "bad_request" &&
			error.details?.reason !== "backup_expanded_size" &&
			!(error.cause as NodeJS.ErrnoException | undefined)?.code
		) {
			cache.set(name, { key, backup: undefined });
			return;
		}
		throw error;
	}
}

export async function pair(ctx: AppContext, dir: string, name: string, signal?: AbortSignal) {
	const result = await openPair(ctx, dir, name, signal);
	await result?.file.close();
	return result?.backup;
}

const savedDigest = /^(.*\.zip)\.sha256\.[0-9a-f-]{36}\.old$/;
const keptDamage = /^(.*\.zip)\.[0-9a-f-]{36}\.damaged(?:\.sha256)?$/;

// Only the lock holder handles publication debris. The published ZIP wins:
// restore its saved digest only on a byte match. For a first publication with
// no ZIP, finish a staged ZIP matching the published digest. Leave ambiguous
// pairs for reporting and preservation when the month is repaired.
export async function recoverPublications(ctx: AppContext, dir: string, signal: AbortSignal) {
	for await (const entry of await opendir(dir)) {
		const saved = savedDigest.exec(entry.name)?.[1];
		const name = saved ?? /^\.(.*\.zip)\.partial$/.exec(entry.name)?.[1];
		if (!name || !scheduledName.test(name) || !entry.isFile()) continue;
		const path = join(dir, name);
		const digest = `${path}.sha256`;
		const partial = join(dir, `.${name}.partial`);
		const old = join(dir, entry.name);
		if (saved) {
			if (await matches(path, digest, signal)) await unlink(old);
			else if (await matches(path, old, signal)) await rename(old, digest);
			else continue;
			statusCache(ctx).delete(name);
			await unlink(partial).catch(missing);
		} else if (!(await lstat(path).catch(missing)) && (await matches(partial, digest, signal))) {
			await rename(partial, path);
			statusCache(ctx).delete(name);
		}
	}
}

async function statusPair(ctx: AppContext, dir: string, name: string) {
	const cached = statusCache(ctx).get(name);
	if (cached) {
		const path = join(dir, name);
		const digest = await readDigest(`${path}.sha256`);
		const info = await lstat(path, { bigint: true }).catch(missing);
		if (digest && info?.isFile() && archiveKey(info, digest) === cached.key) return cached.backup;
	}
	return pair(ctx, dir, name);
}

export async function listPairs(
	ctx: AppContext,
	dir: string | undefined,
	check: "status" | AbortSignal,
) {
	const cache = statusCache(ctx);
	if (!dir) {
		cache.clear();
		return { backups: [], damaged: [] };
	}
	const unseen = new Set(cache.keys());
	// Stream foreign entries past the filter. There are only 10,000 × 12 possible months.
	const backups = [];
	const damaged = new Set<string>();
	for await (const entry of await opendir(dir)) {
		const kept = keptDamage.exec(entry.name)?.[1];
		const name = kept ?? entry.name.replace(/\.sha256$/, "");
		const period = scheduledName.exec(name)?.[1];
		if (!period || !entry.isFile()) continue;
		if (kept) damaged.add(period);
		else if (entry.name !== name) {
			if (!(await lstat(join(dir, name)).catch(missing))?.isFile()) damaged.add(period);
		} else {
			unseen.delete(name);
			const item =
				check === "status" ? await statusPair(ctx, dir, name) : await pair(ctx, dir, name, check);
			if (item) backups.push(item);
			else damaged.add(period);
		}
	}
	for (const name of unseen) cache.delete(name);
	backups.sort((a, b) => b.period.localeCompare(a.period));
	return { backups, damaged: [...damaged].sort().reverse() };
}

export async function download(ctx: AppContext, name: string) {
	const dir = await directory(ctx);
	const item = dir && (await openPair(ctx, dir, name));
	if (item) return item.file;
	throw notFound("Scheduled backup");
}

// Preserve each existing member before either rename, including malformed
// sidecars. Hard links need no second copy of a potentially large ZIP.
async function keepDamaged(path: string) {
	const kept = `${path}.${randomUUID()}.damaged`;
	for (const suffix of ["", ".sha256"]) {
		const info = await lstat(path + suffix).catch(missing);
		if (!info) continue;
		if (!info.isFile()) throw new AppError("internal", "Invalid scheduled backup file.");
		await link(path + suffix, kept + suffix);
	}
}

export async function removePair(
	ctx: AppContext,
	dir: string,
	name: string,
	owned: () => Promise<boolean>,
) {
	if (!(await pair(ctx, dir, name))) throw notFound("Scheduled backup");
	if (!(await owned())) throw new AppError("internal", "Backup lock expired.");
	await unlink(join(dir, name));
	statusCache(ctx).delete(name);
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
	let rollbackPending = false;
	try {
		await writeFile(next, `${sha256}\n`, privateFile);
		// Keep the previous digest available for rollback even on a full disk.
		const saved = await link(digest, previous).then(() => true, missing);
		signal.throwIfAborted();
		await rename(next, digest);
		rollbackPending = !!saved;
		try {
			signal.throwIfAborted();
			await rename(partial, path);
			rollbackPending = false;
		} catch (error) {
			if (saved) await rename(previous, digest);
			else await unlink(digest);
			throw error;
		}
	} finally {
		// Successful rollback moves the saved link. If rollback itself failed,
		// leave that link for the next lock holder.
		if (!rollbackPending) await rm(previous, { force: true });
		await rm(next, { force: true });
	}
}

export async function writePair(
	ctx: AppContext,
	dir: string,
	name: string,
	{
		includePhotos,
		signal,
		owned,
		replacing,
		checkSettings,
	}: {
		includePhotos: boolean;
		signal: AbortSignal;
		owned: () => Promise<boolean>;
		replacing: Awaited<ReturnType<typeof pair>>;
		checkSettings: () => Promise<void>;
	},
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
		await checkSettings();
		const missingPhotos = archive.manifest.missingBlobs.length;
		if (replacing?.missingPhotos === 0 && missingPhotos > 0) {
			throw new AppError(
				"conflict",
				`Missing pictures: ${missingPhotos}. The existing backup was kept.`,
				{
					details: { reason: "scheduled_backup_incomplete", missingPhotos },
				},
			);
		}
		if (!(await owned())) throw new AppError("internal", "Backup lock expired.");
		try {
			if (!replacing) await keepDamaged(join(dir, name));
			await publish(join(dir, name), partial, digest, signal);
		} finally {
			statusCache(ctx).delete(name);
		}
	} finally {
		if (await owned()) await unlink(partial).catch(missing);
	}
}
