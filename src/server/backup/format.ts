import { z } from "zod";
import { badRequest } from "../../shared/errors.ts";
import type { BlobStore } from "../blobs/store.ts";
import type { Db, Tx } from "../db/schema.ts";
import { BACKUP_TABLES } from "./tables.ts";

export const MAX_LINE = 64 * 1024 ** 2;
export const MAX_BLOB = 256 * 1024 ** 2;
export const MAX_ENTRIES = 2_000_000;
// Allow room for a missing key for every possible entry.
export const MAX_MANIFEST = 144 * 1024 ** 2;

export interface BackupSource {
	db: Db;
	blobs: BlobStore;
}

export interface WriteOptions {
	appVersion: string;
	createdAt: Date;
	schemaVersion: string;
	includeBlobs?: boolean;
	signal?: AbortSignal;
}

export interface RestoreOptions {
	schemaVersion: string;
	keepExisting?: readonly string[];
	/** Capture local settings and return the reconciliation to run before commit. */
	prepareSettings?: (tx: Tx) => Promise<() => Promise<void>>;
	skipRow?: (table: string, row: Record<string, unknown>) => boolean;
	signal?: AbortSignal;
}

export interface RestoreReport {
	manifest: BackupManifest;
	rows: Record<string, number>;
	blobsWritten: number;
	blobsSkipped: number;
}

const count = z.int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const manifestSchema = z.object({
	format: z.literal("my-network-backup"),
	version: z.literal(1),
	appVersion: z.string().min(1),
	createdAt: z.iso.datetime(),
	schemaVersion: z.string().min(1),
	tables: z.array(z.object({ name: z.string(), rows: count, sha256 })),
	blobs: z.object({ count, bytes: count }),
	missingBlobs: z.array(sha256),
});

export interface BackupManifest extends z.infer<typeof manifestSchema> {}

export function parseManifest(value: unknown): BackupManifest {
	const parsed = manifestSchema.safeParse(value);
	if (!parsed.success) throw badRequest("Invalid backup manifest");
	const manifest = parsed.data;
	const names = new Set(manifest.tables.map(({ name }) => name));
	// The initial release predates the ledger. Its other tables have identical columns.
	const expected =
		manifest.schemaVersion === "0001_initial"
			? BACKUP_TABLES.filter((table) => table.name !== "ai_usage")
			: BACKUP_TABLES;
	if (manifest.tables.length !== expected.length || expected.some(({ name }) => !names.has(name))) {
		throw badRequest("Unknown, duplicate or missing backup table");
	}
	if (new Set(manifest.missingBlobs).size !== manifest.missingBlobs.length) {
		throw badRequest("Duplicate missing blob key");
	}
	return manifest;
}

export function checkCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw badRequest("Cancelled");
}
