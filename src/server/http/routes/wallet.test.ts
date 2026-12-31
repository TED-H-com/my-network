import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { contact, identity, person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { walletZip } from "../../../../test/helpers/wallet.ts";
import { relationshipSchema } from "../../../shared/confirm.ts";
import type { ErrorBody } from "../../../shared/errors.ts";
import { parseCheckReason } from "../../../shared/extraction.ts";
import { fullFrameQuad } from "../../../shared/geometry.ts";
import {
	walletPageSchema,
	walletPreviewSchema,
	walletStatusSchema,
} from "../../../shared/wallet.ts";
import { createApiToken } from "../../auth/tokens.ts";
import * as blobs from "../../blobs/store.ts";
import { createCard } from "../../domain/cards.ts";
import { mergeDraftIntoPerson } from "../../domain/confirm.ts";
import * as imports from "../../domain/import.ts";
import { deleteCard, deletePerson } from "../../domain/lifecycle.ts";
import { savePerson } from "../../domain/people.ts";
import { preparePersonEdit } from "../../domain/person-edit.ts";
import { saveAiSettings, writeSetting } from "../../domain/settings.ts";
import * as images from "../../imaging/normalize.ts";
import * as wallet from "../../import/wallet/preview.ts";
import { createLogger } from "../../log.ts";

const base = "/api/import/wallet";
const preview = `${base}/preview`;
const name = "Fictional Example";
const createdAt = "2026-08-01T19:22:00Z";
const json = Buffer.from(JSON.stringify([{ fn: name, createdAt }]));
const path = "images/card-1.jpg";
let runtime: TestRuntime;
let client: TestClient;
let now: number;
type Report = Omit<
	Awaited<ReturnType<typeof wallet.previewWallet>>,
	"rows" | "summary" | "picture" | "close"
> &
	Awaited<ReturnType<typeof wallet.walletPage>> & {
		token: string;
		digest: string;
	};
beforeEach(async () => {
	now = Date.parse(createdAt);
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date(now) },
	);
	client = await signedInApp(runtime);
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	await runtime?.dispose();
});

async function dirs() {
	return (await readdir(runtime.dataDir)).filter((name) => name.startsWith(".my-network-wallet-"));
}
function upload(bytes: Buffer = json, filename = "file.json") {
	const body = new FormData();
	body.set("file", new File([new Uint8Array(bytes)], filename));
	return { method: "POST", body };
}
async function stage(bytes = json, filename = "file.json", query = "") {
	const response = await client.request(preview + query, upload(bytes, filename));
	const result = await response.json();
	expect(response.status, JSON.stringify(result).slice(0, 300)).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(walletPreviewSchema.parse(result)).toEqual(result);
	return result as Report;
}
function url(file: Report, suffix = "/rows") {
	return `${base}/${file.token}${suffix}?digest=${file.digest}`;
}
function image() {
	return sharp({ create: { width: 720, height: 320, channels: 3, background: "#57aaff" } });
}
async function bearer(scope: "read" | "write") {
	const { ctx } = runtime;
	const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), { name: scope, scope });
	return { Authorization: `Bearer ${token}` };
}

it("previews a monthly ZIP with 101 rows, candidates and peers, never contacting AI or saving", async () => {
	const { ctx } = runtime;
	await saveAiSettings(ctx, {
		provider: "openai",
		model: "example",
		apiKey: "fictional",
		baseUrl: null,
	});
	const existing = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: name }), baseUpdatedAt: null },
		"owner",
	);
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
	const photo = await image()
		.withExif({
			IFD3: {
				GPSLatitudeRef: "N",
				GPSLatitude: "1/1 2/1 3/1",
				GPSLongitudeRef: "E",
				GPSLongitude: "4/1 5/1 6/1",
			},
		})
		.jpeg()
		.toBuffer();
	const metadata = await sharp(photo).metadata();
	expect(metadata.exif).toBeDefined();
	expect(
		metadata.exif?.includes(Buffer.from([0x25, 0x88])) ||
			metadata.exif?.includes(Buffer.from([0x88, 0x25])),
	).toBe(true);
	const cards = [
		{
			fn: name,
			originalImageFile: "card-1.jpg",
			displayIsOriginal: true,
			createdAt,
			photoEnhanced: true,
			thumbnailImageFile: "card-1-thumb.jpg",
			categories: "Test、 Test",
			extra: 1,
			emailBody: "do not return",
			backgroundSources: [{ url: "https://example.org" }],
		},
		{
			fn: name,
			displayImageFile: "images/card-2-display.webp",
			categories: "Other、Test",
			extra: 2,
		},
		...Array.from({ length: 99 }, (_, i) => ({ fn: `Fictional ${i}` })),
	];
	const zip = await walletZip([
		["data.json", JSON.stringify({ version: 4, app: "名片快手", cards })],
		[path, photo],
		["images/card-2-display.webp", await image().webp().toBuffer()],
		["images/card-1-thumb.jpg", "bad"],
		["contacts.vcf", "discard"],
		["other", "discard"],
	]);
	const file = await stage(zip, "名片快手備份-20260801.zip");
	expect(file).toMatchObject({
		digest: blobs.sha256Hex(zip),
		summary: {
			total: 101,
			new: 101,
			contactOnly: 99,
			croppedOnly: 1,
			emailDrafts: 1,
			enhanced: 1,
			blocked: 0,
		},
		ignored: ["other"],
		ignoredCount: 1,
		notImported: [{ name: "extra", count: 2 }],
		categories: [
			{ name: "Test", count: 2, selected: false },
			{ name: "Other", count: 1, selected: false },
		],
		nextCursor: "100",
		requiresNoteChoice: false,
		useCreationDate: false,
	});
	expect(file.rows).toHaveLength(100);
	expect(file.rows[0]).toMatchObject({
		status: "new",
		position: 1,
		candidates: [{ personId: existing.id }],
		duplicatePosition: 2,
		receivedDate: null,
		draft: { tags: [] },
		pictures: { front: true, croppedOnly: false },
	});
	expect(file.rows[1]).toMatchObject({
		duplicatePosition: 1,
		pictures: { croppedOnly: true },
		warnings: [{ reason: "wallet_cropped_only" }],
	});
	expect(JSON.stringify(file)).not.toContain("do not return");
	expect(file.rows[0]).not.toHaveProperty("enhanced");
	expect(file.rows[0]).not.toHaveProperty("hasEmailDraft");
	const page = await client.request(`${url(file)}&cursor=100`);
	expect(await page.json()).toMatchObject({
		rows: [{ position: 101, contactOnly: true }],
		nextCursor: null,
	});
	await refusal(await client.request(`${url(file)}&cursor=-1`), 400, "wallet_cursor");
	await refusal(await client.request(`${url(file)}&cursor=102`), 400, "wallet_cursor", {
		limit: 101,
		min: 0,
	});
	expect(await (await client.request(`${url(file)}&cursor=101`)).json()).toMatchObject({
		rows: [],
		nextCursor: null,
	});
	await refusal(await client.request(url(file, "/rows/0/picture")), 400, "wallet_position");
	for (const option of ["allCategories=no", "useCreationDate=yes", "longNotes=other"])
		await refusal(await client.request(`${preview}?${option}`, upload()), 400, "wallet_options");
	const picture = await client.request(url(file, "/rows/1/picture"));
	expect(picture.headers.get("Cache-Control")).toBe("no-store");
	expect(picture.headers.get("Content-Type")).toBe("image/webp");
	const thumb = await sharp(Buffer.from(await picture.arrayBuffer())).metadata();
	expect(thumb.exif).toBeUndefined();
	expect(thumb.width).toBe(480);
	await refusal(await client.request(url(file, "/rows/3/picture")), 404, "wallet_no_picture");
	expect(fetch).not.toHaveBeenCalled();
	for (const table of ["card", "capture_key", "job", "blob"] as const)
		expect(await ctx.db.selectFrom(table).selectAll().execute()).toEqual([]);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([{ id: existing.id }]);
});

