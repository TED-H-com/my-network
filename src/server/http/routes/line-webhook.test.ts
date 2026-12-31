import { createHash, createHmac } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import SqliteDatabase from "better-sqlite3";
import { InsertQueryNode } from "kysely";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../../test/helpers/runtime.ts";
import { readsTable } from "../../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../../tools/mock-upstream/server.ts";
import {
	held,
	lineChannel,
	useMockUpstream as mockUpstream,
	testImage,
	waitFor,
} from "../../../../tools/mock-upstream/testkit.ts";
import { settingsSchema } from "../../../shared/api.ts";
import {
	lineLinkCodeSchema,
	lineUnlinkSchema,
	lineWebhookStatusSchema,
} from "../../../shared/line.ts";
import { createApiToken } from "../../auth/tokens.ts";
import * as transactions from "../../db/util.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../../domain/backup.ts";
import * as cardDomain from "../../domain/cards.ts";
import { deleteCard } from "../../domain/lifecycle.ts";
import { saveLineSettings } from "../../domain/line.ts";
import { createCardWork } from "../../domain/pipeline.ts";
import {
	readSetting,
	type StoredLine,
	saveAiSettings,
	writeSetting,
} from "../../domain/settings.ts";
import { claimJob, enqueueJob } from "../../jobs/queue.ts";
import { createJobWorker } from "../../jobs/worker.ts";
import { lineContent } from "../../line/transport.ts";
import { captureKey, issueCode, pictureHandler, pictureJob, unlink } from "../../line/webhook.ts";
import { createLogger } from "../../log.ts";
import { startServer } from "../../main.ts";
import { encryptSecret } from "../../secrets.ts";
import { isPublicRoute } from "../auth.ts";

const mock = mockUpstream();
const line = () => mock().control.line;
const route = "/api/line/webhook",
	settings = "/api/settings/line";
const codePath = `${settings}/link-code`,
	statusPath = `${settings}/webhook-status`,
	unlinkPath = `${settings}/link`;
const owner = `U${"1".repeat(32)}`,
	other = `U${"2".repeat(32)}`;
const channelId = "123",
	channelSecret = "test-secret";
const source = { type: "user", userId: owner };
const photoId = "private-picture-id";
const logs: string[] = [];
let runtime: TestRuntime, client: TestClient;
const ctx = () => runtime.ctx;
const stored = () => readSetting(ctx().db, "line");
const jobs = () => ctx().db.selectFrom("job").selectAll().where("kind", "=", pictureJob).execute();
const cards = () => ctx().db.selectFrom("card").selectAll().execute();
const replies = () => line().state.replies.flatMap((r) => r.messages.map((m) => m.text));
const paths = () => mock().control.requests.map((r) => r.path);
const now = () => ctx().now().toISOString();
const status = async () => {
	const body = JSON.parse(await (await client.request(statusPath)).text());
	expect(lineWebhookStatusSchema.parse(body)).toEqual(body);
	return body;
};
const issue = async () => {
	const r = await client.request(codePath, { method: "POST" });
	expect(r.status).toBe(200);
	const body = JSON.parse(await r.text());
	expect(lineLinkCodeSchema.parse(body)).toEqual(body);
	const { code, expiresAt } = body;
	expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
	expect(expiresAt).toBe(new Date(line().now + 600000).toISOString());
	expect(JSON.stringify(ctx().lineWebhook)).not.toContain(code);
	return String(code);
};
async function edit(patch: Partial<StoredLine>) {
	await writeSetting(ctx().db, now(), "line", { ...(await stored()), ...patch });
}
async function enable(userId: string | null = owner) {
	await saveLineSettings(ctx(), {
		channelId,
		channelSecret,
		enabled: true,
		webhook: { enabled: true },
		liff: { enabled: false, loginChannelId: "", liffId: "" },
		base: null,
	});
	if (userId) await edit({ webhook: { enabled: true, userId } });
}
beforeEach(async () => {
	logs.length = 0;
	lineChannel(mock(), channelId, channelSecret);
	runtime = await createTestRuntime(
		{ MYNETWORK_TEST_LINE_ORIGIN: mock().url, MYNETWORK_MAX_UPLOAD_MB: "1" },
		{ now: () => new Date(line().now), log: createLogger("debug", (s) => logs.push(s)) },
	);
	client = await signedInApp(runtime);
});
afterEach(async () => {
	await runtime.dispose();
	for (const hidden of [
		owner,
		other,
		photoId,
		channelSecret,
		"private-message",
		"private-reply",
		"x-line-signature",
		"webhookEventId",
		"destination",
	])
		expect(logs.join("")).not.toContain(hidden);
});

let sequence = 0;
function event(message: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	return {
		type: "message",
		mode: "active",
		timestamp: line().now,
		webhookEventId: `01J000000000000000${String(++sequence).padStart(8, "0")}`,
		deliveryContext: { isRedelivery: false },
		source,
		message,
		replyToken: line().issueReplyToken(),
		...extra,
	};
}
const text = (text: string, userId = owner) =>
	event(
		{ id: String(1000 + sequence), type: "text", text, quoteToken: "quote-text" },
		{ source: { type: "user", userId } },
	);
const image = (id = photoId, extra: Record<string, unknown> = {}) =>
	event({
		type: "image",
		id,
		quoteToken: "quote-image",
		contentProvider: { type: "line" },
		...extra,
	});
const file = (id: string, fileSize = 1) =>
	event({ type: "file", id, fileSize, fileName: "private-message.txt" });
const body = (events: unknown[] = [], destination = line().state.bot.userId) =>
	JSON.stringify({ destination, events });
const signature = (raw: string | Buffer) =>
	createHmac("sha256", channelSecret).update(raw).digest("base64");
function send(raw: string | Buffer, header: string | null = signature(raw)) {
	return client.anonymous(route, {
		method: "POST",
		body: typeof raw === "string" ? raw : new Uint8Array(raw),
		headers: header === null ? {} : { "x-line-signature": header },
	});
}
async function batch(...events: unknown[]) {
	const r = await send(body(events));
	expect(r.status).toBe(200);
	expect(await r.text()).toBe("");
	await ctx().lineWebhook.idle();
}
async function silence() {
	expect(paths()).toEqual([]);
	expect(await jobs()).toEqual([]);
	expect(await cards()).toEqual([]);
}
function pauseBody() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}
function stream(raw: string, wait?: Promise<void>, length?: number) {
	const bytes = Buffer.from(raw);
	const init = {
		method: "POST",
		duplex: "half" as const,
		headers: {
			"x-line-signature": signature(bytes),
			...(length !== undefined ? { "content-length": String(length) } : {}),
		},
		body: new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(bytes.subarray(0, 15));
				await wait;
				controller.enqueue(bytes.subarray(15));
				controller.close();
			},
		}),
	};
	return client.anonymous(route, init);
}
async function content(
	id = photoId,
	mime: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg",
) {
	const { bytes } = await testImage(mime);
	const item = { bytes: Buffer.from(bytes), contentType: mime };
	line().state.contents.set(id, item);
	return item;
}
async function drain() {
	const worker = createJobWorker(
		ctx(),
		{ [pictureJob]: pictureHandler(ctx()) },
		{ concurrency: 1, retryDelayMs: () => 0 },
	);
	try {
		await worker.idle();
	} finally {
		await worker.stop();
	}
}
async function capture() {
	const work = createCardWork(ctx());
	try {
		await work.start();
		await work.idle();
	} finally {
		await work.stop();
	}
}

it.each(["", "/app", "/old/../my%20network///"])(
	"delivers an empty verification to the advertised webhook with base path %s",
	async (prefix) => {
		runtime.config.publicUrl = `https://cards.example.test${prefix}`;
		client = await signedInApp(runtime);
		const { line: settings } = settingsSchema.parse(
			await (await client.request("/api/settings")).json(),
		);
		expect.assert(settings.webhookUrl);
		const endpoint = new URL(settings.webhookUrl).pathname;
		const raw = body();
		const post = (path: string) =>
			client.anonymous(path, {
				method: "POST",
				headers: { "x-line-signature": signature(raw) },
				body: raw,
			});
		expect((await post(endpoint)).status).toBe(prefix ? 404 : 401);
		await enable();
		await edit({
			liff: { enabled: true, loginChannelId: "456", liffId: "456-Abcd1234", userId: null },
		});
		expect((await post(endpoint)).status).toBe(200);
		expect((await post(route)).status).toBe(200);
		expect((await status()).counts).toEqual({ verified: 2 });
		expect((await post(`/other${route}`)).status).toBe(404);
		expect((await client.anonymous(endpoint)).status).toBe(prefix ? 404 : 401);
		await silence();
	},
);

