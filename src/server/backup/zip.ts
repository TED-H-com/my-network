import type { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import type { Entry, ZipFile } from "yauzl";
import { AppError } from "../../shared/errors.ts";
import { checkCancelled } from "./format.ts";

// The native restore API keeps its original messages and details. Other
// readers can translate the structural failure without matching English text.
export class ZipError extends AppError {
	readonly issue: string;
	readonly facts: Record<string, number>;
	constructor(
		message: string,
		issue: string,
		facts: Record<string, number> = {},
		options: ConstructorParameters<typeof AppError>[2] = {},
	) {
		super("bad_request", message, options);
		this.issue = issue;
		this.facts = facts;
	}
}

export interface Member {
	offset: number;
	compressed: number;
	size: number;
	deflated: boolean;
	crc: number;
}

export async function locate(zip: ZipFile, entry: Entry, strictLocal = false): Promise<Member> {
	const header = await zip.readLocalFileHeaderPromise(entry);
	if (
		(strictLocal && (header.generalPurposeBitFlag & 1) !== 0) ||
		!header.fileName.equals(entry.fileNameRaw) ||
		header.compressionMethod !== entry.compressionMethod
	) {
		throw new ZipError("Inconsistent ZIP entry header", "header");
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

export async function* chunks(
	zip: ZipFile,
	member: Member,
	signal?: AbortSignal,
): AsyncGenerator<Buffer> {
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
	if (bytes !== size || crc !== member.crc)
		throw new ZipError("ZIP checksum or size mismatch", "checksum");
}

export const MAX_COMPRESSION_RATIO = 100;

export function restoreExpansionLimit(maxRestoreBytes: number) {
	return Math.min(Number.MAX_SAFE_INTEGER, 4 * maxRestoreBytes);
}
export function checkExpandedSize(expandedBytes: number, maxRestoreBytes: number) {
	checkExpansion(expandedBytes, restoreExpansionLimit(maxRestoreBytes));
}
function checkExpansion(expandedBytes: number, maxBytes: number) {
	if (!Number.isSafeInteger(expandedBytes) || expandedBytes > maxBytes) {
		throw new ZipError(
			`Total uncompressed backup size exceeds ${maxBytes} bytes. 備份解壓縮後的總大小超過上限 ${maxBytes} 位元組。`,
			"expanded",
			{ limit: maxBytes, size: expandedBytes },
			{
				details: {
					reason: "backup_expanded_size",
					maxBytes,
				},
			},
		);
	}
}

export async function inventory(
	zip: ZipFile,
	maxEntries: number,
	maxExpandedBytes: number,
	signal: AbortSignal | undefined,
	visit: (entry: Entry, name: string) => Promise<void>,
) {
	const names = new Set<string>();
	if (!Number.isSafeInteger(zip.entryCount) || zip.entryCount > maxEntries)
		throw new ZipError("Too many ZIP entries", "entries", {
			limit: maxEntries,
			size: zip.entryCount,
		});
	// Count every member before inflating even the manifest. yauzl enforces each
	// declared size again as it streams, including when we replay the archive.
	let expandedBytes = 0;
	let compressedBytes = 0;
	for await (const entry of zip.eachEntry()) {
		checkCancelled(signal);
		const name = entry.fileName;
		if (
			names.size >= maxEntries ||
			names.has(name) ||
			!entry.fileNameRaw.equals(Buffer.from(name)) ||
			entry.isEncrypted() ||
			![0, 8].includes(entry.compressionMethod)
		) {
			throw new ZipError("Duplicate or unsupported ZIP entry", "entry");
		}
		names.add(name);
		expandedBytes += entry.uncompressedSize;
		checkExpansion(expandedBytes, maxExpandedBytes);
		compressedBytes += entry.compressedSize;
		if (!Number.isSafeInteger(compressedBytes) || compressedBytes > zip.fileSize)
			throw new ZipError("Invalid compressed backup size", "compressed", {
				limit: zip.fileSize,
				size: compressedBytes,
			});
		await visit(entry, name);
	}
	if (expandedBytes > MAX_COMPRESSION_RATIO * compressedBytes) {
		throw new ZipError(
			`Backup compression ratio exceeds ${MAX_COMPRESSION_RATIO}:1. 備份的壓縮比超過上限 ${MAX_COMPRESSION_RATIO} 倍。`,
			"ratio",
			{ maxRatio: MAX_COMPRESSION_RATIO, limit: MAX_COMPRESSION_RATIO },
			{
				details: {
					reason: "backup_compression_ratio",
					maxRatio: MAX_COMPRESSION_RATIO,
				},
			},
		);
	}
	return { names, expandedBytes };
}