it("keeps source digests stable, compares creation provenance and remembers permanent deletion", async () => {
	const { ctx } = runtime;
	const front = await image().png().toBuffer();
	const entry = { fn: name, createdAt, originalImageBase64: front.toString("base64") };
	const bytes = Buffer.from(JSON.stringify([entry]));
	const first = await stage(bytes);
	const row = first.rows[0];
	expect.assert(row);
	const again = await stage(bytes);
	expect(again.digest).toBe(first.digest);
	expect(again.rows[0]).toEqual(row);
	expect((await client.request(url(again, "/rows/1/picture"))).status).toBe(200);
	const card = await createCard(ctx, { front, clientKey: row.identity }, "owner");
	expect((await stage(bytes)).rows[0]).toMatchObject({
		status: "alreadyHere",
		contentMatch: "unknown",
		cardId: card.id,
	});
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify({ walletContentDigest: row.content }) })
		.where("entity_id", "=", card.id)
		.execute();
	const same = await stage(Buffer.from(JSON.stringify([entry], null, 2)));
	expect(same.summary.alreadyHere).toBe(1);
	expect(same.rows[0]).toMatchObject({ contentMatch: "same", identity: row.identity });
	const changed = await stage(Buffer.from(JSON.stringify([{ ...entry, note: "new" }])));
	expect(changed.rows[0]).toMatchObject({ contentMatch: "different", identity: row.identity });
	await deleteCard(ctx, card.id, "owner");
	const deleted = await stage(bytes);
	expect(deleted.summary.deleted).toBe(1);
	expect(deleted.rows[0]).toMatchObject({ status: "deleted", cardId: null });
});

it("applies file-wide preview choices without silently dropping long values", async () => {
	const data = Buffer.from(
		JSON.stringify([
			{ fn: name, createdAt, background: "x".repeat(20001), categories: "A、B" },
			{ fn: "x".repeat(501), note: "short" },
		]),
	);
	const file = await stage(data);
	expect(file).toMatchObject({
		longNotes: null,
		requiresNoteChoice: true,
		summary: { longNotes: 1, blocked: 2 },
	});
	expect(file.rows[1]?.problems).toEqual([
		{ reason: "wallet_field_limit", field: "person.name.latin", actual: 501, limit: 500 },
	]);
	const omitted = await stage(
		data,
		"data.json",
		"?useCreationDate=1&category=A&longNotes=omitBackground",
	);
	expect(omitted.categories).toEqual([
		{ name: "A", count: 1, selected: true },
		{ name: "B", count: 1, selected: false },
	]);
	expect(omitted.rows[0]?.warnings).toEqual([
		{ reason: "wallet_long_note", actual: expect.any(Number), limit: 20000 },
	]);
	expect(omitted.requiresNoteChoice).toBe(false);
	expect(omitted.rows[0]).toMatchObject({
		receivedDate: "2026-08-02",
		draft: { tags: [{ name: "A", category: "custom" }] },
		note: "",
		canImport: true,
	});
	const skipped = await stage(data, "data.json", "?allCategories=1&longNotes=skip");
	expect(skipped.categories.map((c) => c.selected)).toEqual([true, true]);
	expect(skipped.rows[0]?.draft.tags).toHaveLength(2);
	expect(skipped.rows.map((r) => r.skip)).toEqual([true, false]);
});