it("matches unknown paths exactly when off, incomplete or unreadable, for anonymous and signed-in callers", async () => {
	async function compare() {
		const before = await stored();
		const raw = body([image()]).padEnd(130 * 1024);
		for (const call of [client.anonymous, client.request]) {
			const response = async (path: string) => {
				const r = await call(path, {
					method: "POST",
					headers: { "x-line-signature": signature(raw) },
					body: raw,
				});
				return [r.status, [...r.headers], await r.text()];
			};
			expect(await response(route)).toEqual(await response("/api/unknown"));
		}
		expect(await stored()).toEqual(before);
		expect((await status()).counts).toEqual({});
	}
	await compare();
	const oversized = { method: "POST", body: "x".repeat(1024 * 1024 + 1) };
	const unknown = await client.anonymous("/api/unknown", oversized);
	const disabled = await client.anonymous(route, oversized);
	expect(unknown.status).toBe(413);
	expect([disabled.status, await disabled.text()]).toEqual([unknown.status, await unknown.text()]);
	expect((await client.request(codePath, { method: "POST" })).status).toBe(409);
	await enable();
	const saved = await stored();
	for (const patch of [
		{ enabled: false },
		{ webhook: { enabled: false, userId: owner } },
		{ channelId: "" },
		{ channelSecretEncrypted: null },
		{ channelSecretEncrypted: "unreadable" },
		{ channelSecretEncrypted: encryptSecret(ctx().masterKey, "") },
	]) {
		await edit({ ...saved, ...patch });
		if ("channelId" in patch || "channelSecretEncrypted" in patch)
			expect((await client.request(codePath, { method: "POST" })).status).toBe(409);
		await compare();
	}
	await silence();
});

it("keeps all three settings routes owner-only and the public exception exact", async () => {
	expect(isPublicRoute("GET", route)).toBe(false);
	expect(isPublicRoute("POST", route)).toBe(true);
	expect(isPublicRoute("POST", route, false)).toBe(false);
	await enable();
	for (const scope of ["read", "write"] as const) {
		const { token } = await createApiToken(ctx().db, now(), { scope, name: scope });
		for (const [path, method] of [
			[codePath, "POST"],
			[statusPath, "GET"],
			[unlinkPath, "DELETE"],
		] as const) {
			expect((await client.anonymous(path, { method })).status).toBe(401);
			expect(
				(await client.anonymous(path, { method, headers: { Authorization: `Bearer ${token}` } }))
					.status,
			).toBe(403);
		}
	}
	for (const [path, method] of [
		[route, "GET"],
		[route, "PUT"],
		[`${route}/`, "POST"],
	] as const)
		expect((await client.anonymous(path, { method })).status).toBe(401);
	await silence();
});

it("verifies exact raw bytes before parsing and records only signed delivery time", async () => {
	await enable();
	const init = await status();
	expect(init).toEqual({
		since: now(),
		lastSignedAt: null,
		lastOutcome: null,
		counts: {},
		linkCodeWaiting: false,
		linkCodeExpiresAt: null,
	});
	expect((await client.anonymous(route, { method: "POST" })).status).toBe(401);
	const raw = body([image()]);
	const sig = signature(raw);
	for (const header of [
		null,
		"???",
		`${sig}!`,
		Buffer.alloc(31).toString("base64"),
		Buffer.alloc(33).toString("base64"),
		signature(`${raw} `),
	]) {
		const r = await send(raw, header);
		expect([r.status, await r.text()]).toEqual([401, ""]);
	}
	expect((await send("{", sig)).status).toBe(401);
	expect((await status()).lastSignedAt).toBeNull();
	expect((await send("{")).status).toBe(400);
	expect((await status()).lastSignedAt).toBe(now());
	line().now++;
	const changed = JSON.stringify({ events: [], destination: line().state.bot.userId }, null, 2);
	expect((await send(changed)).status).toBe(200);
	expect((await send(body())).status).toBe(200);
	expect(await status()).toMatchObject({
		lastSignedAt: now(),
		counts: { verified: 2, unsigned: 8, invalid: 1 },
		lastOutcome: "verified",
	});
	expect(logs.join("")).not.toContain(sig);
	await silence();
});

it("bounds chunked and declared bodies at 128 KiB and checks signatures across chunks", async () => {
	await enable();
	const raw = body().padEnd(128 * 1024);
	expect((await stream(raw)).status).toBe(200);
	expect((await stream(`${raw} `)).status).toBe(413);
	expect((await stream(`${raw} `, undefined, 5)).status).toBe(413);
	expect((await stream(raw, undefined, raw.length + 1)).status).toBe(413);
	expect((await send(`${raw} `)).status).toBe(413);
	expect((await send(raw)).status).toBe(200);
	await silence();
});

it("rejects malformed UTF-8, schemas and 101 events before any event takes effect", async () => {
	await enable();
	const invalid = Buffer.concat([
		Buffer.from('{"events":[],"destination":"'),
		Buffer.from([255]),
		Buffer.from('"}'),
	]);
	for (const raw of [
		invalid,
		"{}",
		'{"events":[]}',
		body([{}]),
		body([{ ...image(), type: "" }]),
		body([{ ...image(), timestamp: 1.5 }]),
		body([{ ...image(), webhookEventId: "" }]),
		body([{ ...image(), deliveryContext: {} }]),
		body([{ ...image(), source: { type: "user", userId: "" } }]),
		body([{ ...image(), replyToken: "" }]),
		body([event({ type: "", id: "x" })]),
		body([image("x", { imageSet: { id: "bad", index: 0 } })]),
		body([image("x", { imageSet: { id: "", index: 1, total: 2 } })]),
		body([], ""),
		body([image(), event({ id: "x", type: "image" })]),
		body([event({ type: "text", id: "x" })]),
		body([event({ type: "file", id: "x", fileName: "test.jpeg" })]),
		body([image("y", { imageSet: { index: 1, total: 2 } })]),
		body([file("x", -1)]),
		body([image("../x")]),
		body([image("a", { imageSet: { id: "bad", total: 0 } })]),
		body([{ ...image(), message: undefined }]),
		body([{ ...image(), mode: "bad" }]),
	])
		expect((await send(raw)).status).toBe(400);
	const events = Array.from({ length: 100 }, () => text("private-message", other));
	await batch(...events);
	expect((await send(body([...events, image()]))).status).toBe(400);
	expect((await status()).counts.ignored).toBe(100);
	await silence();
});

