import { randomBytes } from "node:crypto";
import { WriteStream } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { arrayBuffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZipFile } from "yauzl";
import { ZipFile as ZipWriter } from "yazl";
import { insertPhoto } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { ouyang, wangDaming } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../../test/helpers/staging.ts";
import { backupInspectionSchema, restoreReportSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import * as archives from "../../backup/index.ts";
import * as backup from "../../domain/backup.ts";
import { createCard, getCard } from "../../domain/cards.ts";
import { getPerson, savePerson } from "../../domain/people.ts";
import { readSetting, saveAiSettings, writeSetting } from "../../domain/settings.ts";
import { createTag, listTags, seedDefaultTags } from "../../domain/tags.ts";

// Observe the promise started by the expiry timer, including the real filesystem work.
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return { ...fs, rm: vi.fn(fs.rm) };
});

const at = "2026-12-26T18:03:00.000Z";
const inspect = "/api/backup/inspect";
const restore = "/api/backup/restore";
const zip = { "Content-Type": "application/zip" };
let source: TestRuntime;
let target: TestRuntime;
let client: TestClient;
let destination: TestClient;

function byId(uploadId: string) {
	return destination.request(restore, {
		method: "POST",
		headers: { "Content-Type": "application/json; charset=utf-8" },
		body: JSON.stringify({ uploadId }),
	});
}

function tempDirs() {
	return readdir(target.dataDir).then((names) =>
		names.filter((name) => /^my-network-(restore|backup)-/.test(name)),
	);
}

beforeEach(async () => {
	source = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date(at) },
	);
	target = await createTestRuntime({}, { now: () => new Date(at) });
	vi.stubEnv("TMPDIR", target.dataDir);
	client = await signedInApp(source);
	destination = await signedInApp(target);
});
afterEach(async () => {
	vi.unstubAllEnvs();
	try {
		expect(await tempDirs()).toEqual([]);
	} finally {
		await Promise.all([source.dispose(), target.dispose()]);
	}
});

