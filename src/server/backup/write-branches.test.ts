import { createWriteStream, WriteStream } from "node:fs";
import { mkdir, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
import { beforeEach, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { migrateToLatest, openSqlite, schemaVersion } from "../db/connect.ts";
import { MAX_BLOB, MAX_ENTRIES, MAX_LINE, MAX_MANIFEST } from "./format.ts";
import { BACKUP_TABLES, openVerifiedBackup, restoreBackup, writeBackup } from "./index.ts";
import { checkEntryCount, fitsCompressionLimit, manifestSizeBound } from "./write.ts";

let runtime: TestRuntime;
const at = "2026-12-27T00:00:00Z";
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	return () => runtime.dispose();
});
function save(appVersion = "0.1.0") {
	return writeBackup(runtime.ctx, createWriteStream(join(runtime.dataDir, "out.zip")), {
		appVersion,
		createdAt: new Date(at),
		schemaVersion: schemaVersion(runtime.ctx.dialect),
	});
}

// SQLite affinities permit damaged files with values the declared types would exclude.
it.for(["cursor", "embedding"])(
	"refuses a damaged SQLite %s before completing the backup",
	async (kind) => {
		const database = openSqlite(":memory:");
		try {
			await migrateToLatest(database);
			const ctx = { ...runtime.ctx, ...database };
			if (kind === "cursor") {
				// Binary keys sort after text, so this key ends the first full page.
				await sql`with recursive seq(i) as (select 1 union all select i+1 from seq where i<499)
insert into setting (key,value_json,updated_at) select cast(i as text),'true',${at} from seq`.execute(
					ctx.db,
				);
				await sql`insert into setting(key,value_json,updated_at) values (x'ff','true',${at})`.execute(
					ctx.db,
				);
			} else {
				await insertFace(ctx, embedding({ 0: 1 }));
				await sql`update face set embedding='unreadable'`.execute(ctx.db);
			}
			await expect(
				writeBackup(ctx, createWriteStream(join(runtime.dataDir, "out.zip")), {
					appVersion: "0.1.0",
					createdAt: new Date(at),
					schemaVersion: schemaVersion("sqlite"),
				}),
			).rejects.toMatchObject({
				code: "internal",
				message: kind === "cursor" ? "Invalid primary key in setting" : "Invalid binary column",
			});
		} finally {
			await database.close();
		}
	},
);

it("bounds the encoded row including JSON escapes at 64 MiB", async () => {
	// A control character in a damaged row expands to six ASCII bytes in the archive.
	await runtime.ctx.db
		.insertInto("setting")
		.values({
			key: "oversize",
			value_json: "\u0001".repeat(Math.ceil(MAX_LINE / 6)),
			updated_at: at,
		})
		.execute();
	await expect(save()).rejects.toMatchObject({
		code: "payload_too_large",
		message: "Backup row exceeds 64 MiB",
	});
});

it("bounds the all-missing manifest at exactly 144 MiB including quotes and commas", () => {
	const bytes =
		MAX_MANIFEST - Buffer.byteLength(JSON.stringify(["a".repeat(64), "b".repeat(64)])) + 2;
	expect(manifestSizeBound(bytes, 2)).toBe(MAX_MANIFEST);
	expect(manifestSizeBound(MAX_MANIFEST, 0)).toBe(MAX_MANIFEST);
	expect(() => manifestSizeBound(bytes + 1, 2)).toThrow("Backup manifest exceeds 144 MiB");
});

it("refuses oversized encoded manifest metadata before starting the ZIP", async () => {
	await expect(save("\u0001".repeat(Math.ceil(MAX_MANIFEST / 6)))).rejects.toMatchObject({
		code: "payload_too_large",
		message: "Backup manifest exceeds 144 MiB",
	});
	expect((await stat(join(runtime.dataDir, "out.zip"))).size).toBe(0);
});

async function picture() {
	const { ctx } = runtime;
	await insertPhoto(ctx, { shade: 84 });
	const { sha256: key } = await ctx.db
		.selectFrom("blob")
		.select("sha256")
		.executeTakeFirstOrThrow();
	return { key, path: join(ctx.blobs.location, key.slice(0, 2), key.slice(2, 4), key) };
}

it("reports an unreadable picture as a backup failure instead of listing it as missing", async () => {
	const { key, path } = await picture();
	await runtime.ctx.blobs.delete(key);
	await mkdir(path);
	await expect(save()).rejects.toMatchObject({
		code: "internal",
		message: "Could not write backup",
		cause: { code: "EISDIR" },
	});
});

it("rejects an oversized stored picture before comparing its digest", async () => {
	const { path } = await picture();
	await truncate(path, MAX_BLOB + 1);
	await expect(save()).rejects.toMatchObject({
		code: "payload_too_large",
		message: "Backup blob exceeds 256 MiB",
	});
});

it("allows 99:1 with a one-point margin and stores one byte beyond it", () => {
	expect(fitsCompressionLimit(9900, 100)).toBe(true);
	expect(fitsCompressionLimit(9901, 100)).toBe(false);
});

