import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { openPromise } from "yauzl";
import { ZipFile } from "yazl";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { sha256Hex } from "../blobs/store.ts";
import { schemaVersion } from "../db/connect.ts";
import {
	BACKUP_TABLES,
	type BackupManifest,
	readBackupManifest,
	restoreBackup,
	verifyBackup,
	writeBackup,
} from "./index.ts";
import { BACKUP_COLUMNS } from "./tables.ts";

const options = {
	appVersion: "1",
	createdAt: new Date("2026-12-26T00:00:00Z"),
	schemaVersion: schemaVersion(TEST_DIALECT),
};
const contents = Buffer.from("bytes that must not reach the target");
const key = sha256Hex(contents);
const setting = "data/setting.ndjson";
const invalid = { code: "bad_request" };
let source: TestRuntime;
let path: string;
let manifest: BackupManifest;
const original = new Map<string, Buffer>();

beforeAll(async () => {
	source = await createTestRuntime();
	// Keep the damaged fixture a single setting row, as in the initial schema tests.
	await source.ctx.db.deleteFrom("setting").execute();
	path = join(source.dataDir, "damaged.zip");
	await source.ctx.db
		.insertInto("setting")
		.values({ key: "theme", value_json: '"light"', updated_at: options.createdAt.toISOString() })
		.execute();
	// An image a record refers to, so that the backup carries it.
	const at = options.createdAt.toISOString();
	await source.ctx.blobs.put(key, contents, "image/jpeg");
	await source.ctx.db
		.insertInto("blob")
		.values({
			sha256: key,
			size: contents.length,
			mime: "image/jpeg",
			width: null,
			height: null,
			created_at: at,
		})
		.execute();
	await source.ctx.db
		.insertInto("person_photo")
		.values({
			id: "photo",
			person_id: null,
			card_id: null,
			original_sha: key,
			thumb_sha: key,
			width: 1,
			height: 1,
			faces_model: "",
			created_at: at,
		})
		.execute();
	manifest = await writeBackup(source.ctx, createWriteStream(path), options);
	const zip = await openPromise(path);
	for await (const entry of zip.eachEntry()) {
		original.set(entry.fileName, await buffer(await zip.openReadStreamPromise(entry)));
	}
});
afterAll(async () => {
	await source.dispose();
});

// Rebuild the ZIP so its CRCs are valid even when its contents disagree with the manifest.
async function repack(files = new Map(original), duplicate?: string) {
	const zip = new ZipFile();
	const written = pipeline(zip.outputStream, createWriteStream(path));
	for (const [name, bytes] of files) {
		zip.addBuffer(bytes, name, { compress: false });
		if (name === duplicate) zip.addBuffer(bytes, name, { compress: false });
	}
	zip.end();
	await written;
}

function initialArchive() {
	const legacy = {
		...manifest,
		schemaVersion: "0001_initial",
		tables: structuredClone(manifest.tables).filter(
			(t) =>
				t.name !== "ai_usage" &&
				t.name !== "google_link" &&
				t.name !== "capture_key" &&
				t.name !== "card_research",
		),
	};
	const files = new Map(original);
	files.delete("data/ai_usage.ndjson");
	files.delete("data/google_link.ndjson");
	files.delete("data/capture_key.ndjson");
	files.delete("data/card_research.ndjson");
	return { files, legacy };
}

it("restores an initial-release archive with an empty AI ledger", async () => {
	const { files, legacy } = initialArchive();
	await repack(files.set("manifest.json", Buffer.from(JSON.stringify(legacy))));
	const target = await createTestRuntime();
	try {
		const result = await restoreBackup(target.ctx, path, options);
		expect(result.rows).toMatchObject({ ai_usage: 0, setting: 1, card_research: 0 });
	} finally {
		await target.dispose();
	}
});

