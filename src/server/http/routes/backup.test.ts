import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { insertPhoto } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { ouyang } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { backupManifestSchema, restoreReportSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { createCard, getCard } from "../../domain/cards.ts";
import { getPerson, savePerson } from "../../domain/people.ts";
import { readSetting, saveAiSettings, writeSetting } from "../../domain/settings.ts";
import { listTags, seedDefaultTags } from "../../domain/tags.ts";

const at = "2026-12-26T18:03:00.000Z";
const inspect = "/api/backup/inspect";
const restore = "/api/backup/restore";
const zip = { "Content-Type": "application/zip" };
let source: TestRuntime;
let target: TestRuntime;
let client: TestClient;
let destination: TestClient;

function tempDirs() {
	return readdir(target.dataDir).then((names) =>
		names.filter((name) => name.startsWith("my-network-restore-")),
	);
}

beforeEach(async () => {
	source = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date(at) },
	);
	target = await createTestRuntime();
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
	await writeSetting(ctx.db, at, "preferences", { language: "en", defaultRegion: "US" });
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
	const before = await destination.request(inspect, { method: "POST", headers: zip, body: bytes });
	expect(before.status).toBe(200);
	const manifest = backupManifestSchema.parse(await before.json());
	expect(manifest.createdAt).toBe(at);
	expect(manifest.blobs.count).toBeGreaterThan(1);
	expect(await target.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
	expect(await tempDirs()).toEqual([]);

	const form = new FormData();
	form.set("other", "ignored");
	form.set("backup", new File([new Uint8Array(bytes)], "contacts.zip"));
	form.set("last", "ignored");
	const result = await destination.request(restore, { method: "POST", body: form });
	expect(result.status).toBe(200);
	expect(restoreReportSchema.parse(await result.json())).toMatchObject({
		rows: { person: 1, person_photo: 1, card: 1 },
		aiKeyCleared: true,
		createdAt: at,
		appVersion: manifest.appVersion,
		blobsWritten: manifest.blobs.count,
		blobsSkipped: 0,
		missingBlobs: 0,
	});
	const { db } = target.ctx;
	expect(await getPerson(db, saved.id)).toEqual(await getPerson(ctx.db, saved.id));
	expect(await getCard(db, card.id)).toEqual(await getCard(ctx.db, card.id));
	expect(await listTags(db)).toEqual(await listTags(ctx.db));
	expect(await readSetting(db, "preferences")).toEqual(await readSetting(ctx.db, "preferences"));
	expect(await readSetting(db, "ai")).toMatchObject({ model: "demo", apiKeyEncrypted: null });
	expect(await db.selectFrom("auth_secret").selectAll().execute()).toEqual(auth);
	for await (const key of ctx.blobs.list())
		expect(await target.ctx.blobs.get(key)).toEqual(await ctx.blobs.get(key));
	expect(
		(await destination.request(restore, { method: "POST", body: bytes, headers: zip })).status,
	).toBe(409);
	expect(await getPerson(db, saved.id)).toEqual(await getPerson(ctx.db, saved.id));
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
	expect(await response.json()).toMatchObject({ blobs: { count: 0, bytes: 0 }, missingBlobs: [] });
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

it("exempts only restore from the normal limit and counts the stream even without a length", async () => {
	const bytes = await (await client.request("/api/backup")).arrayBuffer();
	target.config.maxUploadBytes = 20;
	target.config.maxRestoreBytes = bytes.byteLength;
	destination = await signedInApp(target);
	const init = { method: "POST", headers: zip, body: bytes };
	expect((await destination.request(inspect, init)).status).toBe(413);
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
	const response = destination.request(restore, init);
	await writer.write(new Uint8Array(80));
	await expect
		.poll(async () => {
			const [dir] = await tempDirs();
			if (!dir) return null;
			const info = await stat(join(target.dataDir, dir, "backup.zip"));
			return [info.mode & 0o777, info.size];
		})
		.toEqual([0o600, 80]);
	await writer.write(new Uint8Array(30));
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
	const response = await client.request("/api/backup");
	const reader = response.body?.getReader();
	expect((await reader?.read())?.done).toBe(false);
	await reader?.cancel();
	expect(await source.ctx.db.selectFrom("card").select("id").execute()).toHaveLength(1);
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