it("requires write access and checks both token and digest even on GET and DELETE", async () => {
	const read = await bearer("read");
	const write = await bearer("write");
	expect((await client.anonymous(preview, upload())).status).toBe(401);
	expect((await client.anonymous(preview, { ...upload(), headers: read })).status).toBe(403);
	const response = await client.anonymous(preview, { ...upload(), headers: write });
	expect(response.status).toBe(200);
	const file = (await response.json()) as Report;
	for (const [suffix, method] of [
		["/rows", "GET"],
		["/rows/1/picture", "GET"],
		["", "DELETE"],
	] as const) {
		const target = url(file, suffix);
		expect((await client.anonymous(target, { method })).status).toBe(401);
		expect((await client.anonymous(target, { method, headers: read })).status).toBe(403);
		for (const altered of [
			target.replace(file.token, "wrong"),
			target.replace(file.digest, "wrong"),
			target.split("?")[0] ?? "",
		])
			expect((await client.request(altered, { method })).status).toBe(404);
	}
	expect((await client.anonymous(url(file), { headers: write })).status).toBe(200);
	for (const suffix of ["/rows", "/rows/1/picture"])
		expect(
			(await client.request(url(file, suffix), { headers: { "Sec-Fetch-Site": "cross-site" } }))
				.status,
		).toBe(403);
	expect((await client.anonymous(url(file, ""), { headers: write, method: "DELETE" })).status).toBe(
		204,
	);
	expect(await dirs()).toEqual([]);
	expect((await client.request(url(file))).status).toBe(404);
});
it("holds one private file across app instances, replaces, touches and expires it", async () => {
	const first = await stage();
	const [dir] = await dirs();
	expect.assert(dir);
	expect((await stat(join(runtime.dataDir, dir, "upload"))).mode & 0o777).toBe(0o600);
	client = await signedInApp(runtime);
	expect((await client.request(url(first))).status).toBe(200);
	const second = await stage();
	expect(second.token).not.toBe(first.token);
	expect((await client.request(url(first))).status).toBe(404);
	expect(await dirs()).toHaveLength(1);
	expect(await dirs()).not.toContain(dir);
	now += 3599999;
	expect((await client.request(url(second))).status).toBe(200);
	now += 3599999;
	expect((await client.request(url(second))).status).toBe(200);
	now += 3600000;
	await refusal(await client.request(url(second)), 404, "wallet_missing");
	await vi.waitFor(async () => expect(await dirs()).toEqual([]));
});
it("cleans crashed uploads at startup, idle previews on a timer and active previews on shutdown", async () => {
	await runtime.close();
	await mkdir(join(runtime.dataDir, ".my-network-wallet-Abc123"));
	// Startup removes only what a crashed upload leaves: a directory with a six-character suffix.
	const kept = [".my-network-wallet-Zz9Yy8", ".my-network-wallet-keep-me"];
	await writeFile(join(runtime.dataDir, ".my-network-wallet-Zz9Yy8"), "not a staging directory");
	await mkdir(join(runtime.dataDir, ".my-network-wallet-keep-me"));
	const staged = async () => (await dirs()).filter((entry) => !kept.includes(entry));
	runtime = await runtime.reopen();
	client = await signedInApp(runtime);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await stage();
	expect(await staged()).toHaveLength(1);
	expect(await dirs()).toEqual(expect.arrayContaining(kept));
	await vi.advanceTimersByTimeAsync(3600000);
	vi.useRealTimers();
	await vi.waitFor(async () => expect(await staged()).toEqual([]));
	await stage();
	await runtime.close();
	expect((await dirs()).sort()).toEqual(kept);
});
it("cancels a blocked upload without leaking its slot or temporary file", async () => {
	const controller = new AbortController();
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const pending = client.request(preview, {
		method: "POST",
		headers: { "Content-Type": "multipart/form-data; boundary=x" },
		body: readable,
		duplex: "half",
		signal: controller.signal,
	});
	await writable
		.getWriter()
		.write(
			Buffer.from(
				'--x\r\nContent-Disposition: form-data; name="file"; filename="file.json"\r\n\r\n[',
			),
		);
	try {
		expect(await dirs()).toHaveLength(1);
		await refusal(await client.request(preview, upload()), 409, "wallet_busy", { limit: 1 });
	} finally {
		controller.abort();
	}
	await refusal(await pending, 400, "wallet_cancelled");
	expect(await dirs()).toEqual([]);
	await stage();
});

