import { createWriteStream } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { embedding, ScriptedFaceEngine } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { MOCK_API_KEY, startMockUpstream } from "../../../../tools/mock-upstream/server.ts";
import { cardDetailSchema } from "../../../shared/api.ts";
import { emptyDraft, emptyExtraction } from "../../../shared/extraction.ts";
import { fullFrameQuad } from "../../../shared/geometry.ts";
import { newId } from "../../../shared/ids.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { sha256Hex } from "../../blobs/store.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../../domain/backup.ts";
import { createCard, createCardWithDraft, setCardSide } from "../../domain/cards.ts";
import { assignFace } from "../../domain/faces.ts";
import { sweepUnreferencedBlobs } from "../../domain/lifecycle.ts";
import { savePerson } from "../../domain/people.ts";
import { createCardWork } from "../../domain/pipeline.ts";

let runtime: TestRuntime;
let client: TestClient;
let front: Buffer;
let engine: ScriptedFaceEngine;
const whole = { quad: fullFrameQuad(600, 400), rotation: 0 };
const inset = { quad: fullFrameQuad(410, 280), rotation: 90 };
const post = { method: "POST" };

beforeEach(async () => {
	engine = new ScriptedFaceEngine();
	runtime = await createTestRuntime({}, { faces: engine });
	client = await signedInApp(runtime);
	front = await renderTestCard({ width: 600, height: 400, lines: ["Ink Test"] });
});
afterEach(async () => {
	await runtime.dispose();
});

async function capture(options: { back?: Buffer; cropped?: { front: Buffer } } = {}) {
	const card = await createCardWithDraft(runtime.ctx, { front, draft: emptyDraft(), ...options });
	const path = `/api/cards/${card.id}`;
	const side = `${path}/sides/front`;
	return {
		id: card.id,
		path,
		side,
		adjust: `${side}/adjust`,
		undo: `${side}/undo-adjust`,
		enhanced: `${side}/enhanced`,
	};
}

async function detail(url: string, init?: RequestInit) {
	const response = await client.request(url, init);
	expect(response.status, url).toBe(200);
	return cardDetailSchema.parse(await response.json());
}
const json = (value: unknown) => ({
	...post,
	body: JSON.stringify(value),
	headers: { "Content-Type": "application/json" },
});
async function drain() {
	const worker = createCardWork(runtime.ctx);
	try {
		await worker.idle();
	} finally {
		await worker.stop();
	}
}
async function claimPrintedFace(path: string) {
	engine.next({ vector: embedding({ 0: 1 }), x: 60, y: 50 });
	await drain();
	const [face] = (await detail(path)).printedFaces;
	expect.assert(face);
	const { ctx } = runtime;
	const edit = person({ latin: "Test Ink" });
	const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	await ctx.db
		.transaction()
		.execute((tx) => assignFace(tx, ctx.now().toISOString(), face.id, id, { actor: "owner" }));
	return { id: face.id, personId: id };
}

async function code() {
	const { db, now } = runtime.ctx;
	const image = await db
		.selectFrom("card_image")
		.select("id")
		.where("side", "=", "front")
		.executeTakeFirstOrThrow();
	await db
		.insertInto("qr_payload")
		.values({
			id: newId(),
			card_image_id: image.id,
			text: "Ink Test",
			kind: "text",
			format: "QR_CODE",
			created_at: now().toISOString(),
		})
		.execute();
}
async function token(scope: "read" | "write") {
	const { db, now } = runtime.ctx;
	const result = await createApiToken(db, now().toISOString(), { scope, name: scope });
	return { Authorization: `Bearer ${result.token}` };
}
async function snapshot() {
	const { db, blobs } = runtime.ctx;
	const keys: string[] = [];
	for await (const sha of blobs.list()) keys.push(sha);
	const records = await db.selectFrom("blob").selectAll().orderBy("sha256").execute();
	return {
		records,
		keys: keys.sort(),
		hashes: await Promise.all(records.map(async (r) => sha256Hex(await blobs.get(r.sha256)))),
		images: await db.selectFrom("card_image").selectAll().orderBy("id").execute(),
		history: await db.selectFrom("change_log").selectAll().orderBy("id").execute(),
		cards: await db.selectFrom("card").selectAll().orderBy("id").execute(),
	};
}