it("downloads, verifies without changing anything and restores an address book into a signed-in installation", async () => {
	const { ctx } = source;
	await seedDefaultTags(ctx.db, at);
	await seedDefaultTags(target.ctx.db, at);
	const saved = await savePerson(ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
	await insertPhoto(ctx, { personId: saved.id, shade: 45 });
	const card = await createCard(ctx, { front: await renderTestCard() });
	await writeSetting(ctx.db, at, "preferences", {
		showLocalNumbers: true,
		language: "en",
		defaultRegion: "US",
	});
	await saveAiSettings(ctx, { provider: "openai", model: "demo", apiKey: "source", baseUrl: null });
	const auth = await target.ctx.db.selectFrom("auth_secret").selectAll().execute();
	const response = await client.request("/api/backup?photos=1");
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Disposition")).toBe(
		'attachment; filename="my-network-backup-20261227-0203.zip"',
	);
	expect(response.headers.get("Content-Type")).toBe("application/zip");
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const bytes = await response.arrayBuffer();
	using reads = vi.spyOn(ZipFile.prototype, "openReadStreamLowLevel");
	const before = await destination.request(inspect, { method: "POST", headers: zip, body: bytes });
	expect(before.status).toBe(200);
	const manifest = backupInspectionSchema.parse(await before.json());
	expect(manifest.uploadId).toMatch(/^[A-Za-z0-9_-]{22}$/);
	expect(manifest.expiresAt).toBe("2026-12-26T18:33:00.000Z");
	expect(manifest.createdAt).toBe(at);
	expect(manifest.blobs.count).toBeGreaterThan(1);
	expect(await target.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
	const [dir] = await tempDirs();
	expect((await stat(join(target.dataDir, dir ?? "", "backup.zip"))).mode & 0o777).toBe(0o600);
	// Read the manifest once and each member once for verification, once for replay.
	const entries = manifest.tables.length + manifest.blobs.count;
	expect(reads).toHaveBeenCalledTimes(1 + entries);
	const result = await byId(manifest.uploadId);
	expect(reads).toHaveBeenCalledTimes(1 + 2 * entries);
	expect((await byId(manifest.uploadId)).status).toBe(404);
	expect(await tempDirs()).toEqual([]);
	expect(result.status).toBe(200);
	expect(restoreReportSchema.parse(await result.json())).toMatchObject({
		rows: { person: 1, person_photo: 1, card: 1 },
		aiKeyCleared: true,
		createdAt: at,
		appVersion: manifest.appVersion,
		picturesIncluded: true,
		blobsWritten: manifest.blobs.count,
		blobsSkipped: 0,
		missingBlobs: 0,
	});
	const { db } = target.ctx;
	expect(await getPerson(db, saved.id)).toEqual(await getPerson(ctx.db, saved.id));
	expect(await getCard(db, card.id)).toEqual(await getCard(ctx.db, card.id));
	expect(await listTags(db)).toEqual(await listTags(ctx.db));
	expect(await readSetting(db, "preferences")).toEqual({
		language: "en",
		defaultRegion: "US",
		showLocalNumbers: true,
	});
	expect(await readSetting(db, "ai")).toMatchObject({ model: "demo", apiKeyEncrypted: null });
	expect(await db.selectFrom("auth_secret").selectAll().execute()).toEqual(auth);
	for await (const key of ctx.blobs.list())
		expect(await target.ctx.blobs.get(key)).toEqual(await ctx.blobs.get(key));
});

it("still restores directly from a multipart upload with other fields", async () => {
	await insertPhoto(source.ctx, { shade: 43 });
	const bytes = await (await client.request("/api/backup")).arrayBuffer();
	const form = new FormData();
	form.set("other", "ignored");
	form.set("backup", new File([new Uint8Array(bytes)], "contacts.zip"));
	form.set("last", "ignored");
	using reads = vi.spyOn(ZipFile.prototype, "openReadStreamLowLevel");
	const result = await destination.request(restore, { method: "POST", body: form });
	expect(result.status).toBe(200);
	const report = restoreReportSchema.parse(await result.json());
	expect(report.blobsWritten).toBe(1);
	expect(reads).toHaveBeenCalledTimes(1 + 2 * (Object.keys(report.rows).length + 1));
});

it("inspects a database-only backup across split multipart delimiters", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	const bytes = await (await client.request("/api/backup?photos=0")).arrayBuffer();
	const form = new FormData();
	form.set("backup", new File([new Uint8Array(bytes)], "cards.zip"));
	const request = new Request("http://localhost", { method: "POST", body: form });
	const payload = Buffer.from(await request.arrayBuffer());
	const body = new ReadableStream({
		start(controller) {
			for (let i = 0; i < payload.length; i += 13) controller.enqueue(payload.subarray(i, i + 13));
			controller.close();
		},
	});
	const init = {
		method: "POST",
		body,
		duplex: "half" as const,
		headers: {
			"Content-Type": request.headers.get("content-type") ?? "",
			"Content-Length": String(payload.length),
		},
	};
	const response = await destination.request(inspect, init);
	expect(response.status).toBe(200);
	const manifest = backupInspectionSchema.parse(await response.json());
	expect(manifest).toMatchObject({ blobs: { count: 0, bytes: 0 }, missingBlobs: [] });
	const result = await byId(manifest.uploadId);
	expect(result.status).toBe(200);
	const report = restoreReportSchema.parse(await result.json());
	expect(report.rows.blob).toBeGreaterThan(0);
	expect(report).toMatchObject({ picturesIncluded: false, missingBlobs: report.rows.blob });
});

it("rejects damaged archives before changing settings, contacts or files", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	await seedDefaultTags(target.ctx.db, at);
	const tags = await listTags(target.ctx.db);
	const bytes = await (await client.request("/api/backup")).arrayBuffer();
	for (const path of [restore, inspect]) {
		const res = await destination.request(path, {
			method: "POST",
			headers: zip,
			body: bytes.slice(0, -15),
		});
		expect(res.status).toBe(400);
		expect(await tempDirs()).toEqual([]);
	}
	expect(await listTags(target.ctx.db)).toEqual(tags);
	expect(await target.ctx.db.selectFrom("card").selectAll().execute()).toEqual([]);
	expect((await target.ctx.blobs.list()[Symbol.asyncIterator]().next()).done).toBe(true);
});

