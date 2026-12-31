import { createWriteStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openPromise } from "yauzl";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { backupInspectionSchema, personListSchema } from "../../shared/api.ts";
import type { DatabaseHandle } from "../db/connect.ts";
import {
	restoreInstallationBackup,
	schemaVersion,
	writeInstallationBackup,
} from "../domain/backup.ts";
import { searchKeysCurrent } from "../domain/search-keys.ts";
import { BACKUP_TABLES, restoreBackup } from "./index.ts";

const fixture = resolve("test/fixtures/backups/v0.1.0.zip");
let target: TestRuntime;
let stage: DatabaseHandle | undefined;

beforeEach(async () => {
	target = await createTestRuntime();
	stage = undefined;
	target.ctx.withStaging = (work) =>
		target.database.withStaging(async (handle) => {
			stage = handle;
			if (!handle.schema) {
				expect(dirname(dirname(handle.location))).toBe(target.dataDir);
				expect((await stat(handle.location)).mode & 0o777).toBe(0o600);
			}
			return work(handle);
		});
});

afterEach(async () => {
	try {
		if (stage?.schema) {
			const result = await sql`select 1 from pg_namespace where nspname = ${stage.schema}`.execute(
				target.ctx.db,
			);
			expect(result.rows).toEqual([]);
		}
		expect(
			(await readdir(target.dataDir)).filter((file) => file.startsWith("mn-restore-")),
		).toEqual([]);
	} finally {
		await target.dispose();
	}
});

async function checkContents() {
	const { db, blobs } = target.ctx;
	const zip = await openPromise(fixture);
	let count = 0;
	let bytes = 0;
	for await (const entry of zip.eachEntry()) {
		const content = await buffer(await zip.openReadStreamPromise(entry));
		if (entry.fileName.startsWith("blobs/")) {
			const key = entry.fileName.slice(6);
			const restored = await blobs.get(key);
			expect(restored.equals(content), key).toBe(true);
			count++;
			bytes += restored.length;
		} else if (entry.fileName === "data/card.ndjson") {
			const row = JSON.parse(content.toString().split("\n")[0] ?? "");
			expect(row.draft_json).toBeTruthy();
			const card = await db
				.selectFrom("card")
				.select(["draft_json", "import_draft_json"])
				.where("id", "=", row.id)
				.executeTakeFirstOrThrow();
			expect(card.draft_json).toBe(row.draft_json);
			expect(card.import_draft_json).toBeNull();
		} else if (entry.fileName === "data/face.ndjson") {
			const row = JSON.parse(content.toString().split("\n")[0] ?? "");
			const face = await db
				.selectFrom("face")
				.select("embedding")
				.where("id", "=", row.id)
				.executeTakeFirstOrThrow();
			expect(Buffer.from(face.embedding).toString("base64")).toBe(row.embedding.$bytes);
		}
	}
	const keys = new Set<string>();
	for await (const key of blobs.list()) keys.add(key);
	expect(keys.size).toBe(count);
	return { count, bytes };
}

