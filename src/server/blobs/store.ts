import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../../shared/errors.ts";

/**
 * Content-addressed storage for image bytes. The key is the SHA-256 of the content, so storing
 * the same photo twice costs nothing and a stored object can never be changed in place.
 *
 * Metadata (size, type, dimensions) lives in the `blob` table; a store holds bytes only.
 */
export interface BlobStore {
	readonly kind: "filesystem" | "supabase-storage";
	/** Where the bytes live, for `doctor` and the settings screen. */
	readonly location: string;
	put(sha256: string, bytes: Uint8Array, mime: string): Promise<void>;
	get(sha256: string): Promise<Buffer>;
	exists(sha256: string): Promise<boolean>;
	delete(sha256: string): Promise<void>;
	/** Every stored key. Used by backup and by the orphan check in `doctor`. */
	list(): AsyncIterable<string>;
	/** Release resources owned by the store when its runtime closes. */
	close?(): void | Promise<void>;
}

export function isPictureMime(mime: unknown): mime is "image/jpeg" | "image/png" | "image/webp" {
	return mime === "image/jpeg" || mime === "image/png" || mime === "image/webp";
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function assertSha256(sha256: string): void {
	if (!SHA256_PATTERN.test(sha256)) {
		throw new AppError("bad_request", "Not a SHA-256 blob key");
	}
}

/** Blobs as files under `<root>/ab/cd/<sha256>`, written atomically by rename. */
export class FsBlobStore implements BlobStore {
	readonly kind = "filesystem";
	readonly location: string;

	constructor(root: string) {
		this.location = root;
	}

	private pathOf(sha256: string): string {
		assertSha256(sha256);
		return join(this.location, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
	}

	async put(sha256: string, bytes: Uint8Array, _mime: string): Promise<void> {
		const target = this.pathOf(sha256);
		if (await this.exists(sha256)) return;
		const dir = join(target, "..");
		await mkdir(dir, { recursive: true });
		const temp = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
		try {
			await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
			await rename(temp, target);
		} catch (error) {
			await rm(temp, { force: true });
			throw error;
		}
	}

	async get(sha256: string): Promise<Buffer> {
		try {
			return await readFile(this.pathOf(sha256));
		} catch (error) {
			if (isMissing(error)) throw new AppError("not_found", `Blob ${sha256} is not in the store`);
			throw error;
		}
	}

	async exists(sha256: string): Promise<boolean> {
		try {
			return (await stat(this.pathOf(sha256))).isFile();
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}

	async delete(sha256: string): Promise<void> {
		await rm(this.pathOf(sha256), { force: true });
	}

	async *list(): AsyncIterable<string> {
		for (const first of await readdirOrEmpty(this.location)) {
			if (!/^[0-9a-f]{2}$/.test(first)) continue;
			for (const second of await readdirOrEmpty(join(this.location, first))) {
				if (!/^[0-9a-f]{2}$/.test(second)) continue;
				for (const name of await readdirOrEmpty(join(this.location, first, second))) {
					if (SHA256_PATTERN.test(name)) yield name;
				}
			}
		}
	}
}

function isMissing(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		((error as { code: unknown }).code === "ENOENT" ||
			(error as { code: unknown }).code === "ENOTDIR")
	);
}

async function readdirOrEmpty(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir)).sort();
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
}