it("returns the expansion limit before starting a ZIP download", async () => {
	source.config.maxRestoreBytes = 1024 ** 2;
	await source.ctx.db
		.insertInto("setting")
		.values({
			key: "long",
			value_json: JSON.stringify("a".repeat(4 * 1024 ** 2)),
			updated_at: at,
		})
		.execute();
	const setTimeout = vi.fn();
	const response = await client.app.request(
		"/api/backup?photos=0",
		{ headers: { Cookie: client.cookie } },
		{ incoming: { socket: { setTimeout } } },
	);
	expect(setTimeout).toHaveBeenCalledWith(0);
	expect(response.status).toBe(400);
	expect(response.headers.has("Content-Disposition")).toBe(false);
	expect(await response.json()).toMatchObject({
		error: {
			code: "bad_request",
			details: { reason: "backup_expanded_size", maxBytes: 4 * 1024 ** 2 },
		},
	});
	expect(await tempDirs()).toEqual([]);
});

it.each(["backup_expanded_size", "backup_compression_ratio"])(
	"rejects %s before inflating or writing any backup member",
	async (reason) => {
		// Exercise the reader independently of the writer, which now prevents
		// both failures. Each table fits the expansion cap on its own.
		const archive = new ZipWriter();
		const note =
			reason === "backup_expanded_size"
				? randomBytes(128 * 1024).toString("hex") + "a".repeat(2 * 1024 ** 2)
				: "a".repeat(512 * 1024);
		for (const table of ["person", "change_log"]) {
			archive.addBuffer(Buffer.from(`${JSON.stringify({ note })}\n`), `data/${table}.ndjson`);
		}
		archive.end();
		const bytes = await arrayBuffer(archive.outputStream);
		target.config.maxRestoreBytes = 1024 ** 2;
		expect(bytes.byteLength).toBeLessThan(target.config.maxRestoreBytes);
		using reads = vi.spyOn(ZipFile.prototype, "openReadStreamLowLevel");
		using writes = vi.spyOn(target.ctx.blobs, "put");
		for (const path of [inspect, restore]) {
			const res = await destination.request(path, { method: "POST", headers: zip, body: bytes });
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "bad_request", details: { reason } },
			});
			expect(await tempDirs()).toEqual([]);
		}
		expect(reads).not.toHaveBeenCalled();
		expect(writes).not.toHaveBeenCalled();
		expect(await target.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
	},
);

it("exempts only inspect and restore from the normal limit and counts the stream even without a length", async () => {
	const bytes = await (await client.request("/api/backup")).arrayBuffer();
	target.config.maxUploadBytes = 20;
	target.config.maxRestoreBytes = bytes.byteLength;
	destination = await signedInApp(target);
	const init = { method: "POST", headers: zip, body: bytes };
	const inspected = await destination.request(inspect, init);
	expect(inspected.status).toBe(200);
	expect((await byId(backupInspectionSchema.parse(await inspected.json()).uploadId)).status).toBe(
		200,
	);
	expect(
		(
			await destination.request(`${inspect}/extra`, {
				...init,
				headers: { ...zip, "Content-Length": String(bytes.byteLength) },
			})
		).status,
	).toBe(413);
	expect(
		(await destination.request(inspect, { ...init, body: new Uint8Array(bytes.byteLength + 1) }))
			.status,
	).toBe(413);
	expect((await destination.request(restore, init)).status).toBe(200);
	const response = await destination.request(restore, {
		...init,
		body: new Uint8Array(bytes.byteLength + 1),
	});
	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({
		error: { details: { maxBytes: bytes.byteLength } },
	});
});