it("limits just this upload by both ceilings, checking declared and streamed bytes", async () => {
	runtime.config.maxUploadBytes = 10;
	client = await signedInApp(runtime);
	await stage();
	expect((await client.request("/api/import/preview", upload())).status).toBe(413);
	const declared = (size: number) =>
		client.request(preview, { ...upload(), headers: { "Content-Length": String(size) } });
	expect((await declared(700 * 1024 ** 2)).status).toBe(200);
	expect((await declared(700 * 1024 ** 2 + 1)).status).toBe(413);
	runtime.config.maxRestoreBytes = 1000;
	expect((await declared(1000)).status).toBe(200);
	await refusal(await declared(1001), 413, "wallet_upload_size", { maxBytes: 1000 });
	expect((await client.request(preview, upload(Buffer.alloc(1001)))).status).toBe(413);
	expect(await dirs()).toHaveLength(1);
});
it("refuses bad formats, versions, missing references, unsupported images and excessive pixels with cleanup", async () => {
	await refusal(
		await client.request(preview, { method: "POST", body: "text" }),
		415,
		"wallet_multipart",
	);
	expect((await client.request(preview, upload(json, "file.txt"))).status).toBe(415);
	expect((await client.request(preview, { method: "POST", body: new FormData() })).status).toBe(
		400,
	);
	for (const [data, reason] of [
		[{ app: "Other" }, "wallet_app"],
		[{ version: 5 }, "wallet_version"],
		[{}, "wallet_shape"],
	] as const) {
		const response = await client.request(preview, upload(Buffer.from(JSON.stringify(data))));
		expect(response.status).toBe(400);
		await refusal(response, 400, reason);
	}
	const data = JSON.stringify([{ originalImageFile: path }]);
	const missing = await client.request(preview, upload(Buffer.from(data)));
	expect(missing.status).toBe(400);
	expect(await missing.json()).toMatchObject({
		error: { message: "Missing or invalid picture reference" },
	});
	const huge = await image().jpeg().toBuffer();
	const sof = huge.indexOf(Buffer.from([255, 192]));
	expect(sof).toBeGreaterThan(0);
	huge.writeUInt16BE(10000, sof + 5);
	huge.writeUInt16BE(8001, sof + 7);
	for (const picture of [huge, Buffer.from("bad"), await image().gif().toBuffer()]) {
		const bytes = await walletZip([
			["data.json", data],
			[path, picture],
		]);
		await refusal(await client.request(preview, upload(bytes, "x.zip")), 415, "wallet_image", {
			limit: 80000000,
		});
	}
	expect(await dirs()).toEqual([]);
});
it("uses upright full frame when the original was tagged as rotated and bounds picture requests", async () => {
	const photo = await image().withMetadata({ orientation: 6 }).jpeg().toBuffer();
	const file = await stage(
		Buffer.from(JSON.stringify([{ originalImageBase64: photo.toString("base64") }])),
	);
	expect(file.rows[0]).toMatchObject({
		canImport: true,
		warnings: [{ reason: "wallet_orientation" }],
	});
	expect(file.rows[0]?.pictures.orientationIgnored).toBe(true);
	const target = url(file, "/rows/1/picture");
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	// Wait for all four authenticated requests to enter the decoder. The time
	// taken by concurrent session lookups is independent of the reader limit.
	let ready!: () => void;
	const entered = new Promise<void>((resolve) => {
		ready = resolve;
	});
	let count = 0;
	const make = images.makeThumbnail;
	const pending = vi.spyOn(images, "makeThumbnail").mockImplementation(async (bytes) => {
		if (++count === 4) ready();
		if (count <= 4) await gate;
		return make(bytes);
	});
	const requests = Array.from({ length: 4 }, () => client.request(target));
	try {
		await Promise.race([entered, ...requests]);
		expect(pending).toHaveBeenCalledTimes(4);
		await refusal(await client.request(target), 429, "wallet_readers", { limit: 4 });
	} finally {
		release();
	}
	expect((await Promise.all(requests)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
});

it("validates supplied displays, serves the actual crop and refuses changed staged bytes", async () => {
	const front = await image().jpeg().toBuffer();
	const crop = await sharp({ create: { width: 150, height: 70, channels: 3, background: "white" } })
		.png()
		.toBuffer();
	const data = JSON.stringify([
		{ originalImageFile: path, displayImageFile: "card-1-display.png" },
	]);
	const zip = (display: Buffer) =>
		walletZip([
			["data.json", data],
			[path, front],
			["images/card-1-display.png", display],
		]);
	expect(
		(await client.request(preview, upload(await zip(Buffer.from("invalid")), "bad.zip"))).status,
	).toBe(415);
	const file = await stage(await zip(crop), "with-original.zip");
	expect(file.rows[0]?.pictures).toMatchObject({ front: true, suppliedCrop: true, corners: null });
	const target = url(file, "/rows/1/picture");
	const response = await client.request(target);
	expect((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).width).toBe(150);
	const originalHash = vi.spyOn(blobs, "sha256Hex").mockReturnValue("changed");
	await refusal(await client.request(target), 400, "wallet_picture_changed");
	expect(originalHash).toHaveBeenCalled();
});

const email = "fictional@example.org";
const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
function send(bytes: Buffer, filename = "example.json") {
	return client.request(preview, upload(bytes, filename));
}
function rows(file: Report) {
	return client.request(url(file));
}

// Load the browser entry points in Vitest without adding DOM/JSX globals to the server project.
type Translator = (key: string, params?: Record<string, string | number>) => string;
const { translate } = await vi.importActual<{
	translate: (language: string, ...args: Parameters<Translator>) => string;
}>("../../../web/i18n/index.tsx");
const { errorText } = await vi.importActual<{
	errorText: (t: Translator, error: unknown) => string;
}>("../../../web/data/errors.ts");
const { errorFromResponse } = await vi.importActual<{
	errorFromResponse: (status: number, body: unknown) => unknown;
}>("../../../web/data/client.ts");
async function refusal(
	response: Response,
	status: number,
	reason: string,
	facts: Record<string, number> = {},
) {
	expect(response.status, reason).toBe(status);
	const body = (await response.json()) as ErrorBody;
	expect(body.error.details).toMatchObject({ reason, ...facts });
	const error = errorFromResponse(response.status, body);
	for (const lang of ["en", "zh-TW"]) {
		const t = translate.bind(null, lang);
		const message = errorText(t, error);
		expect(message).toMatch(lang === "en" ? /[a-z]/i : /\p{Script=Han}/u);
		expect(message).not.toMatch(/NaN|[{}]|^errors\.|還原|restor/i);
		expect(message).not.toBe(
			errorText(t, errorFromResponse(status, { error: { ...body.error, details: {} } })),
		);
		if (reason === "wallet_zip_ratio") expect(message).toContain("100");
		if (reason === "wallet_cards") expect(message).toContain("5001");
		if (reason === "wallet_upload_size") expect(message).toContain("1000");
	}
}
it("looks up active candidates without staging their names or headlines", async () => {
	const { ctx } = runtime;
	const stored = await savePerson(
		ctx,
		null,
		{
			edit: person(
				{ latin: name },
				{
					contacts: [contact("email", email)],
					identities: [identity({ latin: "Fictional Studio" }, [{ latin: "Artist" }])],
				},
			),
			baseUpdatedAt: null,
		},
		"owner",
	);
	const file = await stage(encode([{ emails: [{ value: email }] }]));
	expect(file.rows[0]?.candidates).toMatchObject([{ personId: stored.id, displayName: name }]);
	const [dir] = await dirs();
	expect.assert(dir);
	expect(await readdir(join(runtime.dataDir, dir))).toEqual(["upload"]);
	expect(await readFile(join(runtime.dataDir, dir, "upload"))).toEqual(
		encode([{ emails: [{ value: email }] }]),
	);
	expect(JSON.stringify(file.rows[0]?.candidates)).toContain("Fictional Studio");
	await deletePerson(ctx, stored.id, { deleteCards: true }, "owner");
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
	const response = await rows(file);

	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body).toMatchObject({ rows: [{ candidates: [] }] });
	for (const value of [stored.id, name, "Fictional Studio", "Artist"])
		expect(JSON.stringify(body)).not.toContain(value);
});
it("refreshes capture status and totals after permanent deletion", async () => {
	const { ctx } = runtime;
	const front = await sharp({ create: { width: 120, height: 80, channels: 3, background: "blue" } })
		.png()
		.toBuffer();
	const data = [
		{ fn: name, createdAt: "2026-01-01T12:00:00Z", originalImageBase64: front.toString("base64") },
	];
	const initial = await stage(encode(data));
	const [first] = initial.rows;
	expect.assert(first);
	const card = await createCard(ctx, { front, clientKey: first.identity }, "owner");
	expect(await (await rows(initial)).json()).toMatchObject({
		summary: { alreadyHere: 1, new: 0 },
		rows: [{ status: "alreadyHere", cardId: card.id }],
	});
	const file = await stage(encode(data));
	expect(file.rows[0]).toMatchObject({ status: "alreadyHere", cardId: card.id });
	await deleteCard(ctx, card.id, "owner");
	const response = await rows(file);

	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body).toMatchObject({
		summary: { new: 0, alreadyHere: 0, deleted: 1 },
		rows: [{ status: "deleted", cardId: null, contentMatch: null }],
	});
	expect(JSON.stringify(body)).not.toContain(card.id);
});
it("blocks mail-only rows that fail new person preparation", async () => {
	const file = await stage(
		encode([{ emailBody: "draft only" }, { fn: name }, { note: "a".repeat(20001) }]),
	);
	expect(file.rows[2]).toMatchObject({ reason: "wallet_field_limit", canImport: false });
	const [row] = file.rows;
	expect.assert(row);
	expect(row).toMatchObject({ contactOnly: true, reason: "wallet_empty_contact" });
	const { edit } = mergeDraftIntoPerson(null, row.draft, {
		cardId: null,
		isSelf: false,
		defaultRegion: "TW",
		aiTagKeys: new Set(),
	});
	expect(() => preparePersonEdit(edit)).toThrow(/A person needs/);
	expect({
		allowed: row.canImport,
		blocked: file.summary.blocked,
		other: file.rows[1]?.canImport,
	}).toEqual({ allowed: false, blocked: 2, other: true });
});
it("keeps the source time but omits an unsavable received date after local conversion", async () => {
	const createdAt = "9999-12-31T23:00:00Z";
	const file = await stage(encode([{ fn: name, createdAt }]), "data.json", "?useCreationDate=1");
	const [row] = file.rows;
	expect.assert(row);
	expect(row).toMatchObject({
		canImport: true,
		createdAt,
		creationDate: null,
		receivedDate: null,
		warnings: [{ reason: "wallet_date" }],
	});
	expect(relationshipSchema.shape.receivedDate.safeParse(row.receivedDate).success).toBe(true);
});
it("localizes reconstructed name order in the editor and review", async () => {
	await writeSetting(runtime.ctx.db, runtime.ctx.now().toISOString(), "preferences", {
		language: "en",
		defaultRegion: "US",
		showLocalNumbers: false,
	});
	const file = await stage(encode([{ firstName: "Fictional", lastName: "Example" }]));
	const reason = file.rows[0]?.uncertain[0]?.reason;
	expect.assert(reason);
	expect(parseCheckReason(reason)?.code).toBe("@wallet_name_order");
	for (const key of ["cards.reasons", "overview.check"]) {
		expect(translate("en", `${key}.${reason}`)).toMatch(/order of the name/);
		expect(translate("zh-TW", `${key}.${reason}`)).toContain("排列順序");
	}
});
it("translates six file refusals and removes each failed upload", async () => {
	const cases: [string, Buffer, string, number][] = [
		["wallet_reference", encode([{ fn: name, originalImageFile: "card-1.jpg" }]), "x.json", 400],
		["wallet_cards", encode(Array(5001).fill({ fn: name })), "x.json", 400],
		["wallet_image", encode([{ fn: name, imageBase64: "YQ==" }]), "x.json", 415],
		["wallet_zip_damaged", (await walletZip([["data.json", "[]"]])).subarray(0, -5), "x.zip", 400],
		["wallet_zip_manifest", await walletZip([["other.json", "[]"]]), "x.zip", 400],
		["wallet_extension", encode([{ fn: name }]), "x.csv", 415],
	];
	for (const [reason, bytes, filename, status] of cases) {
		await refusal(
			await send(bytes, filename),
			status,
			reason,
			reason === "wallet_cards" ? { limit: 5000, size: 5001 } : {},
		);
		expect(await dirs()).toEqual([]);
	}
});
it("refuses repeated JSON members even in wrappers, escaped keys and nested unknown fields", async () => {
	for (const text of [
		'[{"fn":"First Example","fn":"Second Example"}]',
		'{"version":5,"version":4,"cards":[{"fn":"Second Example"}]}',
		'[{"fn":"One","emails":[{"value":"a@example.org","value":"b@example.org"}]}]',
		'[{"fn":"One","extra":[{"a":0,"\\u0061":0}]}]',
		'[{"fields":{"fn":"One","fn":"One"}}]',
	])
		await refusal(await send(Buffer.from(text)), 400, "wallet_duplicate_member");
	expect(await dirs()).toEqual([]);
});
it("rejects Big5 in a name and preserves UTF-8 line endings without writes or nested imports", async () => {
	const statements: string[] = [];
	runtime.ctx.db = runtime.ctx.db.withPlugin({
		transformQuery({ node }) {
			statements.push(node.kind);
			return node;
		},
		async transformResult({ result }) {
			return result;
		},
	});
	const big5 = Buffer.concat([
		Buffer.from('[{"fn":"'),
		Buffer.from([0xa4, 0xa4]),
		Buffer.from('"}]'),
	]);
	const invalid = await send(big5);
	expect(invalid.status).toBe(400);
	expect(await invalid.json()).toMatchObject({ error: { details: { reason: "wallet_shape" } } });
	expect(await dirs()).toEqual([]);
	const note = "測試\r一\r\n二\n三";
	const nested = await walletZip([["data.json", encode([{ fn: "Nested Example" }])]]);
	const input = Buffer.from(`\uFEFF[\r${JSON.stringify({ fn: name, note })}\r\n]\n`);
	const file = await walletZip([
		["資料/data.json", input],
		["資料/more.zip", nested],
		["資料/contacts.vcf", big5],
	]);
	const response = await send(file, "測試.zip");
	expect(response.status).toBe(200);
	const report = (await response.json()) as Report;
	expect(report).toMatchObject({
		summary: { total: 1 },
		ignored: ["資料/more.zip"],
		rows: [{ note }],
	});
	expect(await dirs()).toHaveLength(1);
	expect((await rows(report)).status).toBe(200);
	expect(
		(
			await client.request(`${base}/${report.token}?digest=${report.digest}`, {
				method: "DELETE",
			})
		).status,
	).toBe(204);
	expect(await dirs()).toEqual([]);
	expect(new Set(statements)).toEqual(new Set(["SelectQueryNode"]));
});
it("counts actual ZIP directories and preserves the staged file on overflow", async () => {
	const entries: [string, string][] = [["data.json", '[{"fn":"Example"}]']];
	for (let i = 1; i < 20010; i++) entries.push([`folder-${i}/`, ""]);
	const ok = await send(await walletZip(entries), "count.zip");
	expect(ok.status).toBe(200);
	const file = (await ok.json()) as Report;
	expect(file.ignoredCount).toBe(0);
	const prior = await dirs();
	expect(prior).toHaveLength(1);
	entries.push(["extra/", ""]);
	const over = await send(await walletZip(entries), "count.zip");
	expect(over.status).toBe(400);
	await refusal(over, 400, "wallet_zip_entries", { limit: 20010, size: 20011 });
	expect(await dirs()).toEqual(prior);
	const page = await rows(file);
	expect(page.status).toBe(200);
	expect(page.headers.get("Cache-Control")).toBe("no-store");
}, 180_000);
it("localizes preview compression and applies identical byte limits to ZIP and base64", async () => {
	const compressed = await walletZip(
		[["data.json", encode([{ fn: name, note: "a".repeat(50000) }])]],
		true,
	);
	await refusal(await send(compressed, "ratio.zip"), 400, "wallet_zip_ratio", { maxRatio: 100 });
	expect(await dirs()).toEqual([]);
	const picture = await sharp({
		create: { width: 123, height: 87, channels: 3, background: "yellow" },
	})
		.webp()
		.toBuffer();
	const file = await walletZip([
		["data.json", encode([{ fn: name, displayImageFile: "card-1-display.webp" }])],
		["images/card-1-display.webp", picture],
	]);
	const embedded = encode([{ fn: name, imageBase64: picture.toString("base64") }]);
	for (const [size, status] of [
		[picture.length, 200],
		[picture.length - 1, 400],
	] as const) {
		runtime.config.maxUploadBytes = size;
		expect((await send(file, "image.zip")).status).toBe(status);
		expect((await send(embedded)).status).toBe(status);
		expect(await dirs()).toHaveLength(1);
	}
});
it("accepts deep unknown fields and rejects deep names or broken JSON", async () => {
	const deep = `${"[".repeat(512)}0${"]".repeat(512)}`;
	const response = await send(Buffer.from(`[{"fn":"Example","other":${deep}}]`));
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ notImported: [{ name: "other", count: 1 }] });
	for (const text of [`[{"fn":${deep}}]`, '[{"fn":"Example"}', '[{"fn":"broken\rline"}]']) {
		const invalid = await send(Buffer.from(text));
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toMatchObject({ error: { details: { reason: "wallet_shape" } } });
	}
});
it.each([true, false])(
	"finishes an in-flight picture across a replacement with cancellation %s",
	async (cancel) => {
		const picture = await sharp({
			create: { width: 120, height: 80, channels: 3, background: "blue" },
		})
			.png()
			.toBuffer();
		const file = await stage(encode([{ fn: name, imageBase64: picture.toString("base64") }]));
		const first = await dirs();
		const thumb = images.makeThumbnail;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let start!: () => void;
		const entered = new Promise<void>((resolve) => {
			start = resolve;
		});
		const decoder = vi.spyOn(images, "makeThumbnail").mockImplementationOnce(async (bytes) => {
			start();
			await gate;
			return thumb(bytes);
		});
		const reading = client.request(`${base}/${file.token}/rows/1/picture?digest=${file.digest}`);
		const controller = new AbortController();
		const body = new FormData();
		body.set("file", new File(['[{"fn":"Replacement Example"}]'], "new.json"));
		const page = wallet.walletPage;
		let ready!: () => void;
		const prepared = new Promise<void>((resolve) => {
			ready = resolve;
		});
		let commit!: () => void;
		const handoff = new Promise<void>((resolve) => {
			commit = resolve;
		});
		vi.spyOn(wallet, "walletPage").mockImplementationOnce(async (...args) => {
			const result = await page(...args);
			ready();
			await handoff;
			return result;
		});
		try {
			await Promise.race([entered, reading]);
			expect(decoder).toHaveBeenCalledOnce();
			const replacing = client.request(preview, {
				method: "POST",
				body,
				signal: controller.signal,
			});
			await Promise.race([prepared, replacing]);
			expect(await dirs()).toHaveLength(2);
			expect((await rows(file)).status).toBe(200);
			if (cancel) controller.abort();
			commit();
			const response = await replacing;
			if (cancel) {
				await refusal(response, 400, "wallet_cancelled");
				expect((await rows(file)).status).toBe(200);
				expect(await dirs()).toEqual(first);
			} else {
				expect(response.status).toBe(200);
				expect((await rows(file)).status).toBe(404);
				expect((await rows((await response.json()) as Report)).status).toBe(200);
				expect(await dirs()).toHaveLength(2);
				await refusal(await send(json), 409, "wallet_busy");
			}
		} finally {
			commit();
			release();
		}
		const result = await reading;
		expect(result.status).toBe(200);
		expect(Buffer.from(await result.arrayBuffer())).toEqual((await thumb(picture)).bytes);
		await vi.waitFor(async () => expect(await dirs()).toHaveLength(1));
	},
);