it("reserves four slots before reading and releases them after concurrent requests", async () => {
	await enable();
	const { promise, resolve } = pauseBody();
	const pending = Array.from({ length: 4 }, () => stream(body(), promise));
	try {
		await waitFor(() => ctx().lineWebhook.active === 4);
		expect((await send(body())).status).toBe(503);
	} finally {
		resolve();
	}
	expect((await Promise.all(pending)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
	await batch();
	expect(ctx().lineWebhook.active).toBe(0);
	expect((await status()).counts.busy).toBe(1);
});

it("checks the stored destination and rechecks credentials inside the writer transaction", async () => {
	await enable();
	const saved = await stored();
	await edit({ bot: line().state.bot });
	expect((await send(body([image()], other))).status).toBe(200);
	expect((await status()).lastOutcome).toBe("destination");
	for (const change of [
		{ enabled: false },
		{ channelId: "999" },
		{ channelSecretEncrypted: encryptSecret(ctx().masterKey, "new") },
	]) {
		const { promise, resolve } = pauseBody();
		const pending = stream(body([image()]), promise);
		await waitFor(() => ctx().lineWebhook.active === 1);
		await edit(change);
		resolve();
		expect((await pending).status).toBe(200);
		await edit(saved);
	}
	expect((await status()).counts.disabled).toBe(3);
	await silence();
});

it("links just once with surrounding spaces, case and a middle hyphen and unlinks without editing the version", async () => {
	await enable(null);
	const before = await stored();
	const code = await issue();
	expect(await status()).toMatchObject({
		linkCodeWaiting: true,
		linkCodeExpiresAt: new Date(line().now + 600000).toISOString(),
	});
	expect(JSON.stringify(await status())).not.toContain(code);
	await batch(
		{ ...text(code), source: { ...source, type: "group", groupId: `C${"3".repeat(32)}` } },
		{ ...text(code), mode: "standby" },
		text(`${code.slice(0, 2)}-${code.slice(2)}`),
		text(`${code}-`),
		text(`${code.slice(0, 4)}--${code.slice(4)}`),
	);
	await silence();
	line().now += 599999;
	await batch(text(`  ${code.slice(0, 4)}-${code.slice(4)}  `.toLowerCase()));
	expect(await stored()).toEqual({ ...before, webhook: { enabled: true, userId: owner } });
	await batch(text(code, other));
	expect(replies()).toEqual(["你的 LINE 帳號已連結到「我的人脈」。"]);
	expect((await status()).linkCodeWaiting).toBe(false);
	expect(logs.join("")).not.toContain(code);
	await issue();
	const notices: string[] = [];
	const stop = ctx().events.subscribe((e) => notices.push(e.type));
	const unlinked = await client.request(unlinkPath, { method: "DELETE" });
	expect(unlinked.status).toBe(200);
	const answer = JSON.parse(await unlinked.text());
	expect(lineUnlinkSchema.parse(answer)).toEqual(answer);
	stop();
	expect(notices).toEqual(["system"]);
	expect(await stored()).toEqual(before);
	expect((await status()).linkCodeWaiting).toBe(false);
});
it("expires codes after ten minutes, replacement, twenty wrong texts across senders or a restart", async () => {
	await enable(null);
	const first = await issue(),
		next = await issue();
	await batch(text(first));
	expect((await stored()).webhook.userId).toBeNull();
	line().now += 600000;
	await batch(text(next));
	expect((await status()).linkCodeWaiting).toBe(false);
	const code = await issue();
	await batch(...Array.from({ length: 19 }, (_, i) => text("00000000", i % 2 ? owner : other)));
	expect((await status()).linkCodeWaiting).toBe(true);
	await batch(text("00000000"), text(code));
	expect((await status()).linkCodeWaiting).toBe(false);
	const final = await issue();
	runtime = await runtime.reopen();
	client = await signedInApp(runtime);
	expect((await status()).counts).toEqual({});
	await batch(text(final));
	expect((await stored()).webhook.userId).toBeNull();
	await silence();
});
it("counts a code for a different channel as a wrong attempt", async () => {
	await enable(null);
	const code = await issue();
	await batch(...Array.from({ length: 19 }, () => text("wrong")));
	await edit({ channelId: "321" });
	await batch(text(code));
	expect((await stored()).webhook.userId).toBeNull();
	expect((await status()).linkCodeWaiting).toBe(false);
	await silence();
});
it("ignores unlinked users, strangers, groups, rooms, passive events and external providers in silence", async () => {
	await enable(null);
	await batch(image(), text("private-message"));
	await enable();
	await batch(
		{ ...image(), source: { ...source, userId: other } },
		text("private-message", other),
		{ ...image(), source: { type: "user" } },
		{ ...image(), source: { ...source, type: "group", groupId: `C${"3".repeat(32)}` } },
		{ ...image(), source: { ...source, type: "room", roomId: `R${"4".repeat(32)}` } },
		{ ...image(), mode: "standby" },
		{ ...image(), type: "follow", message: undefined, follow: { isUnblocked: false } },
		{ ...image(), type: "postback", message: undefined, postback: { data: "photo" } },
		{ ...image(), type: "unfollow", message: undefined, replyToken: undefined },
		// Only a message event is handled, whatever else an event carries.
		{ ...image(), type: "postback", postback: { data: "photo" } },
		image("external", {
			contentProvider: {
				type: "external",
				originalContentUrl: `${mock().url}/never`,
				previewImageUrl: `${mock().url}/preview`,
			},
		}),
	);
	expect((await status()).counts).toEqual({ ignored: 13 });
	await silence();
});
it("uses only fixed prompts in the installation language", async () => {
	await enable();
	await batch(text("private-message"));
	await writeSetting(ctx().db, now(), "preferences", {
		language: "en",
		defaultRegion: "TW",
		showLocalNumbers: false,
	});
	await batch(
		event({ id: "11", type: "audio", contentProvider: { type: "line" } }),
		event({
			id: "12",
			type: "sticker",
			packageId: "1",
			stickerId: "2",
			stickerResourceType: "STATIC",
			quoteToken: "quote-sticker",
		}),
	);
	expect(replies()).toEqual([
		"請傳送名片照片。",
		"Send a photo of a business card.",
		"Send a photo of a business card.",
	]);
	expect(await jobs()).toEqual([]);
});

it("commits a minimal job before acknowledgement, then captures a front-only unread draft as LINE", async () => {
	await enable();
	await content();
	const picture = { ...image(), replyToken: line().issueReplyToken("private-reply") };
	await batch(picture);
	expect(paths()).toEqual([]);
	const [queued] = await jobs();
	const keyed = (purpose: string, id: string) =>
		createHmac("sha256", ctx().masterKey)
			.update(JSON.stringify(["line", purpose, channelId, id]))
			.digest("hex");
	expect(queued).toMatchObject({
		status: "queued",
		attempts: 0,
		max_attempts: 3,
		dedupe_key: `line.picture:${keyed("event", picture.webhookEventId)}`,
	});
	expect(JSON.parse(queued?.payload_json ?? "")).toEqual({
		type: "image",
		fileSize: null,
		messageId: photoId,
		timestamp: line().now,
		count: 1,
		replyTokenEncrypted: expect.stringMatching(/^v1\./),
		binding: keyed("sender", owner),
	});
	for (const hidden of [owner, channelSecret, picture.replyToken, picture.webhookEventId])
		expect(JSON.stringify(queued)).not.toContain(hidden);
	// Check the LINE insert before preparation can replace its empty draft key.
	await drain();
	expect(await cards()).toMatchObject([{ search_text: "", process_status: "queued" }]);
	await capture();
	const [card] = await cards();
	expect(card).toMatchObject({
		status: "draft",
		process_status: "ready",
		search_text: "",
		extraction_status: "skipped",
		received_date: null,
		occasion: "",
		note: "",
		introducer_text: "",
		introducer_person_id: null,
		client_key: `line:${createHash("sha256")
			.update(JSON.stringify(["line", "capture", channelId, photoId]))
			.digest("hex")}`,
	});
	expect(
		await ctx().db.selectFrom("card_image").select(["side", "original_sha"]).execute(),
	).toEqual([{ side: "front", original_sha: expect.any(String) }]);
	expect(
		await ctx()
			.db.selectFrom("change_log")
			.select(["actor", "action"])
			.where("entity_id", "=", card?.id ?? "")
			.execute(),
	).toContainEqual({ actor: "LINE", action: "create" });
	expect(replies()).toEqual(["已收到 1 張照片，請到「我的人脈」查看。"]);
	expect(paths()).toEqual([
		"/oauth2/v3/token",
		`/v2/bot/message/${photoId}/content`,
		"/v2/bot/message/reply",
	]);
	expect((await status()).counts).toEqual({ queued: 1, created: 1 });
});
it("saves a set as three cards with a single last-index reply and suppresses ambiguous receipts", async () => {
	await enable();
	await writeSetting(ctx().db, now(), "preferences", {
		language: "en",
		defaultRegion: "TW",
		showLocalNumbers: false,
	});
	const pictures = [1, 2, 3].map((index) =>
		image(String(index), { imageSet: { id: "set", index, total: 3 } }),
	);
	for (const p of pictures) await content(String(p.message.id));
	await batch(...pictures);
	await drain();
	expect(await cards()).toHaveLength(3);
	expect(replies()).toEqual(["Received 3 pictures. They are waiting in My Network."]);
	expect(line().state.replies[0]?.replyToken).toBe(pictures[2]?.replyToken);
	await content("no-index");
	await batch(image("no-index", { imageSet: { id: "other" } }));
	await drain();
	expect(await cards()).toHaveLength(4);
	expect(replies()).toHaveLength(1);
	expect((await status()).counts.reply_failed).toBeUndefined();
});
it("accepts PNG and WebP files by content at the byte limit and refuses oversized declarations before download", async () => {
	await enable();
	const limit = 1024 * 1024;
	const png = await content("png", "image/png");
	line().state.contents.set("png", {
		...png,
		bytes: Buffer.concat([png.bytes, Buffer.alloc(limit - png.bytes.length)]),
		gzip: true,
	});
	await content("webp", "image/webp");
	await batch(file("png", limit), file("webp"), file("large", limit + 1));
	expect(await jobs()).toHaveLength(2);
	await drain();
	expect(await cards()).toHaveLength(2);
	expect(replies()).toHaveLength(2);
	expect(paths()).not.toContain("/v2/bot/message/large/content");
	expect((await status()).counts.file_too_large).toBe(1);
});
it("accepts a picture whatever media type LINE names for its content", async () => {
	await enable();
	for (const [id, contentType] of [
		["generic", "application/octet-stream"],
		["text", "text/plain"],
	] as const)
		line().state.contents.set(id, { ...(await content(id, "image/png")), contentType });
	await batch(file("generic"), image("text"));
	await drain();
	expect((await jobs()).map((j) => j.status)).toEqual(["done", "done"]);
	expect(await cards()).toHaveLength(2);
	expect((await status()).counts.failed).toBeUndefined();
});
it("fails expired, corrupt, wrong-format and oversized compressed content without creating cards", async () => {
	await enable();
	const data = await content();
	const gif = await sharp(data.bytes).gif().toBuffer();
	line().state.contents.set("corrupt", { ...data, bytes: Buffer.from("private-message") });
	line().state.contents.set("gif", { ...data, bytes: gif });
	line().state.contents.set("big", {
		...data,
		bytes: Buffer.concat([data.bytes, Buffer.alloc(1024 * 1024 + 1 - data.bytes.length)]),
		gzip: true,
	});
	await batch(image("missing"), file("corrupt"), file("gif"), file("big"));
	await drain();
	expect((await jobs()).map((j) => [j.status, j.attempts, j.last_error])).toEqual(
		Array(4).fill(["failed", 1, "line_picture_failed"]),
	);
	expect((await status()).counts.failed).toBe(4);
	expect(await cards()).toEqual([]);
	expect(replies()).toEqual([]);
});
it("times out a delayed binary body and refreshes a rejected token for content", async () => {
	await enable();
	using network = vi.spyOn(globalThis, "fetch");
	const item = await content();
	line().state.contents.set("slow", { ...item, bodyDelayMs: 400 });
	const download = (id: string, timeout?: number) =>
		ctx().lineTokens.authorized(ctx(), { channelId, channelSecret }, (token) =>
			lineContent(ctx(), id, token, timeout),
		);
	await expect(download("slow", 60)).rejects.toMatchObject({
		code: "upstream_timeout",
		details: { provider: "line" },
	});
	mock().control.enqueue({ status: 401 });
	expect(await download(photoId)).toEqual(item.bytes);
	expect(network).toHaveBeenCalledWith(
		`${mock().url}/v2/bot/message/${photoId}/content`,
		expect.objectContaining({ redirect: "error" }),
	);
	expect(paths().filter((path) => path === "/oauth2/v3/token")).toHaveLength(2);
});
it("uses normal retries on transient failures and counts only the terminal failure", async () => {
	await enable();
	await content();
	await batch(image());
	mock().control.enqueue({}, { status: 503 }, { status: 503 }, { status: 503 });
	await drain();
	expect(await jobs()).toMatchObject([{ attempts: 3, status: "failed" }]);
	expect((await status()).counts.failed).toBe(1);
	expect(await cards()).toEqual([]);
	await batch(image());
	mock().control.enqueue({ status: 503 });
	await drain();
	expect(await cards()).toHaveLength(1);
	expect((await status()).counts.failed).toBe(1);
});
it("never retries a late or failed receipt or fails its picture job", async () => {
	await enable();
	await content();
	await content("next");
	await batch(image());
	line().now += 60000;
	await drain();
	await batch(image("next"));
	mock().control.enqueue({}, { status: 503 });
	await drain();
	expect((await jobs()).map((j) => [j.status, j.attempts])).toEqual([
		["done", 1],
		["done", 1],
	]);
	expect(paths().filter((p) => p.endsWith("/reply"))).toHaveLength(2);
	expect(replies()).toEqual([]);
	expect((await status()).counts.reply_failed).toBe(2);
	await content("damaged-token");
	await batch(image("damaged-token"));
	const waiting = (await jobs()).find((j) => j.status === "queued");
	const payload = JSON.parse(waiting?.payload_json ?? "");
	await ctx()
		.db.updateTable("job")
		.set({ payload_json: JSON.stringify({ ...payload, replyTokenEncrypted: "invalid" }) })
		.where("id", "=", waiting?.id ?? "")
		.execute();
	await drain();
	expect((await jobs()).every((j) => j.status === "done" && j.attempts === 1)).toBe(true);
	expect((await status()).counts.reply_failed).toBe(3);
});
it("deduplicates event and message redelivery, reads once, and respects permanent deletion", async () => {
	await enable();
	await saveAiSettings(ctx(), {
		provider: "openai-compatible",
		model: "mock-gpt-small",
		baseUrl: mock().url,
		apiKey: MOCK_API_KEY,
	});
	await content();
	const picture = image();
	const again = { ...picture, deliveryContext: { isRedelivery: true } };
	await batch(picture);
	await batch(again);
	expect(await jobs()).toHaveLength(1);
	await batch(image());
	expect(await jobs()).toHaveLength(2);
	await capture();
	await batch(again, image());
	await capture();
	const all = await cards();
	expect(all).toHaveLength(1);
	expect(all[0]?.extraction_status).toBe("done");
	expect(mock().control.requests.filter((r) => r.operation === "generate")).toHaveLength(1);
	expect(replies()).toHaveLength(1);
	await deleteCard(ctx(), all[0]?.id ?? "", "owner");
	await batch(image());
	await drain();
	expect(await cards()).toEqual([]);
	expect(replies().at(-1)).toBe("已經處理過了。");
	expect((await status()).counts.capture_deleted).toBe(1);
	await edit({ channelId: "999" });
	lineChannel(mock(), "999", channelSecret);
	await batch(image());
	await drain();
	expect(await cards()).toHaveLength(1);
});
it("admits only fifty pictures across concurrent deliveries and counts duplicates before capacity", async () => {
	await enable();
	const list = Array.from({ length: 51 }, (_, i) => image(`p${i}`));
	await batch(list[0]);
	await Promise.all([batch(...list.slice(1, 25)), batch(...list.slice(25))]);
	expect(await jobs()).toHaveLength(50);
	await batch(list[0]);
	await batch(image("also-full"));
	expect(await jobs()).toHaveLength(50);
	expect((await status()).counts).toEqual({ queued: 50, full: 2, duplicate: 1 });
	expect(replies()).toEqual(["請稍後再試。", "請稍後再試。"]);
});
it("rechecks both switches, channel and link before downloading a waiting picture", async () => {
	await enable();
	const saved = await stored();
	for (const change of [
		{ enabled: false },
		{ webhook: { enabled: false, userId: owner } },
		{ channelId: "999" },
		{ webhook: { enabled: true, userId: other } },
		{ webhook: { enabled: true, userId: null } },
	]) {
		await batch(image());
		await edit(change);
		await drain();
		await edit(saved);
	}
	expect((await status()).counts.disabled).toBe(5);
	expect((await jobs()).every((j) => j.status === "done")).toBe(true);
	expect(paths()).toEqual([]);
	expect(await cards()).toEqual([]);
});
it("leaves jobs local across restore and picks a waiting picture up once on restart", async () => {
	await enable();
	await content();
	await batch(image());
	const path = join(runtime.dataDir, "line.zip");
	await writeInstallationBackup(ctx(), createWriteStream(path));
	const other = await createTestRuntime({ MYNETWORK_TEST_LINE_ORIGIN: mock().url });
	try {
		await restoreInstallationBackup(other.ctx, path);
		expect(await other.ctx.db.selectFrom("job").selectAll().execute()).toEqual([]);
	} finally {
		await other.dispose();
	}
	await expect(restoreInstallationBackup(ctx(), path)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "restore_busy", work: pictureJob },
	});
	expect(await jobs()).toHaveLength(1);
	runtime = await runtime.reopen();
	client = await signedInApp(runtime);
	await capture();
	expect(await cards()).toHaveLength(1);
	expect(await jobs()).toMatchObject([{ status: "done", attempts: 1 }]);
	expect(replies()).toHaveLength(1);
});