it("writes a private temporary file and cleans it up when a later chunk exceeds the limit", async () => {
	target.config.maxRestoreBytes = 100;
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const init = { method: "POST", headers: zip, body: readable, duplex: "half" as const };
	// The request stream can accept a chunk before the file stream has written it.
	const write = WriteStream.prototype._write;
	using writes = vi.spyOn(WriteStream.prototype, "_write");
	const written = new Promise<void>((resolve, reject) => {
		writes.mockImplementationOnce(function (this: WriteStream, chunk, encoding, done) {
			write.call(this, chunk, encoding, (error) => {
				done(error);
				if (error) reject(error);
				else resolve();
			});
		});
	});
	const response = destination.request(restore, init);
	await writer.write(new Uint8Array(80));
	try {
		await written;
		const [dir] = await tempDirs();
		expect.assert(dir);
		const info = await stat(join(target.dataDir, dir, "backup.zip"));
		expect([info.mode & 0o777, info.size]).toEqual([0o600, 80]);
	} finally {
		await writer.write(new Uint8Array(30));
	}
	expect((await response).status).toBe(413);
});

it("rejects wrong media, missing, duplicate or truncated multipart fields and invalid queries", async () => {
	expect((await client.request("/api/backup?photos=yes")).status).toBe(400);
	expect((await destination.request(restore, { method: "POST", body: "text" })).status).toBe(415);
	const form = new FormData();
	form.set("file", "wrong");
	expect((await destination.request(restore, { method: "POST", body: form })).status).toBe(400);
	form.append("backup", "one");
	form.append("backup", "two");
	expect((await destination.request(restore, { method: "POST", body: form })).status).toBe(400);
	const headers = { "Content-Type": "multipart/form-data; boundary=part" };
	const body = '--part\r\nContent-Disposition: form-data; name="backup"\r\n\r\nzip';
	expect((await destination.request(restore, { method: "POST", headers, body })).status).toBe(400);
});

