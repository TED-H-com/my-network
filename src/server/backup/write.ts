import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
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

async function* encodeTable(
	tx: Tx,
	table: Table,
	info: BackupManifest["tables"][number],
	pending: Set<string> | undefined,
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
				pending?.add(row.sha256);
			}
			const line = Buffer.from(`${JSON.stringify(record)}\n`);
			if (line.length - 1 > MAX_LINE)
				throw new AppError("payload_too_large", "Backup row exceeds 64 MiB");
			hash.update(line);
			info.rows++;
			yield line;
		}
	}
	info.sha256 = hash.digest("hex");
}

// yazl keeps entry descriptors until the central directory is written. Feed each
// through a bounded stream so the descriptors never retain the image buffers.
async function addEntry(
	zip: ZipFile,
	name: string,
	data: AsyncIterable<Buffer> | Buffer,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const input = new PassThrough();
	// Two large, repetitive drafts can push even our own ZIP past the reader's
	// aggregate compression-ratio limit. Keep the card rows stored like the photos.
	zip.addReadStream(input, name, {
		compress: !name.startsWith("blobs/") && name !== "data/card.ndjson",
	});
	// A small entry can finish writing before yazl starts reading it.
	await Promise.all([
		finished(input, { signal, cleanup: true }),
		pipeline(Buffer.isBuffer(data) ? [data] : data, input, { signal }),
	]);
}

async function populate(
	source: BackupSource,
	zip: ZipFile,
	options: WriteOptions,
	signal: AbortSignal,
) {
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
	const pending = options.includeBlobs === false ? undefined : new Set<string>();
	// Only the local table file can apply backpressure while the snapshot is open.
	// Keep byte ranges so even a very large table need not fit in memory.
	const dir = await mkdtemp(join(tmpdir(), "my-network-backup-"));
	try {
		const path = join(dir, "tables.ndjson");
		const ranges: { name: string; start: number; end: number }[] = [];
		async function* snapshot(tx: Tx) {
			let end = 0;
			for (const table of BACKUP_TABLES) {
				// A staged database can still be at a pre-research migration.
				if (table.name === "card_research" && options.schemaVersion < "0013_card_research")
					continue;
				const start = end;
				const info = { name: table.name, rows: 0, sha256: "" };
				for await (const line of encodeTable(tx, table, info, pending, signal)) {
					end += line.length;
					yield line;
				}
				ranges.push({ name: table.name, start, end });
				manifest.tables.push(info);
			}
		}
		await source.withSnapshot((tx) =>
			pipeline(snapshot(tx), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal }),
		);
		for (const { name, start, end } of ranges) {
			signal.throwIfAborted();
			const data =
				end === start ? Buffer.alloc(0) : createReadStream(path, { start, end: end - 1, signal });
			await addEntry(zip, `data/${name}.ndjson`, data, signal);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	if (pending) {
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
			if (
				bytes.length > MAX_BLOB ||
				manifest.blobs.count + BACKUP_TABLES.length + 2 > MAX_ENTRIES
			) {
				throw new AppError("payload_too_large", "Backup exceeds ZIP entry limits");
			}
			if (sha256Hex(bytes) !== key) throw new AppError("internal", `Corrupt source blob ${key}`);
			await addEntry(zip, `blobs/${key}`, bytes, signal);
			pending.delete(key);
			manifest.blobs.count++;
			manifest.blobs.bytes += bytes.length;
		}
		manifest.missingBlobs = [...pending];
	}
	const json = Buffer.from(JSON.stringify(parseManifest(manifest)));
	if (json.length > MAX_MANIFEST)
		throw new AppError("payload_too_large", "Backup manifest too large");
	await addEntry(zip, "manifest.json", json, signal);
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