it("answers the emulator on a live server without waiting for replies or content", async () => {
	await enable();
	await content();
	await runtime.close();
	const server = await startServer(runtime.config, {
		...runtime.storage,
		log: createLogger("debug", (s) => logs.push(s)),
	});
	const url = server.localUrl + route;
	const { control } = mock();
	try {
		expect(
			(await line().signedDelivery([], { url, pretty: true, eventsFirst: true })).response.status,
		).toBe(200);
		expect(
			(await line().signedDelivery([image()], { url, signature: "tamper" })).response.status,
		).toBe(401);
		control.enqueue({ hold: "token" });
		const posted = line().signedDelivery([text("private-message"), image()], { url });
		await held(control, "token");
		const result = await posted;
		expect(result.response.status).toBe(200);
		expect(logs.join("")).not.toContain(signature(result.body));
		expect(
			await server.runtime.ctx.db
				.selectFrom("job")
				.select("id")
				.where("kind", "=", pictureJob)
				.execute(),
		).toHaveLength(1);
		expect(await server.runtime.ctx.db.selectFrom("card").select("id").execute()).toEqual([]);
		expect(
			(await line().signedDelivery(result.events.slice(1), { url, redelivery: true })).response
				.status,
		).toBe(200);
		control.release("token");
		await server.work.idle();
		await server.runtime.ctx.lineWebhook.idle();
		expect(replies().sort()).toEqual(
			["請傳送名片照片。", "已收到 1 張照片，請到「我的人脈」查看。"].sort(),
		);
		expect(paths().filter((p) => p.endsWith("/content"))).toHaveLength(1);
	} finally {
		control.release("token");
		await server.close();
	}
});