it("forbids even a write token on all three routes", async () => {
	const { token } = await createApiToken(source.ctx.db, at, { name: "writer", scope: "write" });
	for (const path of ["/api/backup", inspect, restore]) {
		const method = path === "/api/backup" ? "GET" : "POST";
		const response = await client.anonymous(path, {
			method,
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(403);
	}
});

it("releases the database when the browser cancels the download", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	using writing = vi.spyOn(backup, "writeInstallationBackup");
	const log = vi.spyOn(source.ctx.log, "error");
	const response = await client.request("/api/backup");
	const reader = response.body?.getReader();
	expect((await reader?.read())?.done).toBe(false);
	await reader?.cancel();
	expect(await source.ctx.db.selectFrom("card").select("id").execute()).toHaveLength(1);
	// Cancelling the reader does not join the producer's cleanup.
	expect(writing).toHaveBeenCalledOnce();
	await Promise.allSettled(writing.mock.results.map((result) => result.value));
	expect(await tempDirs()).toEqual([]);
	expect(log).not.toHaveBeenCalled();
});

it("cleans up a disconnected upload even when the next chunk never arrives", async () => {
	const controller = new AbortController();
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const response = destination.request(restore, {
		method: "POST",
		headers: zip,
		body: readable,
		duplex: "half",
		signal: controller.signal,
	});
	await writable.getWriter().write(new Uint8Array(50));
	controller.abort();
	expect((await response).status).toBe(400);
	expect(await tempDirs()).toEqual([]);
});

it("reports the corrupt source picture once when the download fails", async () => {
	const { ctx } = source;
	await insertPhoto(ctx, { shade: 27 });
	const { original_sha: key } = await ctx.db
		.selectFrom("person_photo")
		.select("original_sha")
		.executeTakeFirstOrThrow();
	await ctx.blobs.delete(key);
	await ctx.blobs.put(key, Buffer.from("damaged"), "image/jpeg");
	using writing = vi.spyOn(backup, "writeInstallationBackup");
	const log = vi.spyOn(ctx.log, "error");
	const response = await client.request("/api/backup");
	expect(response.status).toBe(200);
	await expect(response.arrayBuffer()).rejects.toThrow();
	await expect(writing.mock.results[0]?.value).rejects.toThrow(`Corrupt source blob ${key}`);
	expect(log).toHaveBeenCalledOnce();
	expect(log).toHaveBeenCalledWith("Backup download failed", {
		error: expect.objectContaining({ message: `Corrupt source blob ${key}` }),
	});
});

it("releases a large table snapshot before the first chunk and reports a later sweep", async () => {
	const { ctx } = source;
	const saved = await savePerson(ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
	await insertPhoto(ctx, { personId: saved.id, shade: 72 });
	const { original_sha: key } = await ctx.db
		.selectFrom("person_photo")
		.select("original_sha")
		.executeTakeFirstOrThrow();
	// Incompressible data fills the output buffers even with the reader paused.
	const value_json = JSON.stringify(randomBytes(1024 * 1024).toString("base64"));
	await ctx.db.insertInto("setting").values({ key: "large", value_json, updated_at: at }).execute();
	const reader = (await client.request("/api/backup")).body?.getReader();
	if (!reader) throw new Error("No download");
	const first = await reader.read();
	if (first.done) throw new Error("Empty download");
	const chunks = [first.value];
	try {
		const writing = savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
		await expect(writing).resolves.toHaveProperty("id");
		const [dir] = await tempDirs();
		const [file] = await readdir(join(target.dataDir, dir ?? ""));
		expect((await stat(join(target.dataDir, dir ?? "", file ?? ""))).mode & 0o777).toBe(0o600);
		await ctx.blobs.delete(key);
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			chunks.push(next.value);
		}
	} finally {
		await reader.cancel();
	}
	const result = await destination.request(restore, {
		method: "POST",
		headers: zip,
		body: Buffer.concat(chunks),
	});
	expect(result.status).toBe(200);
	expect(await result.json()).toMatchObject({
		rows: { person: 1 },
		missingBlobs: 1,
		blobsWritten: 0,
		picturesIncluded: true,
	});
	expect(await target.ctx.db.selectFrom("person").select("id").execute()).toEqual([
		{ id: saved.id },
	]);
	expect(
		(
			await target.ctx.db
				.selectFrom("setting")
				.select("value_json")
				.where("key", "=", "large")
				.executeTakeFirstOrThrow()
		).value_json,
	).toBe(value_json);
});

it("refuses uploads before reading the body and preserves unrelated people, settings and tags", async () => {
	await savePerson(source.ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
	const bytes = await (await client.request("/api/backup")).arrayBuffer();
	const { ctx } = target;
	const saved = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	await writeSetting(ctx.db, at, "preferences", {
		showLocalNumbers: true,
		language: "en",
		defaultRegion: "CA",
	});
	await createTag(ctx, { category: "custom", name: "Local only" }, "owner");
	const local = await getPerson(ctx.db, saved.id);
	const settings = await ctx.db.selectFrom("setting").selectAll().orderBy("key").execute();
	const tags = await listTags(ctx.db);
	for (const path of [inspect, restore]) {
		const pull = vi.fn((controller: ReadableStreamDefaultController) => {
			controller.enqueue(new Uint8Array(bytes));
			controller.close();
		});
		const body = new ReadableStream({ pull }, { highWaterMark: 0 });
		const res = await destination.request(path, {
			method: "POST",
			headers: zip,
			body,
			duplex: "half",
		});
		expect(res.status).toBe(409);
		expect(pull).not.toHaveBeenCalled();
	}
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([{ id: saved.id }]);
	expect(await getPerson(ctx.db, saved.id)).toEqual(local);
	expect(await ctx.db.selectFrom("setting").selectAll().orderBy("key").execute()).toEqual(settings);
	expect(await listTags(ctx.db)).toEqual(tags);
});

async function stage(expectedDirs = 1) {
	const body = await (await client.request("/api/backup")).arrayBuffer();
	const response = await destination.request(inspect, { method: "POST", headers: zip, body });
	expect(response.status).toBe(200);
	const { uploadId } = backupInspectionSchema.parse(await response.json());
	expect(await tempDirs()).toHaveLength(expectedDirs);
	return uploadId;
}

it("closes and removes the replaced inspection and explains a stale confirmation", async () => {
	using reads = vi.spyOn(ZipFile.prototype, "openReadStreamLowLevel");
	const first = await stage();
	const [dir] = await tempDirs();
	const archive = reads.mock.contexts[0];
	expect.assert(archive instanceof ZipFile);
	expect(archive.isOpen).toBe(true);
	destination = await signedInApp(target);
	const second = await stage();
	expect(archive.isOpen).toBe(false);
	expect(await tempDirs()).not.toContain(dir);
	const stale = await byId(first);
	expect(stale.status).toBe(404);
	expect(await stale.json()).toMatchObject({
		error: {
			code: "not_found",
			message: expect.stringContaining("newer inspection"),
			details: { reason: "backup_replaced" },
		},
	});
	expect((await byId(second)).status).toBe(200);
});

it("keeps the held inspection and releases the slot after failed verification", async () => {
	const first = await stage();
	const dirs = await tempDirs();
	const invalid = await destination.request(inspect, {
		method: "POST",
		headers: zip,
		body: "damaged",
	});
	expect(invalid.status).toBe(400);
	expect(await tempDirs()).toEqual(dirs);
	expect((await byId(first)).status).toBe(200);
	expect((await byId(await stage())).status).toBe(200);
});

async function startInspection(signal: AbortSignal) {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const response = destination.request(inspect, {
		method: "POST",
		headers: zip,
		body: readable,
		duplex: "half",
		signal,
	});
	await writable.getWriter().write(new Uint8Array(50));
	return { response };
}

it("refuses a concurrent inspection without reading or writing it and releases the slot on abort", async () => {
	const controller = new AbortController();
	const { response } = await startInspection(controller.signal);
	try {
		const dirs = await tempDirs();
		expect(dirs).toHaveLength(1);
		const pull = vi.fn((stream: ReadableStreamDefaultController) => stream.close());
		const other = await destination.request(inspect, {
			method: "POST",
			headers: zip,
			body: new ReadableStream({ pull }, { highWaterMark: 0 }),
			duplex: "half",
		});
		expect(other.status).toBe(409);
		expect(await other.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "backup_inspection_busy" } },
		});
		expect(pull).not.toHaveBeenCalled();
		expect(await tempDirs()).toEqual(dirs);
	} finally {
		controller.abort();
	}
	expect((await response).status).toBe(400);
	expect(await tempDirs()).toEqual([]);
	expect((await byId(await stage())).status).toBe(200);
});