it("excludes oversized projections from matching and keeps the other rows", async () => {
	const { ctx } = runtime;
	await savePerson(ctx, null, { edit: person({ latin: name }), baseUpdatedAt: null }, "owner");
	const file = await stage(
		encode([
			{ fn: name, orgName: "x".repeat(501) },
			{ fn: name, note: "x".repeat(20001) },
			{ fn: name, categories: "a".repeat(61) },
			{ fn: "Nobody Else" },
		]),
		"names.json",
		"?allCategories=1",
	);
	expect(file.rows[0]).toMatchObject({
		candidates: [],
		duplicatePosition: null,
		reason: "wallet_field_limit",
	});
	expect(file.rows[1]).toMatchObject({ candidates: [{ displayName: name }], duplicatePosition: 3 });
	expect(file.rows[2]).toMatchObject({ candidates: [{ displayName: name }], duplicatePosition: 2 });
	// A row alone in its file is not its own peer.
	expect(file.rows[3]).toMatchObject({ candidates: [], duplicatePosition: null });
});

it("checks cleaned contact substance and preserves file peers across page boundaries", async () => {
	const file = await stage(
		encode([
			{ emails: [{ value: email }] },
			{ orgName: "   ", title: "Title", emails: [{ value: "  " }] },
			{ orgName: "Example Studio" },
			...Array(97).fill({ fn: "Sample" }),
			{ emails: [{ value: email }] },
		]),
	);
	expect(file.rows[0]).toMatchObject({ duplicatePosition: 101, candidates: [] });
	expect(file.rows[1]).toMatchObject({ canImport: false, reason: "wallet_empty_contact" });
	expect(file.rows[2]).toMatchObject({ canImport: true });
	expect(file.summary.blocked).toBe(1);
	const saved = await savePerson(
		runtime.ctx,
		null,
		{ edit: person({ latin: name }, { contacts: [contact("email", email)] }), baseUpdatedAt: null },
		"owner",
	);
	const page = await client.request(`${url(file)}&cursor=100`);
	expect(await page.json()).toMatchObject({
		summary: { total: 101, blocked: 1 },
		rows: [{ position: 101, duplicatePosition: 1, candidates: [{ personId: saved.id }] }],
	});
});