it("upgrades the released v0.1.0 ZIP, serves its contacts and round-trips every table and image", async () => {
	const { ctx } = target;
	const { db } = ctx;
	const latest = schemaVersion(ctx.dialect);
	const report = await restoreBackup(ctx, fixture, { schemaVersion: latest });
	expect(stage?.dialect).toBe(ctx.dialect);
	expect(report.manifest.tables).toHaveLength(19);
	expect(await db.selectFrom("google_link").selectAll().execute()).toEqual([]);
	for (const { name } of BACKUP_TABLES) {
		const expected = report.manifest.tables.find((table) => table.name === name)?.rows ?? 0;
		const { count } = await db
			.selectFrom(name)
			.select(db.fn.countAll<number>().as("count"))
			.executeTakeFirstOrThrow();
		// The released backup predates the local search key marker.
		expect(count, name).toBe(expected + (name === "setting" ? 1 : 0));
		expect(report.rows[name]).toBe(expected);
	}
	expect(await searchKeysCurrent(db)).toBe(true);
	expect(report.blobsWritten).toBe(93);
	expect(await checkContents()).toEqual(report.manifest.blobs);
	const people = await db
		.selectFrom("person")
		.select(["name_local", "name_latin", "status", "merged_into"])
		.execute();
	expect(people).toContainEqual(
		expect.objectContaining({ name_local: "沐知嶼", name_latin: "Mira Chihyu Mu" }),
	);
	expect(people.filter((p) => p.status === "merged")).toMatchObject([
		{ name_local: "夏沐汐", merged_into: "01a2b536-e568-74d9-bd13-4f943df437e4" },
	]);
	expect(people.filter((p) => p.status === "archived")).toMatchObject([
		{ name_latin: "Nell Rivermere" },
	]);

	const client = await signedInApp(target);
	async function get(path: string) {
		const result = await client.request(path);
		expect(result.status, path).toBe(200);
		return result.json();
	}
	expect(personListSchema.parse(await get("/api/people")).total).toBe(10);
	for (const query of ["Mira", "沐知嶼", "沐知屿"]) {
		expect(await get(`/api/people?q=${encodeURIComponent(query)}`)).toMatchObject({
			items: [{ name: { local: "沐知嶼" } }],
		});
	}
	const card = "01a2b536-ec96-7190-9eef-9794a4aba0fe";
	expect(await get(`/api/cards/${card}`)).toMatchObject({ id: card, draft: expect.any(Object) });
	expect(await get("/api/review?status=open")).toMatchObject({
		items: expect.arrayContaining([expect.objectContaining({ status: "open" })]),
	});
	const identity = await db
		.selectFrom("identity")
		.selectAll()
		.orderBy("id")
		.executeTakeFirstOrThrow();
	const png = await client.request(
		`/api/people/${identity.person_id}/identities/${identity.id}/card.png`,
	);
	expect(png.status).toBe(200);
	expect(
		Buffer.from(await png.arrayBuffer())
			.subarray(0, 8)
			.toString("hex"),
	).toBe("89504e470d0a1a0a");

	const copy = await createTestRuntime();
	try {
		const path = join(target.dataDir, "latest.zip");
		const fresh = await writeInstallationBackup(ctx, createWriteStream(path));
		expect(fresh.schemaVersion).toBe(latest);
		using staging = vi.spyOn(copy.ctx, "withStaging");
		await restoreInstallationBackup(copy.ctx, path);
		expect(staging).not.toHaveBeenCalled();
		const again = await writeInstallationBackup(
			copy.ctx,
			createWriteStream(join(copy.dataDir, "copy.zip")),
		);
		expect(again.tables).toEqual(fresh.tables);
		expect(again.blobs).toEqual(report.manifest.blobs);
		expect(again.missingBlobs).toEqual([]);
	} finally {
		await copy.dispose();
	}
}, 180_000);

it("announces the upgrade on inspection without retaining a database until confirmation", async () => {
	const client = await signedInApp(target);
	const response = await client.request("/api/backup/inspect", {
		method: "POST",
		headers: { "Content-Type": "application/zip" },
		body: await readFile(fixture),
	});
	expect(response.status).toBe(200);
	expect(backupInspectionSchema.parse(await response.json())).toMatchObject({
		schemaVersion: "0001_initial",
		upgradeTo: schemaVersion(target.ctx.dialect),
	});
	expect(stage).toBeUndefined();
	expect((await target.ctx.blobs.list()[Symbol.asyncIterator]().next()).done).toBe(true);
});

it("cancels during live replay and removes the stage, partial rows and newly uploaded images", async () => {
	const controller = new AbortController();
	const { ctx } = target;
	const settings = await ctx.db.selectFrom("setting").selectAll().execute();
	await expect(
		restoreBackup(ctx, fixture, {
			schemaVersion: schemaVersion(ctx.dialect),
			signal: controller.signal,
			skipRow(table) {
				if (table === "face") controller.abort();
				return false;
			},
		}),
	).rejects.toMatchObject({ code: "bad_request", message: "Cancelled" });
	expect(stage?.dialect).toBe(ctx.dialect);
	for (const { name } of BACKUP_TABLES)
		expect(await ctx.db.selectFrom(name).selectAll().execute()).toEqual(
			name === "setting" ? settings : [],
		);
	expect((await ctx.blobs.list()[Symbol.asyncIterator]().next()).done).toBe(true);
});

it("drops staging after a failed insert and leaves pre-existing image files alone", async () => {
	const { ctx } = target;
	const zip = await openPromise(fixture);
	let existing: string | undefined;
	for await (const entry of zip.eachEntry()) {
		if (!entry.fileName.startsWith("blobs/")) continue;
		existing = entry.fileName.slice(6);
		await ctx.blobs.put(
			existing,
			await buffer(await zip.openReadStreamPromise(entry)),
			"image/jpeg",
		);
		break;
	}
	expect(existing).toBeDefined();
	await expect(
		restoreBackup(ctx, fixture, {
			schemaVersion: schemaVersion(ctx.dialect),
			skipRow: (table) => table === "tag",
		}),
	).rejects.toMatchObject({ code: "internal" });
	expect(stage?.dialect).toBe(ctx.dialect);
	expect(await ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
	const files = [];
	for await (const key of ctx.blobs.list()) files.push(key);
	expect(files).toEqual([existing]);
});