it("handles messages without reply tokens and ignores text fields on other message types", async () => {
	await enable(null);
	const code = await issue();
	await batch(
		event({
			type: "video",
			text: code,
			id: "123",
			contentProvider: { type: "line" },
			quoteToken: "quote-video",
		}),
		{
			...text(code),
			source: { type: "user" },
		},
	);
	expect((await stored()).webhook.userId).toBeNull();
	await batch(
		{ ...text(code), replyToken: undefined },
		{ ...text("private-message"), replyToken: undefined },
	);
	expect((await stored()).webhook.userId).toBe(owner);
	await silence();
	await content();
	await batch({ ...image(), replyToken: undefined });
	await drain();
	expect(await cards()).toHaveLength(1);
	expect(paths().filter((p) => p.endsWith("/reply"))).toHaveLength(0);
});

it("bounds pending prompt batches and releases capacity even after failed replies", async () => {
	await enable();
	const { control } = mock();
	control.enqueue({ hold: "issue", status: 503 });
	// Each reply asks for the one held token, however late it reads its settings.
	using tokens = vi.spyOn(ctx().lineTokens, "authorized");
	try {
		for (let i = 0; i < 4; i++)
			expect((await send(body([text("private-message")]))).status).toBe(200);
		await held(control, "issue");
		await waitFor(() => tokens.mock.calls.length === 4);
		expect((await send(body())).status).toBe(503);
	} finally {
		control.release("issue");
	}
	await ctx().lineWebhook.idle();
	await batch();
	expect((await status()).counts.reply_failed).toBe(4);
});

it("refuses an interrupted body without leaking diagnostics and releases the slot", async () => {
	await enable();
	const broken = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new Error("private-message"));
		},
	});
	const response = await client.anonymous(route, { method: "POST", body: broken, duplex: "half" });
	expect(response.status).toBe(503);
	expect((await status()).lastOutcome).toBe("unavailable");
	expect(ctx().lineWebhook.active).toBe(0);
	await silence();
});

it("obeys the reading budget even with a configured provider", async () => {
	await enable();
	await saveAiSettings(ctx(), {
		provider: "openai-compatible",
		model: "mock-gpt-small",
		baseUrl: mock().url,
		apiKey: MOCK_API_KEY,
	});
	await writeSetting(ctx().db, now(), "aiLimits", {
		monthlyCalls: 0,
		monthlyTokens: null,
		warningPercent: 80,
	});
	await content();
	await batch(image());
	await capture();
	expect(await cards()).toMatchObject([{ status: "draft", extraction_status: "skipped" }]);
	expect(mock().control.requests.filter((r) => r.operation === "generate")).toEqual([]);
});
it("links and enqueues in order in one signed batch, publishing only after commit", async () => {
	await enable(null);
	await edit({ bot: line().state.bot });
	const code = await issue();
	const notices: string[] = [];
	const stop = ctx().events.subscribe((e) => notices.push(e.type));
	const picture = image();
	await batch(image("before"), text(code), picture, picture);
	stop();
	expect(await jobs()).toHaveLength(1);
	expect(notices).toEqual(["system", "job"]);
	expect((await status()).counts).toEqual({ ignored: 1, linked: 1, queued: 1, duplicate: 1 });
});
it("keeps an interrupted download from saving or replying after shutdown", async () => {
	await enable();
	await content();
	await batch(image());
	const { control } = mock();
	control.enqueue({}, { hold: "picture" });
	const worker = createJobWorker(ctx(), { [pictureJob]: pictureHandler(ctx()) });
	worker.start();
	try {
		await held(control, "picture");
		const stopping = worker.stop();
		control.release("picture");
		await stopping;
	} finally {
		control.release("picture");
		await worker.stop();
	}
	expect(await jobs()).toMatchObject([{ status: "queued", attempts: 0 }]);
	expect((await status()).counts.failed).toBeUndefined();
	expect(await cards()).toEqual([]);
	expect(replies()).toEqual([]);
});

const again = (e: ReturnType<typeof event>) => ({ ...e, deliveryContext: { isRedelivery: true } });
const linked = async () => (await stored()).webhook.userId;
async function configure() {
	await enable(null);
	return text(await issue());
}
async function link() {
	await batch(await configure());
	expect(await linked()).toBe(owner);
	line().state.replies.length = 0;
	await content("101");
	await content("102");
}
const photo = (id = "101", index?: number, set = "1234", total = 2) =>
	image(id, index ? { imageSet: { id: set, index, total } } : {});
