import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { createDeflateRaw } from "node:zlib";
import type { ExpressionBuilder } from "kysely";
import { ZipFile } from "yazl";
import { AppError } from "../../shared/errors.ts";
import { blobIsReferenced } from "../blobs/references.ts";
import { assertSha256, sha256Hex } from "../blobs/store.ts";
import type { Database, Tx } from "../db/schema.ts";
import {
	type BackupManifest,
	type BackupSource,
	checkCancelled,
	MAX_BLOB,
	MAX_ENTRIES,
	MAX_LINE,
	MAX_MANIFEST,
	parseManifest,
	type WriteOptions,
} from "./format.ts";
import { BACKUP_COLUMNS, BACKUP_TABLES, type Table } from "./tables.ts";
import { checkExpandedSize, MAX_COMPRESSION_RATIO } from "./zip.ts";

export async function* tablePages(
	tx: Tx,
	table: Table,
	signal?: AbortSignal,
	referencedOnly = false,
) {
	const [first, second] = table.primaryKey;
	const a = tx.dynamic.ref(first);
	const b = second === undefined ? undefined : tx.dynamic.ref(second);
	let cursor: Record<string, unknown> | undefined;
	while (true) {
		signal?.throwIfAborted();
		let query = tx.selectFrom(table.name).selectAll().orderBy(a).limit(500);
		if (b) query = query.orderBy(b);
		if (referencedOnly && table.name === "blob") {
			// Image bytes no record shows any more (a deleted card's photo that has not been swept
			// yet) stay behind: a backup carries what the owner still has, not what they deleted.
			query = query.where((eb) => blobIsReferenced(tx, eb as ExpressionBuilder<Database, "blob">));
		}
		if (cursor) {
			const x = cursor[first];
			const y = second === undefined ? undefined : cursor[second];
			if (typeof x !== "string" || (b && typeof y !== "string")) {
				throw new AppError("internal", `Invalid primary key in ${table.name}`);
			}
			query =
				b && y !== undefined
					? query.where((eb) => eb.or([eb(a, ">", x), eb.and([eb(a, "=", x), eb(b, ">", y)])]))
					: query.where(a, ">", x);
		}
		const rows: Record<string, unknown>[] = await query.execute();
		yield rows;
		if (rows.length < 500) return;
		cursor = rows.at(-1);
	}
}

interface Pictures {
	keys: Set<string>;
	bytes: number;
}

async function* encodeTable(
	tx: Tx,
	table: Table,
	info: BackupManifest["tables"][number],
	pictures: Pictures | undefined,
	signal: AbortSignal,
) {
	const hash = createHash("sha256");
	for await (const page of tablePages(tx, table, signal, true)) {
		for (const row of page) {
			signal.throwIfAborted();
			const record: Record<string, unknown> = {};
			for (const key of BACKUP_COLUMNS[table.name]) {
				const value = row[key];
				if (table.binary.includes(key)) {
					if (!(value instanceof Uint8Array))
						throw new AppError("internal", "Invalid binary column");
					record[key] = { $bytes: Buffer.from(value).toString("base64") };
				} else {
					record[key] = value;
				}
			}
			if (table.name === "blob" && typeof row.sha256 === "string") {
				assertSha256(row.sha256);
				if (pictures) {
					const size = Number(row.size);
					pictures.keys.add(row.sha256);
					checkBlobSize(size);
					checkEntryCount(pictures.keys.size);
					// A damaged row must never subtract from the other pictures.
					pictures.bytes += Math.max(0, size);
				}
			}
			const line = Buffer.from(`${JSON.stringify(record)}\n`);
			if (line.length - 1 > MAX_LINE)
				throw new AppError("payload_too_large", "Backup row exceeds 64 MiB", {
					details: { reason: "backup_row_size", maxBytes: MAX_LINE },
				});
			hash.update(line);
			info.rows++;
			yield line;
		}
	}
	info.sha256 = hash.digest("hex");
}