it("upgrades a 0002 backup with an empty Google link table", async () => {
	const files = new Map(original);
	files.delete("data/google_link.ndjson");
	files.delete("data/capture_key.ndjson");
	files.delete("data/card_research.ndjson");
	const legacy = {
		...manifest,
		schemaVersion: "0002_ai_usage",
		tables: manifest.tables.filter(
			(t) => t.name !== "google_link" && t.name !== "capture_key" && t.name !== "card_research",
		),
	};
	await repack(files.set("manifest.json", Buffer.from(JSON.stringify(legacy))));
	const target = await createTestRuntime();
	try {
		expect((await restoreBackup(target.ctx, path, options)).rows.google_link).toBe(0);
	} finally {
		await target.dispose();
	}
});

async function changeManifest(change: (copy: BackupManifest) => void) {
	const copy = structuredClone(manifest);
	change(copy);
	await repack(new Map(original).set("manifest.json", Buffer.from(JSON.stringify(copy))));
}

async function expectRefusal(target: TestRuntime, error: object) {
	const settings = await target.ctx.db.selectFrom("setting").selectAll().execute();
	using stage = vi.spyOn(target.ctx, "withStaging");
	await expect(restoreBackup(target.ctx, path, options)).rejects.toMatchObject(error);
	expect(stage).not.toHaveBeenCalled();
	for (const { name } of BACKUP_TABLES)
		expect(await target.ctx.db.selectFrom(name).selectAll().execute()).toEqual(
			name === "setting" ? settings : [],
		);
	expect((await target.ctx.blobs.list()[Symbol.asyncIterator]().next()).done).toBe(true);
}

async function refused(error: object) {
	const target = await createTestRuntime();
	try {
		await expectRefusal(target, error);
	} finally {
		await target.dispose();
	}
}

it.each([
	["0099_future", "backup_newer"],
	["0001_unknown", "backup_unknown_schema"],
] as const)(
	"refuses schema %s before staging or writing anything",
	async (backupSchema, reason) => {
		await changeManifest((copy) => {
			copy.schemaVersion = backupSchema;
		});
		await refused({
			code: "conflict",
			details: { reason, backupSchema, installationSchema: options.schemaVersion },
		});
	},
);

it("rejects an initial manifest with the later ledger table", async () => {
	await changeManifest((copy) => {
		copy.schemaVersion = "0001_initial";
	});
	await refused({ ...invalid, message: expect.stringMatching(/table/) });
});

it("rejects a column absent from the historical schema even with a valid checksum", async () => {
	const { files, legacy } = initialArchive();
	const row = Buffer.from(
		JSON.stringify({ ...JSON.parse(files.get(setting)?.toString() ?? ""), future_column: 1 }) +
			"\n",
	);
	const info = legacy.tables.find((table) => table.name === "setting");
	if (!info) throw new Error("Missing setting");
	info.sha256 = sha256Hex(row);
	await repack(files.set(setting, row).set("manifest.json", Buffer.from(JSON.stringify(legacy))));
	await refused({ ...invalid, message: expect.stringMatching(/columns/) });
});

it("detects one changed table byte before touching the target, while inspection only reads metadata", async () => {
	const changed = Buffer.from(original.get(setting) ?? []);
	changed.write("r", changed.indexOf("light"));
	await repack(new Map(original).set(setting, changed));
	expect(await readBackupManifest(path)).toEqual(manifest);
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message: expect.stringMatching(/SHA-256 mismatch/),
	});
	const target = await createTestRuntime();
	try {
		const settings = await target.ctx.db.selectFrom("setting").selectAll().execute();
		await expect(restoreBackup(target.ctx, path, options)).rejects.toMatchObject(invalid);
		expect(await target.ctx.blobs.exists(key)).toBe(false);
		expect(await target.ctx.db.selectFrom("setting").selectAll().execute()).toEqual(settings);
	} finally {
		await target.dispose();
	}
});

it("checks each image against its content address", async () => {
	await repack(new Map(original).set(`blobs/${key}`, Buffer.alloc(contents.length)));
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message: expect.stringMatching(/Blob SHA-256/),
	});
});

it("rejects an unrecognized column even when the row hash matches", async () => {
	const row = Buffer.from('{"key":"theme","evil":0,"updated_at":"now"}\n');
	const copy = structuredClone(manifest);
	const info = copy.tables.find((table) => table.name === "setting");
	if (!info) throw new Error("Missing setting");
	info.sha256 = sha256Hex(row);
	await repack(
		new Map(original).set(setting, row).set("manifest.json", Buffer.from(JSON.stringify(copy))),
	);
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message: expect.stringMatching(/columns/),
	});
});