it("cancels a stalled inspection and removes both uploads before closing storage", async () => {
	await stage();
	const { response } = await startInspection(new AbortController().signal);
	expect(await tempDirs()).toHaveLength(2);
	const close = target.database.close;
	using closing = vi.spyOn(target.database, "close").mockImplementation(async () => {
		expect(await tempDirs()).toEqual([]);
		await close();
	});
	await target.close();
	expect(closing).toHaveBeenCalled();
	expect((await response).status).toBe(400);
});

it("leaves a claimed archive open while a newer inspection succeeds", async () => {
	await insertPhoto(source.ctx, { shade: 68 });
	using reads = vi.spyOn(ZipFile.prototype, "openReadStreamLowLevel");
	const first = await stage();
	const archive = reads.mock.contexts[0];
	expect.assert(archive instanceof ZipFile);
	// Restore checks for existing people after claiming the file, before replay.
	const hold = new Hold(readsTable("person"));
	target.ctx.db = target.ctx.db.withPlugin(hold);
	const restoring = byId(first);
	try {
		await expect(Promise.race([hold.reached, restoring])).resolves.toBeUndefined();
		await stage(2);
		expect(archive.isOpen).toBe(true);
	} finally {
		hold.release();
	}
	expect((await restoring).status).toBe(200);
	expect(archive.isOpen).toBe(false);
	expect(await tempDirs()).toHaveLength(1);
	await target.close();
});