// Measure raw DEFLATE on the same immutable bytes, with the same level and no
// intermediate flushes as yazl. Count the output without buffering a table.
const DEFLATE_LEVEL = 6;
async function deflatedSize(data: AsyncIterable<Buffer> | Buffer, signal: AbortSignal) {
	let size = 0;
	await pipeline(
		Buffer.isBuffer(data) ? [data] : data,
		createDeflateRaw({ level: DEFLATE_LEVEL }),
		async (chunks) => {
			for await (const chunk of chunks) size += chunk.length;
		},
		{ signal },
	);
	return size;
}

export function fitsCompressionLimit(expanded: number, compressed: number) {
	return expanded <= (MAX_COMPRESSION_RATIO - 1) * compressed;
}

function checkBlobSize(size: number) {
	if (size > MAX_BLOB)
		throw new AppError("payload_too_large", "Backup blob exceeds 256 MiB", {
			details: { reason: "backup_picture_size", maxBytes: MAX_BLOB },
		});
}

export function checkEntryCount(pictureCount: number) {
	if (pictureCount + BACKUP_TABLES.length + 1 > MAX_ENTRIES)
		throw new AppError("payload_too_large", `Backup exceeds ${MAX_ENTRIES} ZIP entries`, {
			details: { reason: "backup_entry_count", limit: MAX_ENTRIES },
		});
}

// The empty array already includes its brackets. Each validated key adds
// 64 ASCII digits, two quotes and (except for the first key) one comma.
// Even the first key removed saves more than both numeric fields can grow.
export function manifestSizeBound(emptyBytes: number, pictures: number) {
	const size = emptyBytes + Math.max(0, 67 * pictures - 1);
	if (size > MAX_MANIFEST)
		throw new AppError("payload_too_large", "Backup manifest exceeds 144 MiB", {
			details: { reason: "backup_manifest_size", maxBytes: MAX_MANIFEST },
		});
	return size;
}