it("rejects wrong row counts and blob totals", async () => {
	await changeManifest((copy) => {
		for (const table of copy.tables) table.rows++;
	});
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message: expect.stringMatching(/Row count/),
	});
	await changeManifest((copy) => {
		copy.blobs.bytes++;
	});
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message: expect.stringMatching(/byte count/),
	});
});

it.each(["manifest.json", setting])("rejects missing %s", async (name) => {
	const files = new Map(original);
	files.delete(name);
	await repack(files);
	await expect(readBackupManifest(path)).rejects.toMatchObject(invalid);
	await expect(verifyBackup(path)).rejects.toMatchObject(invalid);
});

it("rejects an unknown manifest table", async () => {
	await changeManifest((copy) => {
		for (const table of copy.tables) if (table.name === "setting") table.name = "session";
	});
	await expect(readBackupManifest(path)).rejects.toMatchObject(invalid);
});

it("rejects an unlisted file and duplicate entries", async () => {
	await repack(new Map(original).set("data/session.ndjson", Buffer.alloc(0)));
	await expect(verifyBackup(path)).rejects.toMatchObject(invalid);
	await repack(new Map(original), setting);
	await expect(verifyBackup(path)).rejects.toMatchObject(invalid);
});

it.each(["../x/", "/tmp/", "data\\"])("rejects a ZIP path starting with %s", async (prefix) => {
	await repack();
	const bytes = await readFile(path);
	// yazl refuses unsafe paths. Change both local and central names in place.
	bytes.write(prefix, bytes.indexOf(setting));
	bytes.write(prefix, bytes.lastIndexOf(setting));
	await writeFile(path, bytes);
	await expect(verifyBackup(path)).rejects.toMatchObject(invalid);
});

it("rejects a truncated ZIP", async () => {
	await repack();
	await writeFile(path, (await readFile(path)).subarray(0, -15));
	await expect(verifyBackup(path)).rejects.toMatchObject(invalid);
});

it.each([
	{ pathName: setting, limit: 64 },
	{ pathName: "manifest.json", limit: 144 },
	{ pathName: `blobs/${key}`, limit: 256 },
])("enforces the $limit MiB limit on decompressed data", async ({ pathName, limit }) => {
	const zip = new ZipFile();
	const writing = pipeline(zip.outputStream, createWriteStream(path));
	const block = Buffer.alloc(1024 ** 2, 32);
	// Keep the ZIP below the aggregate ratio limit so the individual stream
	// limits still run. Hex contains no newline that could split the row.
	block.write(randomBytes(16 * 1024).toString("hex"));
	for (const [name, data] of original) {
		if (name === pathName) {
			const blocks = Array<Buffer>(limit).fill(block);
			blocks.push(Buffer.from("x"));
			zip.addReadStream(Readable.from(blocks), name, { compressionLevel: 1 });
		} else zip.addBuffer(data, name);
	}
	zip.end();
	await writing;
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message:
			pathName === "manifest.json"
				? "Backup manifest too large"
				: expect.stringContaining(`${limit} MiB`),
	});
});

it("rejects excess ZIP64 entries without allocating the declared index", async () => {
	const zip = new ZipFile();
	const writing = pipeline(zip.outputStream, createWriteStream(path));
	for (const [name, data] of original) zip.addBuffer(data, name);
	zip.end({ forceZip64Format: true, comment: "" });
	await writing;
	const bytes = await readFile(path);
	const offset = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
	expect(offset).toBeGreaterThan(0);
	bytes.writeBigUInt64LE(2_000_001n, offset + 24);
	bytes.writeBigUInt64LE(2_000_001n, offset + 32);
	await writeFile(path, bytes);
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message: "Too many ZIP entries",
	});
});