it("distinguishes multipart refusals and preserves the upload limits", async () => {
	function post(body?: string, boundary = "x") {
		return client.request(preview, {
			method: "POST",
			headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
			body: body ?? null,
		});
	}
	await refusal(await post(), 400, "wallet_form_missing");
	await refusal(await post("bad", "x".repeat(71)), 400, "wallet_form_boundary", { limit: 70 });
	await refusal(await post("--x\r\nother\r\n\r\n--x--"), 400, "wallet_form_disposition");
	await refusal(await post(`--x\r\n${"x".repeat(16385)}\r\n\r\n`), 400, "wallet_form_headers", {
		limit: 16384,
	});
	await refusal(await post("invalid data here"), 400, "wallet_form_body");
	await refusal(await post("--x--"), 400, "wallet_form_incomplete");
	const part =
		'--x\r\nContent-Disposition: form-data; name="file"; filename="second.json"\r\n\r\n[]\r\n';
	// A body that stops before the closing boundary is not a complete file.
	await refusal(await post(part), 400, "wallet_form_incomplete");
	await refusal(await post(`${part}${part}--x--\r\n`), 400, "wallet_form_multiple", { limit: 1 });
	// Only the native restore route takes a bare ZIP body.
	const bare = await client.request(preview, {
		method: "POST",
		headers: { "Content-Type": "application/zip" },
		body: new Uint8Array(await walletZip([["data.json", "[]"]])),
	});
	await refusal(bare, 415, "wallet_multipart");
	expect(await dirs()).toEqual([]);
});

