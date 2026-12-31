import { createWriteStream } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { ScriptedFaceEngine } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable, writesColumn } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { cardSummarySchema, importDraftSchema } from "../../shared/api.ts";
import { emptyExtraction } from "../../shared/extraction.ts";
import { fullFrameQuad, type Quad } from "../../shared/geometry.ts";
import { createApiToken } from "../auth/tokens.ts";
import { sha256Hex } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import { makeThumbnail, normalizePhoto } from "../imaging/normalize.ts";
import * as warp from "../imaging/warp.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "./backup.ts";
import { CARD_JOBS, enqueueRead } from "./card-queue.ts";
import {
	adjustCardImage,
	countUnreadCards,
	createCard,
	createCardWithDraft,
	getCardDetail,
	loadCardRow,
	readWaitingCards,
	removeCardBack,
	reprocessCard,
	resetCardDraft,
	saveCardDraft,
	saveCardRelationship,
	setCardSide,
} from "./cards.ts";
import { confirmCard, previewConfirm } from "./confirm.ts";
import {
	archiveCard,
	deleteCard,
	deletePerson,
	restoreCard,
	sweepUnreferencedBlobs,
} from "./lifecycle.ts";
import { getPerson } from "./people.ts";
import { createCardWork, reconcileCards } from "./pipeline.ts";
import { tagProfileOf } from "./tag-suggest.ts";