it("rolls back link consumption and outcomes when the second enqueue fails", async () => {
	const events = [await configure(), photo(), photo("102")];
	const schema = ctx().db.schema;
	// Fail a real second INSERT, then remove the fault before LINE retries.
	await schema.createIndex("one_job_per_kind").on("job").column("kind").unique().execute();
	try {
		expect((await send(body(events))).status).toBe(503);
		await ctx().lineWebhook.idle();
	} finally {
		await schema.dropIndex("one_job_per_kind").execute();
	}
	expect(await jobs()).toHaveLength(0);
	expect(await linked()).toBeNull();
	expect(replies()).toEqual([]);
	expect((await status()).counts).toEqual({ unavailable: 1 });
	expect((await status()).lastSignedAt).toBeNull();
	expect((await status()).linkCodeWaiting).toBe(true);
	await batch(...events.map(again));
	expect(await linked()).toBe(owner);
	expect(await jobs()).toHaveLength(2);
});
it("does not confirm two waiting pictures when the first download fails", async () => {
	await link();
	await batch(photo("100", 1), photo("101", 2));
	await capture();
	expect(await cards()).toHaveLength(1);
	expect((await status()).counts.failed).toBe(1);
	expect(replies()).toEqual(["共 2 張照片，已儲存 1 張，請到「我的人脈」查看。"]);
});
it("recognizes a deleted picture after its LINE content expires", async () => {
	await link();
	await batch(photo());
	await capture();
	const [row] = await cards();
	await deleteCard(ctx(), row?.id ?? "", "owner");
	line().state.contents.delete("101");
	await batch(photo());
	expect(await jobs()).toHaveLength(1);
	await capture();
	expect(await cards()).toHaveLength(0);
	expect((await status()).counts.capture_deleted).toBe(1);
	expect((await status()).counts.failed).toBeUndefined();
	expect(replies().at(-1)).toBe("已經處理過了。");
});
it.each([false, true])(
	"preserves live and deleted capture identity after moving a backup and relinking (same master key = %s)",
	async (same) => {
		await link();
		const a = photo(),
			b = photo("102");
		await batch(a);
		await capture();
		const [first] = await cards();
		await deleteCard(ctx(), first?.id ?? "", "owner");
		await batch(b);
		await capture();
		const before = await cards();
		expect(before).toHaveLength(1);
		const path = join(runtime.dataDir, "move.zip");
		await writeInstallationBackup(ctx(), createWriteStream(path));
		const original = runtime;
		runtime = await createTestRuntime(
			{
				MYNETWORK_TEST_LINE_ORIGIN: mock().url,
				...(same ? { MYNETWORK_MASTER_KEY: original.ctx.masterKey.toString("base64") } : {}),
			},
			{ now: () => new Date(line().now) },
		);
		try {
			expect(ctx().masterKey.equals(original.ctx.masterKey)).toBe(same);
			await restoreInstallationBackup(ctx(), path);
			expect(await linked()).toBeNull();
			expect(await jobs()).toHaveLength(0);
			expect(await ctx().db.selectFrom("capture_key").selectAll().execute()).toHaveLength(2);
			client = await signedInApp(runtime);
			await link();
			await batch(again(a));
			await capture();
			expect((await cards()).length).toBe(1);
			await batch(again(b));
			await capture();
			expect((await status()).counts).toMatchObject({ duplicate: 1, capture_deleted: 1 });
			expect((await cards()).map((c) => c.id)).toEqual(before.map((c) => c.id));
		} finally {
			await original.dispose();
		}
	},
);
it("refuses restore during a LINE download and lets the existing link finish", async () => {
	const path = join(runtime.dataDir, "off.zip");
	const other = await createTestRuntime({
		MYNETWORK_TEST_LINE_ORIGIN: mock().url,
		MYNETWORK_MASTER_KEY: ctx().masterKey.toString("base64"),
	});
	try {
		await saveAiSettings(other.ctx, {
			provider: "openai-compatible",
			model: "mock-gpt-small",
			baseUrl: mock().url,
			apiKey: MOCK_API_KEY,
		});
		await writeInstallationBackup(other.ctx, createWriteStream(path));
	} finally {
		await other.dispose();
	}
	await link();
	await batch(photo());
	const { control } = mock();
	control.enqueue({ hold: "inflight" });
	const pending = capture();
	try {
		await held(control, "inflight");
		expect(control.requests.at(-1)?.path).toBe("/v2/bot/message/101/content");
		expect((await readSetting(ctx().db, "ai")).provider).toBeNull();
		const restored = await client.request("/api/backup/restore", {
			method: "POST",
			headers: { "Content-Type": "application/zip" },
			body: new Uint8Array(await readFile(path)),
		});
		expect(restored.status).toBe(409);
		expect(await restored.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "restore_busy", work: pictureJob } },
		});
		expect((await readSetting(ctx().db, "line")).enabled).toBe(true);
		expect(await linked()).toBe(owner);
		expect((await readSetting(ctx().db, "ai")).provider).toBeNull();
	} finally {
		control.release("inflight");
		await pending;
	}
	expect(await cards()).toHaveLength(1);
	expect(control.requests.filter((r) => r.operation === "generate")).toHaveLength(0);
	expect(replies()).toHaveLength(1);
});
it("records failure when a final picture lease expires across restart", async () => {
	await link();
	await batch(photo());
	for (let i = 1; i <= 3; i++) {
		const job = await claimJob(ctx(), ctx().now().toISOString(), {
			workerId: "lost",
			leaseMs: 1000,
			kinds: [pictureJob],
		});
		expect(job?.attempts).toBe(i);
		line().now += 1001;
	}
	runtime = await runtime.reopen();
	client = await signedInApp(runtime);
	await capture();
	expect(await jobs()).toMatchObject([{ status: "failed", attempts: 3 }]);
	expect((await status()).counts.failed).toBe(1);
});

it("keeps the last queue slot for a new picture after a completed event is redelivered", async () => {
	await link();
	const done = photo();
	await batch(done);
	await capture();
	expect(await cards()).toHaveLength(1);
	await batch(...Array.from({ length: 49 }, (_, i) => photo(String(300 + i))));
	await batch(again(done), photo("102"));
	const pending = (await jobs())
		.filter((row) => row.status === "queued")
		.map((row) => JSON.parse(row.payload_json).messageId);
	expect(pending).toHaveLength(50);
	expect(pending).not.toContain("101");
	expect(pending).toContain("102");
	expect((await status()).counts.full).toBeUndefined();
});
it("does not spend twenty attempts on one redelivered text", async () => {
	const correct = await configure();
	const wrong = text("not my code");
	await batch(wrong);
	for (let i = 1; i < 20; i++) await batch(again(wrong));
	expect((await status()).counts).toEqual({ ignored: 1, duplicate: 19 });
	expect((await status()).linkCodeWaiting).toBe(true);
	await batch(correct);
	expect(await linked()).toBe(owner);
});
it("does not turn a repeated link confirmation into a photo prompt after a failed reply", async () => {
	const code = await configure();
	mock().control.enqueue({}, { status: 503 });
	await batch(code);
	expect((await status()).counts.reply_failed).toBe(1);
	expect(await linked()).toBe(owner);
	expect(replies()).toEqual([]);
	await batch(again(code));
	expect((await status()).counts.duplicate).toBe(1);
	expect(replies()).toEqual([]);
});
it("accepts a complete LINE file event but refuses one missing fileName", async () => {
	await link();
	await batch(event({ type: "file", id: "102", fileSize: 125, fileName: "example.jpg" }));
	expect(await jobs()).toHaveLength(1);
	for (const fileName of [undefined, 42]) {
		expect(
			(await send(body([event({ type: "file", id: "101", fileSize: 125, fileName })]))).status,
		).toBe(400);
	}
	expect(JSON.stringify(await jobs())).not.toContain("example.jpg");
	expect(await jobs()).toHaveLength(1);
});
it("rejects a repeated signature header on a verification batch", async () => {
	await configure();
	const body = JSON.stringify({ destination: line().state.bot.userId, events: [] });
	const value = createHmac("sha256", channelSecret).update(body).digest("base64");
	const headers = new Headers({ "x-line-signature": value });
	headers.append("X-Line-Signature", value);
	const res = await client.anonymous(route, { method: "POST", body, headers });
	expect([res.status, await res.text(), (await status()).lastSignedAt]).toEqual([401, "", null]);
	expect(mock().control.requests).toEqual([]);
});

it("waits for a pending reply before closing runtime storage", async () => {
	await enable();
	const { control } = mock();
	control.enqueue({ hold: "reply-token" });
	expect((await send(body([text("private-message")]))).status).toBe(200);
	await held(control, "reply-token");
	const closing = runtime.close().then(() => replies());
	try {
		await new Promise((resolve) => setTimeout(resolve, 50));
	} finally {
		control.release("reply-token");
	}
	expect(await closing).toEqual(["請傳送名片照片。"]);
});