async function prepareTables(
	source: BackupSource,
	options: WriteOptions,
	signal: AbortSignal,
	addEntry?: (
		name: string,
		size: number,
		read: () => AsyncIterable<Buffer> | Buffer,
		textBound: number,
	) => Promise<void>,
) {
	const { maxRestoreBytes } = source.config;
	const manifest: BackupManifest = {
		format: "my-network-backup",
		version: 1,
		appVersion: options.appVersion,
		createdAt: options.createdAt.toISOString(),
		schemaVersion: options.schemaVersion,
		tables: [],
		blobs: { count: 0, bytes: 0 },
		missingBlobs: [],
	};
	const pictures =
		options.includeBlobs === false ? undefined : { keys: new Set<string>(), bytes: 0 };
	// Only the local table file can apply backpressure while the snapshot is open.
	// Keep byte ranges so even a very large table need not fit in memory.
	const dir = await mkdtemp(join(tmpdir(), "my-network-backup-"));
	try {
		const path = join(dir, "tables.ndjson");
		const ranges: { name: string; start: number; end: number }[] = [];
		let tableBytes = 0;
		async function* snapshot(tx: Tx) {
			for (const table of BACKUP_TABLES) {
				// A staged database can still be at a pre-research migration.
				if (table.name === "card_research" && options.schemaVersion < "0013_card_research")
					continue;
				const start = tableBytes;
				const info = { name: table.name, rows: 0, sha256: "" };
				for await (const line of encodeTable(tx, table, info, pictures, signal)) {
					tableBytes += line.length;
					checkExpandedSize(tableBytes, maxRestoreBytes);
					yield line;
				}
				ranges.push({ name: table.name, start, end: tableBytes });
				manifest.tables.push(info);
			}
		}
		await source.withSnapshot((tx) =>
			pipeline(snapshot(tx), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal }),
		);
		// Reserve every referenced file AND every missing key before yazl can
		// send a header. addEntry still checks actual lengths during streaming.
		const manifestBytes = manifestSizeBound(
			Buffer.byteLength(JSON.stringify(manifest)),
			pictures?.keys.size ?? 0,
		);
		const textBound = tableBytes + manifestBytes;
		checkExpandedSize(textBound + (pictures?.bytes ?? 0), maxRestoreBytes);
		if (addEntry) {
			for (const { name, start, end } of ranges) {
				signal.throwIfAborted();
				await addEntry(
					`data/${name}.ndjson`,
					end - start,
					() =>
						end === start
							? Buffer.alloc(0)
							: createReadStream(path, { start, end: end - 1, signal }),
					textBound,
				);
			}
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	return { manifest, pictures };
}

export async function preflightBackup(source: BackupSource, options: WriteOptions) {
	checkCancelled(options.signal);
	await prepareTables(source, options, options.signal ?? new AbortController().signal);
}

async function populate(
	source: BackupSource,
	zip: ZipFile,
	options: WriteOptions,
	signal: AbortSignal,
) {
	const { maxRestoreBytes } = source.config;
	let expanded = 0;
	let compressedFloor = 0;
	async function addEntry(
		name: string,
		size: number,
		read: () => AsyncIterable<Buffer> | Buffer,
		textBound?: number,
	) {
		signal.throwIfAborted();
		expanded += size;
		checkExpandedSize(expanded, maxRestoreBytes);
		let compressionLevel = 0;
		let storedSize = size;
		if (!name.startsWith("blobs/")) {
			// Once all tables plus the largest manifest fit at 99:1 against earlier
			// compressed bytes alone, every remaining DEFLATE decision is certain.
			// Count zero for those entries. STORE pictures add equally to both totals.
			// Until then measure exactly: a later table may need the full credit.
			// The manifest comes last, so its exact prefix includes the actual pictures.
			const candidate = fitsCompressionLimit(textBound ?? expanded, compressedFloor)
				? 0
				: await deflatedSize(read(), signal);
			if (fitsCompressionLimit(expanded, compressedFloor + candidate)) {
				compressionLevel = DEFLATE_LEVEL;
				storedSize = candidate;
			}
		}
		compressedFloor += storedSize;
		// yazl retains descriptors until the central directory. Keep image buffers out of them.
		const input = new PassThrough();
		zip.addReadStream(input, name, { size, compressionLevel });
		const data = read();
		await Promise.all([
			finished(input, { signal, cleanup: true }),
			pipeline(Buffer.isBuffer(data) ? [data] : data, input, { signal }),
		]);
	}

	const { manifest, pictures } = await prepareTables(source, options, signal, addEntry);
	if (pictures) {
		const pending = pictures.keys;
		// Exactly the images the backed-up records refer to, in a stable order. Files in the store
		// that no record mentions are left out.
		for (const key of [...pending].sort()) {
			signal.throwIfAborted();
			let bytes: Buffer;
			try {
				bytes = await source.blobs.get(key);
			} catch (error) {
				if (error instanceof AppError && error.code === "not_found") continue;
				throw error;
			}
			checkBlobSize(bytes.length);
			if (sha256Hex(bytes) !== key) throw new AppError("internal", `Corrupt source blob ${key}`);
			await addEntry(`blobs/${key}`, bytes.length, () => bytes);
			pending.delete(key);
			manifest.blobs.count++;
			manifest.blobs.bytes += bytes.length;
		}
		manifest.missingBlobs = [...pending];
	}
	const json = Buffer.from(JSON.stringify(parseManifest(manifest)));
	await addEntry("manifest.json", json.length, () => json);
	zip.end();
	return manifest;
}

export async function writeBackup(
	source: BackupSource,
	output: NodeJS.WritableStream,
	options: WriteOptions,
): Promise<BackupManifest> {
	checkCancelled(options.signal);
	const zip = new ZipFile();
	const controller = new AbortController();
	const signal = options.signal
		? AbortSignal.any([controller.signal, options.signal])
		: controller.signal;
	zip.on("error", (error) => controller.abort(error));
	const writing = pipeline(zip.outputStream, output, { signal });
	const producing = populate(source, zip, options, signal);
	try {
		const [manifest] = await Promise.all([producing, writing]);
		return manifest;
	} catch (error) {
		controller.abort(error);
		await Promise.allSettled([producing, writing]);
		checkCancelled(options.signal);
		if (error instanceof AppError) throw error;
		throw new AppError("internal", "Could not write backup", { cause: signal.reason });
	}
}