const email = cardContact("email", "ink@example.org");
const role = draftIdentity({ latin: "Paper Moon Test Studio" }, [{ latin: "Cartographer" }], {
	isPrimary: true,
});
const fields = draft({ local: "紙測試", latin: "Ink Example" }, [role], {
	sharedContacts: [email],
	otherText: ["Private test slogan"],
	uncertain: [{ path: "person.name.local", reason: "Check handwriting" }],
});
const edited = draft({ latin: "Edited Example" }, []);
const answer = {
	...emptyExtraction(),
	person: { name: { local: "", latin: "AI Example" }, reading: "" },
};
const untouched = {
	extractionStatus: "not_requested",
	extraction: null,
	extractionProvider: "",
	extractionModel: "",
	hasImportDraft: true,
};
describe("cards with supplied fields", () => {
	const mock = useMockUpstream();
	const destination = () => ({ provider: "openai-compatible" as const, baseUrl: mock().url });
	const ai = () => ({
		MYNETWORK_AI_PROVIDER: "openai-compatible",
		MYNETWORK_AI_MODEL: "mock-gpt-small",
		MYNETWORK_AI_API_KEY: MOCK_API_KEY,
		MYNETWORK_AI_BASE_URL: mock().url,
	});
	let runtime: TestRuntime;
	let ctx: AppContext;
	let front: Buffer;
	let engine: ScriptedFaceEngine;
	beforeEach(async () => {
		engine = new ScriptedFaceEngine();
		runtime = await createTestRuntime(ai(), { faces: engine });
		ctx = runtime.ctx;
		front = await renderTestCard({ width: 600, height: 400, lines: ["Ink Example"] });
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await runtime.dispose();
	});

	async function drain(context = ctx) {
		const work = createCardWork(context, { retryDelayMs: () => 0 });
		try {
			await work.idle();
		} finally {
			await work.stop();
		}
	}
	const detail = (id: string) => getCardDetail(ctx.db, id);
	const reads = () =>
		ctx.db.selectFrom("job").selectAll().where("kind", "=", CARD_JOBS.read).execute();
	const requests = () => mock().control.requests;
	async function privateCard(id: string) {
		await drain();
		expect(requests()).toHaveLength(0);
		expect(await reads()).toEqual([]);
		expect(await detail(id)).toMatchObject({ ...untouched, processStatus: "ready" });
	}
	function form() {
		const data = new FormData();
		data.set("front", file(front));
		data.set("draft", JSON.stringify(fields));
		return data;
	}
	const file = (bytes: Uint8Array) => new File([new Uint8Array(bytes)], "test.jpg");
	async function token(scope: "read" | "write") {
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), { name: scope, scope });
		return { Authorization: `Bearer ${token}` };
	}

	it("keeps creation, preparation, owner edits, meeting, reset, restart and bulk reads local", async () => {
		const card = await createCardWithDraft(ctx, {
			front,
			draft: fields,
			portrait: front,
			relationship: relationship({ occasion: "Test day" }),
		});
		const { id } = card;
		expect(card).toMatchObject({
			status: "draft",
			personId: null,
			extractionStatus: "not_requested",
			processStatus: "queued",
			created: true,
		});
		expect(await detail(id)).toMatchObject({
			...untouched,
			draft: fields,
			draftSource: "import",
			relationship: { occasion: "Test day" },
			photos: [{}],
		});
		await privateCard(id);
		await saveCardDraft(ctx, id, edited);
		await saveCardRelationship(ctx, id, relationship({ note: "Again" }), "owner");
		await privateCard(id);
		expect(await detail(id)).toMatchObject({
			draft: edited,
			draftSource: "owner",
			relationship: { note: "Again" },
		});
		expect(JSON.parse((await loadCardRow(ctx.db, id)).import_draft_json ?? "null")).toEqual(fields);
		await archiveCard(ctx, id, "owner");
		await restoreCard(ctx, id, "owner");
		runtime = await runtime.reopen();
		ctx = runtime.ctx;
		expect(await reconcileCards(ctx, "startup")).toMatchObject({ read: 0, failed: 0 });
		expect(await countUnreadCards(ctx.db)).toEqual({ skipped: 0, failed: 0 });
		// Neither bulk mode should even attempt to arm a read on this card.
		const db = ctx.db.withPlugin({
			transformQuery({ node }) {
				expect(writesColumn("card", "extraction_status")(node)).toBe(false);
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		for (const includeFailed of [false, true])
			expect(await readWaitingCards({ ...ctx, db }, { includeFailed })).toBe(0);
		await privateCard(id);
		expect(await resetCardDraft(ctx, id)).toBe("import");
		expect(await detail(id)).toMatchObject({ draftSource: "import", draft: fields });
		await privateCard(id);
	});

	it("prepares every picture edit without opting in, then reads once and protects supplied fields", async () => {
		const { id } = await createCardWithDraft(ctx, { front, draft: fields });
		await privateCard(id);
		await saveCardDraft(ctx, id, edited);
		const actions = [
			() =>
				adjustCardImage(ctx, id, "front", { quad: fullFrameQuad(500, 310), rotation: 0 }, "owner"),
			() => adjustCardImage(ctx, id, "front", { quad: null, rotation: 90 }, "owner"),
			() => setCardSide(ctx, id, "front", front, "owner"),
			() => setCardSide(ctx, id, "back", front, "owner"),
			() => removeCardBack(ctx, id, "owner"),
		];
		for (const [index, change] of actions.entries()) {
			await change();
			expect(await detail(id)).toMatchObject({
				imageRev: index + 1,
				processStatus: "queued",
				draftSource: "owner",
				...untouched,
			});
			await privateCard(id);
		}
		await resetCardDraft(ctx, id);
		mock().control.enqueue({ value: answer }, { value: answer });
		await reprocessCard(ctx, id, { replaceDraft: false, destination: destination() });
		expect((await detail(id)).extractionStatus).toBe("pending");
		await drain();
		expect(requests()).toHaveLength(1);
		expect(await detail(id)).toMatchObject({
			extractionStatus: "done",
			extraction: answer,
			draftSource: "import",
			draft: fields,
		});
		await setCardSide(ctx, id, "front", front, "owner");
		expect((await detail(id)).extractionStatus).toBe("pending");
		await drain();
		expect(requests()).toHaveLength(2);
		await saveCardDraft(ctx, id, edited);
		await resetCardDraft(ctx, id);
		expect(await detail(id)).toMatchObject({
			draft: fields,
			draftSource: "import",
			extraction: answer,
		});
	});

	it("requires an owner session for the first read and keeps edits even if replacement was requested", async () => {
		const client = await signedInApp(runtime);
		const writer = await token("write");
		const send = (headers: Record<string, string>) =>
			client.anonymous("/api/cards", { method: "POST", body: form(), headers });
		expect((await send(await token("read"))).status).toBe(403);
		const created = await send(writer);
		expect(created.status).toBe(201);
		const { id } = cardSummarySchema.parse(await created.json());
		const path = `/api/cards/${id}`;
		const change = (suffix: string, body: unknown, method = "POST") =>
			client.request(path + suffix, { method, body: JSON.stringify(body) });
		expect((await change("/draft", { draft: edited }, "PUT")).status).toBe(200);
		expect((await change("/relationship", relationship({ note: "Test" }), "PUT")).status).toBe(200);
		expect(
			(await client.anonymous(`${path}/reprocess`, { method: "POST", headers: writer, body: "{}" }))
				.status,
		).toBe(403);
		await privateCard(id);
		expect(
			await (
				await client.request("/api/cards/read-waiting", {
					method: "POST",
					body: '{"includeFailed":true}',
				})
			).json(),
		).toEqual({ queued: 0 });
		await privateCard(id);
		mock().control.enqueue({ value: answer });
		expect(
			await (
				await change("/reprocess", { replaceDraft: true, base: edited, destination: destination() })
			).json(),
		).toMatchObject({
			extractionStatus: "pending",
		});
		await drain();
		expect(requests()).toHaveLength(1);
		expect(await detail(id)).toMatchObject({
			draft: edited,
			draftSource: "owner",
			extraction: answer,
		});
		expect(
			await (await client.request(`${path}/draft`, { method: "DELETE" })).json(),
		).toMatchObject({
			draft: fields,
			draftSource: "import",
		});
	});

	it("ignores a stray read job and rechecks permission after loading pictures", async () => {
		const { id } = await createCardWithDraft(ctx, { front, draft: fields });
		await privateCard(id);
		await enqueueRead(ctx.db, ctx.now().toISOString(), id, 0);
		await drain();
		expect(JSON.parse((await reads())[0]?.result_json ?? "null")).toEqual({
			skipped: "already_read",
		});
		expect(requests()).toHaveLength(0);
		await reprocessCard(ctx, id, { replaceDraft: false, destination: destination() });
		const get = ctx.blobs.get.bind(ctx.blobs);
		vi.spyOn(ctx.blobs, "get").mockImplementationOnce(async (sha) => {
			const bytes = await get(sha);
			await withdraw(id);
			return bytes;
		});
		await drain();
		expect(requests()).toHaveLength(0);
		expect(await detail(id)).toMatchObject(untouched);
	});

	// Simulate a stale worker. Production imports establish this state in the insert itself.
	async function withdraw(id: string) {
		await ctx.db
			.updateTable("card")
			.set({ extraction_status: "not_requested", extraction_provider: "", extraction_model: "" })
			.where("id", "=", id)
			.execute();
	}

	it("does not mark a stale claim running after consent changed", async () => {
		const { id } = await createCardWithDraft(ctx, { front, draft: fields });
		await privateCard(id);
		await reprocessCard(ctx, id, { replaceDraft: false, destination: destination() });
		const pause = new Hold(readsTable("card"));
		const done = drain({ ...ctx, db: ctx.db.withPlugin(pause) });
		try {
			await pause.reached;
			await withdraw(id);
		} finally {
			pause.release();
		}
		await done;
		expect(requests()).toHaveLength(0);
		expect(await detail(id)).toMatchObject(untouched);
	});

	it("discards a late result without sending another request after the state changed", async () => {
		const { id } = await createCardWithDraft(ctx, { front, draft: fields });
		await reprocessCard(ctx, id, { replaceDraft: false, destination: destination() });
		mock().control.enqueue({ value: answer, hold: "late" });
		const done = drain();
		// Vitest can start teardown on an outer timeout while the test body is still waiting.
		let released = false;
		function releaseAndDrain() {
			if (!released) mock().control.release("late");
			released = true;
			return done;
		}
		ctx.onClose(releaseAndDrain);
		try {
			await vi.waitUntil(() => requests().some((request) => request.hold === "late"), {
				timeout: 60_000,
			});
			await withdraw(id);
			expect(requests()).toHaveLength(1);
		} finally {
			await releaseAndDrain();
		}
		expect(await detail(id)).toMatchObject({ ...untouched, draft: fields });
		expect(requests()).toHaveLength(1);
	}, 120_000);

	it("rechecks the reading state after selecting a bulk batch", async () => {
		const { id } = await createCardWithDraft(ctx, { front, draft: fields });
		await privateCard(id);
		await ctx.db
			.updateTable("card")
			.set({ extraction_status: "skipped" })
			.where("id", "=", id)
			.execute();
		const pause = new Hold(readsTable("card"));
		const queued = readWaitingCards(
			{
				...ctx,
				withSnapshot: (work) => ctx.withSnapshot((snapshot) => work(snapshot.withPlugin(pause))),
			},
			{ includeFailed: true },
		);
		try {
			await pause.reached;
			await withdraw(id);
		} finally {
			pause.release();
		}
		expect(await queued).toBe(0);
		await privateCard(id);
	});

	const fractions: Quad = [
		{ x: 0.85, y: 0.9 },
		{ x: 0.1, y: 0.05 },
		{ x: 0.05, y: 0.8 },
		{ x: 0.95, y: 0.1 },
	];

	async function pixels(sha: string | null | undefined) {
		expect.assert(sha);
		const { data, info } = await sharp(await ctx.blobs.get(sha))
			.raw()
			.toBuffer({ resolveWithObject: true });
		return { width: info.width, height: info.height, digest: sha256Hex(data) };
	}

	it("matches a manual crop pixel for pixel on an EXIF-rotated original in any corner order", async () => {
		const upright = await sharp(front).withMetadata({ orientation: 6 }).jpeg().toBuffer();
		const imported = await createCardWithDraft(ctx, {
			front: upright,
			draft: fields,
			corners: { front: fractions },
		});
		const manual = await createCardWithDraft(ctx, { front: upright, draft: fields });
		const quad: Quad = [
			{ x: 40, y: 30 },
			{ x: 380, y: 60 },
			{ x: 340, y: 540 },
			{ x: 20, y: 480 },
		];
		await adjustCardImage(ctx, manual.id, "front", { quad, rotation: 0 }, "owner");
		await privateCard(imported.id);
		const [image] = (await detail(imported.id)).images;
		expect(image).toMatchObject({ width: 400, height: 600, quad, cropMethod: "manual" });
		expect(await pixels(image?.croppedSha)).toEqual(
			await pixels((await detail(manual.id)).images[0]?.croppedSha),
		);
	});

	it("uses supplied pictures for thumbnails, codes and faces until that side is adjusted", async () => {
		const qr = "mailto:other@example.org";
		const supplied = await sharp(await QRCode.toBuffer(qr, { width: 550 }))
			.withExif({
				IFD3: {
					GPSLatitudeRef: "N",
					GPSLatitude: "10/1 0/1 0/1",
					GPSLongitudeRef: "E",
					GPSLongitude: "20/1 0/1 0/1",
				},
			})
			.jpeg()
			.toBuffer();
		// The GPS IFD pointer (0x8825) is present in the little-endian TIFF header.
		expect((await sharp(supplied).metadata()).exif?.includes(Buffer.from([0x25, 0x88, 4, 0]))).toBe(
			true,
		);
		const normal = await normalizePhoto(supplied);
		const thumb = await makeThumbnail(normal.bytes);
		const client = await signedInApp(runtime);
		const data = form();
		data.set("frontCropped", file(supplied));
		data.set("back", file(front));
		data.set("backCropped", file(front));
		data.set("corners", JSON.stringify({ front: fractions }));
		const response = await client.request("/api/cards", { method: "POST", body: data });
		expect(response.status).toBe(201);
		const { id } = cardSummarySchema.parse(await response.json());
		const warps = vi.spyOn(warp, "warpWith");
		const detect = vi.spyOn(engine, "detect");
		await privateCard(id);
		expect(warps).not.toHaveBeenCalled();
		expect(detect).toHaveBeenCalledWith(normal.bytes);
		const prepared = await detail(id);
		expect(prepared).toMatchObject({
			draft: fields,
			draftSource: "import",
			codes: [{ side: "front", text: qr }],
			images: [
				{
					cropMethod: "supplied",
					croppedSha: sha256Hex(normal.bytes),
					thumbSha: sha256Hex(thumb.bytes),
					quad: [
						{ x: 60, y: 20 },
						{ x: 570, y: 40 },
						{ x: 510, y: 360 },
						{ x: 30, y: 320 },
					],
				},
				{
					cropMethod: "supplied",
					quad: null,
					croppedSha: sha256Hex((await normalizePhoto(front)).bytes),
				},
			],
		});
		const stored = await ctx.blobs.get(sha256Hex(normal.bytes));
		expect((await sharp(stored).metadata()).exif).toBeUndefined();
		const quad = fullFrameQuad(421, 231);
		await adjustCardImage(ctx, id, "front", { quad, rotation: 0 }, "owner");
		await privateCard(id);
		expect(warps).toHaveBeenCalledTimes(1);
		expect(warps).toHaveBeenCalledWith(ctx.imaging, (await normalizePhoto(front)).bytes, quad, {
			rotation: 0,
		});
		expect((await detail(id)).codes).toEqual([]);
		expect((await detail(id)).images[1]).toEqual(prepared.images[1]);
		mock().control.enqueue({ value: answer });
		await reprocessCard(ctx, id, { replaceDraft: false, destination: destination() });
		await drain();
		expect((await detail(id)).draft).toEqual(fields);
	});

	it("keeps a supplied front even when the reader suggests a turn, until the owner turns it", async () => {
		const cropped = await renderTestCard({ width: 400, height: 240, lines: ["Rotated"] });
		const { id } = await createCardWithDraft(ctx, {
			front,
			draft: fields,
			cropped: { front: cropped },
		});
		const original = (await detail(id)).images[0];
		const warps = vi.spyOn(warp, "warpWith");
		mock().control.enqueue({ value: { ...answer, uprightRotation: "90" } }, { value: answer });
		await reprocessCard(ctx, id, { replaceDraft: false, destination: destination() });
		await drain();
		expect(requests()).toHaveLength(1);
		expect((await detail(id)).images[0]).toEqual(original);
		expect(warps).not.toHaveBeenCalled();
		await adjustCardImage(ctx, id, "front", { quad: null, rotation: 90 }, "owner");
		await drain();
		const [turned] = (await detail(id)).images;
		expect(turned).toMatchObject({
			cropMethod: "manual",
			rotation: 90,
			quad: fullFrameQuad(600, 400),
		});
		expect(turned?.croppedSha).not.toEqual(original?.croppedSha);
	});

	it("normalizes large supplied crops and rejects unreadable or excessive images", async () => {
		const display = await renderTestCard({ width: 5000, height: 500, lines: ["Large"] });
		const { id } = await createCardWithDraft(ctx, {
			front,
			draft: fields,
			cropped: { front: display },
		});
		const [image] = (await detail(id)).images;
		expect(await pixels(image?.croppedSha)).toMatchObject({ width: 4096, height: 410 });
		const enormous = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="8001"/>',
		);
		for (const bytes of [Buffer.from("invalid"), enormous]) {
			await expect(
				createCardWithDraft(ctx, { front, draft: fields, cropped: { front: bytes } }),
			).rejects.toMatchObject({ code: "unsupported_media" });
		}
		expect(await ctx.db.selectFrom("card").select("id").execute()).toEqual([{ id }]);
	});

	it("rejects out-of-frame, non-finite, concave and tiny corners by side and accepts exactly 400 square pixels", async () => {
		const bad: Quad[] = [
			fullFrameQuad(1.001, 1),
			fullFrameQuad(1, 1.001),
			fullFrameQuad(Number.NaN, 1),
			[{ x: 0, y: -0.001 }, ...fullFrameQuad(1, 1).slice(1)] as Quad,
			[{ x: -0.1, y: 0 }, ...fullFrameQuad(1, 1).slice(1)] as Quad,
			[
				{ x: 0, y: 0 },
				{ x: 1, y: 0 },
				{ x: 0.2, y: 0.2 },
				{ x: 0, y: 1 },
			],
			fullFrameQuad(19 / 600, 20 / 400),
		];
		for (const back of bad) {
			await expect(
				createCardWithDraft(ctx, {
					front,
					back: front,
					draft: fields,
					corners: { back },
					cropped: { back: front },
				}),
			).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("back") });
		}
		expect(await ctx.db.selectFrom("card").selectAll().execute()).toEqual([]);
		await sweepUnreferencedBlobs({ ...ctx, now: () => new Date(ctx.now().getTime() + 3600001) });
		expect(await ctx.db.selectFrom("blob").selectAll().execute()).toEqual([]);
		const { id } = await createCardWithDraft(ctx, {
			front,
			draft: fields,
			corners: { front: fullFrameQuad(20 / 600, 20 / 400) },
		});
		expect((await detail(id)).images[0]?.quad).toEqual(fullFrameQuad(20, 20));
	});

	it("names malformed, unknown, duplicate and unpaired multipart inputs without saving anything", async () => {
		const client = await signedInApp(runtime);
		for (const [part, value, noDraft] of [
			["draft", "{"],
			["draft", "{}"],
			["draft", JSON.stringify({ ...fields, extra: 1 })],
			["draft", JSON.stringify({ ...fields, person: { ...fields.person, extra: 1 } })],
			["draft", JSON.stringify({ ...fields, identities: [{ ...role, identityId: "unknown" }] })],
			["draft", JSON.stringify(draft({ latin: "a".repeat(501) }, []))],
			["corners", "{"],
			["corners", '{"side":[]}'],
			["corners", '{"front":[]}'],
			["corners", JSON.stringify({ front: fractions.map((point) => ({ ...point, z: 0 })) })],
			["corners", JSON.stringify({ front: fullFrameQuad(1.1, 1) })],
			["corners", JSON.stringify({ back: fractions })],
			["backCropped", file(front)],
			["corners", "{}", true],
			["frontCropped", file(front), true],
			["backCropped", file(front), true],
			["frontCropped", "jpeg"],
			["frontCropped", new Blob([])],
			["unknown", "oops"],
			["draft", null],
		] as const) {
			const body = form();
			if (noDraft) body.delete("draft");
			if (value === null) body.append(part, "{}");
			else body.set(part, value);
			const result = await client.request("/api/cards", { method: "POST", body });
			expect(result.status, part).toBe(400);
			expect(await result.json()).toMatchObject({
				error: { code: "bad_request", message: expect.stringContaining(part) },
			});
		}
		expect(await ctx.db.selectFrom("card").selectAll().execute()).toEqual([]);
		expect(await ctx.db.selectFrom("blob").selectAll().execute()).toEqual([]);
		expect(requests()).toHaveLength(0);
	});

	it("refuses an overlong draft before any blob or key and preserves text at the limit", async () => {
		const clientKey = "length-test";
		const input = (n: number) => ({ front, clientKey, draft: draft({ latin: "a".repeat(n) }, []) });
		await expect(createCardWithDraft(ctx, input(501))).rejects.toMatchObject({
			code: "bad_request",
		});
		for (const table of ["blob", "card", "capture_key", "job"] as const)
			expect(await ctx.db.selectFrom(table).selectAll().execute()).toEqual([]);
		const { id } = await createCardWithDraft(ctx, input(500));
		expect((await detail(id)).draft).toEqual(input(500).draft);
	});

	it("checks editor text and list bounds without trimming supplied fields", () => {
		const atLimit = {
			...fields,
			person: { ...fields.person, reading: "a".repeat(200), nickname: "b".repeat(200) },
			identities: Array(100).fill(role),
			sharedContacts: Array(100).fill(email),
			tags: Array(200).fill({ name: "a".repeat(60), category: "custom" }),
		};
		const contact = {
			...email,
			label: "l".repeat(100),
			value: "v".repeat(2000),
			valueLatin: "v".repeat(2000),
			extension: "0".repeat(20),
		};
		const block = {
			...role,
			titles: Array(50).fill({ local: "名".repeat(500), latin: "" }),
			contacts: Array(100).fill(contact),
		};
		expect(importDraftSchema.parse(atLimit)).toEqual(atLimit);
		const tags = [{ name: " As printed ", category: "custom" }];
		expect(importDraftSchema.parse({ ...fields, tags }).tags).toEqual(tags);
		expect(importDraftSchema.parse({ ...fields, identities: [block] }).identities).toEqual([block]);
		for (const change of [
			{ identities: [...atLimit.identities, role] },
			{ sharedContacts: [...atLimit.sharedContacts, email] },
			{ tags: [...atLimit.tags, ...atLimit.tags.slice(0, 1)] },
			{ tags: [{ name: "t".repeat(61), category: "custom" }] },
			{ tags: [{ name: " ".repeat(61), category: "custom" }] },
			{ tags: [{ name: " ", category: "custom" }] },
			{ tags: [{ name: ` ${"t".repeat(60)}`, category: "custom" }] },
			{ person: { ...fields.person, name: { ...fields.person.name, extra: 1 } } },
			{ identities: [{ ...role, extra: 1 }] },
			{ sharedContacts: [{ ...email, extra: 1 }] },
			{ uncertain: [{ ...fields.uncertain[0], extra: 1 }] },
			{ tags: [{ name: "tag", category: "custom", extra: 1 }] },
			{ identities: [{ ...block, titles: [...block.titles, role.organization] }] },
			{ identities: [{ ...block, contacts: [...block.contacts, email] }] },
			...(["reading", "nickname"] as const).map((key) => ({
				person: { ...atLimit.person, [key]: `${atLimit.person[key]}!` },
			})),
			...(["label", "value", "valueLatin", "extension"] as const).map((key) => ({
				sharedContacts: [{ ...contact, [key]: `${contact[key]}!` }],
			})),
		])
			expect(importDraftSchema.safeParse({ ...fields, ...change }).success).toBe(false);
	});

	it("returns one capture for concurrent HTTP retries and remembers permanent deletion", async () => {
		const client = await signedInApp(runtime);
		const clientKey = "known-card-synthetic";
		const send = () => {
			const body = form();
			body.set("clientKey", clientKey);
			return client.request("/api/cards", { method: "POST", body });
		};
		const results = await Promise.all([send(), send()]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
		const [one, two] = await Promise.all(
			results.map(async (r) => cardSummarySchema.parse(await r.json())),
		);
		expect.assert(one);
		expect(two).toEqual(one);
		const again = await send();
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual(one);
		expect(await createCardWithDraft(ctx, { front, draft: fields, clientKey })).toMatchObject({
			created: false,
			id: one.id,
		});
		expect(await ctx.db.selectFrom("card").selectAll().execute()).toHaveLength(1);
		await privateCard(one.id);
		await deleteCard(ctx, one.id, "owner");
		const deleted = await send();
		expect(deleted.status).toBe(409);
		expect(await deleted.json()).toMatchObject({
			error: { details: { reason: "capture_deleted" } },
		});
		await sweepUnreferencedBlobs({ ...ctx, now: () => new Date(ctx.now().getTime() + 3600001) });
		for (const table of ["card", "card_image", "blob"] as const)
			expect(await ctx.db.selectFrom(table).selectAll().execute()).toEqual([]);
		expect(
			JSON.stringify(await ctx.db.selectFrom("change_log").selectAll().execute()),
		).not.toContain(fields.person.name.latin);
	});

	it("restores the immutable draft, supplied crop and no-read state through a native backup", async () => {
		const { id } = await createCardWithDraft(ctx, { front, draft: fields, cropped: { front } });
		await saveCardDraft(ctx, id, edited);
		const path = join(runtime.dataDir, "known.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		const copy = await createTestRuntime(ai(), { faces: null });
		try {
			await restoreInstallationBackup(copy.ctx, path);
			expect(await reconcileCards(copy.ctx, "startup")).toMatchObject({ prepare: 1, read: 0 });
			await drain(copy.ctx);
			expect(await getCardDetail(copy.ctx.db, id)).toMatchObject({
				...untouched,
				draft: edited,
				draftSource: "owner",
				images: [{ cropMethod: "supplied" }],
			});
			await resetCardDraft(copy.ctx, id);
			expect(await getCardDetail(copy.ctx.db, id)).toMatchObject({
				...untouched,
				draft: fields,
				draftSource: "import",
			});
			expect(requests()).toHaveLength(0);
		} finally {
			await copy.dispose();
		}
	});

	it("previews a new person and a chosen match without overwriting names, then erases both cards with the person", async () => {
		const input = { front, draft: fields };
		const first = await createCardWithDraft(ctx, input);
		await privateCard(first.id);
		const preview = await previewConfirm(ctx, first.id, {
			draft: fields,
			personId: null,
			isSelf: false,
			autoLink: false,
		});
		expect(preview.edit.identities).toHaveLength(1);
		expect(await ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
		const options = { isSelf: false, relationship: relationship(), faceIds: [] };
		const { personId } = await confirmCard(
			ctx,
			first.id,
			{ ...options, draft: preview.draft, personId: null, baseUpdatedAt: null },
			"owner",
		);
		const before = await getPerson(ctx.db, personId);
		expect(before.identities).toHaveLength(1);
		expect((await tagProfileOf(ctx.db, before)).otherText).toEqual([]);
		const question = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "field_uncertain")
			.where("card_id", "=", first.id)
			.executeTakeFirstOrThrow();
		expect(question).toMatchObject({ status: "open", person_id: personId });
		expect(JSON.parse(question.payload_json)).toMatchObject({
			fields: [{ path: "person.name.local", value: fields.person.name.local }],
		});
		const another = draft(
			{ latin: "Variant Example" },
			[draftIdentity({ latin: "Test Star Studio" }, [])],
			{ sharedContacts: [email] },
		);
		const second = await createCardWithDraft(ctx, { front, draft: another });
		await privateCard(second.id);
		expect((await detail(second.id)).candidates).toContainEqual(
			expect.objectContaining({ personId }),
		);
		const link = await previewConfirm(ctx, second.id, {
			draft: another,
			personId,
			isSelf: false,
			autoLink: true,
		});
		expect(link.changes).toContainEqual(expect.objectContaining({ kind: "name_differs" }));
		expect(await getPerson(ctx.db, personId)).toEqual(before);
		await confirmCard(
			ctx,
			second.id,
			{ ...options, draft: link.draft, personId, baseUpdatedAt: link.baseUpdatedAt },
			"owner",
		);
		const after = await getPerson(ctx.db, personId);
		expect(after.name).toEqual(before.name);
		expect(after.identities).toHaveLength(2);
		await deletePerson(ctx, personId, { deleteCards: true }, "owner");
		expect(await ctx.db.selectFrom("card").selectAll().execute()).toEqual([]);
		expect(requests()).toHaveLength(0);
	});

	it("still reads a normal capture automatically without any new parts", async () => {
		mock().control.enqueue({ value: answer });
		const { id } = await createCard(ctx, { front });
		await drain();
		expect(await detail(id)).toMatchObject({ extractionStatus: "done", draftSource: "ai" });
		expect((await loadCardRow(ctx.db, id)).import_draft_json).toBeNull();
		expect(requests()).toHaveLength(1);
	});
});