it("drops an in-flight picture when either switch, the channel or the sender changes", async () => {
	await link();
	const original = await stored();
	const { control } = mock();
	for (const [index, patch] of [
		{ enabled: false },
		{ webhook: { enabled: false, userId: owner } },
		{ channelId: "987" },
		{ webhook: { enabled: true, userId: other } },
		{ webhook: { enabled: true, userId: null } },
	].entries()) {
		await batch(photo());
		const name = `download-${index}`;
		control.enqueue({ hold: name });
		const pending = drain();
		try {
			await held(control, name);
			await edit(patch);
		} finally {
			control.release(name);
			await pending;
		}
		await edit(original);
		expect((await status()).counts.disabled).toBe(index + 1);
	}
	expect(await cards()).toEqual([]);
	expect(replies()).toEqual([]);
	expect((await jobs()).every((j) => j.status === "done")).toBe(true);
});

it("suppresses a delayed receipt if the owner unlinks during token refresh", async () => {
	await link();
	await batch(photo());
	const { control } = mock();
	control.enqueue({}, { status: 401 }, { hold: "renew" });
	const pending = drain();
	try {
		await held(control, "renew");
		expect(await cards()).toHaveLength(1);
		await unlink(ctx());
	} finally {
		control.release("renew");
		await pending;
	}
	expect(replies()).toEqual([]);
	expect(paths().filter((p) => p.endsWith("/reply"))).toHaveLength(2);
	expect((await status()).counts.reply_failed).toBeUndefined();
});

it("avoids even a token request if the link changed before preparing the receipt", async () => {
	await link();
	await batch(photo());
	const save = cardDomain.createCard;
	using pause = vi.spyOn(cardDomain, "createCard");
	pause.mockImplementationOnce(async (...args) => {
		const card = await save(...args);
		ctx().lineTokens.clear();
		await unlink(ctx());
		return card;
	});
	await drain();
	expect(await linked()).toBeNull();
	expect(paths().filter((p) => p.endsWith("/token"))).toHaveLength(1);
	expect((await status()).counts.reply_failed).toBeUndefined();
	expect(replies()).toEqual([]);
});

it("rolls back wrong attempts and their event IDs with a failed batch", async () => {
	await enable();
	const code = await issue();
	const wrong = text("wrong", other);
	await batch(...Array.from({ length: 18 }, () => text("wrong", other)));
	const schema = ctx().db.schema;
	await schema.createIndex("one_job_per_kind").on("job").column("kind").unique().execute();
	try {
		expect((await send(body([wrong, photo(), photo("102")]))).status).toBe(503);
	} finally {
		await schema.dropIndex("one_job_per_kind").execute();
	}
	await batch(again(wrong), wrong);
	expect((await status()).counts).toEqual({ ignored: 19, unavailable: 1, duplicate: 1 });
	await batch(text(code, other));
	expect(await linked()).toBe(other);
});

it("preserves the old code and link when issuing or unlinking rolls back", async () => {
	await enable();
	const code = await issue();
	const write = transactions.writeTransaction;
	using fault = vi.spyOn(transactions, "writeTransaction");
	for (const operation of [issueCode, unlink]) {
		fault.mockImplementationOnce((db, work) =>
			write(db, async (tx) => {
				await work(tx);
				throw Error("rollback");
			}),
		);
		await expect(operation(ctx())).rejects.toThrow("rollback");
		expect(await linked()).toBe(owner);
		expect((await status()).linkCodeWaiting).toBe(true);
	}
	await batch(text(code, other));
	expect(await linked()).toBe(other);
});

it("serializes a replacement code through publication of the previous commit", async () => {
	await enable(null);
	const write = transactions.writeTransaction;
	const hold = pauseBody(),
		committed = pauseBody();
	using pause = vi.spyOn(transactions, "writeTransaction");
	pause.mockImplementationOnce(async (db, work) => {
		const value = await write(db, work);
		committed.resolve();
		await hold.promise;
		return value;
	});
	const first = issueCode(ctx());
	await committed.promise;
	const second = issueCode(ctx());
	await new Promise((resolve) => setImmediate(resolve));
	try {
		expect(ctx().lineWebhook.status(ctx()).linkCodeWaiting).toBe(false);
		expect(pause).toHaveBeenCalledTimes(1);
	} finally {
		hold.resolve();
		await first;
	}
	await batch(text((await second).code));
	expect(await linked()).toBe(owner);
});

it("counts only LINE rows when another pool sweeps expired final leases", async () => {
	await enable();
	await batch(image(), image("two"));
	await enqueueJob(ctx().db, now(), { kind: "other", payload: null, maxAttempts: 1 });
	for (let i = 0; i < 3; i++) {
		for (const kind of i === 0 ? [pictureJob, pictureJob, "other"] : [pictureJob, pictureJob]) {
			expect(
				await claimJob(ctx(), now(), { workerId: "lost", kinds: [kind], leaseMs: 1 }),
			).not.toBeNull();
		}
		line().now += 2;
	}
	const sweep = () =>
		claimJob(ctx(), now(), { workerId: "reader", kinds: ["card.read"], leaseMs: 1000 });
	await Promise.all([sweep(), sweep()]);
	await sweep();
	expect((await status()).counts.failed).toBe(2);
	expect((await jobs()).map((j) => j.status)).toEqual(["failed", "failed"]);
});

it("reports only live members across deliveries and restart when the last download fails", async () => {
	await link();
	await writeSetting(ctx().db, now(), "preferences", {
		language: "en",
		defaultRegion: "TW",
		showLocalNumbers: false,
	});
	await batch(photo("101", 1, "first", 3), photo("102", 1, "other"));
	await drain();
	runtime = await runtime.reopen();
	client = await signedInApp(runtime);
	await batch(photo("103", 3, "first", 3));
	await drain();
	expect(replies()).toEqual(["Saved 1 of 3 pictures. Please check My Network."]);
	await batch(photo("105", 2, "empty"));
	await drain();
	expect(replies()).toHaveLength(1);
	expect((await status()).counts.failed).toBe(2);
});

it("includes saved duplicates with no matching job and counts a repeated picture only once", async () => {
	await link();
	await batch(photo());
	await drain();
	line().state.replies.length = 0;
	await batch(photo("101", 1), photo("101", 1));
	await batch(photo("102", 2));
	runtime = await runtime.reopen();
	client = await signedInApp(runtime);
	await drain();
	expect(await jobs()).toHaveLength(2);
	expect(replies()).toEqual(["已收到 2 張照片，請到「我的人脈」查看。"]);
});

it("counts the last member once if another capture wins after admission", async () => {
	await link();
	await batch(photo("101", 1), photo("102", 2));
	await cardDomain.createCard(ctx(), {
		front: (await content("102")).bytes,
		clientKey: captureKey(channelId, "102"),
	});
	await drain();
	expect((await status()).counts.duplicate).toBe(1);
	expect(replies()).toEqual(["已收到 2 張照片，請到「我的人脈」查看。"]);
});

it("recognizes permanent deletion between admission and insertion", async () => {
	await link();
	await batch(photo());
	const card = await cardDomain.createCard(ctx(), {
		front: (await content("101")).bytes,
		clientKey: captureKey(channelId, "101"),
	});
	await deleteCard(ctx(), card.id, "owner");
	await drain();
	expect((await status()).counts.capture_deleted).toBe(1);
	expect(replies()).toEqual(["已經處理過了。"]);
	expect(await cards()).toHaveLength(0);
});

it("waits until the final attempt for a partial set receipt", async () => {
	await link();
	await batch(photo("101", 1));
	await drain();
	await batch(photo("102", 2));
	mock().control.enqueue({ status: 503 }, { status: 503 }, { status: 503 });
	await drain();
	expect(replies()).toEqual(["共 2 張照片，已儲存 1 張，請到「我的人脈」查看。"]);
	expect((await status()).counts).toMatchObject({ failed: 1, created: 1 });
	expect((await status()).counts.reply_failed).toBeUndefined();
});

it("retains only the latest hundred associations for duplicate set members", async () => {
	await link();
	await batch(photo());
	await drain();
	line().state.replies.length = 0;
	await batch(...Array.from({ length: 100 }, (_, i) => photo("101", 1, String(i))));
	await batch(photo("101", 1, "100"));
	await content("103");
	await content("104");
	await batch(photo("102", 2, "0"), photo("103", 2, "1"), photo("104", 2, "100"));
	await drain();
	expect(replies()).toEqual([
		"共 2 張照片，已儲存 1 張，請到「我的人脈」查看。",
		"已收到 2 張照片，請到「我的人脈」查看。",
		"已收到 2 張照片，請到「我的人脈」查看。",
	]);
});