it("rejects extra picture bytes without a matching blob row before restore", async () => {
	const extra = Buffer.from("unlisted picture");
	const copy = structuredClone(manifest);
	copy.blobs.count++;
	copy.blobs.bytes += extra.length;
	await repack(
		new Map(original)
			.set(`blobs/${sha256Hex(extra)}`, extra)
			.set("manifest.json", Buffer.from(JSON.stringify(copy))),
	);
	await expect(verifyBackup(path)).rejects.toMatchObject({
		...invalid,
		message: "Unknown blob entry",
	});
});

it("honors cancellation before verification opens the archive", async () => {
	await expect(verifyBackup(path, AbortSignal.abort())).rejects.toMatchObject({
		...invalid,
		message: "Cancelled",
	});
});

it("rejects a local ZIP name that disagrees with the index", async () => {
	await repack();
	const bytes = await readFile(path);
	bytes.write("x", bytes.indexOf(setting));
	await writeFile(path, bytes);
	await refused({ ...invalid, message: "Inconsistent ZIP entry header" });
});

it("rejects a bad ZIP checksum even when manifest JSON still parses", async () => {
	await repack();
	const bytes = await readFile(path);
	const offset = bytes.indexOf('"appVersion":"1"');
	expect(offset).toBeGreaterThan(0);
	bytes.write("2", offset + '"appVersion":"'.length);
	await writeFile(path, bytes);
	await expect(readBackupManifest(path)).rejects.toMatchObject({
		...invalid,
		message: "ZIP checksum or size mismatch",
	});
});

it("rejects a stray file outside the table and picture directories", async () => {
	await repack(new Map(original).set("info.txt", Buffer.from("extra")));
	await expect(readBackupManifest(path)).rejects.toMatchObject({
		...invalid,
		message: "Invalid backup entry name",
	});
});

async function replaceRows(table: string, rows: unknown[]) {
	const copy = structuredClone(manifest);
	const entry = copy.tables.find((t) => t.name === table);
	if (!entry) throw new Error("Missing table");
	const data = Buffer.from(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
	entry.rows = rows.length;
	entry.sha256 = sha256Hex(data);
	await repack(
		new Map(original)
			.set(`data/${table}.ndjson`, data)
			.set("manifest.json", Buffer.from(JSON.stringify(copy))),
	);
}

it.each([
	["not encoded", "Invalid binary column in face"],
	[{ $bytes: "YQ" }, "Invalid base64"],
] as const)("rejects malformed face data %j before restoring", async (embedding, message) => {
	const row = Object.fromEntries(BACKUP_COLUMNS.face.map((key) => [key, null]));
	await replaceRows("face", [{ ...row, id: "portrait", embedding }]);
	await refused({ ...invalid, message });
});

it.each([
	[{ key: 42 }, "Invalid backup primary key"],
	[{ value_json: {} }, "Invalid value in setting"],
] as const)(
	"refuses invalid setting fields %j with a matching checksum",
	async (change, message) => {
		await replaceRows("setting", [
			{
				key: "theme",
				value_json: '"light"',
				updated_at: options.createdAt.toISOString(),
				...change,
			},
		]);
		await refused({ ...invalid, message });
	},
);

it("rejects an unterminated final setting", async () => {
	const row = original.get(setting);
	if (!row) throw new Error("Missing setting");
	await repack(new Map(original).set(setting, row.subarray(0, -1)));
	await refused({ ...invalid, message: "Unterminated backup row in setting" });
});

it("checks duplicate, missing and unaccounted picture keys before writing", async ({
	onTestFinished,
}) => {
	// Each refusal verifies every table and the blob store before we reuse the target.
	const target = await createTestRuntime();
	onTestFinished(() => target.dispose());
	const row = JSON.parse(original.get("data/blob.ndjson")?.toString() ?? "");
	const other = sha256Hex(Buffer.from("another picture"));
	await replaceRows("blob", [row, row]);
	await expectRefusal(target, { ...invalid, message: "Duplicate blob row" });
	await changeManifest((copy) => {
		copy.missingBlobs.push(other);
	});
	await expectRefusal(target, { ...invalid, message: "Unknown missing blob" });
	await replaceRows("blob", [row, { ...row, sha256: other }]);
	await expectRefusal(target, { ...invalid, message: "Unaccounted for blob" });
}, 90_000);
