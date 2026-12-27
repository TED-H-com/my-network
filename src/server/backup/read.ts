import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { type Entry, openPromise, type ZipFile } from "yauzl";
import { AppError, badRequest } from "../../shared/errors.ts";
import { assertSha256, isPictureMime } from "../blobs/store.ts";
import { DEFAULT_MAX_RESTORE_MB } from "../config.ts";
import type { SqlDialect } from "../db/schema.ts";
import {
	type BackupManifest,
	checkCancelled,
	MAX_BLOB,
	MAX_ENTRIES,
	MAX_LINE,
	MAX_MANIFEST,
	parseManifest,
} from "./format.ts";
import { type ArchiveTable, inspectionTables } from "./schema.ts";

interface Member {
	offset: number;
	compressed: number;
	size: number;
	deflated: boolean;
	crc: number;
}

export interface Archive {
	zip: ZipFile;
	expandedBytes: number;
	manifest: BackupManifest;
	tables: Map<string, Member>;
	blobs: Map<string, Member>;
	mime: Map<string, string>;
	signal: AbortSignal | undefined;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function locate(zip: ZipFile, entry: Entry): Promise<Member> {
	const header = await zip.readLocalFileHeaderPromise(entry);
	if (
		!header.fileName.equals(entry.fileNameRaw) ||
		header.compressionMethod !== entry.compressionMethod
	) {
		throw badRequest("Inconsistent ZIP entry header");
	}
	// Retain only the byte range, not arbitrary ZIP comments or extra fields.
	return {
		offset: header.fileDataStart,
		compressed: entry.compressedSize,
		size: entry.uncompressedSize,
		deflated: entry.compressionMethod === 8,
		crc: entry.crc32,
	};
}

async function* chunks(zip: ZipFile, member: Member, signal?: AbortSignal): AsyncGenerator<Buffer> {
	checkCancelled(signal);
	const { offset, compressed, size, deflated } = member;
	const stream = await new Promise<Readable>((resolve, reject) => {
		zip.openReadStreamLowLevel(offset, compressed, 0, compressed, deflated, size, (err, input) => {
			if (err) reject(err);
			else resolve(input);
		});
	});
	let bytes = 0;
	let crc = 0;
	for await (const chunk of stream) {
		checkCancelled(signal);
		bytes += chunk.length;
		crc = crc32(chunk, crc);
		yield chunk;
	}
	if (bytes !== size || crc !== member.crc) throw badRequest("ZIP checksum or size mismatch");
}

const MAX_COMPRESSION_RATIO = 100;

export function checkExpandedSize(expandedBytes: number, maxRestoreBytes: number) {
	const maxBytes = Math.min(Number.MAX_SAFE_INTEGER, 4 * maxRestoreBytes);
	if (!Number.isSafeInteger(expandedBytes) || expandedBytes > maxBytes) {
		throw badRequest(
			`Total uncompressed backup size exceeds ${maxBytes} bytes. 備份解壓縮後的總大小超過上限 ${maxBytes} 位元組。`,
			{
				reason: "backup_expanded_size",
				maxBytes,
			},
		);
	}
}

async function inspect(
	zip: ZipFile,
	full: boolean,
	dialect: SqlDialect,
	maxRestoreBytes: number,
	signal?: AbortSignal,
): Promise<Archive> {
	if (!Number.isSafeInteger(zip.entryCount) || zip.entryCount > MAX_ENTRIES)
		throw badRequest("Too many ZIP entries");
	const tables = new Map<string, Member>();
	const blobs = new Map<string, Member>();
	const names = new Set<string>();
	let metadata: Member | undefined;
	let blobCount = 0;
	// Count every member before inflating even the manifest. yauzl enforces each
	// declared size again as it streams, including when we replay the archive.
	let expandedBytes = 0;
	let compressedBytes = 0;
	for await (const entry of zip.eachEntry()) {
		checkCancelled(signal);
		const name = entry.fileName;
		if (
			names.size >= MAX_ENTRIES ||
			names.has(name) ||
			!entry.fileNameRaw.equals(Buffer.from(name)) ||
			entry.isEncrypted() ||
			![0, 8].includes(entry.compressionMethod)
		) {
			throw badRequest("Duplicate or unsupported ZIP entry");
		}
		names.add(name);
		expandedBytes += entry.uncompressedSize;
		checkExpandedSize(expandedBytes, maxRestoreBytes);
		compressedBytes += entry.compressedSize;
		if (!Number.isSafeInteger(compressedBytes) || compressedBytes > zip.fileSize)
			throw badRequest("Invalid compressed backup size");
		// Allow a later release to name new tables until we can read its schema
		// version. Only the exact set for a supported version passes inspection.
		const table = /^data\/([a-z][a-z0-9_]*)\.ndjson$/.exec(name)?.[1];
		if (name === "manifest.json") metadata = await locate(zip, entry);
		else if (table) {
			if (full) tables.set(table, await locate(zip, entry));
		} else if (/^blobs\/[a-f0-9]{64}$/.test(name)) {
			blobCount++;
			if (full) blobs.set(name.slice(6), await locate(zip, entry));
		} else throw badRequest("Invalid backup entry name");
	}
	if (expandedBytes > MAX_COMPRESSION_RATIO * compressedBytes) {
		throw badRequest(
			`Backup compression ratio exceeds ${MAX_COMPRESSION_RATIO}:1. 備份的壓縮比超過上限 ${MAX_COMPRESSION_RATIO} 倍。`,
			{
				reason: "backup_compression_ratio",
				maxRatio: MAX_COMPRESSION_RATIO,
			},
		);
	}
	if (!metadata) throw badRequest("Missing manifest.json");
	const buffers: Buffer[] = [];
	let length = 0;
	for await (const chunk of chunks(zip, metadata, signal)) {
		length += chunk.length;
		if (length > MAX_MANIFEST) throw badRequest("Backup manifest too large");
		buffers.push(chunk);
	}
	const manifest = parseManifest(JSON.parse(decoder.decode(Buffer.concat(buffers, length))));
	const layout = await inspectionTables(manifest, dialect);
	if (
		names.size !== manifest.tables.length + blobCount + 1 ||
		manifest.tables.some(({ name }) => !names.has(`data/${name}.ndjson`)) ||
		manifest.blobs.count !== blobCount ||
		manifest.missingBlobs.some((key) => names.has(`blobs/${key}`))
	) {
		throw badRequest("ZIP entries do not match the backup manifest");
	}
	const archive = {
		zip,
		expandedBytes,
		manifest,
		tables,
		blobs,
		mime: new Map<string, string>(),
		signal,
	};
	if (full) await verify(archive, layout);
	return archive;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeRow(table: ArchiveTable, line: Buffer): Record<string, unknown> {
	const row: unknown = JSON.parse(decoder.decode(line));
	const { columns } = table;
	if (
		!isRecord(row) ||
		Object.keys(row).length !== columns.length ||
		columns.some((key) => !Object.hasOwn(row, key))
	) {
		throw badRequest(`Invalid columns in ${table.name}`);
	}
	for (const key of columns) {
		const value = row[key];
		if (table.binary.includes(key)) {
			if (!isRecord(value) || Object.keys(value).length !== 1 || typeof value.$bytes !== "string") {
				throw badRequest(`Invalid binary column in ${table.name}`);
			}
			const bytes = Buffer.from(value.$bytes, "base64");
			if (bytes.toString("base64") !== value.$bytes) throw badRequest("Invalid base64");
			row[key] = bytes;
		} else if (value !== null && typeof value !== "string" && !Number.isFinite(value)) {
			throw badRequest(`Invalid value in ${table.name}`);
		}
	}
	if (table.primaryKey.some((key) => typeof row[key] !== "string"))
		throw badRequest("Invalid backup primary key");
	return row;
}

export async function* tableRows(archive: Archive, table: ArchiveTable) {
	const entry = archive.tables.get(table.name);
	const expected = archive.manifest.tables.find((info) => info.name === table.name);
	if (!entry || !expected) throw badRequest(`Missing table ${table.name}`);
	const hash = createHash("sha256");
	let rows = 0;
	let parts: Buffer[] = [];
	let length = 0;
	for await (const chunk of chunks(archive.zip, entry, archive.signal)) {
		hash.update(chunk);
		let start = 0;
		while (start < chunk.length) {
			checkCancelled(archive.signal);
			const newline = chunk.indexOf(10, start);
			const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
			length += part.length;
			if (length > MAX_LINE) throw badRequest("Backup row exceeds 64 MiB");
			if (newline < 0) {
				parts.push(part);
				break;
			}
			const line = parts.length ? Buffer.concat([...parts, part], length) : part;
			parts = [];
			length = 0;
			start = newline + 1;
			rows++;
			yield decodeRow(table, line);
		}
	}
	if (length !== 0) throw badRequest(`Unterminated backup row in ${table.name}`);
	if (hash.digest("hex") !== expected.sha256)
		throw badRequest(`SHA-256 mismatch for ${table.name}`);
	if (rows !== expected.rows) throw badRequest(`Row count mismatch for ${table.name}`);
}

export async function readBlob(archive: Archive, key: string, entry: Member, output?: Buffer) {
	const hash = createHash("sha256");
	let length = 0;
	for await (const chunk of chunks(archive.zip, entry, archive.signal)) {
		if (length + chunk.length > MAX_BLOB) throw badRequest("Backup blob exceeds 256 MiB");
		hash.update(chunk);
		if (output) chunk.copy(output, length);
		length += chunk.length;
	}
	if (hash.digest("hex") !== key) throw badRequest(`Blob SHA-256 mismatch for ${key}`);
	return length;
}

export function pictureMime(value: unknown): string {
	if (!isPictureMime(value))
		throw badRequest("Unsupported backup picture type. Expected JPEG, PNG or WebP.");
	return value;
}

async function verify(archive: Archive, layout: readonly ArchiveTable[]) {
	const { manifest, blobs, mime } = archive;
	for (const table of layout) {
		for await (const row of tableRows(archive, table)) {
			if (table.name !== "blob") continue;
			const key = String(row.sha256);
			assertSha256(key);
			if (mime.has(key)) throw badRequest("Duplicate blob row");
			mime.set(key, pictureMime(row.mime));
		}
	}
	const missing = new Set(manifest.missingBlobs);
	for (const key of missing) {
		if (!mime.has(key)) throw badRequest("Unknown missing blob");
	}
	// A database-only archive has neither image entries nor a missing list.
	if (blobs.size || missing.size) {
		for (const key of mime.keys()) {
			if (!blobs.has(key) && !missing.has(key)) throw badRequest("Unaccounted for blob");
		}
	}
	let bytes = 0;
	for (const [key, member] of blobs) {
		if (!mime.has(key)) throw badRequest("Unknown blob entry");
		bytes += await readBlob(archive, key, member);
	}
	if (bytes !== manifest.blobs.bytes) throw badRequest("Blob byte count mismatch");
}

// Keep one descriptor from verification through replay, even if the path is replaced.
async function openArchive(
	path: string,
	full: boolean,
	signal: AbortSignal | undefined,
	dialect: SqlDialect = "sqlite",
	maxRestoreBytes = DEFAULT_MAX_RESTORE_MB * 1024 ** 2,
): Promise<Archive> {
	checkCancelled(signal);
	let zip: ZipFile | undefined;
	try {
		zip = await openPromise(path, { autoClose: false, strictFileNames: true });
		const archive = await inspect(zip, full, dialect, maxRestoreBytes, signal);
		checkCancelled(signal);
		return archive;
	} catch (error) {
		zip?.close();
		checkCancelled(signal);
		if (error instanceof AppError) throw error;
		throw new AppError("bad_request", "Invalid or damaged backup archive", { cause: error });
	}
}

/** The caller owns the verified descriptor until restore, expiry or shutdown. */
export function openVerifiedBackup(
	path: string,
	signal?: AbortSignal,
	dialect?: SqlDialect,
	maxRestoreBytes?: number,
): Promise<Archive> {
	return openArchive(path, true, signal, dialect, maxRestoreBytes);
}

export async function readBackupManifest(zipPath: string): Promise<BackupManifest> {
	const archive = await openArchive(zipPath, false, undefined);
	archive.zip.close();
	return archive.manifest;
}

export async function verifyBackup(zipPath: string, signal?: AbortSignal): Promise<BackupManifest> {
	const archive = await openVerifiedBackup(zipPath, signal);
	archive.zip.close();
	return archive.manifest;
}
