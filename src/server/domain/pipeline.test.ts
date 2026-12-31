import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SelectQueryNode, sql, UpdateQueryNode } from "kysely";
import QRCode from "qrcode";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import {
	embedding,
	insertFace,
	insertPhoto,
	photoBytes,
	ScriptedFaceEngine,
	TEST_FACE_MODEL,
} from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { recordingLlm } from "../../../test/helpers/llm.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { withSqliteWriter } from "../../../test/helpers/sqlite.ts";
import { Hold, readsTable, writesColumn } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { held, useMockUpstream, waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import { type CardDraft, draftFromExtraction, emptyDraft } from "../../shared/extraction.ts";
import { parseFailure } from "../../shared/failure.ts";
import {
	boxSchema,
	fullFrameQuad,
	intersectionOverUnion,
	type Quad,
} from "../../shared/geometry.ts";
import * as factory from "../ai/factory.ts";
import { sha256Hex } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import * as transactions from "../db/util.ts";
import type { ModelFile } from "../face/models.ts";
import { createFaceProvision } from "../face/provision.ts";
import { generateScene } from "../imaging/synthetic.ts";
import * as warp from "../imaging/warp.ts";
import { claimJob } from "../jobs/queue.ts";
import { createJobWorker, type JobWorker, type WorkerOptions } from "../jobs/worker.ts";
import { getAiUsage } from "./ai-usage.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "./backup.ts";
import * as cardQueue from "./card-queue.ts";
import { CARD_JOBS, cardJobKey, enqueuePrepare } from "./card-queue.ts";
import * as cards from "./cards.ts";
import {
	adjustCardImage,
	countUnreadCards,
	createCard,
	createCardWithDraft,
	getCard,
	getCardDetail,
	readWaitingCards,
	refreshCardCandidates,
	removeCardBack,
	reprocessCard,
	resetCardDraft,
	saveCardDraft,
	setCardSide,
} from "./cards.ts";
import { confirmCard, detachCard } from "./confirm.ts";
import { startDuplicateScan } from "./duplicate-scan.ts";
import { CALIBRATION_JOB, queueCalibration } from "./face-calibration-job.ts";
import { confirmedFaceCounts } from "./face-status.ts";
import { assignFace, suggestForFace } from "./faces.ts";
import { archiveCard, deleteCard, deletePerson, restoreCard } from "./lifecycle.ts";
import { getPerson, savePerson } from "./people.ts";
import { type CardWork, cardJobHandlers, createCardWork, reconcileCards } from "./pipeline.ts";
import { listReviewItems, reviewQuerySchema } from "./review.ts";
import { saveAiSettings, writeSetting } from "./settings.ts";

/** A photo of a card lying on a desk at an angle, the way a phone takes it. */
async function deskPhoto(seed = 3): Promise<Buffer> {
	const scene = await generateScene({
		seed,
		face: "light",
		background: "plain",
		shadow: false,
		blur: false,
		noise: false,
		gradient: false,
	});
	return scene.image;
}

/** A card with a QR code printed on it, photographed straight from above. */
async function photoWithCode(text: string, lines = ["林雅婷 Ya-Ting Lin"]): Promise<Buffer> {
	const face = await renderTestCard({ width: 900, height: 540, lines, format: "png" });
	const code = await QRCode.toBuffer(text, { width: 260, margin: 2 });
	const card = await sharp(face)
		.composite([{ input: code, left: 610, top: 250 }])
		.png()
		.toBuffer();
	return sharp({
		create: { width: 1300, height: 900, channels: 3, background: { r: 96, g: 104, b: 110 } },
	})
		.composite([{ input: card, left: 200, top: 180 }])
		.jpeg({ quality: 92 })
		.toBuffer();
}

const LIN_VCARD = [
	"BEGIN:VCARD",
	"VERSION:3.0",
	"N:林;雅婷;;;",
	"FN:林雅婷",
	"ORG:範例科技股份有限公司",
	"TEL;TYPE=CELL:+886912345678",
	"EMAIL:yating.lin@example.com",
	"END:VCARD",
].join("\r\n");

const text = (value: string) => ({
	kind: "email" as const,
	label: "",
	value,
	valueLatin: "",
	extension: "",
});

/** What a provider answers for Lin's card. Everything on it is made up. */
function reading(extra: Record<string, unknown> = {}) {
	return {
		person: { name: { local: "林雅婷", latin: "Ya-Ting Lin" }, reading: "" },
		identities: [
			{
				organization: { local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
				organizationKind: "company",
				department: { local: "", latin: "" },
				titles: [{ local: "協理", latin: "Associate Vice President" }],
				contacts: [text("yating.lin@example.com")],
			},
		],
		sharedContacts: [],
		suggestedTags: [],
		languages: ["zh-Hant", "en"],
		uprightRotation: "0",
		uncertain: [],
		otherText: [],
		...extra,
	};
}

/** Two unit vectors built this way have a cosine similarity of exactly `similarity`. */
const towards = (axis: number, similarity: number, other: number) =>
	embedding({ [axis]: similarity, [other]: Math.sqrt(1 - similarity * similarity) });

describe("the work on a captured card", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime | undefined;
	let ctx: AppContext;
	let engine: ScriptedFaceEngine;
	let work: CardWork | undefined;

	const aiEnv = (apiKey = MOCK_API_KEY) => ({
		MYNETWORK_AI_PROVIDER: "openai-compatible",
		MYNETWORK_AI_MODEL: "mock-gpt-small",
		MYNETWORK_AI_API_KEY: apiKey,
		MYNETWORK_AI_BASE_URL: mock().url,
	});

	/** A fresh installation. Jobs wait until the test lets them run with `work.idle()`. */
	async function open(env: Record<string, string> = aiEnv(), faces = true): Promise<CardWork> {
		engine = new ScriptedFaceEngine();
		runtime = await createTestRuntime(env, { faces: faces ? engine : null });
		ctx = runtime.ctx;
		work = createCardWork(ctx, { retryDelayMs: () => 0, pollMs: 60_000 });
		return work;
	}

	afterEach(async () => {
		await work?.stop();
		await runtime?.dispose();
		work = undefined;
		runtime = undefined;
	});

	const jobs = async () =>
		(
			await ctx.db
				.selectFrom("job")
				.select(["kind", "status", "attempts", "result_json"])
				.orderBy("id")
				.execute()
		).map((job) => ({
			kind: job.kind,
			status: job.status,
			attempts: job.attempts,
			result: job.result_json === null ? null : (JSON.parse(job.result_json) as unknown),
		}));
	const questions = async (status: "open" | "resolved" | "dismissed" = "open") =>
		(await listReviewItems(ctx.db, reviewQuerySchema.parse({ status }))).items;
	const add = async (edit = person({ local: "王大明" })) =>
		(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;

	async function duringMaintenance(
		kind: typeof CALIBRATION_JOB | typeof CARD_JOBS.duplicates,
		check: (pictureFinished: Promise<void>) => Promise<void>,
	) {
		runtime = await createTestRuntime({}, { faces: new ScriptedFaceEngine() });
		ctx = runtime.ctx;
		// Pause the handler after its first read of confirmed faces or active contacts.
		const hold = new Hold(readsTable(kind === CALIBRATION_JOB ? "face" : "person"));
		// With maintenance held, only the picture job can finish in this installation.
		// Wait for its committed update without waiting for the maintenance worker to idle.
		const finished = new Hold(writesColumn("job", "finished_at"));
		const db = ctx.db.withPlugin(hold).withPlugin(finished);
		work = createCardWork({ ...ctx, db }, { pollMs: 60_000 });
		work.startWorkers();
		try {
			if (kind === CALIBRATION_JOB) await queueCalibration(ctx);
			else await startDuplicateScan(ctx);
			await hold.reached;
			await check(finished.reached);
			expect(await jobs()).toContainEqual(expect.objectContaining({ kind, status: "running" }));
		} finally {
			finished.release();
			hold.release();
		}
		await work.idle();
		expect(await jobs()).toContainEqual(expect.objectContaining({ kind, status: "done" }));
	}

	it.each([CALIBRATION_JOB, CARD_JOBS.duplicates] as const)(
		"prepares a newly captured card while %s is running",
		async (kind) => {
			await duringMaintenance(kind, async (pictureFinished) => {
				const card = await createCard(ctx, { front: await renderTestCard() });
				await pictureFinished;
				expect(await jobs()).toContainEqual(
					expect.objectContaining({ kind: CARD_JOBS.prepare, status: "done" }),
				);
				expect((await getCardDetail(ctx.db, card.id)).processStatus).toBe("ready");
			});
		},
	);

	it("keeps calibration queued behind a duplicate scan while face backfill finishes", async () => {
		await duringMaintenance(CARD_JOBS.duplicates, async (pictureFinished) => {
			await queueCalibration(ctx);
			await insertPhoto(ctx, { facesModel: "" });
			expect((await reconcileCards(ctx)).faces).toBe(true);
			await pictureFinished;
			expect(await jobs()).toContainEqual(
				expect.objectContaining({ kind: CARD_JOBS.faces, status: "done" }),
			);
			expect(await jobs()).toContainEqual(
				expect.objectContaining({ kind: CALIBRATION_JOB, status: "queued", attempts: 0 }),
			);
		});
		expect(await jobs()).toContainEqual(
			expect.objectContaining({ kind: CALIBRATION_JOB, status: "done" }),
		);
	});

	it("stops waiting for the queue once the work is stopped, with a card job still due", async () => {
		runtime = await createTestRuntime({}, { faces: new ScriptedFaceEngine() });
		ctx = runtime.ctx;
		// On SQLite every query of a wait that kept checking the queue would answer through promises
		// alone, so not even the test's time limit could end it. Fail it after many checks instead.
		let reads = 0;
		const db = ctx.db.withPlugin({
			transformQuery({ node }) {
				if (SelectQueryNode.is(node) && ++reads > 1000) {
					throw new Error("still checking the queue after stop()");
				}
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		work = createCardWork({ ...ctx, db }, { pollMs: 60_000 });
		await createCard(ctx, { front: await deskPhoto() });
		await work.stop();
		await expect(work.idle()).resolves.toBeUndefined();
		// The card's job waits for the next start, as it was.
		expect(await jobs()).toEqual([
			expect.objectContaining({ kind: CARD_JOBS.prepare, status: "queued", attempts: 0 }),
		]);
	});

	it("processes a card without loading OpenCV on the main thread", async () => {
		const running = await open({}, false);
		const require = createRequire(import.meta.url);
		const opencv = require.resolve(["@techstark", "opencv-js"].join("/"));
		expect(require.cache[opencv]).toBeUndefined();
		const card = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.processStatus).toBe("ready");
		expect(detail.images[0]?.cropMethod).toBe("contour");
		expect(detail.images[0]?.croppedSha).toBeTruthy();
		expect(require.cache[opencv]).toBeUndefined();
	});

	it("keeps a failed tax check from the provider reading through confirmation and Review", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading({ otherText: ["統一編號：０４５９-５２５３"] }) });
		const card = await createCard(ctx, { front: await renderTestCard() });
		await running.idle();
		const { draft, relationship } = await getCardDetail(ctx.db, card.id);
		const mark = { path: "identities[0].contacts[1].value", reason: "@invalid_tax_id" };
		const tax = { kind: "other", label: "統一編號", value: "04595253" };
		expect(draft.uncertain).toEqual([mark]);
		expect(draft.otherText).toEqual([]);
		expect(draft.identities[0]?.contacts[1]).toMatchObject(tax);
		const { personId } = await confirmCard(
			ctx,
			card.id,
			{ draft, relationship, personId: null, baseUpdatedAt: null, isSelf: false, faceIds: [] },
			"owner",
		);
		expect((await getPerson(ctx.db, personId)).identities[0]?.contacts).toContainEqual(
			expect.objectContaining(tax),
		);
		expect(await questions()).toMatchObject([
			{ kind: "field_uncertain", payload: { fields: [{ ...mark, value: tax.value }] } },
		]);
		expect(mock().control.requests).toHaveLength(1);
	});

	it("flattens the pictures, reads the code and the card, and leaves a draft to review", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading() });
		const front = await photoWithCode(LIN_VCARD);
		const card = await createCard(ctx, { front, back: await deskPhoto() });

		// The capture is safe at once; nothing has been worked on yet.
		expect(card).toMatchObject({
			created: true,
			status: "draft",
			processStatus: "queued",
			extractionStatus: "pending",
			name: { local: "", latin: "" },
		});
		expect(card.images.map((image) => [image.side, image.croppedSha, image.cropMethod])).toEqual([
			["front", null, ""],
			["back", null, ""],
		]);

		await running.idle();
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({
			status: "draft",
			processStatus: "ready",
			processError: "",
			extractionStatus: "done",
			extractionError: "",
			extractionProvider: "openai-compatible",
			extractionModel: "mock-gpt-small",
			draftSource: "ai",
			name: { local: "林雅婷", latin: "Ya-Ting Lin" },
			organization: { local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
			imageRev: 0,
		});
		expect(detail.extraction?.identities[0]?.titles).toEqual([
			{ local: "協理", latin: "Associate Vice President" },
		]);
		if (detail.extraction === null) throw new Error("the reading was not kept");
		expect(detail.draft).toEqual(draftFromExtraction(detail.extraction));

		// Both sides were found in their photos and flattened; the photos themselves are kept.
		for (const [index, image] of detail.images.entries()) {
			expect(["contour", "flood", "min-area-rect"]).toContain(image.cropMethod);
			expect(image.quad).toHaveLength(4);
			expect(image.originalSha).toBe(card.images[index]?.originalSha);
			expect(image.thumbSha).not.toBe(card.images[index]?.thumbSha);
			if (image.croppedSha === null) throw new Error("the side was not flattened");
			const flat = await sharp(await ctx.blobs.get(image.croppedSha)).metadata();
			expect(flat.width).toBeLessThan(image.width);
			expect(flat.width).toBeGreaterThan(flat.height);
		}

		// The code on the front was read and understood.
		expect(detail.codes).toMatchObject([
			{ side: "front", format: "QRCode", kind: "vcard", text: LIN_VCARD },
		]);

		// One request left this machine, carrying both sides at a size a model accepts.
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "openai-compatible",
			model: "mock-gpt-small",
			imageCount: 2,
			responseStatus: 200,
		});
		expect(await jobs()).toMatchObject([
			{ kind: CARD_JOBS.prepare, status: "done", attempts: 1 },
			{ kind: CARD_JOBS.read, status: "done", attempts: 1, result: { draft: "draft_replaced" } },
		]);
		expect(
			await ctx.db.selectFrom("change_log").select(["entity_type", "action", "actor"]).execute(),
		).toEqual([{ entity_type: "card", action: "create", actor: "owner" }]);
	});

	it("keeps the draft when quota is reached and reads again after a limit increase", async () => {
		const running = await open();
		const limit = (monthlyCalls: number) =>
			writeSetting(ctx.db, ctx.now().toISOString(), "aiLimits", {
				monthlyCalls,
				monthlyTokens: null,
				warningPercent: 80,
			});
		await limit(0);
		const card = await createCard(ctx, { front: await renderTestCard() });
		const typed = draft({ local: "林雅婷" }, [draftIdentity({ local: "我記得的公司" }, [])]);
		await saveCardDraft(ctx, card.id, typed);
		await running.idle();
		const skipped = await getCardDetail(ctx.db, card.id);
		expect(skipped).toMatchObject({ status: "draft", extractionStatus: "skipped", draft: typed });
		expect(parseFailure(skipped.extractionError)?.code).toBe("quota_exceeded");
		expect(mock().control.requests).toHaveLength(0);
		await limit(1);
		mock().control.enqueue({ value: reading() });
		await reprocessCard(ctx, card.id, { replaceDraft: false });
		await running.idle();
		expect(await getCardDetail(ctx.db, card.id)).toMatchObject({
			draft: typed,
			extractionStatus: "done",
			extractionError: "",
		});
		expect(mock().control.requests).toHaveLength(1);
		expect(await ctx.db.selectFrom("ai_usage").select(["purpose", "outcome"]).execute()).toEqual([
			{ purpose: "card_read", outcome: "ok" },
		]);
	});

	it("without a provider still prepares the card, and fills the draft from its own code", async () => {
		const running = await open({});
		const card = await createCard(ctx, { front: await photoWithCode(LIN_VCARD) });
		await running.idle();

		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({
			processStatus: "ready",
			extractionStatus: "skipped",
			draftSource: "qr",
			extraction: null,
			name: { local: "林雅婷", latin: "" },
			organization: { local: "範例科技股份有限公司", latin: "" },
		});
		const qrKey = (await cards.loadCardRow(ctx.db, card.id)).search_text;
		expect(qrKey).toContain("yatinglinexamplecom");
		expect(qrKey).not.toContain("beginvcard");
		const contacts = detail.draft.identities.flatMap((entry) => entry.contacts);
		expect([...contacts, ...detail.draft.sharedContacts].map((entry) => entry.value)).toEqual(
			expect.arrayContaining(["yating.lin@example.com", "+886912345678"]),
		);
		expect(mock().control.requests).toHaveLength(0);

		// Once a provider is configured the owner can have the waiting cards read. It is their
		// call: nothing is sent on its own.
		expect(await countUnreadCards(ctx.db)).toEqual({ skipped: 1, failed: 0 });
		await saveAiSettings(ctx, {
			provider: "openai-compatible",
			model: "mock-gpt-small",
			baseUrl: mock().url,
			apiKey: MOCK_API_KEY,
		});
		await running.idle();
		expect(mock().control.requests).toHaveLength(0);

		mock().control.enqueue({ value: reading() });
		expect(await readWaitingCards(ctx, { includeFailed: false })).toBe(1);
		await running.idle();
		const read = await getCardDetail(ctx.db, card.id);
		expect(read).toMatchObject({ extractionStatus: "done", draftSource: "ai" });
		expect(read.draft.identities[0]?.titles[0]?.latin).toBe("Associate Vice President");
		expect((await cards.loadCardRow(ctx.db, card.id)).search_text).toContain(
			"associatevicepresident",
		);
		expect(await countUnreadCards(ctx.db)).toEqual({ skipped: 0, failed: 0 });
		expect(await readWaitingCards(ctx, { includeFailed: true })).toBe(0);
	});

	it("resumes at the back when the front was already prepared", async () => {
		const running = await open({}, false);
		const { id, images } = await createCard(ctx, {
			front: await photoWithCode(LIN_VCARD),
			back: await deskPhoto(),
		});
		const back = images.find((image) => image.side === "back");
		expect.assert(back);
		const get = ctx.blobs.get.bind(ctx.blobs);
		let failed = false;
		using load = vi.spyOn(ctx.blobs, "get");
		load.mockImplementation(async (sha) => {
			if (sha === back.originalSha && !failed) {
				failed = true;
				throw new AppError("busy", "Back unavailable");
			}
			return get(sha);
		});
		using flatten = vi.spyOn(warp, "warpWith");
		await running.idle();
		expect((await jobs())[0]).toMatchObject({ status: "done", attempts: 2 });
		expect(flatten).toHaveBeenCalledTimes(2);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			processStatus: "ready",
			draftSource: "qr",
			codes: [{ side: "front", text: LIN_VCARD }],
		});
	});

	it("retries the duplicate check without preparing the pictures again", async () => {
		const running = await open({}, false);
		const { id } = await createCard(ctx, { front: await photoWithCode(LIN_VCARD) });
		using flatten = vi.spyOn(warp, "warpWith");
		using refresh = vi.spyOn(cards, "refreshCardCandidates");
		refresh.mockRejectedValueOnce(new AppError("busy", "Writer busy"));
		await running.idle();
		expect(flatten).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			processStatus: "ready",
			processError: "",
			draftSource: "qr",
			extractionStatus: "skipped",
		});
		expect((await jobs())[0]).toMatchObject({
			status: "done",
			attempts: 1,
			result: { candidateRefresh: { error: "busy" } },
		});
		expect(mock().control.requests).toHaveLength(0);
	});

	it("retries the ready write without flattening the card again", async () => {
		const running = await open({}, false);
		const { id } = await createCard(ctx, { front: await deskPhoto() });
		using flatten = vi.spyOn(warp, "warpWith");
		using write = vi.spyOn(transactions, "writeTransaction");
		write.mockRejectedValueOnce(new AppError("busy", "Writer busy"));
		await running.idle();
		expect(flatten).toHaveBeenCalledTimes(1);
		expect((await jobs())[0]).toMatchObject({ status: "done", attempts: 1 });
		expect(await getCard(ctx.db, id)).toMatchObject({
			processStatus: "ready",
			extractionStatus: "skipped",
		});
	});

	it("leaves a card nothing could read for the owner to type in", async () => {
		const running = await open({});
		const card = await createCard(ctx, { front: await deskPhoto(5) });
		await running.idle();
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({
			processStatus: "ready",
			extractionStatus: "skipped",
			draftSource: "none",
			codes: [],
			candidates: [],
		});
		expect(detail.draft).toEqual(emptyDraft());
		expect(await questions()).toEqual([]);
	});

	it("keeps what the owner typed when the reading arrives later", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading() });
		const card = await createCard(ctx, { front: await deskPhoto() });
		const typed = draft({ local: "林雅婷" }, [draftIdentity({ local: "我記得的公司" }, [])]);
		await saveCardDraft(ctx, card.id, typed);
		await running.idle();

		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({ extractionStatus: "done", draftSource: "owner" });
		expect(detail.draft).toEqual(typed);
		expect(detail.organization.local).toBe("我記得的公司");
		expect((await cards.loadCardRow(ctx.db, card.id)).search_text).not.toContain(
			"associatevicepresident",
		);
		expect(detail.extraction?.identities[0]?.organization.local).toBe("範例科技股份有限公司");
		expect((await jobs())[1]).toMatchObject({ result: { draft: "draft_kept" } });

		// The reading is there to take over whenever the owner wants it.
		expect(await resetCardDraft(ctx, card.id)).toBe("ai");
		expect((await getCardDetail(ctx.db, card.id)).organization.local).toBe("範例科技股份有限公司");
	});

	it("keeps what the owner saves at the very moment the reading is stored", async () => {
		await open();
		await work?.stop();
		mock().control.enqueue({ value: reading() });
		const card = await createCard(ctx, { front: await deskPhoto() });
		// The job that stores the reading stops between looking at the card (nobody has typed
		// anything: the reading may become the draft) and writing to it.
		const looked = new Hold(
			(query) => mock().control.requests.length > 0 && readsTable("card")(query),
		);
		work = createCardWork(
			{ ...ctx, db: ctx.db.withPlugin(looked) },
			{ retryDelayMs: () => 0, pollMs: 60_000 },
		);
		await work.start();
		const done = work.idle();
		await looked.reached;

		// Now the owner saves. The save either waits for the job, or it lands first and must then
		// not be overwritten by a job that decided before it. Either way it is not finished here:
		// refreshing the card's questions waits for the job's transaction on both databases.
		const typed = draft({ local: "林雅婷" }, [draftIdentity({ local: "我記得的公司" }, [])]);
		const saved = saveCardDraft(ctx, card.id, typed);
		await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, 250))]);
		looked.release();
		await saved;
		await done;

		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({ extractionStatus: "done", draftSource: "owner" });
		expect(detail.draft).toEqual(typed);
		expect(detail.extraction?.identities[0]?.organization.local).toBe("範例科技股份有限公司");
	});

	it.each([
		["a refusal", { body: "refusal" }, "refused"],
		["a rejected key", { status: 401 }, "auth"],
	] as const)("does not repeat a reading that ended in %s", async (_label, step, reason) => {
		const running = await open();
		mock().control.enqueue(step);
		const card = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();

		const detail = await getCardDetail(ctx.db, card.id);
		// The card is no worse off: prepared, and open for typing.
		expect(detail).toMatchObject({ processStatus: "ready", extractionStatus: "failed" });
		expect(parseFailure(detail.extractionError)).toMatchObject({ code: "upstream_failed", reason });
		expect(detail.extractionError).not.toContain(MOCK_API_KEY);
		expect(mock().control.requests).toHaveLength(1);
		expect((await jobs())[1]).toMatchObject({
			kind: CARD_JOBS.read,
			status: "failed",
			attempts: 1,
		});
		expect(await countUnreadCards(ctx.db)).toEqual({ skipped: 0, failed: 1 });

		// The owner asks for another try.
		mock().control.enqueue({ value: reading() });
		await reprocessCard(ctx, card.id, { replaceDraft: false });
		await running.idle();
		expect(await getCardDetail(ctx.db, card.id)).toMatchObject({
			extractionStatus: "done",
			extractionError: "",
			draftSource: "ai",
		});
	});

	it("tries again after an answer it cannot use, and gives up after the fourth", async () => {
		const running = await open();
		mock().control.enqueue({ body: "malformed" }, { value: reading() });
		const first = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();
		expect(await getCardDetail(ctx.db, first.id)).toMatchObject({
			extractionStatus: "done",
			extractionError: "",
		});
		expect((await jobs())[1]).toMatchObject({ status: "done", attempts: 2 });

		mock().control.reset();
		mock().control.enqueue(
			{ body: "malformed" },
			{ body: "truncated" },
			{ body: "malformed" },
			{ body: "malformed" },
		);
		const second = await createCard(ctx, { front: await deskPhoto(4) });
		await running.idle();
		const detail = await getCardDetail(ctx.db, second.id);
		expect(detail).toMatchObject({ processStatus: "ready", extractionStatus: "failed" });
		expect(parseFailure(detail.extractionError)).toMatchObject({
			code: "upstream_failed",
			reason: "malformed",
		});
		expect(mock().control.requests).toHaveLength(4);
		expect((await jobs())[3]).toMatchObject({ status: "failed", attempts: 4 });
	});

	it("asks whether the card belongs to someone already stored, and stops asking when it no longer fits", async () => {
		const running = await open();
		const lin = await add(
			person(
				{ local: "林雅婷" },
				{
					identities: [
						identity({ local: "舊公司" }, [{ local: "經理" }], {
							contacts: [contact("email", "yating.lin@example.com")],
						}),
					],
				},
			),
		);
		mock().control.enqueue({ value: reading() });
		const card = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();

		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.candidates).toHaveLength(1);
		expect(detail.candidates[0]).toMatchObject({ personId: lin, person: { id: lin } });
		expect(detail.candidates[0]?.reasons).toContain("email");
		expect(detail.personId).toBeNull();
		const [question] = await questions();
		expect(question).toMatchObject({
			kind: "duplicate_person",
			cardId: card.id,
			payload: { scope: "card", candidates: [{ personId: lin }] },
		});

		// The owner corrects the draft: another name, another address. Nothing points at Lin now.
		await saveCardDraft(
			ctx,
			card.id,
			draft({ local: "林雅萍" }, [
				draftIdentity({ local: "範例科技股份有限公司" }, [], {
					contacts: [text("yaping.lin@example.com")],
				}),
			]),
		);
		expect(await questions()).toEqual([]);
		expect((await getCardDetail(ctx.db, card.id)).candidates).toEqual([]);
		expect((await questions("dismissed")).map((item) => item.kind)).toEqual(["duplicate_person"]);
	});

	it("links a second card to the person its portrait shows, once the owner says so", async () => {
		const running = await open();
		const wang = await add();
		const known = await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		mock().control.enqueue({
			value: reading({
				person: { name: { local: "王大明", latin: "David Wang" }, reading: "" },
				identities: [
					{
						organization: { local: "台灣範例產業協會", latin: "" },
						organizationKind: "association",
						department: { local: "", latin: "" },
						titles: [{ local: "常務理事", latin: "" }],
						contacts: [],
					},
				],
			}),
		});
		// Nothing is printed on the card; the photo taken with it shows a face like Wang's.
		engine.next();
		engine.next({ vector: towards(0, 0.8, 9) });
		const card = await createCard(ctx, {
			front: await deskPhoto(),
			portrait: await photoBytes(40),
			relationship: relationship({ receivedDate: "2026-12-20", occasion: "年會" }),
		});
		await running.idle();

		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.relationship).toMatchObject({ receivedDate: "2026-12-20", occasion: "年會" });
		expect(detail.photos).toHaveLength(1);
		const face = detail.photos[0]?.faces[0];
		if (face === undefined) throw new Error("the portrait shows no face");
		expect(face.personId).toBeNull();
		// Name and face both point at Wang; the owner is asked once, about the card.
		expect(detail.candidates).toHaveLength(1);
		expect(detail.candidates[0]).toMatchObject({ personId: wang });
		expect(detail.candidates[0]?.reasons).toEqual(expect.arrayContaining(["name", "face"]));
		expect(detail.candidates[0]?.faceSimilarity).toBeCloseTo(0.8, 5);
		expect((await questions()).map((item) => item.kind)).toEqual(["duplicate_person"]);

		// Nothing was linked on the strength of the resemblance.
		const before = await getPerson(ctx.db, wang);
		expect(before.faces.map((entry) => entry.id)).toEqual([known]);
		expect(before.identities).toEqual([]);

		await confirmCard(
			ctx,
			card.id,
			{
				draft: detail.draft,
				personId: wang,
				baseUpdatedAt: before.updatedAt,
				isSelf: false,
				relationship: detail.relationship,
				faceIds: [face.id],
			},
			"owner",
		);
		const after = await getPerson(ctx.db, wang);
		expect(after.faces.map((entry) => entry.id).sort()).toEqual([known, face.id].sort());
		expect(after.identities.map((entry) => entry.organization?.name.local)).toEqual([
			"台灣範例產業協會",
		]);
		expect(after.identities[0]?.titles.map((title) => title.title.local)).toEqual(["常務理事"]);
		expect(await getCard(ctx.db, card.id)).toMatchObject({ status: "confirmed", personId: wang });
		expect(await questions()).toEqual([]);
	});

	it("lists a mild resemblance or a shared office line, and asks only once they add up", async () => {
		// No provider: the owner types the drafts, so each step changes one thing.
		const running = await open({});
		const office = "(02) 2345-6789";
		const wang = await add(
			person(
				{ local: "王大明" },
				{
					identities: [
						identity({ local: "範例科技股份有限公司" }, [{ local: "經理" }], {
							contacts: [contact("phone", office)],
						}),
					],
				},
			),
		);
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		const stranger = (contacts: ReturnType<typeof cardContact>[] = []) =>
			draft({ local: "李小華" }, [
				draftIdentity({ local: "範例科技股份有限公司" }, [{ local: "專員" }], { contacts }),
			]);
		const candidatesOf = async (cardId: string) =>
			(await getCardDetail(ctx.db, cardId)).candidates.map((candidate) => ({
				personId: candidate.personId,
				reasons: candidate.reasons,
				strength: candidate.strength,
			}));

		// A portrait that looks a little like Wang, as strangers sometimes do.
		engine.next();
		engine.next({ vector: towards(0, 0.42, 9) });
		const lookalike = await createCard(ctx, {
			front: await deskPhoto(),
			portrait: await photoBytes(41),
		});
		await running.idle();
		await saveCardDraft(ctx, lookalike.id, stranger());
		expect(await candidatesOf(lookalike.id)).toEqual([
			{ personId: wang, reasons: ["face"], strength: "possible" },
		]);
		expect(await questions()).toEqual([]);

		// The same office line on top of it: now the two together are worth a question.
		await saveCardDraft(ctx, lookalike.id, stranger([cardContact("phone", office)]));
		expect(await candidatesOf(lookalike.id)).toEqual([
			{ personId: wang, reasons: ["face", "phone"], strength: "likely" },
		]);
		expect(await questions()).toMatchObject([
			{
				kind: "duplicate_person",
				cardId: lookalike.id,
				payload: { candidates: [{ personId: wang }] },
			},
		]);
		await saveCardDraft(ctx, lookalike.id, stranger());
		expect(await questions()).toEqual([]);

		// A colleague's card: the office line alone is listed and not asked about.
		engine.next();
		const colleague = await createCard(ctx, { front: await deskPhoto(4) });
		await running.idle();
		await saveCardDraft(ctx, colleague.id, stranger([cardContact("phone", office)]));
		expect(await candidatesOf(colleague.id)).toEqual([
			{ personId: wang, reasons: ["phone"], strength: "possible" },
		]);
		expect(await questions()).toEqual([]);

		// A portrait that looks much like Wang is worth a question whatever the card says.
		engine.next();
		engine.next({ vector: towards(0, 0.62, 10) });
		const twin = await createCard(ctx, {
			front: await deskPhoto(5),
			portrait: await photoBytes(42),
		});
		await running.idle();
		await saveCardDraft(ctx, twin.id, stranger());
		expect(await candidatesOf(twin.id)).toEqual([
			{ personId: wang, reasons: ["face"], strength: "likely" },
		]);
		expect(await questions()).toMatchObject([
			{ kind: "duplicate_person", cardId: twin.id, payload: { candidates: [{ personId: wang }] } },
		]);
	});

	it("finds a portrait printed on the card", async () => {
		const running = await open({});
		engine.next({ vector: embedding({ 3: 1 }), score: 0.97 });
		const card = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.printedFaces).toHaveLength(1);
		expect(detail.printedFaces[0]).toMatchObject({ personId: null });
		const image = await ctx.db
			.selectFrom("card_image")
			.select("faces_model")
			.where("card_id", "=", card.id)
			.executeTakeFirstOrThrow();
		expect(image.faces_model).toBe(TEST_FACE_MODEL);
	});

	it("finds a portrait visible only in the upright crop and retires the old detection", async () => {
		const running = await open();
		const vector = embedding({ 0: 1 });
		await insertFace(ctx, vector, { personId: await add() });
		const detect = engine.detect.bind(engine);
		const scans: string[] = [];
		if (!ctx.faces) throw new Error("Missing face engine");
		vi.spyOn(ctx.faces, "detect").mockImplementation(async (image) => {
			const { width, height } = await sharp(image).metadata();
			scans.push(sha256Hex(image));
			// The landscape version has a different finding, removed by the turn.
			engine.next(width < height ? { vector: embedding({ 1: 1 }), x: 100 } : { vector, x: 10 });
			return detect();
		});
		mock().control.enqueue({ value: reading() }, { value: reading({ uprightRotation: "90" }) });
		const card = await createCard(ctx, { front: await photoWithCode(LIN_VCARD) });
		await running.idle();
		const before = await getCardDetail(ctx.db, card.id);
		const old = before.printedFaces[0];
		if (!old) throw new Error("Missing initial face");
		await ctx.db.transaction().execute((tx) => suggestForFace(tx, ctx.now().toISOString(), old.id));
		expect(await questions()).toContainEqual(expect.objectContaining({ kind: "face_match" }));
		await reprocessCard(ctx, card.id, { replaceDraft: false });
		await running.idle();
		const after = await getCardDetail(ctx.db, card.id);
		expect(after.images[0]?.rotation).toBe(90);
		expect(scans).toEqual([before.images[0]?.croppedSha, after.images[0]?.croppedSha]);
		expect(after.printedFaces).toMatchObject([{ personId: null, box: { x: 100 } }]);
		expect(after.printedFaces[0]?.id).not.toBe(old.id);
		expect(await questions("dismissed")).toContainEqual(
			expect.objectContaining({
				kind: "face_match",
				payload: expect.objectContaining({ faceId: old.id }),
			}),
		);
		expect(
			await ctx.db
				.selectFrom("qr_payload")
				.select("text")
				.where("card_image_id", "=", old.cardImageId)
				.execute(),
		).toMatchObject([{ text: expect.stringContaining("BEGIN:VCARD") }]);
	});

	// A plain image keeps the full 400 by 300 frame. Its printed box is (100,80) to (140,120).
	async function claimedPortrait() {
		const running = await open();
		mock().control.enqueue({ value: reading() });
		const front = await sharp({
			create: { width: 400, height: 300, channels: 3, background: "white" },
		})
			.jpeg()
			.toBuffer();
		const personId = await add();
		const vector = embedding({ 0: 1 });
		engine.next({ vector, x: 100, y: 80 });
		const card = await createCard(ctx, { front });
		await running.idle();
		const [face] = (await getCardDetail(ctx.db, card.id)).printedFaces;
		if (!face) throw new Error("Missing printed portrait");
		await ctx.db
			.transaction()
			.execute((tx) =>
				assignFace(tx, ctx.now().toISOString(), face.id, personId, { actor: "owner" }),
			);
		return { running, card, face, personId, vector };
	}

	const inset: Quad = [
		{ x: 60, y: 40 },
		{ x: 360, y: 40 },
		{ x: 360, y: 260 },
		{ x: 60, y: 260 },
	];

	it.each([
		{
			change: "automatic quarter turn",
			auto: true,
			rotation: 90,
			model: TEST_FACE_MODEL,
			x: 180,
			y: 100,
		},
		{ change: "manual quad", auto: false, rotation: 0, model: TEST_FACE_MODEL, x: 40, y: 40 },
		{
			change: "manual quad and turn on the current model",
			auto: false,
			rotation: 90,
			model: TEST_FACE_MODEL,
			x: 140,
			y: 40,
		},
		{
			change: "manual quad and turn across models",
			auto: false,
			rotation: 90,
			model: "v2",
			x: 140,
			y: 40,
		},
	] as const)("keeps a claimed portrait after $change", async ({ auto, rotation, model, x, y }) => {
		const { running, card, face, personId, vector } = await claimedPortrait();
		engine.model = model;
		// Force the same-model fallback in the combined case. Other cases require geometry alone.
		const drift = !auto && rotation === 90 && model === TEST_FACE_MODEL;
		const detected = { x: x + (drift ? 24 : 1), y, width: 40, height: 40 };
		engine.next({ vector: drift ? vector : embedding({ 1: 1 }), x: detected.x, y });
		mock().control.enqueue({ value: reading({ uprightRotation: auto ? "90" : "0" }) });
		if (auto) {
			await reprocessCard(ctx, card.id, { replaceDraft: false });
		} else {
			await adjustCardImage(ctx, card.id, "front", { quad: inset, rotation }, "owner");
			const [mapped] = (await getCardDetail(ctx.db, card.id)).printedFaces;
			if (!mapped) throw new Error("Lost claim during adjustment");
			expect(mapped.box.x).toBeCloseTo(x);
			expect(mapped.box.y).toBeCloseTo(y);
			expect(mapped.landmarks[0]?.x).toBeCloseTo(rotation === 90 ? x + 24 : x + 12);
			expect(mapped.landmarks[0]?.y).toBeCloseTo(rotation === 90 ? y + 12 : y + 16);
		}
		await running.idle();
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.images[0]?.rotation).toBe(rotation);
		expect(detail.printedFaces).toMatchObject([{ id: face.id, personId }]);
		const [updated] = detail.printedFaces;
		if (!updated) throw new Error("Missing refreshed portrait");
		expect(intersectionOverUnion(updated.box, detected)).toBeCloseTo(1);
		const changes = await ctx.db
			.selectFrom("change_log")
			.select(["action", "actor", "before_json", "after_json"])
			.where("entity_id", "=", face.id)
			.orderBy("id")
			.execute();
		expect(changes).toMatchObject([
			{ action: "assign", actor: "owner" },
			{
				action: "reembed",
				actor: "job",
				before_json: JSON.stringify({ model: TEST_FACE_MODEL, cropSha: face.cropSha }),
				after_json: JSON.stringify({ model, cropSha: updated.cropSha }),
			},
		]);
	});

	it("keeps a claimed portrait cut out of the new crop, and never pairs it with a face found at its old place", async () => {
		const { running, card, face, personId } = await claimedPortrait();
		const row = () =>
			ctx.db.selectFrom("face").selectAll().where("id", "=", face.id).executeTakeFirstOrThrow();
		const before = await row();
		// The new crop leaves out the portrait, and something else now sits where it used to be.
		engine.next({ vector: embedding({ 1: 1 }), x: 100, y: 80 });
		mock().control.enqueue({ value: reading() });
		const right: Quad = [
			{ x: 200, y: 20 },
			{ x: 380, y: 20 },
			{ x: 380, y: 260 },
			{ x: 200, y: 260 },
		];
		await adjustCardImage(ctx, card.id, "front", { quad: right, rotation: 90 }, "owner");
		await running.idle();
		const cut = await row();
		expect(cut).toEqual({ ...before, box_json: cut.box_json, landmarks_json: cut.landmarks_json });
		// The new crop is 240 by 180 after the turn; the claim now lies above it.
		const box = boxSchema.parse(JSON.parse(cut.box_json));
		expect(box.x).toBeCloseTo(140);
		expect(box.y).toBeCloseTo(-100);
		expect(box.y + box.height).toBeLessThanOrEqual(0);
		const faces = (await getCardDetail(ctx.db, card.id)).printedFaces;
		expect(faces).toHaveLength(2);
		expect(faces).toContainEqual(expect.objectContaining({ id: face.id, personId }));
		expect(faces).toContainEqual(
			expect.objectContaining({ personId: null, box: { x: 100, y: 80, width: 40, height: 40 } }),
		);

		// Widening the crop again brings the claim back to its place, where geometry alone finds it.
		engine.next({ vector: embedding({ 2: 1 }), x: 101, y: 80 });
		mock().control.enqueue({ value: reading() });
		await adjustCardImage(
			ctx,
			card.id,
			"front",
			{ quad: fullFrameQuad(400, 300), rotation: 0 },
			"owner",
		);
		await running.idle();
		const [back, ...others] = (await getCardDetail(ctx.db, card.id)).printedFaces;
		expect(others).toEqual([]);
		expect(back).toMatchObject({ id: face.id, personId });
		expect(
			intersectionOverUnion(back?.box ?? box, { x: 101, y: 80, width: 40, height: 40 }),
		).toBeCloseTo(1);
		const actions = await ctx.db
			.selectFrom("change_log")
			.select("action")
			.where("entity_id", "=", face.id)
			.orderBy("id")
			.execute();
		expect(actions.map(({ action }) => action)).toEqual(["assign", "reembed"]);
	});

	it("turns the front the way its text runs, unless the owner set the picture by hand", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading({ uprightRotation: "90" }) });
		const turned = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();
		const [front] = (await getCardDetail(ctx.db, turned.id)).images;
		if (front === undefined || front.croppedSha === null) throw new Error("no flattened front");
		expect(front.rotation).toBe(90);
		expect(front.cropMethod).not.toBe("manual");
		const flat = await sharp(await ctx.blobs.get(front.croppedSha)).metadata();
		expect(flat.height).toBeGreaterThan(flat.width);

		// The owner's own setting stands, whatever a reading says afterwards.
		mock().control.enqueue({ value: reading({ uprightRotation: "90" }) });
		const kept = await createCard(ctx, { front: await deskPhoto(4) });
		await adjustCardImage(ctx, kept.id, "front", { quad: null, rotation: 180 }, "owner");
		await running.idle();
		const [manual] = (await getCardDetail(ctx.db, kept.id)).images;
		expect(manual).toMatchObject({ rotation: 180, cropMethod: "manual" });
	});

	it("flattens along an outline the owner drew, and reads the card again", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading() }, { value: reading() });
		const card = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();
		const [found] = (await getCardDetail(ctx.db, card.id)).images;

		// Corners given in no particular order, one of them dragged past the edge of the photo.
		await adjustCardImage(
			ctx,
			card.id,
			"front",
			{
				quad: [
					{ x: 900, y: 650 },
					{ x: 100, y: 100 },
					{ x: 1200, y: 100 },
					{ x: 100, y: 650 },
				],
				rotation: 0,
			},
			"owner",
		);
		const waiting = await getCardDetail(ctx.db, card.id);
		expect(waiting).toMatchObject({
			processStatus: "queued",
			extractionStatus: "pending",
			imageRev: 1,
		});
		// The earlier picture stays on screen until the new one is ready.
		expect(waiting.images[0]?.croppedSha).toBe(found?.croppedSha);

		await running.idle();
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({ processStatus: "ready", extractionStatus: "done" });
		expect(detail.images[0]).toMatchObject({
			cropMethod: "manual",
			quad: [
				{ x: 100, y: 100 },
				{ x: 1000, y: 100 },
				{ x: 900, y: 650 },
				{ x: 100, y: 650 },
			],
		});
		expect(detail.images[0]?.croppedSha).not.toBe(found?.croppedSha);
		expect(mock().control.requests).toHaveLength(2);

		await expect(
			adjustCardImage(
				ctx,
				card.id,
				"front",
				{
					quad: [
						{ x: 10, y: 10 },
						{ x: 12, y: 10 },
						{ x: 12, y: 12 },
						{ x: 10, y: 12 },
					],
					rotation: 0,
				},
				"owner",
			),
		).rejects.toMatchObject({ code: "bad_request" });
		await expect(
			adjustCardImage(ctx, card.id, "back", { quad: null, rotation: 90 }, "owner"),
		).rejects.toMatchObject({ code: "not_found" });
	});

	describe("reading revision guard", () => {
		let reader: JobWorker | undefined;

		afterEach(async () => {
			await reader?.stop();
			reader = undefined;
		});

		async function prepared(env: Record<string, string> = aiEnv()) {
			await open(env, false);
			const { id } = await createCard(ctx, { front: await deskPhoto() });
			await createJobWorker(ctx, cardJobHandlers(ctx).pictures).idle();
			return id;
		}

		// Run just the reading, so a retake's preparation waits for our assertions.
		function read(db = ctx.db, options: WorkerOptions = {}) {
			reader = createJobWorker(ctx, cardJobHandlers({ ...ctx, db }).reading, options);
			return reader.idle();
		}

		const adjust = (id: string) =>
			adjustCardImage(ctx, id, "front", { quad: null, rotation: 90 }, "owner");

		const skipped = {
			kind: CARD_JOBS.read,
			status: "done",
			attempts: 1,
			result: { skipped: "out_of_date" },
		};

		async function changeStatus(id: string, action: "files" | "deletes") {
			if (!runtime) throw new Error("no runtime");
			const owner = await signedInApp(runtime);
			const path = `/api/cards/${id}`;
			const response =
				action === "files"
					? await owner.request(`${path}/confirm`, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								draft: draft({ local: "林雅婷" }, []),
								personId: null,
								baseUpdatedAt: null,
								isSelf: false,
								faceIds: [],
								relationship: relationship(),
							}),
						})
					: await owner.request(path, { method: "DELETE" });
			expect(response.status).toBe(action === "files" ? 200 : 204);
		}

		const unread = { extractionStatus: "skipped", extractionError: "" };

		async function expectUnreadDraft(id: string) {
			expect(await getCardDetail(ctx.db, id)).toMatchObject({ status: "draft", ...unread });
			expect(await reconcileCards(ctx)).toMatchObject({ read: 0, failed: 0 });
			expect(await countUnreadCards(ctx.db)).toEqual({ skipped: 1, failed: 0 });
			expect(mock().control.requests).toHaveLength(0);
		}

		it.each(["detach", "delete person", "restore"])(
			"settles a queued reading and leaves the card unread after %s",
			async (action) => {
				const id = await prepared();
				await ctx.db
					.updateTable("card")
					.set({ extraction_error: "retrying" })
					.where("id", "=", id)
					.execute();
				if (action === "restore") await archiveCard(ctx, id, "owner");
				else await changeStatus(id, "files");
				const card = await getCardDetail(ctx.db, id);
				expect(card).toMatchObject({
					status: action === "restore" ? "archived" : "confirmed",
					...unread,
				});
				await read();
				expect((await jobs())[1]).toEqual({ ...skipped, result: { skipped: "not_a_draft" } });
				if (action === "restore") await restoreCard(ctx, id, "owner");
				else if (action === "detach") await detachCard(ctx, id, { removeAdded: true }, "owner");
				else {
					expect.assert(card.personId);
					await deletePerson(ctx, card.personId, { deleteCards: false }, "owner");
				}
				await expectUnreadDraft(id);
				expect(await readWaitingCards(ctx, { includeFailed: false })).toBe(1);
			},
		);

		it.each(["done", "failed", "skipped"])(
			"preserves a %s reading through archive, restore, filing and detach",
			async (status) => {
				const id = await prepared();
				if (status === "skipped") {
					await writeSetting(ctx.db, ctx.now().toISOString(), "aiLimits", {
						monthlyCalls: 0,
						monthlyTokens: null,
						warningPercent: 80,
					});
				} else mock().control.enqueue(status === "done" ? { value: reading() } : { status: 401 });
				await read();
				const before = await getCardDetail(ctx.db, id);
				expect(before.extractionStatus).toBe(status);
				await archiveCard(ctx, id, "owner");
				await restoreCard(ctx, id, "owner");
				const filed = status === "done" ? before.draft : draft({ local: "林雅婷" }, []);
				await confirmCard(
					ctx,
					id,
					{
						draft: filed,
						personId: null,
						baseUpdatedAt: null,
						isSelf: false,
						faceIds: [],
						relationship: relationship(),
					},
					"owner",
				);
				await detachCard(ctx, id, { removeAdded: true }, "owner");
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					status: "draft",
					extractionStatus: status,
					extractionError: before.extractionError,
					extraction: before.extraction,
					draft: filed,
				});
			},
		);

		it.each([
			"a photo change",
			"a photo change without a provider",
			"filing",
			"filing then detaching",
		])("skips image loading when %s precedes the reading status update", async (change) => {
			const id = await prepared(change === "a photo change without a provider" ? {} : aiEnv());
			const checked = new Hold(readsTable("card"));
			const get = vi.spyOn(ctx.blobs, "get");
			const done = read(ctx.db.withPlugin(checked));
			await checked.reached;
			try {
				if (change === "filing" || change === "filing then detaching") {
					await changeStatus(id, "files");
					if (change === "filing then detaching")
						await detachCard(ctx, id, { removeAdded: true }, "owner");
				} else await adjust(id);
			} finally {
				checked.release();
			}
			await done;
			expect(get).not.toHaveBeenCalled();
			expect(mock().control.requests).toHaveLength(0);
			expect((await jobs())[1]).toEqual(skipped);
		});

		it.each(["adjusts the photo", "files the card", "archives and restores the card"])(
			"skips the provider when the owner %s during loading",
			async (action) => {
				const id = await prepared();
				const get = ctx.blobs.get.bind(ctx.blobs);
				vi.spyOn(ctx.blobs, "get").mockImplementationOnce(async (sha) => {
					const bytes = await get(sha);
					if (action === "files the card") await changeStatus(id, "files");
					else if (action === "archives and restores the card") {
						await archiveCard(ctx, id, "owner");
						await restoreCard(ctx, id, "owner");
					} else await adjust(id);
					return bytes;
				});
				await read();
				expect(mock().control.requests).toHaveLength(0);
				expect((await getAiUsage(ctx)).totals.calls).toBe(0);
				expect((await jobs())[1]).toEqual(skipped);
				if (action === "files the card") {
					expect(await getCardDetail(ctx.db, id)).toMatchObject({ status: "confirmed", ...unread });
					await detachCard(ctx, id, { removeAdded: true }, "owner");
					await expectUnreadDraft(id);
				}
				if (action === "archives and restores the card") await expectUnreadDraft(id);
			},
		);

		it("spends no provider call if the last draft check fails", async () => {
			const id = await prepared();
			let loaded = false;
			const db = ctx.db.withPlugin({
				transformQuery({ node }) {
					if (readsTable("card_image")(node)) loaded = true;
					if (loaded && readsTable("card")(node)) {
						loaded = false;
						throw new AppError("busy", "Interrupted draft check");
					}
					return node;
				},
				async transformResult({ result }) {
					return result;
				},
			});
			await ctx.db
				.updateTable("job")
				.set({ max_attempts: 1 })
				.where("kind", "=", CARD_JOBS.read)
				.execute();
			await read(db);
			expect(mock().control.requests).toHaveLength(0);
			expect((await jobs())[1]).toMatchObject({ status: "failed", attempts: 1 });
			const card = await getCardDetail(ctx.db, id);
			expect(card.extractionStatus).toBe("failed");
			expect(card.extractionError).toContain("Interrupted draft check");
		});

		it("keeps a replacement pending when the old picture fails to load", async () => {
			const id = await prepared();
			const held = new Hold(readsTable("card_image"));
			const done = read(ctx.db.withPlugin(held));
			await held.reached;
			try {
				const image = await ctx.db
					.selectFrom("card_image")
					.select("cropped_sha")
					.where("card_id", "=", id)
					.executeTakeFirstOrThrow();
				expect.assert(image.cropped_sha);
				await setCardSide(ctx, id, "front", await renderTestCard(), "owner");
				await ctx.blobs.delete(image.cropped_sha);
			} finally {
				held.release();
			}
			await done;
			expect(mock().control.requests).toHaveLength(0);
			expect((await jobs())[1]).toMatchObject({ status: "failed", attempts: 1 });
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				imageRev: 1,
				processStatus: "queued",
				extractionStatus: "pending",
				extractionError: "",
			});
		});

		function trackListeners() {
			const subscribe = ctx.events.subscribe;
			const removed = vi.fn();
			const added = vi.spyOn(ctx.events, "subscribe").mockImplementation((listener) => {
				const stop = subscribe(listener);
				return () => {
					stop();
					removed();
				};
			});
			return () => {
				expect(added).toHaveBeenCalledTimes(1);
				expect(removed).toHaveBeenCalledTimes(1);
			};
		}

		async function heldReading(db = ctx.db) {
			mock().control.enqueue({ value: reading(), hold: "reading" });
			const checkCleanup = trackListeners();
			const done = read(db);
			await held(mock().control, "reading");
			return { done, checkCleanup };
		}

		async function expectAbandoned() {
			await waitFor(() => mock().control.requests[0]?.abandoned === true);
			expect(mock().control.requests).toMatchObject([{ responseStatus: null }]);
		}

		describe("storing a paid reading", () => {
			async function expectStored(id: string) {
				expect(mock().control.requests).toHaveLength(1);
				const card = await getCardDetail(ctx.db, id);
				expect(card).toMatchObject({
					extractionStatus: "done",
					extractionError: "",
					extractionModel: "mock-gpt-small",
					extraction: { otherText: ["paid"] },
					draftSource: "ai",
				});
				expect.assert(card.extraction);
				expect(card.draft).toEqual(draftFromExtraction(card.extraction));
				expect((await jobs())[1]).toMatchObject({ status: "done", attempts: 1 });
			}

			it.each(["busy", "bad_request"] as const)(
				"keeps the reading and retries only the duplicate check after %s",
				async (code) => {
					const id = await prepared();
					const lin = await add(
						person(
							{ local: "林雅婷" },
							{
								identities: [
									identity({ local: "舊公司" }, [], {
										contacts: [contact("email", "yating.lin@example.com")],
									}),
								],
							},
						),
					);
					mock().control.enqueue({ value: reading({ otherText: ["paid"] }) });
					using refresh = vi.spyOn(cards, "refreshCardCandidates");
					using warn = vi.spyOn(ctx.log, "warn");
					const error = new AppError(code, "Cannot refresh candidates");
					refresh.mockRejectedValueOnce(error);
					await read(ctx.db, { retryDelayMs: () => 0 });
					await expectStored(id);
					expect(warn).toHaveBeenCalledWith(expect.any(String), { cardId: id, error });
					expect((await jobs())[1]?.result).toMatchObject({
						draft: "draft_replaced",
						candidateRefresh: { error: code, jobId: expect.any(String) },
					});
					expect(await questions()).toEqual([]);
					await work?.idle();
					expect(refresh).toHaveBeenCalledTimes(2);
					expect(await questions()).toMatchObject([
						{
							kind: "duplicate_person",
							cardId: id,
							payload: { candidates: [{ personId: lin }] },
						},
					]);
					await expectStored(id);
				},
			);

			it("runs a reading and the duplicate check it deferred in one wait for the work", async () => {
				const id = await prepared();
				const lin = await add(
					person(
						{ local: "林雅婷" },
						{
							identities: [
								identity({ local: "舊公司" }, [], {
									contacts: [contact("email", "yating.lin@example.com")],
								}),
							],
						},
					),
				);
				mock().control.enqueue({ value: reading({ otherText: ["paid"] }) });
				using refresh = vi.spyOn(cards, "refreshCardCandidates");
				refresh.mockRejectedValueOnce(new AppError("busy", "Cannot refresh candidates"));
				// The reading runs after the pictures; its deferred check goes back to the pictures.
				await work?.idle();
				expect(refresh).toHaveBeenCalledTimes(2);
				expect(await questions()).toMatchObject([
					{
						kind: "duplicate_person",
						cardId: id,
						payload: { candidates: [{ personId: lin }] },
					},
				]);
				await expectStored(id);
			});

			it.each([true, false])(
				"keeps the reading when queueing fails and the inline retry succeeds=%s",
				async (refreshed) => {
					const id = await prepared();
					mock().control.enqueue({ value: reading({ otherText: ["paid"] }) });
					using refresh = vi.spyOn(cards, "refreshCardCandidates");
					using enqueue = vi.spyOn(cardQueue, "enqueueCandidateRefresh");
					using log = vi.spyOn(ctx.log, "error");
					const error = Object.assign(new Error("Writer busy"), { code: "SQLITE_BUSY" });
					refresh.mockRejectedValueOnce(error);
					if (!refreshed)
						refresh.mockRejectedValueOnce(new AppError("bad_request", "Cannot refresh"));
					enqueue.mockRejectedValueOnce(error);
					await read();
					expect(refresh).toHaveBeenCalledTimes(2);
					expect(log).toHaveBeenCalledWith(expect.any(String), { cardId: id, error });
					expect((await jobs())[1]?.result).toMatchObject({
						candidateRefresh: { error: "busy", jobId: null, refreshed },
					});
					await expectStored(id);
				},
			);

			it("drops a deferred duplicate check after a retake", async () => {
				const id = await prepared();
				mock().control.enqueue({ value: reading({ otherText: ["paid"] }) });
				using refresh = vi.spyOn(cards, "refreshCardCandidates");
				refresh.mockRejectedValueOnce(new AppError("busy", "Writer busy"));
				await read();
				await expectStored(id);
				await adjust(id);
				const retry = cardJobHandlers(ctx).pictures[CARD_JOBS.candidates];
				expect.assert(retry);
				await createJobWorker(ctx, { [CARD_JOBS.candidates]: retry }).idle();
				expect(refresh).toHaveBeenCalledTimes(1);
				expect((await jobs())[2]).toMatchObject({
					kind: CARD_JOBS.candidates,
					status: "done",
					result: { skipped: "out_of_date" },
				});
			});

			it("retries the final transaction with the same answer", async () => {
				const id = await prepared();
				mock().control.enqueue({ value: reading({ otherText: ["paid"] }) });
				using write = vi.spyOn(transactions, "writeTransaction");
				write
					.mockRejectedValueOnce(new AppError("busy", "Writer busy"))
					.mockRejectedValueOnce(Object.assign(new Error("Deadlock"), { code: "40P01" }));
				await read();
				expect(write).toHaveBeenCalledTimes(3);
				await expectStored(id);
			});

			it.each(["ai", "owner"])(
				"recognizes a commit whose acknowledgement was lost with a %s draft",
				async (source) => {
					const id = await prepared();
					const typed = draft({ local: "林雅婷" }, []);
					if (source === "owner") await saveCardDraft(ctx, id, typed);
					mock().control.enqueue({ value: reading({ otherText: ["paid"] }) });
					const original = transactions.writeTransaction;
					using write = vi.spyOn(transactions, "writeTransaction");
					let committed: Awaited<ReturnType<typeof cards.loadCardRow>> | undefined;
					write.mockImplementationOnce(async (db, work) => {
						await original(db, work);
						committed = await cards.loadCardRow(db, id);
						throw Object.assign(new Error("Connection lost"), { code: "ECONNRESET" });
					});
					await read();
					expect(write).toHaveBeenCalledTimes(2);
					expect(await cards.loadCardRow(ctx.db, id)).toEqual(committed);
					if (source === "ai") await expectStored(id);
					else {
						expect(mock().control.requests).toHaveLength(1);
						expect(await getCardDetail(ctx.db, id)).toMatchObject({
							draftSource: "owner",
							draft: typed,
							extractionStatus: "done",
							extraction: { otherText: ["paid"] },
						});
						expect((await jobs())[1]).toMatchObject({
							status: "done",
							attempts: 1,
							result: { draft: "draft_kept" },
						});
					}
				},
			);

			it.skipIf(TEST_DIALECT !== "sqlite")("waits out a SQLite writer after metering", async () => {
				const id = await prepared();
				mock().control.enqueue({ value: reading({ otherText: ["paid"] }) });
				await sql`pragma busy_timeout = 50`.execute(ctx.db);
				const metered = new Hold(
					(query) => UpdateQueryNode.is(query) && mock().control.requests.length === 1,
				);
				using write = vi.spyOn(transactions, "writeTransaction");
				const done = read(ctx.db.withPlugin(metered));
				await metered.reached;
				await withSqliteWriter(
					ctx.databaseLocation,
					async () => {
						metered.release();
						await done;
					},
					150,
				);
				expect(write.mock.calls.length).toBeGreaterThan(1);
				await expectStored(id);
			});

			it("reports a failed reading after the last write retry is spent", async () => {
				const id = await prepared();
				await ctx.db
					.updateTable("job")
					.set({ max_attempts: 1 })
					.where("kind", "=", CARD_JOBS.read)
					.execute();
				mock().control.enqueue({ value: reading() });
				using write = vi.spyOn(transactions, "writeTransaction");
				const error = Object.assign(new Error("Serialization failure"), { code: "40001" });
				for (let i = 0; i < 5; i++) write.mockRejectedValueOnce(error);
				await read();
				expect(write).toHaveBeenCalledTimes(6);
				expect(mock().control.requests).toHaveLength(1);
				expect((await jobs())[1]).toMatchObject({ status: "failed", attempts: 1 });
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "failed",
					extraction: null,
					extractionError: expect.stringContaining("Serialization failure"),
				});
			});

			it("stops retrying the write on shutdown", async () => {
				const id = await prepared();
				mock().control.enqueue({ value: reading() });
				using write = vi.spyOn(transactions, "writeTransaction");
				write.mockRejectedValueOnce(new AppError("busy", "Writer busy"));
				const done = read();
				await waitFor(() => write.mock.calls.length > 0);
				await reader?.stop();
				await done;
				expect(write).toHaveBeenCalledTimes(1);
				expect(mock().control.requests).toHaveLength(1);
				expect((await jobs())[1]).toMatchObject({ status: "queued", attempts: 0 });
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "running",
					extractionError: "",
				});
			});
		});

		describe("Read again", () => {
			const press = (id: string, base?: CardDraft) =>
				reprocessCard(ctx, id, { replaceDraft: base !== undefined, base });
			const readJobs = async () => (await jobs()).filter((job) => job.kind === CARD_JOBS.read);
			const clean = { prepare: 0, read: 0, failed: 0, faces: false };

			const holdUprightTurn = () =>
				new Hold(
					(query) =>
						mock().control.requests[0]?.responseStatus === 200 && readsTable("card_image")(query),
				);

			async function restart() {
				expect.assert(runtime);
				runtime = await runtime.reopen();
				ctx = runtime.ctx;
				work = createCardWork(ctx);
				expect(await work.start()).toEqual(clean);
				await work.idle();
			}

			async function checkWaiting() {
				for (const phase of ["periodic", "startup"] as const) {
					expect(await reconcileCards(ctx, phase)).toEqual(clean);
				}
				expect(await readJobs()).toMatchObject([{ status: "running" }, { status: "queued" }]);
				// Even another worker with a free slot must leave the follow-up alone.
				expect(
					await claimJob(ctx, ctx.now().toISOString(), {
						workerId: "spare",
						kinds: [CARD_JOBS.read],
						leaseMs: 60_000,
					}),
				).toBeNull();
			}

			const chooseModel = (model: string) =>
				saveAiSettings(ctx, {
					provider: "openai-compatible",
					model,
					baseUrl: mock().url,
					apiKey: MOCK_API_KEY,
				});

			it.each([
				["ordinary", "before claim"],
				["ordinary", "in flight"],
				["ordinary", "before upgrade"],
				["retaken", "before preparation"],
				["retaken", "in flight"],
			])("keeps the other device’s reset for %s replacement %s", async (kind, phase) => {
				const id = await prepared();
				expect.assert(runtime);
				const owner = await signedInApp(runtime);
				const other = await signedInApp(runtime);
				const path = `/api/cards/${id}`;
				const control = mock().control;
				const running = phase === "in flight";
				control.enqueue(
					{ value: reading({ otherText: ["earlier"] }) },
					{ value: reading({ otherText: ["latest"] }), ...(running && { hold: "latest" }) },
				);
				await work?.idle();
				const earlier = (await getCardDetail(ctx.db, id)).draft;
				expect(earlier.otherText).toEqual(["earlier"]);
				const base = draft({ latin: "Ink Example" }, []);
				await saveCardDraft(ctx, id, base);
				if (kind === "retaken") await setCardSide(ctx, id, "front", await deskPhoto(4), "owner");
				const requested = await owner.request(`${path}/reprocess`, {
					method: "POST",
					body: JSON.stringify({ replaceDraft: true, base }),
				});
				expect(requested.status).toBe(200);
				expect((await cards.loadCardRow(ctx.db, id)).replace_draft_hash).toBe(
					sha256Hex(Buffer.from(JSON.stringify(base))),
				);
				const pending = running ? work?.idle() : undefined;
				try {
					if (running) await held(control, "latest");
					const reset = await other.request(`${path}/draft`, { method: "DELETE" });
					expect(reset.status).toBe(200);
					expect(await reset.json()).toMatchObject({
						extractionStatus: running ? "running" : "pending",
						draftSource: "ai",
						draft: earlier,
					});
					if (phase === "before upgrade") {
						// Previously a reset left only the queued job's version as evidence of the grant.
						await ctx.db
							.updateTable("card")
							.set({ replace_draft_hash: null })
							.where("id", "=", id)
							.execute();
					}
				} finally {
					control.release("latest");
					await (pending ?? work?.idle());
				}
				expect(control.requests).toHaveLength(2);
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "done",
					draftSource: "ai",
					draft: earlier,
					extraction: { otherText: ["latest"] },
				});
				expect((await readJobs()).at(-1)?.result).toMatchObject({ draft: "draft_kept" });
				expect(await resetCardDraft(ctx, id)).toBe("ai");
				expect((await getCardDetail(ctx.db, id)).draft.otherText).toEqual(["latest"]);
				expect((await cards.loadCardRow(ctx.db, id)).replace_draft_hash).toBeNull();
			});

			it("preserves a blank reset through QR preparation and releases it for the next reading", async () => {
				const running = await open();
				const { id } = await createCard(ctx, { front: await photoWithCode(LIN_VCARD) });
				const base = draft({ latin: "Ink Example" }, []);
				await saveCardDraft(ctx, id, base);
				await press(id, base);
				expect(await resetCardDraft(ctx, id)).toBe("none");
				mock().control.enqueue({ value: reading() }, { value: reading() });
				await running.idle();
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					draftSource: "none",
					draft: emptyDraft(),
					codes: [{ text: LIN_VCARD }],
					extractionStatus: "done",
				});
				expect((await cards.loadCardRow(ctx.db, id)).replace_draft_hash).toBeNull();
				await press(id);
				await running.idle();
				expect((await getCardDetail(ctx.db, id)).draftSource).toBe("ai");
			});

			it.each(["before claim", "in flight"])(
				"keeps an ordinary correction %s even after reverting to the approved text",
				async (phase) => {
					const id = await prepared();
					const base = draft({ latin: "Ink Example" }, []);
					const newer = draft({ latin: "Quill Example" }, []);
					await saveCardDraft(ctx, id, base);
					await press(id, base);
					const running = phase === "in flight";
					const control = mock().control;
					control.enqueue({ value: reading(), ...(running && { hold: "edit" }) });
					const pending = running ? read() : undefined;
					try {
						if (running) await held(control, "edit");
						await saveCardDraft(ctx, id, newer, base);
						await saveCardDraft(ctx, id, base, newer);
					} finally {
						control.release("edit");
						await (pending ?? read());
					}
					expect(await getCardDetail(ctx.db, id)).toMatchObject({
						draftSource: "owner",
						draft: base,
						extractionStatus: "done",
					});
				},
			);

			it("joins an unclaimed reading", async () => {
				const id = await prepared();
				mock().control.enqueue({ value: reading() });
				await press(id);
				expect(await reconcileCards(ctx)).toEqual(clean);
				await work?.idle();
				expect(await readJobs()).toMatchObject([{ status: "done" }]);
				expect(mock().control.requests).toHaveLength(1);
				expect((await getCard(ctx.db, id)).extractionStatus).toBe("done");
			});

			it.each([
				"before the call",
				"during the call",
				"three times during the call",
				"during the upright turn",
			])("runs one follow-up when pressed %s", async (phase) => {
				const id = await prepared({});
				await chooseModel("mock-gpt-small");
				const typed = draft({ local: "林雅婷" }, [draftIdentity({ local: "我記得的公司" }, [])]);
				if (phase === "before the call") await saveCardDraft(ctx, id, typed);
				const before = new Hold(readsTable("card"));
				const tail = holdUprightTurn();
				const during = phase.includes("during the call");
				mock().control.enqueue(
					{
						value: reading({ uprightRotation: "90", otherText: ["first"] }),
						...(during && { hold: "first" }),
					},
					{ value: reading({ otherText: ["second"] }) },
				);
				work = createCardWork(
					{ ...ctx, db: ctx.db.withPlugin(before).withPlugin(tail) },
					{ readConcurrency: 3, pollMs: 20 },
				);
				work.startWorkers();
				try {
					await before.reached;
					if (phase === "before the call") {
						expect(mock().control.requests).toHaveLength(0);
						await press(id, typed);
					}
					before.release();
					if (during) {
						await held(mock().control, "first");
						await chooseModel("mock-gpt-large");
						await press(id);
						if (phase.startsWith("three")) {
							await Promise.all([press(id), press(id)]);
						}
						await checkWaiting();
						expect(mock().control.requests).toMatchObject([
							{ responseStatus: null, abandoned: false },
						]);
						mock().control.release("first");
					}
					await tail.reached;
					if (phase === "during the upright turn") {
						expect((await getCard(ctx.db, id)).extractionStatus).toBe("done");
						await press(id);
					}
					await checkWaiting();
					expect(mock().control.requests).toMatchObject([
						{ responseStatus: 200, abandoned: false },
					]);
					expect(await getCardDetail(ctx.db, id)).toMatchObject({
						extractionStatus: "pending",
						extraction: { otherText: ["first"] },
						...(phase === "before the call" ? { draft: typed } : { draftSource: "ai" }),
					});
				} finally {
					before.release();
					tail.release();
				}
				await work.idle();
				expect(mock().control.requests).toMatchObject([
					{ responseStatus: 200, abandoned: false, model: "mock-gpt-small" },
					{
						responseStatus: 200,
						abandoned: false,
						model: during ? "mock-gpt-large" : "mock-gpt-small",
					},
				]);
				expect(await readJobs()).toMatchObject([{ status: "done" }, { status: "done" }]);
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "done",
					extractionError: "",
					extraction: { otherText: ["second"] },
					draftSource: "ai",
				});
			});

			it.each([false, true])(
				"honours replaceDraft=%s after a restart in the tail",
				async (replaceDraft) => {
					const id = await prepared();
					const typed = draft({ local: "林雅婷" }, [draftIdentity({ local: "我記得的公司" }, [])]);
					await saveCardDraft(ctx, id, typed);
					mock().control.enqueue(
						{ value: reading({ otherText: ["first"], uprightRotation: "90" }) },
						{ value: reading({ otherText: ["second"] }) },
					);
					const tail = holdUprightTurn();
					work = createCardWork({ ...ctx, db: ctx.db.withPlugin(tail) });
					work.startWorkers();
					await tail.reached;
					try {
						await press(id, replaceDraft ? typed : undefined);
						await checkWaiting();
					} finally {
						const stopped = work.stop();
						tail.release();
						await stopped;
					}
					expect(await readJobs()).toMatchObject([{ status: "done" }, { status: "queued" }]);
					expect(mock().control.requests).toHaveLength(1);
					await restart();
					expect(mock().control.requests).toHaveLength(2);
					expect(await getCardDetail(ctx.db, id)).toMatchObject({
						extractionStatus: "done",
						extraction: { otherText: ["second"] },
						draftSource: replaceDraft ? "ai" : "owner",
						draft: replaceDraft ? { person: { name: { latin: "Ya-Ting Lin" } } } : typed,
					});
				},
			);

			it("runs exactly one follow-up when the first duplicate check fails", async () => {
				const id = await prepared();
				mock().control.enqueue(
					{ value: reading({ otherText: ["first"], uprightRotation: "90" }) },
					{ value: reading({ otherText: ["second"] }) },
				);
				using refresh = vi.spyOn(cards, "refreshCardCandidates");
				refresh.mockRejectedValueOnce(new AppError("busy", "Writer busy"));
				const tail = holdUprightTurn();
				const done = read(ctx.db.withPlugin(tail));
				await tail.reached;
				try {
					await press(id);
					await checkWaiting();
				} finally {
					tail.release();
				}
				await done;
				await work?.idle();
				expect(mock().control.requests).toHaveLength(2);
				expect(await readJobs()).toMatchObject([
					{ status: "done", attempts: 1, result: { candidateRefresh: { error: "busy" } } },
					{ status: "done", attempts: 1 },
				]);
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "done",
					extractionError: "",
					extraction: { otherText: ["second"] },
				});
			});

			it("keeps the request when the first provider refuses the call", async () => {
				const id = await prepared();
				mock().control.enqueue(
					{ status: 401, hold: "refusal" },
					{ value: reading({ otherText: ["retry"] }) },
				);
				expect.assert(work);
				work.startWorkers();
				await held(mock().control, "refusal");
				await press(id);
				mock().control.release("refusal");
				await work.idle();
				expect(await readJobs()).toMatchObject([{ status: "failed" }, { status: "done" }]);
				expect(mock().control.requests).toHaveLength(2);
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "done",
					extractionError: "",
					extraction: { otherText: ["retry"] },
				});
			});

			it("resumes only the requested reading after shutdown interrupts the call", async () => {
				const id = await prepared();
				mock().control.enqueue(
					{ value: reading(), hold: "interrupted" },
					{ value: reading({ otherText: ["resumed"] }) },
				);
				expect.assert(work);
				work.startWorkers();
				await held(mock().control, "interrupted");
				await press(id);
				await work.stop();
				await expectAbandoned();
				await restart();
				expect(mock().control.requests).toHaveLength(2);
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "done",
					extraction: { otherText: ["resumed"] },
				});
			});
		});

		it("hangs up on a retake and stores only the replacement reading", async () => {
			const id = await prepared();
			const { done, checkCleanup } = await heldReading();
			await setCardSide(ctx, id, "front", await deskPhoto(5), "owner");
			await expectAbandoned();
			await done;
			checkCleanup();
			expect((await jobs())[1]).toEqual(skipped);
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				imageRev: 1,
				extraction: null,
				extractionStatus: "pending",
				extractionError: "",
			});
			expect(
				await ctx.db.selectFrom("ai_usage").select(["outcome", "error_code"]).execute(),
			).toEqual([{ outcome: "error", error_code: "internal" }]);
			expect(
				(await getAiUsage(ctx)).byPurpose.find((row) => row.purpose === "card_read"),
			).toMatchObject({
				calls: 1,
				inputTokens: 0,
				outputTokens: 0,
			});

			mock().control.enqueue({ value: reading({ otherText: ["retake"] }) });
			await work?.idle();
			expect(mock().control.requests).toHaveLength(2);
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				imageRev: 1,
				extractionStatus: "done",
				extraction: { otherText: ["retake"] },
			});
		});

		it.each(["files", "deletes"] as const)(
			"hangs up when the owner %s the card",
			async (action) => {
				const id = await prepared();
				const { done, checkCleanup } = await heldReading();
				await changeStatus(id, action);
				await expectAbandoned();
				await done;
				checkCleanup();
				expect((await jobs())[1]).toEqual(skipped);
				const rows = await ctx.db
					.selectFrom("card")
					.select(["status", "extraction_json", "extraction_error", "extraction_status"])
					.execute();
				expect(rows).toEqual(
					action === "files"
						? [
								{
									status: "confirmed",
									extraction_json: null,
									extraction_error: "",
									extraction_status: "skipped",
								},
							]
						: [],
				);
			},
		);

		it.each(["succeeds", "fails"])(
			"coalesces bursts and checks again when the first check %s",
			async (outcome) => {
				const id = await prepared();
				const held = new Hold(
					(query) => mock().control.requests.length > 0 && readsTable("card")(query),
				);
				const queries = vi.spyOn(held, "transformQuery");
				const checks = () =>
					queries.mock.calls.filter(([args]) => readsTable("card")(args.node)).length;
				const { done, checkCleanup } = await heldReading(ctx.db.withPlugin(held));
				queries.mockClear();
				if (outcome === "fails") {
					const transform = held.transformResult.bind(held);
					vi.spyOn(held, "transformResult").mockImplementationOnce(async (args) => {
						await transform(args);
						throw new Error("Interrupted card query");
					});
				}
				try {
					ctx.events.publish({ type: "card", cardId: "another-card" });
					expect(checks()).toBe(0);
					ctx.events.publish({ type: "card", cardId: id });
					await waitFor(() => checks() > 0);
					await held.reached;
					for (let i = 0; i < 10; i++) ctx.events.publish({ type: "card", cardId: id });
					await adjust(id);
					expect(checks()).toBe(1);
				} finally {
					held.release();
				}
				await expectAbandoned();
				await done;
				expect(checks()).toBe(2);
				checkCleanup();
				expect((await jobs())[1]).toEqual(skipped);
			},
		);

		it("ignores other cards and saves the reading beside an owner edit", async () => {
			const id = await prepared();
			const typed = draft({ local: "林雅婷" }, [draftIdentity({ local: "我記得的公司" }, [])]);
			const { done, checkCleanup } = await heldReading();
			ctx.events.publish({ type: "card", cardId: "another-card" });
			await saveCardDraft(ctx, id, typed);
			mock().control.release("reading");
			await done;
			checkCleanup();
			expect(mock().control.requests).toMatchObject([{ abandoned: false, responseStatus: 200 }]);
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				extractionStatus: "done",
				draftSource: "owner",
				draft: typed,
				extraction: { person: { name: { latin: "Ya-Ting Lin" } } },
			});
			expect((await jobs())[1]).toMatchObject({ result: { draft: "draft_kept" } });
		});

		it("removes the listener after provider failure", async () => {
			await prepared();
			mock().control.enqueue({ status: 401 });
			const checkCleanup = trackListeners();
			await read();
			checkCleanup();
			expect((await jobs())[1]).toMatchObject({ status: "failed", attempts: 1 });
		});

		it("releases the reading for restart on shutdown", async () => {
			const id = await prepared();
			const { done, checkCleanup } = await heldReading();
			await reader?.stop();
			await expectAbandoned();
			await done;
			checkCleanup();
			expect((await jobs())[1]).toMatchObject({ status: "queued", attempts: 0, result: null });
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				extractionStatus: "running",
				extractionError: "",
				extraction: null,
			});
		});
	});

	it("waits for the adjusted crop when the owner asks to read again during preparation", async () => {
		const running = await open(aiEnv(), false);
		mock().control.enqueue({ value: reading() }, { value: reading() });
		const { id } = await createCard(ctx, { front: await deskPhoto() });
		await running.idle();
		await adjustCardImage(ctx, id, "front", { quad: null, rotation: 90 }, "owner");
		await reprocessCard(ctx, id, { replaceDraft: false });

		// The previous crop is still on screen. Let the reader run before the imaging worker.
		await createJobWorker(ctx, cardJobHandlers(ctx).reading).idle();
		expect(mock().control.requests).toHaveLength(1);
		await running.idle();
		expect(mock().control.requests).toHaveLength(2);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			imageRev: 1,
			processStatus: "ready",
			extractionStatus: "done",
			images: [{ rotation: 90 }],
		});
	});

	it("drops work on pictures that have since been replaced", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading() });
		const card = await createCard(ctx, { front: await deskPhoto() });
		const retake = await photoWithCode("https://example.com/lin");
		await setCardSide(ctx, card.id, "front", retake, "owner");
		await setCardSide(ctx, card.id, "back", await deskPhoto(6), "owner");
		await running.idle();

		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({ processStatus: "ready", extractionStatus: "done", imageRev: 2 });
		expect(detail.images.map((image) => image.side)).toEqual(["front", "back"]);
		expect(detail.images[0]?.originalSha).not.toBe(card.images[0]?.originalSha);
		expect(detail.codes).toMatchObject([{ side: "front", kind: "url" }]);
		// Only the pictures as they are now were worked on and read.
		expect(await jobs()).toMatchObject([
			{ kind: CARD_JOBS.prepare, status: "done", result: { skipped: "out_of_date" } },
			{ kind: CARD_JOBS.prepare, status: "done", result: { skipped: "out_of_date" } },
			{ kind: CARD_JOBS.prepare, status: "done", result: { sides: 2 } },
			{ kind: CARD_JOBS.read, status: "done" },
		]);
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({ imageCount: 2 });
	});

	it("lets go of a card whose pictures change while it is being worked on", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading() });
		const card = await createCard(ctx, { front: await photoWithCode(LIN_VCARD) });
		const retake = await photoWithCode("https://example.com/lin");
		// The owner retakes the front at the moment the first photo has just been flattened.
		const look = engine.detect.bind(engine);
		let retaken = false;
		engine.detect = async () => {
			if (!retaken) {
				retaken = true;
				await setCardSide(ctx, card.id, "front", retake, "owner");
			}
			return look();
		};
		await running.idle();

		// The interrupted job neither called the card ready nor had it read: the newer one did.
		expect(await jobs()).toMatchObject([
			{ kind: CARD_JOBS.prepare, status: "done", result: { skipped: "out_of_date" } },
			{ kind: CARD_JOBS.prepare, status: "done", result: { sides: 1, next: "read" } },
			{ kind: CARD_JOBS.read, status: "done" },
		]);
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({ processStatus: "ready", extractionStatus: "done", imageRev: 1 });
		expect(detail.codes).toMatchObject([{ kind: "url", text: "https://example.com/lin" }]);
		expect(mock().control.requests).toHaveLength(1);
	});

	it("returns the card made the first time when a capture is sent again", async () => {
		await open({});
		const front = await deskPhoto();
		const first = await createCard(ctx, { front, clientKey: "capture-0001" });
		const again = await createCard(ctx, { front, clientKey: "capture-0001" });
		expect(first.created).toBe(true);
		expect(again).toMatchObject({ id: first.id, created: false });

		// Two copies of one capture arriving at the same moment.
		const pair = await Promise.all([
			createCard(ctx, { front, clientKey: "capture-0002" }),
			createCard(ctx, { front, clientKey: "capture-0002" }),
		]);
		expect(pair[0].id).toBe(pair[1].id);
		expect(pair.map((entry) => entry.created).sort()).toEqual([false, true]);
		expect(await ctx.db.selectFrom("card").select("id").execute()).toHaveLength(2);
		expect(await jobs()).toHaveLength(2);

		await expect(createCard(ctx, { front, clientKey: "short" })).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("stores nothing when one of the photos is not an image", async () => {
		await open({});
		await expect(
			createCard(ctx, { front: await deskPhoto(), portrait: Buffer.from("not a photo") }),
		).rejects.toMatchObject({ code: "unsupported_media" });
		await expect(
			createCard(ctx, {
				front: await deskPhoto(),
				relationship: relationship({ introducerPersonId: "nobody" }),
			}),
		).rejects.toMatchObject({ code: "bad_request" });
		expect(await ctx.db.selectFrom("card").select("id").execute()).toEqual([]);
		expect(await ctx.db.selectFrom("person_photo").select("id").execute()).toEqual([]);
		expect(await jobs()).toEqual([]);
	});

	it("picks up after a restart where it was stopped", async () => {
		await open({});
		const card = await createCard(ctx, { front: await photoWithCode(LIN_VCARD) });
		if (runtime === undefined) throw new Error("no runtime");
		runtime = await runtime.reopen();
		ctx = runtime.ctx;
		work = createCardWork(ctx, { retryDelayMs: () => 0, pollMs: 60_000 });
		// The job was written with the card, so there is nothing to repair.
		expect(await work.start()).toEqual({ prepare: 0, read: 0, failed: 0, faces: false });
		await work.idle();
		expect(await getCardDetail(ctx.db, card.id)).toMatchObject({
			processStatus: "ready",
			extractionStatus: "skipped",
			draftSource: "qr",
		});
	});

	/** Pause after listing candidates. For a read, the prepare list is empty and comes first. */
	async function reconcileAcross(kind: "prepare" | "read", finish: () => Promise<void>) {
		let lists = 0;
		const listed = new Hold((query) => {
			if (!readsTable("card")(query)) return false;
			lists += 1;
			return lists === (kind === "prepare" ? 1 : 2);
		});
		const checking = reconcileCards({ ...ctx, db: ctx.db.withPlugin(listed) });
		await listed.reached;
		try {
			await finish();
		} finally {
			listed.release();
		}
		expect(await checking).toEqual({ prepare: 0, read: 0, failed: 0, faces: false });
	}

	it.each([1, 4])(
		"keeps one job per key when the worker finishes a batch of %i during reconciliation",
		async (count) => {
			const running = await open({}, false);
			const front = await deskPhoto();
			const ids: string[] = [];
			for (let i = 0; i < count; i++) ids.push((await createCard(ctx, { front })).id);

			await reconcileAcross("prepare", () => running.idle());

			const rows = await ctx.db.selectFrom("job").select("dedupe_key").execute();
			const keys = ids.flatMap((id) => [cardJobKey("prepare", id, 0), cardJobKey("read", id, 0)]);
			expect(rows.map((row) => row.dedupe_key).sort()).toEqual(keys.sort());
			for (const id of ids) {
				expect(await getCard(ctx.db, id)).toMatchObject({ processStatus: "ready" });
			}
		},
	);

	it("does not queue a second read when the reading finishes during reconciliation", async () => {
		const running = await open(aiEnv(), false);
		mock().control.enqueue({ value: reading() });
		const card = await createCard(ctx, { front: await deskPhoto() });
		await createJobWorker(ctx, cardJobHandlers(ctx).pictures).idle();

		await reconcileAcross("read", () => running.idle());

		expect(await getCard(ctx.db, card.id)).toMatchObject({ extractionStatus: "done" });
		expect((await jobs()).filter((job) => job.kind === CARD_JOBS.read)).toHaveLength(1);
		expect(mock().control.requests).toHaveLength(1);
	});

	it("ignores a lost job for pictures replaced during reconciliation", async () => {
		await open({}, false);
		const card = await createCard(ctx, { front: await deskPhoto() });
		await ctx.db.deleteFrom("job").execute();
		const retake = await deskPhoto(4);
		await reconcileAcross("prepare", () => setCardSide(ctx, card.id, "front", retake, "owner"));
		expect(await ctx.db.selectFrom("job").select("dedupe_key").execute()).toEqual([
			{ dedupe_key: cardJobKey("prepare", card.id, 1) },
		]);
	});

	it.each(["prepare", "read"] as const)(
		"reports unfinished %s work whose exact job is already done without repeating it",
		async (kind) => {
			const running = await open({}, false);
			const card = await createCard(ctx, { front: await deskPhoto() });
			await running.idle();
			const status = kind === "prepare" ? "process_status" : "extraction_status";
			await ctx.db.updateTable("card").set(status, "running").execute();

			expect(await reconcileCards(ctx)).toEqual({ prepare: 0, read: 0, failed: 1, faces: false });
			const detail = await getCardDetail(ctx.db, card.id);
			expect(kind === "prepare" ? detail.processStatus : detail.extractionStatus).toBe("failed");
			expect(await jobs()).toHaveLength(2);
		},
	);

	it("prepares a restored revision once after deletion skipped its queued pictures", async () => {
		const running = await open({}, false);
		const card = await createCard(ctx, { front: await photoWithCode(LIN_VCARD) });
		const typed = draft({ local: "保留的姓名" }, []);
		await saveCardDraft(ctx, card.id, typed);
		const path = join(ctx.config.dataDir, "queued.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		await deleteCard(ctx, card.id, "owner");
		await running.idle();
		const key = cardJobKey("prepare", card.id, 0);
		const history = () =>
			ctx.db.selectFrom("job").selectAll().where("dedupe_key", "=", key).orderBy("id").execute();
		const skipped = await history();
		expect(skipped).toMatchObject([{ status: "done", result_json: '{"skipped":"out_of_date"}' }]);

		await restoreInstallationBackup(ctx, path);
		expect(await getCardDetail(ctx.db, card.id)).toMatchObject({
			imageRev: 0,
			processStatus: "queued",
			images: [{ originalSha: card.images[0]?.originalSha, croppedSha: null }],
		});
		expect(await reconcileCards(ctx)).toEqual({ prepare: 1, read: 0, failed: 0, faces: false });
		expect(await reconcileCards(ctx)).toMatchObject({ prepare: 0, failed: 0 });
		await running.idle();
		expect(await history()).toEqual([...skipped, expect.objectContaining({ status: "done" })]);
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail).toMatchObject({
			imageRev: 0,
			processStatus: "ready",
			processError: "",
			extractionStatus: "skipped",
			draft: typed,
			codes: [{ side: "front", text: LIN_VCARD }],
		});
		const crop = detail.images[0]?.croppedSha;
		expect.assert(crop);
		expect(sha256Hex(await ctx.blobs.get(crop))).toBe(crop);
		expect(await countUnreadCards(ctx.db)).toEqual({ skipped: 1, failed: 0 });
	});

	it("keeps a previous revision's reading separate from a restored retake", async () => {
		const running = await open(aiEnv(), false);
		mock().control.enqueue({ value: reading() }, { value: reading() });
		const { id } = await createCard(ctx, { front: await renderTestCard() });
		await running.idle();
		await setCardSide(ctx, id, "front", await renderTestCard({ lines: ["Retake"] }), "owner");
		const path = join(ctx.config.dataDir, "retake.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		await deleteCard(ctx, id, "owner");
		await running.idle();
		expect(mock().control.requests).toHaveLength(1);

		await restoreInstallationBackup(ctx, path);
		expect(await reconcileCards(ctx, "startup")).toMatchObject({ prepare: 1, failed: 0 });
		await running.idle();
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			imageRev: 1,
			processStatus: "ready",
			extractionStatus: "done",
		});
		expect(mock().control.requests).toHaveLength(2);
	});

	it("does not resend a restored revision when deletion interrupted a provider call", async () => {
		const running = await open(aiEnv(), false);
		const { id } = await createCard(ctx, { front: await renderTestCard() });
		await createJobWorker(ctx, cardJobHandlers(ctx).pictures).idle();
		const path = join(ctx.config.dataDir, "reading.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		const { control } = mock();
		control.enqueue({ value: reading(), hold: "sent" });
		const done = running.idle();
		try {
			await held(control, "sent");
			await deleteCard(ctx, id, "owner");
		} finally {
			control.release("sent");
			await done;
		}
		const history = await jobs();
		expect(history[1]).toMatchObject({
			kind: CARD_JOBS.read,
			status: "done",
			result: { skipped: "out_of_date" },
		});
		await restoreInstallationBackup(ctx, path);
		const result = await reconcileCards(ctx);
		await running.idle();
		expect(control.requests).toHaveLength(1);
		expect(result).toMatchObject({ read: 0, failed: 1 });
		expect(await jobs()).toEqual(history);
		expect(await getCard(ctx.db, id)).toMatchObject({ extractionStatus: "failed" });
	});

	it.each(["pending", "not_requested"])(
		"does not repeat a completed read while preparing an earlier %s snapshot",
		async (status) => {
			const running = await open(aiEnv(), false);
			const fields = draft({ local: "匯入的姓名" }, []);
			const { id } = await createCardWithDraft(ctx, {
				front: await renderTestCard(),
				draft: fields,
			});
			const approve = (target: AppContext) =>
				reprocessCard(target, id, {
					replaceDraft: false,
					destination: { provider: "openai-compatible", baseUrl: mock().url },
				});
			if (status === "pending") await approve(ctx);
			const queued = join(ctx.config.dataDir, "queued.zip");
			const ready = join(ctx.config.dataDir, "ready.zip");
			await writeInstallationBackup(ctx, createWriteStream(queued));
			await deleteCard(ctx, id, "owner");
			await running.idle();

			// Another installation prepared the pictures. Only the reading ran here.
			const copy = await createTestRuntime(aiEnv());
			try {
				await restoreInstallationBackup(copy.ctx, queued);
				if (status === "not_requested") await approve(copy.ctx);
				await reconcileCards(copy.ctx);
				await createJobWorker(copy.ctx, cardJobHandlers(copy.ctx).pictures).idle();
				await writeInstallationBackup(copy.ctx, createWriteStream(ready));
			} finally {
				await copy.dispose();
			}
			await restoreInstallationBackup(ctx, ready);
			mock().control.enqueue({ value: reading() }, { value: reading() });
			expect(await reconcileCards(ctx)).toMatchObject({ read: 1 });
			await running.idle();
			expect((await getCard(ctx.db, id)).extractionStatus).toBe("done");
			await deleteCard(ctx, id, "owner");

			await restoreInstallationBackup(ctx, queued);
			await reconcileCards(ctx);
			await running.idle();
			expect(mock().control.requests).toHaveLength(1);
			const restored = await getCardDetail(ctx.db, id);
			expect(restored).toMatchObject({
				processStatus: "ready",
				extractionStatus: status === "pending" ? "failed" : "not_requested",
				draft: fields,
			});
			if (status === "pending") {
				expect(parseFailure(restored.extractionError)).toMatchObject({
					code: "internal",
					reason: null,
				});
				// An explicit request after recovery may read again, keeping the imported fields.
				await approve(ctx);
				await running.idle();
				expect(mock().control.requests).toHaveLength(2);
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "done",
					extractionError: "",
					draft: fields,
				});
			} else expect(restored.extractionError).toBe("");
		},
	);

	it.each([
		["done", null],
		["failed", '{"skipped":"out_of_date"}'],
		["done", '{"sides":1,"portraits":0,"next":"read"}'],
	] as const)(
		"a later skip cannot hide a %s preparation with result %s",
		async (status, result_json) => {
			const running = await open(aiEnv(), false);
			const { id } = await createCard(ctx, { front: await renderTestCard() });
			const path = join(ctx.config.dataDir, "queued.zip");
			await writeInstallationBackup(ctx, createWriteStream(path));
			const at = ctx.now().toISOString();
			await ctx.db.updateTable("job").set({ status, result_json, finished_at: at }).execute();
			await enqueuePrepare(ctx.db, at, id, 0);
			await deleteCard(ctx, id, "owner");
			await running.idle();
			const before = await jobs();
			expect(before[1]?.result).toEqual({ skipped: "out_of_date" });
			await restoreInstallationBackup(ctx, path);
			expect(await reconcileCards(ctx)).toMatchObject({ prepare: 0, failed: 1 });
			await running.idle();
			expect(await jobs()).toEqual(before);
			expect(mock().control.requests).toHaveLength(0);
		},
	);

	it("recovers a missing read after preparation has finished", async () => {
		const running = await open({}, false);
		const card = await createCard(ctx, { front: await deskPhoto() });
		await createJobWorker(ctx, cardJobHandlers(ctx).pictures).idle();
		await ctx.db.deleteFrom("job").where("kind", "=", CARD_JOBS.read).execute();

		expect(await reconcileCards(ctx)).toEqual({ prepare: 0, read: 1, failed: 0, faces: false });
		await running.idle();
		expect(await getCard(ctx.db, card.id)).toMatchObject({ extractionStatus: "skipped" });
		expect(await jobs()).toHaveLength(2);
	});

	it("repairs a card whose job was lost, and reports one whose job was given up", async () => {
		const running = await open({});
		const lost = await createCard(ctx, { front: await deskPhoto() });
		const givenUp = await createCard(ctx, { front: await deskPhoto(4) });
		const rows = await ctx.db.selectFrom("job").select("id").orderBy("id").execute();
		await ctx.db
			.deleteFrom("job")
			.where("id", "=", rows[0]?.id ?? "")
			.execute();
		await ctx.db
			.updateTable("job")
			.set({
				status: "failed",
				last_error: "The process was killed",
				finished_at: "2026-12-26T00:00:00.000Z",
			})
			.where("id", "=", rows[1]?.id ?? "")
			.execute();

		expect(await reconcileCards(ctx)).toEqual({ prepare: 1, read: 0, failed: 1, faces: false });
		await running.idle();
		expect(await getCard(ctx.db, lost.id)).toMatchObject({ processStatus: "ready" });
		const failed = await getCardDetail(ctx.db, givenUp.id);
		expect(failed.processStatus).toBe("failed");
		expect(parseFailure(failed.processError)).toEqual({
			code: "internal",
			reason: "gave_up",
			message: "The process was killed",
		});
		// Checking again changes nothing more.
		expect(await reconcileCards(ctx)).toEqual({ prepare: 0, read: 0, failed: 0, faces: false });

		// The owner can still ask for it to be done.
		await reprocessCard(ctx, givenUp.id, { replaceDraft: false });
		await running.idle();
		expect(await getCardDetail(ctx.db, givenUp.id)).toMatchObject({
			processStatus: "ready",
			processError: "",
			extractionStatus: "skipped",
		});
	});

	function signal() {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}

	/** Stop after loading the listed crop, before the scan reads the model marker. */
	async function holdBackfill() {
		const loaded = signal();
		const resume = signal();
		const get = ctx.blobs.get.bind(ctx.blobs);
		vi.spyOn(ctx.blobs, "get").mockImplementationOnce(async (sha) => {
			const bytes = await get(sha);
			loaded.resolve();
			await resume.promise;
			return bytes;
		});
		const handler = cardJobHandlers(ctx).pictures[CARD_JOBS.faces];
		if (!handler) throw new Error("Missing backfill handler");
		const scanning = handler(
			{},
			{
				id: "backfill",
				kind: CARD_JOBS.faces,
				attempt: 1,
				maxAttempts: 3,
				signal: new AbortController().signal,
			},
		);
		await loaded.promise;
		return async () => {
			resume.resolve();
			expect(await scanning).toEqual({ photos: 0, cardPictures: 1, failed: 0 });
		};
	}

	const frontRow = (cardId: string) =>
		ctx.db
			.selectFrom("card_image")
			.select(["cropped_sha", "faces_model"])
			.where("card_id", "=", cardId)
			.where("side", "=", "front")
			.executeTakeFirstOrThrow();

	it("drops a backfill after a side is replaced and scans the replacement", async () => {
		const running = await open({});
		const card = await createCard(ctx, { front: await photoBytes(20) });
		await running.idle();
		const old = await frontRow(card.id);
		engine.model = "v2";
		const vector = embedding({ 0: 1 });
		const personId = await add();
		const photoId = await insertPhoto(ctx, { personId, facesModel: engine.model });
		await insertFace(ctx, vector, { personId, photoId, model: engine.model });
		engine.next({ vector, x: 5 });
		const finish = await holdBackfill();
		await setCardSide(ctx, card.id, "front", await photoBytes(180), "owner");
		await finish();
		expect(await getCardDetail(ctx.db, card.id)).toMatchObject({
			printedFaces: [],
			candidates: [],
		});
		expect(await questions()).toEqual([]);
		expect(await frontRow(card.id)).toEqual({ cropped_sha: null, faces_model: "" });

		engine.next({ vector: embedding({ 1: 1 }), x: 45 });
		await running.idle();
		const fresh = await frontRow(card.id);
		expect(fresh.cropped_sha).not.toBe(old.cropped_sha);
		expect(fresh.faces_model).toBe(engine.model);
		expect((await getCardDetail(ctx.db, card.id)).printedFaces).toMatchObject([{ box: { x: 45 } }]);
	});

	it("drops a backfill after an outline edit and keeps the claim in the new frame", async () => {
		const { running, card, face, personId, vector } = await claimedPortrait();
		const old = await frontRow(card.id);
		engine.model = "v2";
		const other = embedding({ 1: 1 });
		engine.next({ vector, x: 100, y: 80 }, { vector: other, x: 260, y: 120 });
		const finish = await holdBackfill();
		await adjustCardImage(ctx, card.id, "front", { quad: inset, rotation: 0 }, "owner");
		const mapped = (await getCardDetail(ctx.db, card.id)).printedFaces;
		await finish();
		expect(await frontRow(card.id)).toEqual({ cropped_sha: old.cropped_sha, faces_model: "" });
		expect((await getCardDetail(ctx.db, card.id)).printedFaces).toEqual(mapped);

		engine.next({ vector, x: 41, y: 40 }, { vector: other, x: 200, y: 80 });
		mock().control.enqueue({ value: reading() });
		await running.idle();
		expect((await frontRow(card.id)).cropped_sha).not.toBe(old.cropped_sha);
		expect((await getCardDetail(ctx.db, card.id)).printedFaces).toMatchObject([
			{ id: face.id, personId, box: { x: 41, y: 40 } },
			{ personId: null, box: { x: 200, y: 80 } },
		]);
	});

	it("drops a backfill between the upright turn and its scan at the same revision", async () => {
		const running = await open();
		mock().control.enqueue({ value: reading() }, { value: reading({ uprightRotation: "90" }) });
		const card = await createCard(ctx, { front: await photoBytes() });
		await running.idle();
		const old = await frontRow(card.id);
		engine.model = "v2";
		const finish = await holdBackfill();
		engine.next({ vector: embedding({ 0: 1 }), x: 5 });
		engine.next({ vector: embedding({ 1: 1 }), x: 65 });
		// Let the old bytes reach the detector while the new crop is still unmarked.
		const detect = engine.detect.bind(engine);
		const turned = signal();
		const resume = signal();
		vi.spyOn(engine, "detect").mockImplementationOnce(async () => {
			turned.resolve();
			await resume.promise;
			return detect();
		});
		await reprocessCard(ctx, card.id, { replaceDraft: false });
		const readingCard = running.idle();
		await turned.promise;
		try {
			await finish();
			const front = await frontRow(card.id);
			expect(front.cropped_sha).not.toBe(old.cropped_sha);
			expect(front.faces_model).toBe("");
			expect((await getCardDetail(ctx.db, card.id)).printedFaces).toEqual([]);
		} finally {
			resume.resolve();
			await readingCard;
		}
		expect(await getCardDetail(ctx.db, card.id)).toMatchObject({
			imageRev: 0,
			images: [{ rotation: 90 }],
			printedFaces: [{ box: { x: 65 } }],
		});
		expect((await frontRow(card.id)).faces_model).toBe(engine.model);
	});

	it("rescans only changed crops when preparing again at the same revision", async () => {
		const running = await open({});
		const detect = vi.spyOn(engine, "detect");
		const card = await createCard(ctx, { front: await photoBytes() });
		await running.idle();
		const old = await frontRow(card.id);
		const prepareAgain = async () => {
			await enqueuePrepare(ctx.db, ctx.now().toISOString(), card.id, 0);
			await running.idle();
		};
		await prepareAgain();
		expect(await frontRow(card.id)).toEqual(old);
		expect(detect).toHaveBeenCalledTimes(1);

		// A different outline detector on retry. The warp and storage still run normally.
		vi.spyOn(ctx.imaging, "run").mockResolvedValueOnce({
			method: "contour",
			confidence: 1,
			quad: fullFrameQuad(80, 100),
		});
		engine.next({ vector: embedding({ 0: 1 }) });
		await prepareAgain();
		expect((await frontRow(card.id)).cropped_sha).not.toBe(old.cropped_sha);
		expect(detect).toHaveBeenCalledTimes(2);
		expect((await getCardDetail(ctx.db, card.id)).printedFaces).toHaveLength(1);
	});

	it("resumes an interrupted model backfill without repeating the first picture", async () => {
		await open({});
		const personId = await add();
		const old = embedding({ 0: 1 });
		const first = await insertFace(ctx, old, { personId });
		const second = await insertFace(ctx, old, { personId });
		engine.model = "v2";
		const known = embedding({ 1: 1 });
		engine.next({ vector: known });
		const abort = new AbortController();
		const stop = ctx.events.subscribe((event) => {
			if (event.type === "person") abort.abort();
		});
		const handler = cardJobHandlers(ctx).pictures[CARD_JOBS.faces];
		if (!handler || !runtime) throw new Error("Missing backfill handler");
		await expect(
			handler(
				{},
				{ id: "backfill", kind: CARD_JOBS.faces, attempt: 1, maxAttempts: 3, signal: abort.signal },
			),
		).rejects.toMatchObject({ name: "AbortError" });
		stop();
		expect(await confirmedFaceCounts(ctx.db, engine.model)).toEqual({
			current: 1,
			pending: 1,
			unmatched: 0,
		});
		runtime = await runtime.reopen();
		ctx = runtime.ctx;
		engine.next({ vector: embedding({ 2: 1 }) });
		work = createCardWork(ctx, { pollMs: 60_000 });
		expect((await work.start()).faces).toBe(true);
		await work.idle();
		expect(await confirmedFaceCounts(ctx.db, engine.model)).toEqual({
			current: 2,
			pending: 0,
			unmatched: 0,
		});
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("entity_id")
				.where("action", "=", "reembed")
				.orderBy("id")
				.execute(),
		).toEqual([{ entity_id: first }, { entity_id: second }]);
		expect((await reconcileCards(ctx)).faces).toBe(false);
	});

	it("refreshes earlier draft and standalone suggestions when a confirmation is rescanned later", async () => {
		const running = await open({});
		const personId = await add();
		const card = await createCard(ctx, {
			front: await renderTestCard(),
			portrait: await photoBytes(),
		});
		await running.idle();
		const standalone = await insertPhoto(ctx);
		const original = (await getCardDetail(ctx.db, card.id)).photos[0];
		if (!original) throw new Error("No portrait");
		await insertFace(ctx, embedding({ 0: 1 }), { photoId: original.id });
		await insertFace(ctx, embedding({ 0: 1 }), { personId });
		await refreshCardCandidates(ctx, card.id);
		const [question] = await questions();
		expect(question).toMatchObject({ kind: "duplicate_person", cardId: card.id });
		engine.model = "v2";
		const vector = embedding({ 1: 1 });
		engine.next({ vector });
		engine.next({ vector });
		engine.next({ vector });
		engine.next();
		expect((await reconcileCards(ctx)).faces).toBe(true);
		await running.idle();
		const face = await ctx.db
			.selectFrom("face")
			.select("id")
			.where("person_photo_id", "=", standalone)
			.executeTakeFirstOrThrow();
		expect((await getCardDetail(ctx.db, card.id)).candidates).toMatchObject([
			{ personId, reasons: ["face"] },
		]);
		const openItems = await questions();
		expect(openItems.map((item) => item.kind).sort()).toEqual(["duplicate_person", "face_match"]);
		expect(openItems.find((item) => item.kind === "duplicate_person")?.id).toBe(question?.id);
		expect(openItems.find((item) => item.kind === "face_match")?.payload).toMatchObject({
			faceId: face.id,
			candidates: [{ personId }],
		});
	});

	it("looks for faces in what was stored before the face models were installed", async () => {
		const running = await open({}, false);
		const wang = await add();
		const card = await createCard(ctx, {
			front: await deskPhoto(),
			portrait: await photoBytes(50),
		});
		await running.idle();
		expect((await getCardDetail(ctx.db, card.id)).photos[0]?.faces).toEqual([]);
		expect(await questions()).toEqual([]);
		await running.stop();

		// The same data directory, now with face models.
		if (runtime === undefined) throw new Error("no runtime");
		const dataDir = runtime.dataDir;
		await runtime.close();
		engine = new ScriptedFaceEngine();
		runtime = await createTestRuntime({}, { faces: engine }, dataDir);
		ctx = runtime.ctx;
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		work = createCardWork(ctx, { retryDelayMs: () => 0, pollMs: 60_000 });
		// The portrait is looked at first, then the card's own picture.
		engine.next({ vector: towards(0, 0.9, 7) });
		engine.next();
		expect(await work.start()).toEqual({ prepare: 0, read: 0, failed: 0, faces: true });
		await work.idle();

		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.photos[0]?.faces).toHaveLength(1);
		expect(detail.candidates).toMatchObject([{ personId: wang, reasons: ["face"] }]);
		expect((await questions()).map((item) => item.kind)).toEqual(["duplicate_person"]);
		// Everything has been seen by these models now: nothing is left to look for.
		expect(await reconcileCards(ctx)).toEqual({ prepare: 0, read: 0, failed: 0, faces: false });
	});

	/**
	 * An installation whose face models are not there yet. `install()` puts a stand-in file in
	 * place the way a download would, and the scripted engine plays the networks.
	 */
	async function openWithoutModels(): Promise<CardWork> {
		engine = new ScriptedFaceEngine();
		const body = Buffer.from("stand-in model file");
		const file: ModelFile = {
			name: "stand-in.onnx",
			url: "http://127.0.0.1:9/never-asked",
			bytes: body.length,
			sha256: createHash("sha256").update(body).digest("hex"),
			licence: "CC0",
		};
		const silent = () => undefined;
		const dataDir = await mkdtemp(join(tmpdir(), "mynetwork-test-"));
		const faceModels = createFaceProvision({
			modelDir: join(dataDir, "models"),
			mode: "manual",
			log: { debug: silent, info: silent, warn: silent, error: silent },
			files: [file],
			createEngine: async () => engine,
			download: async (dir) => {
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, file.name), body);
			},
		});
		runtime = await createTestRuntime({}, { faceModels }, dataDir);
		ctx = runtime.ctx;
		work = createCardWork(ctx, { retryDelayMs: () => 0, pollMs: 60_000 });
		return work;
	}

	it("looks at the photos it has as soon as face models arrive while it runs", async () => {
		const running = await openWithoutModels();
		const heard: string[] = [];
		ctx.events.subscribe((event) => heard.push(event.type));
		await running.start();
		const wang = await add();
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		const card = await createCard(ctx, {
			front: await deskPhoto(),
			portrait: await photoBytes(50),
		});
		await running.idle();
		expect(ctx.faces).toBeNull();
		expect(ctx.faceModels.status().state).toBe("missing");
		expect((await getCardDetail(ctx.db, card.id)).photos[0]?.faces).toEqual([]);
		expect((await jobs()).map((job) => job.kind)).not.toContain(CARD_JOBS.faces);

		// The portrait is looked at first, then the card's own picture.
		engine.next({ vector: towards(0, 0.9, 7) });
		engine.next();
		heard.length = 0;
		await ctx.faceModels.install();
		expect(ctx.faces).toBe(engine);
		// The settings page hears that the state of the models changed.
		expect(heard).toContain("system");
		await running.idle();

		expect(await jobs()).toContainEqual({
			kind: CARD_JOBS.faces,
			status: "done",
			attempts: 1,
			result: { photos: 1, cardPictures: 1, failed: 0 },
		});
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.photos[0]?.faces).toHaveLength(1);
		expect(detail.candidates).toMatchObject([{ personId: wang, reasons: ["face"] }]);
		expect((await questions()).map((item) => item.kind)).toEqual(["duplicate_person"]);
	});

	it("leaves the photos alone when the models arrive after it was stopped", async () => {
		const running = await openWithoutModels();
		await running.start();
		await createCard(ctx, { front: await deskPhoto(), portrait: await photoBytes(50) });
		await running.idle();
		await running.stop();

		await ctx.faceModels.install();
		expect(ctx.faces).toBe(engine);
		await new Promise((done) => setTimeout(done, 50));
		// Nothing was queued behind its back; the next start finds the backlog.
		expect((await jobs()).map((job) => job.kind)).not.toContain(CARD_JOBS.faces);
		expect(await reconcileCards(ctx)).toEqual({ prepare: 0, read: 0, failed: 0, faces: true });
	});
});

