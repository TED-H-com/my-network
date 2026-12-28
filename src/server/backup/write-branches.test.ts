import { createWriteStream } from "node:fs";
import { mkdir, truncate } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
import { beforeEach, expect, it } from "vitest";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { migrateToLatest, openSqlite, schemaVersion } from "../db/connect.ts";
import { MAX_BLOB, MAX_LINE, MAX_MANIFEST } from "./format.ts";
import { writeBackup } from "./index.ts";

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

it("refuses oversized encoded manifest metadata before finalizing the ZIP", async () => {
	await expect(save("\u0001".repeat(Math.ceil(MAX_MANIFEST / 6)))).rejects.toMatchObject({
		code: "payload_too_large",
		message: "Backup manifest too large",
	});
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
		message: "Backup exceeds ZIP entry limits",
	});
});