it("limits inconsistent set totals and never counts a card that was deleted", async () => {
	await link();
	await batch(photo("101", 1), photo("102", 1));
	await drain();
	await content("103");
	await batch(photo("103", 2));
	await drain();
	expect(replies()).toEqual(["已收到 2 張照片，請到「我的人脈」查看。"]);
	expect(await cards()).toHaveLength(3);
	for (const card of await cards()) await deleteCard(ctx(), card.id, "owner");
	await content("104");
	await batch(photo("104", 2));
	await drain();
	expect(replies().at(-1)).toBe("共 2 張照片，已儲存 1 張，請到「我的人脈」查看。");
});

it("sends only one receipt for a last member repeated with fresh event IDs", async () => {
	await link();
	await batch(photo("101", 1));
	await batch(photo("102", 2), photo("102", 2));
	await batch(photo("102", 2));
	await drain();
	expect(replies()).toEqual(["已收到 2 張照片，請到「我的人脈」查看。"]);
	expect((await status()).counts.duplicate).toBe(2);
});

async function duringDownload(work: (worker: ReturnType<typeof createJobWorker>) => Promise<void>) {
	const { control } = mock();
	control.enqueue({ hold: "picture" });
	const worker = createJobWorker(
		ctx(),
		{ [pictureJob]: pictureHandler(ctx()) },
		{ concurrency: 1, retryDelayMs: () => 0 },
	);
	worker.start();
	try {
		await held(control, "picture");
		await work(worker);
	} finally {
		control.release("picture");
		await worker.stop();
	}
}

it("keeps one job per event and one receipt when the last member is repeated during its download", async () => {
	await link();
	await batch(photo("101", 1));
	await drain();
	const last = photo("102", 2);
	await batch(last);
	await duringDownload(async (worker) => {
		expect((await jobs()).map((j) => j.status).sort()).toEqual(["done", "running"]);
		// The same picture under a fresh event ID, then the same event again.
		await batch(photo("102", 2), again(last));
		mock().control.release("picture");
		await worker.idle();
	});
	expect((await jobs()).map((j) => j.status)).toEqual(["done", "done", "done"]);
	expect(replies()).toEqual(["已收到 2 張照片，請到「我的人脈」查看。"]);
	expect((await status()).counts).toEqual({ linked: 1, queued: 3, created: 2, duplicate: 2 });
});

it("sends no partial receipt when shutdown interrupts the last download of a set", async () => {
	await link();
	await batch(photo("101", 1));
	await drain();
	await batch(photo("102", 2));
	await duringDownload(async (worker) => {
		const stopping = worker.stop();
		mock().control.release("picture");
		await stopping;
	});
	expect(replies()).toEqual([]);
	expect(await cards()).toHaveLength(1);
	await drain();
	expect(replies()).toEqual(["已收到 2 張照片，請到「我的人脈」查看。"]);
	expect(await cards()).toHaveLength(2);
	expect((await status()).counts.failed).toBeUndefined();
});

it("starts a fresh count of wrong texts with a replacement code", async () => {
	await enable(null);
	await issue();
	await batch(...Array.from({ length: 19 }, () => text("00000000")));
	const code = await issue();
	await batch(text("00000000"), text(code));
	expect(await linked()).toBe(owner);
});

// The CLI is a second process on the same SQLite file. A transaction that read the
// receiver before taking the write lock would fail at once if that process wrote in between.
it.runIf(TEST_DIALECT === "sqlite")(
	"admits no other writer between the receiver check and the card insert",
	async () => {
		await link();
		await batch(photo());
		const other = new SqliteDatabase(ctx().databaseLocation, { fileMustExist: true, timeout: 0 });
		const db = ctx().db;
		const asked: unknown[] = [];
		ctx().db = db.withPlugin({
			transformQuery({ node }) {
				if (InsertQueryNode.is(node) && node.into?.table.identifier.name === "capture_key") {
					try {
						other.exec("BEGIN IMMEDIATE; ROLLBACK");
						asked.push("admitted");
					} catch (error) {
						asked.push((error as { code?: string }).code);
					}
				}
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		try {
			await drain();
		} finally {
			ctx().db = db;
			other.close();
		}
		expect(asked).toEqual(["SQLITE_BUSY"]);
		expect(await jobs()).toMatchObject([{ status: "done", attempts: 1 }]);
		expect(await cards()).toHaveLength(1);
	},
);

it("does not send a deleted notice without a token or after the batch changes the link", async () => {
	await link();
	await batch(photo());
	await drain();
	const [first] = await cards();
	await deleteCard(ctx(), first?.id ?? "", "owner");
	line().state.replies.length = 0;
	await batch({ ...photo(), replyToken: undefined });
	expect((await status()).counts.reply_failed).toBeUndefined();
	await batch(photo(), text(await issue(), other));
	expect(replies()).toEqual(["你的 LINE 帳號已連結到「我的人脈」。"]);
	expect((await status()).counts.capture_deleted).toBe(2);
});

it("keeps known keys only on the last member and scopes them to the sender and set", async () => {
	await link();
	await batch(photo());
	await drain();
	line().state.replies.length = 0;
	await batch(photo("101", 1, "other-set"), photo("101", 1, "same"));
	await batch(text(await issue(), other));
	line().state.replies.length = 0;
	const fromOther = (id: string, index: number) => ({
		...photo(id, index, "same", 3),
		source: { type: "user", userId: other },
	});
	await content("103");
	await batch(fromOther("102", 2), fromOther("103", 3));
	const waiting = (await jobs())
		.filter((j) => j.status === "queued")
		.map((j) => JSON.parse(j.payload_json));
	expect(waiting.find((p) => p.messageId === "102")).not.toHaveProperty("known");
	expect(waiting.find((p) => p.messageId === "103").known).toEqual([]);
	await drain();
	expect(replies()).toEqual(["共 3 張照片，已儲存 2 張，請到「我的人脈」查看。"]);
});

it("includes a known member delivered after the last index but before its receipt", async () => {
	await link();
	await batch(photo());
	await drain();
	line().state.replies.length = 0;
	await batch(photo("102", 2), photo("101", 1));
	await drain();
	expect(replies()).toEqual(["已收到 2 張照片，請到「我的人脈」查看。"]);
});

it("leaves the job successful if the receipt count cannot be read", async () => {
	await link();
	await batch(photo("101", 2));
	// A real query fault between the card commit and the receipt.
	const db = ctx().db;
	const stop = ctx().events.subscribe((e) => {
		if (e.type === "card") {
			ctx().db = db.withPlugin({
				transformQuery({ node }) {
					if (readsTable("card")(node)) throw Error("count unavailable");
					return node;
				},
				async transformResult({ result }) {
					return result;
				},
			});
		}
	});
	try {
		await drain();
	} finally {
		stop();
		ctx().db = db;
	}
	expect(replies()).toEqual([]);
	expect(await jobs()).toMatchObject([{ status: "done", attempts: 1 }]);
	expect((await status()).counts).toMatchObject({ created: 1, reply_failed: 1 });
});

it("does not try to send a receipt for a damaged queue payload", async () => {
	await link();
	await batch(photo("101", 2));
	await ctx()
		.db.updateTable("job")
		.set({ payload_json: "{}" })
		.where("kind", "=", pictureJob)
		.execute();
	await drain();
	expect(replies()).toEqual([]);
	expect((await status()).counts.failed).toBe(1);
	expect(await jobs()).toMatchObject([{ status: "failed", last_error: "line_picture_failed" }]);
});

it("keeps the same set ID separate across channels", async () => {
	await link();
	await batch(photo("101", 1));
	await drain();
	await edit({ channelId: "999" });
	lineChannel(mock(), "999", channelSecret);
	await batch(photo("102", 2));
	await drain();
	expect(replies()).toEqual(["共 2 張照片，已儲存 1 張，請到「我的人脈」查看。"]);
});