describe("card jobs interrupted by edits or unavailable resources", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	let engine: ScriptedFaceEngine;
	let front: Buffer;
	beforeEach(async () => {
		engine = new ScriptedFaceEngine();
		runtime = await createTestRuntime(
			{ MYNETWORK_AI_PROVIDER: "openai-compatible", MYNETWORK_AI_MODEL: "recorded-model" },
			{ faces: engine, now: () => new Date("2026-12-26T09:00:00Z") },
		);
		ctx = runtime.ctx;
		front = await renderTestCard();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await runtime.dispose();
	});

	function run(kind: string, attempt = 1, signal = new AbortController().signal) {
		return { id: "card-job", kind, attempt, maxAttempts: 2, signal };
	}
	async function prepare(cardId: string, rev = 0, attempt = 1, context = ctx) {
		const handler = cardJobHandlers(context).pictures[CARD_JOBS.prepare];
		expect.assert(handler);
		return handler({ cardId, rev }, run(CARD_JOBS.prepare, attempt));
	}
	async function read(cardId: string, rev = 0, signal?: AbortSignal) {
		const handler = cardJobHandlers(ctx).reading[CARD_JOBS.read];
		expect.assert(handler);
		return handler({ cardId, rev }, run(CARD_JOBS.read, 1, signal));
	}

	it.each(["card", "card_image"])("drops obsolete preparation after reading %s", async (table) => {
		const { id } = await createCard(ctx, { front });
		const hold = new Hold(readsTable(table));
		const pending = prepare(id, 0, 1, { ...ctx, db: ctx.db.withPlugin(hold) });
		await hold.reached;
		try {
			await setCardSide(ctx, id, "front", await renderTestCard({ lines: ["New"] }), "owner");
		} finally {
			hold.release();
		}
		expect(await pending).toEqual({ skipped: "out_of_date" });
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			imageRev: 1,
			processStatus: "queued",
			images: [{ croppedSha: null }],
		});
	});

	it("uses the full photo when outline detection and the first warp fail", async () => {
		const { id, images } = await createCard(ctx, { front });
		vi.spyOn(ctx.imaging, "run")
			.mockRejectedValueOnce(new Error("Detection stopped"))
			.mockRejectedValueOnce(new Error("Warp stopped"));
		await prepare(id);
		const [image] = images;
		expect.assert(image);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			processStatus: "ready",
			images: [
				{
					cropMethod: "full-frame",
					quad: fullFrameQuad(image.width, image.height),
					croppedSha: expect.any(String),
				},
			],
		});
	});

	it("retries a failed manual crop without replacing the owner's corners", async () => {
		const { id } = await createCard(ctx, { front });
		const quad = fullFrameQuad(320, 180);
		await adjustCardImage(ctx, id, "front", { quad, rotation: 90 }, "owner");
		vi.spyOn(ctx.imaging, "run").mockRejectedValue(new Error("Warp stopped"));
		await expect(prepare(id, 1)).rejects.toThrow("Warp stopped");
		expect((await getCardDetail(ctx.db, id)).processStatus).toBe("running");
		await expect(prepare(id, 1, 2)).rejects.toThrow("Warp stopped");
		const failed = await getCardDetail(ctx.db, id);
		expect(failed).toMatchObject({
			processStatus: "failed",
			images: [{ cropMethod: "manual", rotation: 90, quad, croppedSha: null }],
		});
		expect(parseFailure(failed.processError)).toMatchObject({ code: "internal" });
	});

	it("prepares an archived card without requesting a reading", async () => {
		const { id } = await createCard(ctx, { front });
		await archiveCard(ctx, id, "owner");
		expect(await prepare(id)).toMatchObject({ next: "nothing" });
		expect(await read(id)).toEqual({ skipped: "not_a_draft" });
		expect(await getCard(ctx.db, id)).toMatchObject({ status: "archived", processStatus: "ready" });
		expect(
			await ctx.db.selectFrom("job").select("id").where("kind", "=", CARD_JOBS.read).execute(),
		).toEqual([]);
	});

	it("stores repeated printed codes just once per side", async () => {
		const text = "mailto:lin@example.test";
		const code = await QRCode.toBuffer(text, { width: 240 });
		const sheet = await sharp({
			create: { width: 700, height: 320, channels: 3, background: "white" },
		})
			.composite([
				{ input: code, left: 40, top: 40 },
				{ input: code, left: 420, top: 40 },
			])
			.png()
			.toBuffer();
		const { id } = await createCard(ctx, { front: sheet });
		await adjustCardImage(ctx, id, "front", { quad: null, rotation: 0 }, "owner");
		await prepare(id, 1);
		expect((await getCardDetail(ctx.db, id)).codes).toMatchObject([{ text, kind: "email" }]);
	});

	it("skips obsolete and completed reads without a second provider call", async () => {
		const llm = recordingLlm(reading());
		vi.spyOn(factory, "createStructuredLLM").mockReturnValue(llm);
		const { id } = await createCard(ctx, { front });
		await prepare(id);
		expect(await read(id, 1)).toEqual({ skipped: "out_of_date" });
		await read(id);
		expect(await read(id)).toEqual({ skipped: "already_read" });
		expect(llm.requests).toHaveLength(1);
		expect((await getCardDetail(ctx.db, id)).draft.person.name.local).toBe("林雅婷");
	});

	it("discards a provider reply after an archive and restore during the read", async () => {
		const llm = recordingLlm(reading());
		vi.spyOn(factory, "createStructuredLLM").mockReturnValue(llm);
		const { id } = await createCard(ctx, { front });
		await prepare(id);
		const generate = llm.generate;
		vi.spyOn(llm, "generate").mockImplementationOnce(async (request) => {
			await archiveCard(ctx, id, "owner");
			await restoreCard(ctx, id, "owner");
			return generate(request);
		});
		expect(await read(id)).toEqual({ skipped: "out_of_date" });
		expect(llm.requests).toHaveLength(1);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			status: "draft",
			extraction: null,
			extractionStatus: "skipped",
			extractionError: "",
		});
	});

	it("discards a provider reply when a replacement arrived during the read", async () => {
		const llm = recordingLlm(reading());
		vi.spyOn(factory, "createStructuredLLM").mockReturnValue(llm);
		const { id } = await createCard(ctx, { front });
		await prepare(id);
		const generate = llm.generate;
		vi.spyOn(llm, "generate").mockImplementationOnce(async (request) => {
			await setCardSide(ctx, id, "back", front, "owner");
			return generate(request);
		});
		expect(await read(id)).toEqual({ skipped: "out_of_date" });
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			imageRev: 1,
			extraction: null,
			draftSource: "none",
			extractionStatus: "pending",
		});
	});

	it("lets a cancelled read resume without recording a provider failure", async () => {
		const { id } = await createCard(ctx, { front });
		await prepare(id);
		vi.spyOn(factory, "createStructuredLLM").mockReturnValue(recordingLlm(reading()));
		await expect(read(id, 0, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			extractionStatus: "running",
			extractionError: "",
		});
		await read(id);
		expect((await getCard(ctx.db, id)).extractionStatus).toBe("done");
	});

	it("keeps a new manual rotation when the automatic turn is already under way", async () => {
		const { id } = await createCard(ctx, { front });
		await prepare(id);
		vi.spyOn(factory, "createStructuredLLM").mockReturnValue(
			recordingLlm(reading({ uprightRotation: "90" })),
		);
		const original = warp.warpWith;
		vi.spyOn(warp, "warpWith").mockImplementationOnce(async (...args) => {
			await adjustCardImage(ctx, id, "front", { quad: null, rotation: 180 }, "owner");
			return original(...args);
		});
		await read(id);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			imageRev: 1,
			images: [{ rotation: 180, cropMethod: "manual" }],
			extractionStatus: "pending",
		});
	});

	it("uses the original when a ready card lacks a saved crop and outline", async () => {
		const { id } = await createCard(ctx, { front });
		await prepare(id);
		await ctx.db
			.updateTable("card_image")
			.set({ cropped_sha: null, crop_quad_json: null })
			.where("card_id", "=", id)
			.execute();
		vi.spyOn(factory, "createStructuredLLM").mockReturnValue(
			recordingLlm(reading({ uprightRotation: "90" })),
		);
		await read(id);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			extractionStatus: "done",
			images: [{ rotation: 90, croppedSha: expect.any(String) }],
		});
	});

	it("backfills a printed portrait only once and skips work without a model", async () => {
		const { id } = await createCard(ctx, { front });
		await prepare(id);
		const without = cardJobHandlers({ ...ctx, faces: null }).pictures[CARD_JOBS.faces];
		const scan = cardJobHandlers(ctx).pictures[CARD_JOBS.faces];
		expect.assert(without && scan);
		engine.model = "next-model";
		engine.next({ vector: embedding({ 1: 1 }) });
		expect(await without(null, run(CARD_JOBS.faces))).toEqual({ skipped: "no_face_models" });
		expect(await scan(null, run(CARD_JOBS.faces))).toEqual({
			cardPictures: 1,
			photos: 0,
			failed: 0,
		});
		const faces = (await getCardDetail(ctx.db, id)).printedFaces;
		expect(faces).toHaveLength(1);
		expect(await scan(null, run(CARD_JOBS.faces))).toEqual({
			cardPictures: 0,
			photos: 0,
			failed: 0,
		});
		expect((await getCardDetail(ctx.db, id)).printedFaces).toEqual(faces);
	});

	it("keeps a claimed back portrait outside a crop whose vanishing line crosses its corner", async () => {
		const back = await sharp({
			create: { width: 400, height: 300, channels: 3, background: "white" },
		})
			.jpeg()
			.toBuffer();
		const { id } = await createCard(ctx, { front, back });
		engine.next();
		engine.next({ vector: embedding({ 2: 1 }), x: 100, y: 0 });
		await prepare(id);
		const [face] = (await getCardDetail(ctx.db, id)).printedFaces;
		expect.assert(face);
		const { personId } = await confirmCard(
			ctx,
			id,
			{
				draft: draft({ latin: "Lin" }, []),
				isSelf: false,
				personId: null,
				baseUpdatedAt: null,
				relationship: relationship(),
				faceIds: [face.id],
			},
			"owner",
		);
		await expect(removeCardBack(ctx, id, "owner")).rejects.toMatchObject({ code: "conflict" });
		await setCardSide(ctx, id, "back", back, "owner");
		// Extending the two sloping edges meets at y=0, the top of the confirmed face.
		const quad: Quad = [
			{ x: 128, y: 128 },
			{ x: 256, y: 128 },
			{ x: 320, y: 256 },
			{ x: 64, y: 256 },
		];
		await adjustCardImage(ctx, id, "back", { quad, rotation: 0 }, "owner");
		const [moved] = (await getCardDetail(ctx.db, id)).printedFaces;
		expect(moved).toMatchObject({
			id: face.id,
			personId,
			box: { x: -41, y: -41, width: 40, height: 40 },
		});
		expect(moved?.landmarks).toEqual(face.landmarks.map((p) => ({ x: p.x - 141, y: p.y - 41 })));
	});

	it("reports an interrupted job without a diagnostic and allows a retry under a custom lease", async () => {
		const { id } = await createCard(ctx, { front });
		await ctx.db
			.updateTable("job")
			.set({ status: "failed", last_error: "" })
			.where("dedupe_key", "=", cardJobKey("prepare", id, 0))
			.execute();
		expect((await reconcileCards(ctx)).failed).toBe(1);
		expect(parseFailure((await getCardDetail(ctx.db, id)).processError)).toMatchObject({
			reason: "gave_up",
			message: "The work was interrupted every time",
		});
		vi.spyOn(factory, "createStructuredLLM").mockReturnValue(recordingLlm(reading()));
		await reprocessCard(ctx, id, { replaceDraft: false });
		const work = createCardWork(ctx, { leaseMs: 120000 });
		try {
			await work.idle();
		} finally {
			await work.stop();
		}
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			processStatus: "ready",
			processError: "",
			extractionStatus: "done",
		});
	});
});