it("resets to the whole unturned photo, then undoes once through the same preparation path", async () => {
	const { adjust, undo, path } = await capture();
	await detail(adjust, json(inset));
	await drain();
	const prior = (await detail(path)).images[0];
	await code();
	const events: string[] = [];
	runtime.ctx.events.subscribe((e) => events.push(e.type));
	const reset = await detail(adjust, json(whole));
	expect(reset).toMatchObject({
		imageRev: 2,
		processStatus: "queued",
		codes: [],
		images: [{ ...whole, cropMethod: "manual", undoAdjustmentId: expect.any(String) }],
	});
	expect(events).toEqual(["card", "job"]);
	engine.next({ vector: embedding({ 0: 1 }), x: 60, y: 50 });
	await drain();
	const prepared = await detail(path);
	expect(prepared.printedFaces).toHaveLength(1);
	const sha = prepared.images[0]?.croppedSha;
	expect.assert(sha);
	expect(await sharp(await runtime.ctx.blobs.get(sha)).metadata()).toMatchObject({
		width: 600,
		height: 400,
	});
	await code();
	events.length = 0;
	const restored = await detail(undo, post);
	expect(restored).toMatchObject({
		imageRev: 3,
		processStatus: "queued",
		codes: [],
		printedFaces: [],
		images: [{ ...inset, cropMethod: "manual" }],
	});
	expect(events).toEqual(["card", "job"]);
	expect(restored.images[0]?.undoAdjustmentId).toBeUndefined();
	const { history } = await snapshot();
	const state = (values: typeof inset) => ({ side: "front", ...values, method: "manual" });
	const [edit, reverse] = history.slice(-2);
	expect(edit).toMatchObject({ id: reset.images[0]?.undoAdjustmentId, action: "adjust_picture" });
	expect(reverse).toMatchObject({ action: "undo_adjust_picture", actor: "owner" });
	expect(JSON.parse(edit?.before_json ?? "null")).toEqual(state(inset));
	expect(JSON.parse(edit?.after_json ?? "null")).toEqual(state(whole));
	expect(reverse?.before_json).toBe(edit?.after_json);
	expect(reverse?.after_json).toBe(edit?.before_json);
	expect((await client.request(undo, post)).status).toBe(404);
	await drain();
	expect((await detail(path)).images[0]?.croppedSha).toEqual(prior?.croppedSha);
	expect((await detail(adjust, json(whole))).images[0]?.undoAdjustmentId).toBeTruthy();
});

it("restores SQL null and the empty method even after the worker renders a fallback", async () => {
	const { adjust, undo, path } = await capture();
	expect((await client.request(undo, post)).status).toBe(404);
	await detail(adjust, json(inset));
	const claim = await claimPrintedFace(path);
	const restored = await detail(undo, post);
	expect((await snapshot()).images[0]?.crop_quad_json).toBeNull();
	expect(restored.printedFaces).toMatchObject([claim]);
	expect(restored.printedFaces[0]?.box.x).toBeCloseTo(50);
	expect(restored.printedFaces[0]?.box.y).toBeCloseTo(180);
	expect(restored.images[0]).toMatchObject({ quad: null, cropMethod: "", rotation: 0 });
	await drain();
	expect((await snapshot()).images[0]).toMatchObject({
		crop_quad_json: null,
		crop_method: "",
		rotation: 0,
	});
	expect(await detail(path)).toMatchObject({
		processStatus: "ready",
		images: [{ quad: null, croppedSha: expect.any(String) }],
	});
});

it("restores an automatic outline from a token adjustment independently of the other side", async () => {
	const { id, path, adjust, undo } = await capture({ back: front });
	const back = `${path}/sides/back`;
	await runtime.ctx.db
		.updateTable("card_image")
		.set({ crop_quad_json: JSON.stringify(inset.quad), crop_method: "contour", rotation: 270 })
		.where("side", "=", "front")
		.execute();
	const init = json(whole);
	await detail(adjust, { ...init, headers: { ...init.headers, ...(await token("write")) } });
	await detail(`${back}/adjust`, json(inset));
	const result = await detail(undo, post);
	expect(result.images[1]?.undoAdjustmentId).toBeTruthy();
	await drain();
	expect((await detail(path)).images[0]).toMatchObject({
		quad: inset.quad,
		cropMethod: "contour",
		rotation: 270,
	});
	await setCardSide(runtime.ctx, id, "back", front, "owner");
	expect((await detail(path)).images[1]?.undoAdjustmentId).toBeUndefined();
	expect((await client.request(`${back}/undo-adjust`, post)).status).toBe(404);
});