it("expires an inspected upload at thirty minutes using the runtime clock", async () => {
	const id = await stage();
	target.ctx.now = () => new Date("2026-12-26T18:33:00Z");
	expect((await byId(id)).status).toBe(404);
	expect(await tempDirs()).toEqual([]);
});

it("discards a pending inspection on runtime close", async () => {
	await stage();
	await target.close();
	expect(await tempDirs()).toEqual([]);
});

it("consumes an inspected file even if contacts arrived before restore", async () => {
	const id = await stage();
	await savePerson(target.ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	expect((await byId(id)).status).toBe(409);
	expect((await byId(id)).status).toBe(404);
	expect(await tempDirs()).toEqual([]);
});

it("removes expired inspections without waiting for another request", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const id = await stage();
		const [dir] = await tempDirs();
		expect.assert(dir);
		const remove = vi.mocked(rm).mockClear();
		target.ctx.now = () => new Date("2026-12-26T18:33:00Z");
		await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
		vi.useRealTimers();
		expect(remove).toHaveBeenCalledOnce();
		expect(remove).toHaveBeenCalledWith(join(target.dataDir, dir), expect.anything());
		await remove.mock.results[0]?.value;
		expect(await tempDirs()).toEqual([]);
		expect((await byId(id)).status).toBe(404);
	} finally {
		vi.useRealTimers();
	}
});

it.each([inspect, restore])("stops verification on disconnect at %s", async (path) => {
	const body = await (await client.request("/api/backup")).arrayBuffer();
	const controller = new AbortController();
	const open = ZipFile.prototype.openReadStreamLowLevel;
	using reads = vi
		.spyOn(ZipFile.prototype, "openReadStreamLowLevel")
		.mockImplementationOnce(function (this: ZipFile, ...args) {
			controller.abort();
			return open.apply(this, args);
		});
	const response = await destination.request(path, {
		method: "POST",
		headers: zip,
		body,
		signal: controller.signal,
	});
	expect(response.status).toBe(400);
	expect(reads).toHaveBeenCalledTimes(1);
	expect(await tempDirs()).toEqual([]);
});

it("validates and bounds the JSON restore request", async () => {
	const headers = { "Content-Type": "application/json" };
	for (const body of ["{", "{}", '{"uploadId":5}']) {
		expect((await destination.request(restore, { method: "POST", headers, body })).status).toBe(
			400,
		);
	}
	expect((await byId("unknown")).status).toBe(404);
	expect((await byId("x".repeat(4096))).status).toBe(413);
});