it("translates ZIP header, checksum, entry, path, folder and size refusals", async () => {
	const good = await walletZip([["data.json", "[]"]], true);
	const central = good.indexOf("PK\x01\x02");
	for (const [index, value, reason] of [
		[30, 65, "header"],
		[8, 0, "header"],
		[central + 16, 0, "checksum"],
		[central + 8, 1, "entry"],
		[central + 41, 160, "path"],
	] as const) {
		const copy = Buffer.from(good);
		copy[index] = value;
		await refusal(await send(copy, "test.zip"), 400, `wallet_zip_${reason}`);
	}
	for (const [index, value, reason] of [
		[central + 20, good.length + 1, "compressed"],
		[central + 24, 1024 ** 3 + 1, "expanded"],
	] as const) {
		const copy = Buffer.from(good);
		copy.writeUInt32LE(value, index);
		await refusal(await send(copy, "test.zip"), 400, `wallet_zip_${reason}`, {
			limit: value - 1,
			size: value,
		});
	}
	await refusal(
		await send(
			await walletZip([
				["a/data.json", "[]"],
				["b/other", ""],
			]),
			"test.zip",
		),
		400,
		"wallet_zip_folder",
	);
	expect(await dirs()).toEqual([]);
});

it("reports cancellation of a staged ZIP picture read", async () => {
	const zip = await walletZip([
		["data.json", encode([{ originalImageFile: path }])],
		[path, await image().jpeg().toBuffer()],
	]);
	const file = await stage(zip, "image.zip");
	await refusal(
		await client.request(url(file, "/rows/1/picture"), { signal: AbortSignal.abort() }),
		400,
		"wallet_cancelled",
	);
});

it("pages undecided rows in file order with a file-wide summary and filtered offsets", async () => {
	await savePerson(
		runtime.ctx,
		null,
		{ edit: person({ latin: name }), baseUpdatedAt: null },
		"owner",
	);
	const cards = [
		{ fn: name, originalImageFile: path },
		{ fn: " " },
		{ fn: name },
		...Array.from({ length: 199 }, (_, i) => [
			{ fn: `Paper Test ${i}` },
			{ fn: `Paper Test ${i}` },
		]).flat(),
		{ fn: "Paper Tail" },
	];
	const file = await stage(
		await walletZip([
			["data.json", JSON.stringify(cards)],
			[path, await image().jpeg().toBuffer()],
		]),
		"records.zip",
	);
	expect(file.summary).toMatchObject({ total: 402, new: 402, blocked: 1, undecided: 200 });
	expect(file.rows.slice(0, 5).map((r) => r.suggested)).toEqual([
		"draft",
		null,
		"undecided",
		"new",
		"undecided",
	]);
	async function filtered(cursor: string) {
		const response = await client.request(`${url(file)}&only=undecided&cursor=${cursor}`);
		expect(response.status).toBe(200);
		const body = await response.json();
		const page = walletPageSchema.parse(body);
		expect(page).toEqual(body);
		expect(page.summary).toEqual(file.summary);
		expect(page.rows.every((row) => row.suggested === "undecided")).toBe(true);
		return page;
	}
	const first = await filtered("0");
	expect(first.nextCursor).toBe("100");
	const last = await filtered(String(first.nextCursor));
	expect(last.nextCursor).toBeNull();
	expect(first.rows).toHaveLength(100);
	expect(last.rows).toHaveLength(100);
	expect([...first.rows, ...last.rows].map((row) => row.position)).toEqual(
		Array.from({ length: 200 }, (_, i) => 3 + i * 2),
	);
	expect(await filtered("199")).toMatchObject({
		rows: [{ position: 401, duplicatePosition: 400 }],
		nextCursor: null,
	});
	expect(await filtered("200")).toMatchObject({ rows: [], nextCursor: null });
});