it("rejects stale IDs and changes to any logged outline value without a write", async () => {
	const { adjust, undo } = await capture();
	const first = await detail(adjust, json(inset));
	await detail(adjust, json(inset));
	async function conflict(url: string) {
		const before = await snapshot();
		const response = await client.request(url, post);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "picture_changed" } },
		});
		expect(await snapshot()).toEqual(before);
	}
	await conflict(`${undo}?change=${first.images[0]?.undoAdjustmentId}`);
	for (const patch of [{ rotation: 0 }, { crop_method: "flood" }, { crop_quad_json: null }]) {
		await runtime.ctx.db
			.updateTable("card_image")
			.set({
				rotation: 90,
				crop_method: "manual",
				crop_quad_json: JSON.stringify(inset.quad),
				...patch,
			})
			.execute();
		await conflict(undo);
	}
});

it("requires an owner and same origin for undo and refuses archived cards", async () => {
	const { path, adjust, undo, enhanced } = await capture();
	await detail(adjust, json(inset));
	for (const url of [adjust, undo]) {
		expect((await client.anonymous(url, { ...post, headers: await token("read") })).status).toBe(
			403,
		);
		expect(
			(await client.request(url, { ...post, headers: { Origin: "https://elsewhere.test" } }))
				.status,
		).toBe(403);
	}
	expect((await client.anonymous(undo, { ...post, headers: await token("write") })).status).toBe(
		403,
	);
	expect((await client.anonymous(undo, post)).status).toBe(401);
	expect((await client.anonymous(enhanced)).status).toBe(401);
	for (const url of [enhanced, `${path}/sides/back/enhanced`]) {
		const absent = await client.request(url);
		expect(absent.status).toBe(404);
		expect(await absent.json()).toMatchObject({
			error: { code: "not_found", message: "No crop available for this side" },
		});
	}
	expect((await client.request(`${path}/sides/back/undo-adjust`, post)).status).toBe(404);
	await detail(`${path}/archive`, post);
	expect((await client.request(undo, post)).status).toBe(409);
	expect((await client.request(adjust, json(whole))).status).toBe(409);
});

it("enhances only the current crop for readers without caching, writes or changed hashes", async () => {
	const { adjust, enhanced } = await capture();
	await detail(adjust, json(inset));
	await drain();
	const before = await snapshot();
	const cropSha = before.images[0]?.cropped_sha;
	expect.assert(cropSha);
	const bytes = await runtime.ctx.blobs.get(cropSha);
	const expected = await sharp(bytes)
		.normalise()
		.sharpen({ sigma: 0.8 })
		.jpeg({ quality: 90 })
		.toBuffer();
	expect(sha256Hex(expected)).not.toBe(cropSha);
	for (const site of ["cross-site", "same-site"]) {
		expect((await client.request(enhanced, { headers: { "sec-fetch-site": site } })).status).toBe(
			403,
		);
	}
	for (const response of [
		await client.request(enhanced),
		await client.anonymous(enhanced, { headers: await token("read") }),
	]) {
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		expect(response.headers.get("content-type")).toBe("image/jpeg");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("content-length")).toBe(String(expected.length));
		expect(sha256Hex(new Uint8Array(await response.arrayBuffer()))).toEqual(sha256Hex(expected));
	}
	expect(await snapshot()).toEqual(before);
});