describe("backup request boundaries and inspection lifetime", () => {
	it("returns private download metadata without producing a body for HEAD", async () => {
		const response = await client.request("/api/backup", { method: "HEAD" });
		expect(response.status).toBe(200);
		expect(response.headers.get("content-disposition")).toContain(
			"my-network-backup-20261227-0203.zip",
		);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.body).toBeNull();
	});

	it("rejects missing media, missing bodies and over-limit declared lengths", async () => {
		target.config.maxRestoreBytes = 100;
		expect((await destination.request(inspect, { method: "POST" })).status).toBe(415);
		const empty = await destination.request(inspect, { method: "POST", headers: zip });
		expect(empty.status).toBe(400);
		expect(await empty.json()).toMatchObject({ error: { message: "A backup file is required" } });
		const oversized = await destination.request(restore, {
			method: "POST",
			headers: { ...zip, "Content-Length": "101" },
		});
		expect(oversized.status).toBe(413);
		expect(await oversized.json()).toMatchObject({ error: { details: { maxBytes: 100 } } });
	});

	it("rejects malformed multipart delimiters and headers before archive verification", async () => {
		for (const [boundary, body, message] of [
			["", "--part", "Invalid multipart boundary"],
			["a".repeat(71), "--part", "Invalid multipart boundary"],
			["part", "--other boundary", "Invalid multipart body"],
			["part", "junk\r\n--part--", "Invalid multipart body"],
			[
				"part",
				"--part\r\nContent-Type: application/zip\r\n\r\nzip",
				"Missing form-data disposition",
			],
			["part", `--part\r\n${"a".repeat(16385)}`, "Multipart headers too large"],
		] as const) {
			const res = await destination.request(inspect, {
				method: "POST",
				headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
				body,
			});
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ error: { message } });
			expect(await tempDirs()).toEqual([]);
		}
	});

	it("preserves a false boundary in the ZIP comment across chunks and ignores the epilogue", async () => {
		const bytes = Buffer.from(await (await client.request("/api/backup")).arrayBuffer());
		const comment = Buffer.from("\r\n--partX!inside");
		// The last two bytes of the ZIP end record are the comment length.
		bytes.writeUInt16LE(comment.length, bytes.length - 2);
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					Buffer.from('--part\r\nContent-Disposition: form-data; name="other"\r\n\r\nignored text'),
				);
				controller.enqueue(
					Buffer.from(
						'\r\n--partX!\r\n--part\r\nContent-Disposition: form-data; name="backup"\r\n\r\n',
					),
				);
				controller.enqueue(Buffer.concat([bytes, comment, Buffer.from("\r\n--part-")]));
				controller.enqueue(Buffer.from("-\r\n"));
				controller.enqueue(Buffer.from("epilogue"));
				controller.close();
			},
		});
		const response = await destination.request(restore, {
			method: "POST",
			headers: { "Content-Type": "multipart/form-data; boundary=part" },
			body,
			duplex: "half",
		});
		expect(response.status).toBe(200);
		expect(restoreReportSchema.parse(await response.json()).createdAt).toBe(at);
	});

	it("forgets expired replacement notices while retaining newer ones", async () => {
		const old = await stage();
		target.ctx.now = () => new Date("2026-12-26T18:13:00Z");
		const recent = await stage();
		await stage();
		target.ctx.now = () => new Date("2026-12-26T18:33:00Z");
		const last = await stage();
		expect(await (await byId(old)).json()).toMatchObject({
			error: { message: "Backup upload not found or expired" },
		});
		expect(await (await byId(recent)).json()).toMatchObject({
			error: { details: { reason: "backup_replaced" } },
		});
		expect((await byId(last)).status).toBe(200);
	});

	it("clears replacement notices even when the last upload has already been claimed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const old = await stage();
			expect((await byId(await stage())).status).toBe(200);
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
			expect(await (await byId(old)).json()).toMatchObject({
				error: { message: "Backup upload not found or expired" },
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("discards a verified upload cancelled before inspection and preserves the previous one", async () => {
		const previous = await stage();
		const body = await (await client.request("/api/backup")).arrayBuffer();
		const controller = new AbortController();
		const verify = archives.openVerifiedBackup;
		using verifying = vi
			.spyOn(archives, "openVerifiedBackup")
			.mockImplementationOnce(async (...args) => {
				const archive = await verify(...args);
				controller.abort();
				return archive;
			});
		const response = await destination.request(inspect, {
			method: "POST",
			headers: zip,
			body,
			signal: controller.signal,
		});
		expect(verifying).toHaveBeenCalledOnce();
		expect(response.status).toBe(400);
		expect(await tempDirs()).toHaveLength(1);
		expect((await byId(previous)).status).toBe(200);
	});

	it("rejects late inspections once shutdown has cancelled uploads", async () => {
		const close = target.database.close;
		let response: Response | undefined;
		using closing = vi.spyOn(target.database, "close").mockImplementation(async () => {
			try {
				response = await destination.request(inspect, {
					method: "POST",
					headers: zip,
					body: "late",
				});
			} finally {
				await close();
			}
		});
		await target.close();
		expect(closing).toHaveBeenCalledOnce();
		expect(response?.status).toBe(400);
		expect(await response?.json()).toMatchObject({ error: { message: "Backup upload cancelled" } });
	});
});