it("looks up picture matches only for the unfiltered window, including its boundaries", async () => {
	const lookup = vi.spyOn(imports, "previewInSnapshot");
	const cards = Array.from({ length: 101 }, (_, i) => ({
		fn: `Paper ${i}`,
		originalImageFile: path,
	}));
	const file = await stage(
		await walletZip([
			["data.json", JSON.stringify(cards)],
			[path, await image().jpeg().toBuffer()],
		]),
		"pictures.zip",
	);
	expect(lookup.mock.lastCall?.[1]).toHaveLength(100);
	const last = await client.request(`${url(file)}&cursor=100`);
	expect(await last.json()).toMatchObject({ rows: [{ position: 101 }], nextCursor: null });
	expect(lookup.mock.lastCall?.[1].map((row) => row.position)).toEqual([101]);
	const empty = await client.request(`${url(file)}&only=undecided`);
	expect(await empty.json()).toEqual({ summary: file.summary, rows: [], nextCursor: null });
	expect(lookup.mock.lastCall?.[1]).toHaveLength(0);
});

it("refuses unknown or empty wallet row filters as bad requests", async () => {
	const file = await stage();
	for (const only of ["new", "", "Undecided", "undecided&only=new", "undecided&only=undecided"]) {
		const response = await client.request(`${url(file)}&only=${only}`);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { code: "bad_request", details: { reason: "wallet_cursor" } },
		});
	}
});

it("ends paging at a full last page", async () => {
	const cards = Array.from({ length: 200 }, (_, i) => ({ fn: `${name} ${i}`, createdAt }));
	const file = await stage(encode(cards));
	expect(file.rows).toHaveLength(100);
	expect(file.nextCursor).toBe("100");
	const last = (await (await client.request(`${url(file)}&cursor=100`)).json()) as Report;
	expect(last.rows.map((row) => row.position)).toEqual(cards.slice(100).map((_, i) => i + 101));
	expect(last.nextCursor).toBeNull();
});

it("ends a blocked upload on shutdown instead of waiting for the sender", async () => {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const pending = client.request(preview, {
		method: "POST",
		headers: { "Content-Type": "multipart/form-data; boundary=x" },
		body: readable,
		duplex: "half",
	});
	const writer = writable.getWriter();
	await writer.write(
		Buffer.from(
			'--x\r\nContent-Disposition: form-data; name="file"; filename="file.json"\r\n\r\n[',
		),
	);
	try {
		expect(await dirs()).toHaveLength(1);
		const closed = runtime.close();
		await refusal(await pending, 400, "wallet_cancelled");
		await closed;
		expect(await dirs()).toEqual([]);
	} finally {
		await writer.abort().catch(() => undefined);
	}
});

it("keeps the preview token out of failure logs", async () => {
	const file = await stage();
	const messages: string[] = [];
	runtime.ctx.log = createLogger("error", (line) => messages.push(line));
	vi.spyOn(wallet, "walletPage").mockRejectedValueOnce(new Error("fictional failure"));
	expect((await client.request(url(file))).status).toBe(500);
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("/api/import/wallet/[redacted]");
	expect(messages[0]).not.toContain(file.token);
});
async function currentPreview() {
	const response = await client.request(preview);
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(walletPreviewSchema.nullable().parse(body)).toEqual(body);
	return body;
}
it("attaches only to a live preview, refreshing its inactivity deadline", async () => {
	expect(await currentPreview()).toBeNull();
	const first = await stage();
	expect((await client.anonymous(preview, { headers: await bearer("read") })).status).toBe(403);
	expect(
		(await client.request(preview, { headers: { "Sec-Fetch-Site": "cross-site" } })).status,
	).toBe(403);
	expect(await currentPreview()).toEqual(first);
	expect((await client.request(url(first, ""), { method: "DELETE" })).status).toBe(204);
	expect(await currentPreview()).toBeNull();
	const second = await stage();
	now += 30 * 60000;
	expect(await currentPreview()).toEqual(second);
	now += 59 * 60000;
	expect(await currentPreview()).toEqual(second);
	now += 60 * 60000;
	expect(await currentPreview()).toBeNull();
});
it("round trips preview, rows and apply replies with every warning", async () => {
	const upright = "images/card-2.jpg";
	const zip = await walletZip([
		[
			"data.json",
			JSON.stringify([
				{
					firstName: name,
					originalImageFile: path,
					categories: "Fiction",
					unknown: 1,
					createdAt: "9999-12-31T23:00:00Z",
				},
				{ fn: name, displayImageFile: path, background: "x".repeat(4001) },
				{ fn: name },
				{ fn: "x".repeat(501) },
				{ fn: name, originalImageFile: upright, cropQuad: fullFrameQuad(1.1, 1) },
			]),
		],
		[path, await image().withMetadata({ orientation: 6 }).jpeg().toBuffer()],
		[upright, await image().jpeg().toBuffer()],
		["other", "ignore"],
	]);
	const file = await stage(zip, "example.zip", "?longNotes=omitBackground&allCategories=1");
	expect(file.rows.flatMap((row) => row.warnings.map((w) => w.reason))).toEqual([
		"wallet_date",
		"wallet_orientation",
		"wallet_cropped_only",
		"wallet_long_note",
	]);
	expect(file.rows.map((row) => row.reason)).toEqual([
		null,
		null,
		null,
		"wallet_field_limit",
		"wallet_corners",
	]);
	expect(file.summary.blocked).toBe(2);
	expect(await currentPreview()).toEqual(file);
	const page = await (await client.request(url(file))).json();
	expect(walletPageSchema.parse(page)).toEqual(page);
	for (const method of ["POST", "GET", "DELETE"]) {
		const response = await client.request(
			url(file, "/apply"),
			method === "POST"
				? {
						method,
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ rest: "suggested", decisions: [] }),
					}
				: { method },
		);
		expect(response.status).toBe(method === "POST" ? 202 : 200);
		const body = await response.json();
		expect(walletStatusSchema.parse(body)).toEqual(body);
	}
});