it("retains a supplied crop and thumbnail for undo through cleanup and backup, then releases them", async () => {
	const supplied = await renderTestCard({ lines: ["Independent Crop"], width: 500, height: 320 });
	const { path, adjust, undo } = await capture({ cropped: { front: supplied } });
	const original = (await detail(path)).images[0];
	expect.assert(original?.croppedSha && original.thumbSha);
	await detail(adjust, json(inset));
	const claim = await claimPrintedFace(path);
	const sweep = () =>
		sweepUnreferencedBlobs({
			...runtime.ctx,
			now: () => new Date(runtime.ctx.now().getTime() + 3600001),
		});
	await sweep();
	const file = join(runtime.dataDir, "undo.zip");
	await writeInstallationBackup(runtime.ctx, createWriteStream(file));
	const copy = await createTestRuntime();
	try {
		await restoreInstallationBackup(copy.ctx, file);
		for (const key of [original.croppedSha, original.thumbSha])
			expect(await copy.ctx.blobs.exists(key)).toBe(true);
	} finally {
		await copy.dispose();
	}
	const restored = await detail(undo, post);
	expect(restored.printedFaces).toMatchObject([claim]);
	// A supplied crop is independent. Coordinates from the manual crop cannot be reused.
	expect(restored.printedFaces[0]?.box.x).toBeLessThan(0);
	await drain();
	expect((await detail(path)).images[0]).toEqual(original);
	await detail(adjust, json(inset));
	await detail(adjust, json(whole));
	await drain();
	await sweep();
	for (const key of [original.croppedSha, original.thumbSha])
		expect(await runtime.ctx.blobs.exists(key)).toBe(false);
});

it("releases a supplied back crop once the back it could restore is removed", async () => {
	const supplied = await renderTestCard({ lines: ["Back Crop"], width: 500, height: 320 });
	const back = await renderTestCard({ width: 600, height: 400, lines: ["Back Side"] });
	const card = await createCardWithDraft(runtime.ctx, {
		front,
		back,
		draft: emptyDraft(),
		cropped: { back: supplied },
	});
	const path = `/api/cards/${card.id}`;
	const original = (await detail(path)).images.find((image) => image.side === "back");
	expect.assert(original?.croppedSha && original.thumbSha);
	const kept = [original.croppedSha, original.thumbSha];
	await detail(`${path}/sides/back/adjust`, json(inset));
	const sweep = () =>
		sweepUnreferencedBlobs({
			...runtime.ctx,
			now: () => new Date(runtime.ctx.now().getTime() + 3600001),
		});
	await sweep();
	for (const key of kept) expect(await runtime.ctx.blobs.exists(key)).toBe(true);
	// The removal is the back's newest picture change, so nothing can undo the adjustment any more.
	const removed = await detail(`${path}/sides/back`, { method: "DELETE" });
	expect(removed.images.map((image) => image.side)).toEqual(["front"]);
	await drain();
	await sweep();
	for (const key of kept) expect(await runtime.ctx.blobs.exists(key)).toBe(false);
});

it("does not offer an unrecoverable legacy supplied picture", async () => {
	const { path, adjust, undo } = await capture();
	await detail(adjust, json(inset));
	await runtime.ctx.db
		.updateTable("change_log")
		.set({
			before_json: JSON.stringify({ side: "front", method: "supplied", quad: null, rotation: 0 }),
		})
		.where("action", "=", "adjust_picture")
		.execute();
	expect((await detail(path)).images[0]?.undoAdjustmentId).toBeUndefined();
	expect((await client.request(undo, post)).status).toBe(404);
});

it("keeps the restored turn when the queued reading suggests another", async ({
	onTestFinished,
}) => {
	const mock = await startMockUpstream();
	onTestFinished(() => mock.close());
	mock.control.defaultValue = { ...emptyExtraction(), uprightRotation: "90" };
	const configured = await createTestRuntime({
		MYNETWORK_AI_PROVIDER: "openai-compatible",
		MYNETWORK_AI_MODEL: "mock-gpt-small",
		MYNETWORK_AI_API_KEY: MOCK_API_KEY,
		MYNETWORK_AI_BASE_URL: mock.url,
	});
	onTestFinished(() => configured.dispose());
	const owner = await signedInApp(configured);
	const { id } = await createCard(configured.ctx, { front });
	const path = `/api/cards/${id}`;
	const worker = createCardWork(configured.ctx);
	try {
		await worker.idle();
		const read = async () => cardDetailSchema.parse(await (await owner.request(path)).json());
		const before = (await read()).images[0];
		expect(before?.rotation).toBe(90);
		expect(before?.undoAdjustmentId).toBeUndefined();
		expect((await owner.request(`${path}/sides/front/adjust`, json(whole))).status).toBe(200);
		expect((await owner.request(`${path}/sides/front/undo-adjust`, post)).status).toBe(200);
		await worker.idle();
		expect(mock.control.requests).toHaveLength(2);
		expect((await read()).images[0]).toEqual(before);
	} finally {
		await worker.stop();
	}
});