it("reserves an entry for the manifest and every table at the picture limit", () => {
	const pictures = MAX_ENTRIES - BACKUP_TABLES.length - 1;
	expect(() => checkEntryCount(pictures)).not.toThrow();
	expect(() => checkEntryCount(pictures + 1)).toThrow("Backup exceeds 2000000 ZIP entries");
});

it("excludes picture reservations for a database-only archive", async () => {
	await picture();
	await runtime.ctx.db
		.updateTable("blob")
		.set({ size: MAX_BLOB + 1 })
		.execute();
	runtime.config.maxRestoreBytes = 1024 ** 2;
	const manifest = await writeBackup(
		runtime.ctx,
		createWriteStream(join(runtime.dataDir, "out.zip")),
		{
			appVersion: "0.1.0",
			createdAt: new Date(at),
			schemaVersion: schemaVersion(runtime.ctx.dialect),
			includeBlobs: false,
		},
	);
	expect(manifest.blobs).toEqual({ count: 0, bytes: 0 });
	expect(manifest.missingBlobs).toEqual([]);
});

it("stops an oversized snapshot before starting any ZIP entries", async () => {
	runtime.config.maxRestoreBytes = 1024 ** 2;
	await runtime.ctx.db
		.insertInto("setting")
		.values({
			key: "oversize",
			value_json: JSON.stringify("a".repeat(4 * 1024 ** 2)),
			updated_at: at,
		})
		.execute();
	using entries = vi.spyOn(ZipFile.prototype, "addReadStream");
	using writes = vi.spyOn(WriteStream.prototype, "write");
	await expect(save()).rejects.toMatchObject({
		code: "bad_request",
		details: { reason: "backup_expanded_size", maxBytes: 4 * 1024 ** 2 },
	});
	expect(entries).not.toHaveBeenCalled();
	expect(writes).not.toHaveBeenCalled();
});

it("stops the stream if a restored row understates the actual picture length", async () => {
	await picture();
	const { ctx, dataDir } = runtime;
	// Restore verifies the file against its key and the manifest, but copies
	// the archived blob.size independently. Exercise that path with a bad row.
	await ctx.db.updateTable("blob").set({ size: 1 }).execute();
	await save();
	const file = join(dataDir, "out.zip");
	const archive = await openVerifiedBackup(file);
	const limit = archive.expandedBytes - 1;
	archive.zip.close();
	const target = await createTestRuntime();
	try {
		const schema = schemaVersion(target.ctx.dialect);
		await restoreBackup(target.ctx, file, { schemaVersion: schema });
		target.config.maxRestoreBytes = limit / 4;
		const output = join(target.dataDir, "partial.zip");
		await expect(
			writeBackup(target.ctx, createWriteStream(output), {
				appVersion: "0.1.0",
				createdAt: new Date(at),
				schemaVersion: schema,
			}),
		).rejects.toMatchObject({
			code: "bad_request",
			message: expect.stringContaining(`uncompressed backup size exceeds ${limit} bytes`),
			details: { reason: "backup_expanded_size", maxBytes: limit },
		});
		expect((await stat(output)).size).toBeGreaterThan(0);
		await expect(openVerifiedBackup(output)).rejects.toThrow();
	} finally {
		await target.dispose();
	}
});

it.each([
	[0, 0],
	[780, 6],
	[1600, 6],
] as const)(
	"preserves the manifest compression decision with %i setting values",
	async (count, level) => {
		await picture();
		// The tables alone fit against the first table. The repetitive manifest
		// needs STORE with no values, needs its own trial with 780, and fits
		// against the earlier tables alone with 1600.
		await runtime.ctx.db
			.insertInto("setting")
			.values({
				key: "test",
				value_json: JSON.stringify(Array.from({ length: count }, (_, i) => i)),
				updated_at: at,
			})
			.execute();
		using entries = vi.spyOn(ZipFile.prototype, "addReadStream");
		await save("a".repeat(256 * 1024));
		expect(entries).toHaveBeenCalledWith(
			expect.anything(),
			"manifest.json",
			expect.objectContaining({ compressionLevel: level }),
		);
		const archive = await openVerifiedBackup(join(runtime.dataDir, "out.zip"));
		archive.zip.close();
	},
);

it("counts the compressed size of earlier tables when deciding whether the next fits", async () => {
	// The first table fits. The second would only fit if we credited the first
	// at its uncompressed size or forgot the first table's expanded bytes.
	for (const [table, count] of [
		["person", 5],
		["organization", 11],
	] as const) {
		await runtime.ctx.db
			.insertInto(table)
			.columns(["id", "note", "created_at", "updated_at"])
			.expression(sql`with recursive seq(i) as (select 1 union all select i+1 from seq where i<${count})
				select cast(i as text),${"x".repeat(3900)},${at},${at} from seq`)
			.execute();
	}
	await save();
	const archive = await openVerifiedBackup(join(runtime.dataDir, "out.zip"));
	try {
		expect(archive.tables.get("person")?.deflated).toBe(true);
		expect(archive.tables.get("organization")?.deflated).toBe(false);
	} finally {
		archive.zip.close();
	}
});
