import { setTimeout as delay } from "node:timers/promises";
import { type ReadDestination, sameAiServer } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { draftFromExtraction } from "../../shared/extraction.ts";
import { describeFailure, formatFailure } from "../../shared/failure.ts";
import { fullFrameQuad, type Quad } from "../../shared/geometry.ts";
import { newId } from "../../shared/ids.ts";
import type { CardSide } from "../../shared/vocab.ts";
import type { LlmImage, StructuredLLM } from "../ai/types.ts";
import { saveBlob } from "../blobs/blobs.ts";
import type { AppContext } from "../context.ts";
import { databaseBusyError, transientWriteError } from "../db/errors.ts";
import { latestPicture } from "../db/picture-history.ts";
import type { CardImageTable, CardTable, Queryable } from "../db/schema.ts";
import { isPostgres, startupTransaction, writeTransaction } from "../db/util.ts";
import { hasQrFacts } from "../extract/qr.ts";
import { draftFromQr, type ReadCardInput, type ReadCardResult, readCard } from "../extract/read.ts";
import { detectWith } from "../imaging/detect.ts";
import { makeThumbnail, toModelImage } from "../imaging/normalize.ts";
import type { QuarterTurn } from "../imaging/types.ts";
import { warpWith } from "../imaging/warp.ts";
import { findActiveJob, unblockedJobs } from "../jobs/queue.ts";
import {
	createJobWorker,
	isRetryable,
	type JobHandler,
	type JobRun,
	type WorkerOptions,
} from "../jobs/worker.ts";
import { pictureHandler, pictureJob } from "../line/webhook.ts";
import { type DecodedCode, decodeCodes } from "../qr/decode.ts";
import { parseQrPayload } from "../qr/payload.ts";
import { meteredLLM } from "./ai-usage.ts";
import {
	CARD_JOBS,
	type CardJobPayload,
	cardJobKey,
	cardJobPayloadSchema,
	enqueueCandidateRefresh,
	enqueueFaceBackfill,
	enqueuePrepare,
	enqueueRead,
	type PrepareJobPayload,
	prepareJobPayloadSchema,
	type ReadJobPayload,
	readJobPayloadSchema,
} from "./card-queue.ts";
import { cardSearchText } from "./card-search.ts";
import {
	cardQrFacts,
	reframePrintedFaces,
	refreshCardCandidates,
	refreshDraftCandidates,
	storedQuad,
} from "./cards.ts";
import { duplicateScanHandlers } from "./duplicate-scan.ts";
import { CALIBRATION_JOB, runCalibration } from "./face-calibration-job.ts";
import { type CardCrop, detectCardImageFaces, scanPersonPhoto } from "./faces.ts";
import { UNFINISHED_READINGS } from "./lifecycle.ts";
import { researchJob, runResearch } from "./research.ts";
import { defaultRegion, getAiSettingsView, readSetting, resolveLlmSettings } from "./settings.ts";
import { tagJobHandlers } from "./tag-suggest.ts";

/**
 * What happens to a card after it is captured, in the background.
 *
 * `card.prepare` works on the pictures: it finds the card in each photo, flattens it, reads the
 * codes printed on it and looks for faces, on the card and in the portrait taken with it. None of
 * that needs a network or a key, and when it is done the card can be reviewed.
 *
 * `card.read` has the configured AI provider read the card and turns the reading into the draft.
 * It is the only step that leaves this machine, and the only one that can cost money. Without a
 * provider it is skipped, and the card is typed in by hand or filled from its own QR code.
 *
 * Each job belongs to one revision of the card's pictures. A job that finds the revision has
 * moved on stops and writes nothing: the newer job owns the card.
 */

/** Who the change log names for what these jobs do. */
const JOB_ACTOR = "job";

/** A reading may think and look at two photos; the default of one minute is too short for that. */
const READ_TIMEOUT_MS = 120_000;

/** More codes than this on one side of a card is a pattern, not information. */
const MAX_CODES_PER_SIDE = 8;

const SIDE_ORDER: Record<CardSide, number> = { front: 0, back: 1 };

const now = (ctx: Pick<AppContext, "now">): string => ctx.now().toISOString();

function quarterTurn(degrees: number): QuarterTurn {
	const turn = ((Math.round(degrees) % 360) + 360) % 360;
	return turn === 90 || turn === 180 || turn === 270 ? turn : 0;
}

/** The card a job was queued for, or null when its pictures have changed since or it is gone. */
async function cardAtRevision(
	db: Queryable,
	cardId: string,
	rev: number,
): Promise<CardTable | null> {
	let query = db.selectFrom("card").selectAll().where("id", "=", cardId);
	// A transaction checks the card in order to write to it. SQLite lets nobody write in between.
	// Postgres would let a single statement through, the owner saving the draft for one, and the
	// job would then overwrite what it never saw; locked, that statement waits for the job.
	if (db.isTransaction && isPostgres(db)) query = query.forUpdate();
	const card = await query.executeTakeFirst();
	return card === undefined || card.image_rev !== rev ? null : card;
}

/** Changes the card if it is still at the revision the job works on. Tells open screens. */
async function patchCard(
	ctx: AppContext,
	cardId: string,
	rev: number,
	patch: Partial<
		Pick<
			CardTable,
			| "process_status"
			| "process_error"
			| "extraction_status"
			| "extraction_error"
			| "extraction_provider"
			| "extraction_model"
		>
	>,
): Promise<boolean> {
	const result = await ctx.db
		.updateTable("card")
		.set({ ...patch, updated_at: now(ctx) })
		.where("id", "=", cardId)
		.where("image_rev", "=", rev)
		.$if(patch.extraction_status !== undefined, (query) =>
			query.where("status", "=", "draft").where("extraction_status", "in", UNFINISHED_READINGS),
		)
		.executeTakeFirst();
	const changed = Number(result.numUpdatedRows) > 0;
	if (changed) ctx.events.publish({ type: "card", cardId });
	return changed;
}

async function sidesOf(db: Queryable, cardId: string): Promise<CardImageTable[]> {
	const rows = await db
		.selectFrom("card_image")
		.selectAll()
		.where("card_id", "=", cardId)
		.execute();
	return rows.sort((a, b) => SIDE_ORDER[a.side] - SIDE_ORDER[b.side]);
}

/** Keep the work in memory across short outages. Each attempt takes a fresh transaction. */
async function retryCardWrite<T>(
	ctx: AppContext,
	run: JobRun,
	write: () => Promise<T>,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		run.signal.throwIfAborted();
		try {
			return await write();
		} catch (error) {
			// Allow a few seconds even for immediate failures. SQLite may also wait 5 s per try.
			if (attempt >= 4 || !transientWriteError(error, ctx.dialect)) throw error;
			await delay(250 * 2 ** attempt, undefined, { signal: run.signal });
		}
	}
}

/** The pictures or reading stand even when the review question has to wait. */
async function refreshAfterJob(ctx: AppContext, card: CardJobPayload, run: JobRun) {
	const { cardId } = card;
	try {
		await refreshCardCandidates(ctx, cardId);
		return {};
	} catch (error) {
		ctx.log.warn("a card's duplicate check failed", { cardId, error });
		const code = databaseBusyError(error)?.code ?? describeFailure(error).code;
		try {
			const job = await enqueueCandidateRefresh(ctx.db, now(ctx), card, run.id);
			ctx.events.publish({ type: "job" });
			return { candidateRefresh: { error: code, jobId: job.id } };
		} catch (queueError) {
			ctx.log.error("the duplicate check could not be queued", { cardId, error: queueError });
		}
		// A busy database may also refuse the queue insert. Retry just the check here.
		try {
			await retryCardWrite(ctx, run, () => refreshCardCandidates(ctx, cardId));
			return { candidateRefresh: { error: code, jobId: null, refreshed: true } };
		} catch (retryError) {
			ctx.log.error("the duplicate check failed again", { cardId, error: retryError });
			return { candidateRefresh: { error: code, jobId: null, refreshed: false } };
		}
	}
}

async function retryCandidates(ctx: AppContext, payload: unknown) {
	const { cardId, rev } = cardJobPayloadSchema.parse(payload);
	if ((await cardAtRevision(ctx.db, cardId, rev)) === null) return { skipped: "out_of_date" };
	// Refresh from the current draft, including any edits made since the failed check.
	await refreshCardCandidates(ctx, cardId);
	return { cardId };
}

// ---------------------------------------------------------------------------------------------
// card.prepare
// ---------------------------------------------------------------------------------------------

/**
 * Codes printed on a card. The flattened picture is tried first; a code that the flattening
 * blurred, or that lies outside the outline that was found, is still in the photo.
 */
async function readCodes(
	ctx: AppContext,
	where: { cardId: string; side: CardSide },
	cropped: Uint8Array,
	original?: Uint8Array,
): Promise<DecodedCode[]> {
	try {
		let codes = await decodeCodes(cropped);
		if (codes.length === 0 && original) codes = await decodeCodes(original);
		const seen = new Set<string>();
		const unique: DecodedCode[] = [];
		for (const code of codes) {
			if (seen.has(code.text)) continue;
			seen.add(code.text);
			unique.push(code);
		}
		return unique.slice(0, MAX_CODES_PER_SIDE);
	} catch (error) {
		// A card without its code is still a card; the code can be read again later.
		ctx.log.warn("codes on a card could not be read", { ...where, error });
		return [];
	}
}

/**
 * Looks for a portrait printed on a card picture. On a card that is already filed, each face
 * found is put to the owner by itself; on a draft the faces belong to the card's own question.
 */
async function findPrintedFaces(ctx: AppContext, cardId: string, crop: CardCrop): Promise<void> {
	if (ctx.faces === null) return;
	try {
		await detectCardImageFaces(ctx, crop);
	} catch (error) {
		ctx.log.warn("a card picture could not be searched for faces", {
			cardId,
			imageId: crop.id,
			error,
		});
	}
}

async function isRestored(db: Queryable, image: CardImageTable) {
	const change = await latestPicture(db, image.card_id, image.side)
		.select("action")
		.executeTakeFirst();
	return change?.action === "undo_adjust_picture";
}

/** A supplied crop stays authoritative until an edit of this side changes its method. */
async function prepareCrop(ctx: AppContext, cardId: string, image: CardImageTable) {
	if (image.crop_method === "supplied" && image.cropped_sha !== null) {
		return {
			bytes: await ctx.blobs.get(image.cropped_sha),
			croppedSha: image.cropped_sha,
			thumbSha: image.thumb_sha,
			quad: storedQuad(image),
			method: image.crop_method,
		};
	}
	const original = await ctx.blobs.get(image.original_sha);
	const whole = fullFrameQuad(image.original_width, image.original_height);
	const rotation = quarterTurn(image.rotation);

	// An outline the owner set stands. Otherwise the card is looked for, and not finding it is
	// no reason to lose it: the whole photo is then kept as the card.
	// Undo can restore an automatic outline or even the absence of one. Warp the
	// whole photo in the latter case without turning that fallback into a saved quad.
	const fixed = image.crop_method === "manual" || (await isRestored(ctx.db, image));
	const saved = storedQuad(image);
	let quad: Quad = saved ?? whole;
	let method = fixed ? image.crop_method : "full-frame";
	if (!fixed) {
		try {
			const found = await detectWith(ctx.imaging, original);
			quad = found.quad;
			method = found.method;
		} catch (error) {
			if (ctx.imaging.closed) throw error;
			ctx.log.warn("the outline of a card could not be looked for", {
				cardId,
				side: image.side,
				error,
			});
		}
	}
	let cropped = await warpWith(ctx.imaging, original, quad, { rotation }).catch(
		(error: unknown) => {
			if (fixed || ctx.imaging.closed) throw error;
			ctx.log.warn("a card could not be flattened along its outline", {
				cardId,
				side: image.side,
				error,
			});
			return null;
		},
	);
	if (cropped === null) {
		quad = whole;
		method = "full-frame";
		cropped = await warpWith(ctx.imaging, original, quad, { rotation });
	}
	const thumb = await makeThumbnail(cropped.bytes);
	const croppedSha = await saveBlob(ctx, ctx.db, cropped);
	const thumbSha = await saveBlob(ctx, ctx.db, thumb);
	return {
		bytes: cropped.bytes,
		original,
		croppedSha,
		thumbSha,
		quad: fixed ? saved : quad,
		method,
	};
}

/** Flattens one side and stores what was found on it. False when the job is out of date. */
async function prepareSide(
	ctx: AppContext,
	request: PrepareJobPayload,
	run: JobRun,
	image: CardImageTable,
): Promise<boolean> {
	const { cardId, rev, prepared } = request;
	const { bytes, original, croppedSha, thumbSha, quad, method } = await prepareCrop(
		ctx,
		cardId,
		image,
	);
	const codes = await readCodes(ctx, { cardId, side: image.side }, bytes, original);

	const at = now(ctx);
	const written = await ctx.db.transaction().execute(async (tx) => {
		if ((await cardAtRevision(tx, cardId, rev)) === null) return false;
		await tx
			.updateTable("card_image")
			.set({
				cropped_sha: croppedSha,
				faces_model: (eb) =>
					eb.case().when("cropped_sha", "=", croppedSha).then(eb.ref("faces_model")).else("").end(),
				thumb_sha: thumbSha,
				crop_quad_json: quad ? JSON.stringify(quad) : null,
				crop_method: method,
				updated_at: at,
			})
			.where("id", "=", image.id)
			.execute();
		await tx.deleteFrom("qr_payload").where("card_image_id", "=", image.id).execute();
		for (const code of codes) {
			await tx
				.insertInto("qr_payload")
				.values({
					id: newId(),
					card_image_id: image.id,
					format: code.format,
					text: code.text,
					kind: parseQrPayload(code.text).kind,
					created_at: at,
				})
				.execute();
		}
		// A later side can fail. Save progress with the crop and codes, scoped to this job:
		// an explicit new preparation at the same revision must still reprocess the image.
		await tx
			.updateTable("job")
			.set({
				payload_json: JSON.stringify({ cardId, rev, prepared: [...prepared, image.id] }),
				updated_at: at,
			})
			.where("id", "=", run.id)
			.where("status", "=", "running")
			.where("attempts", "=", run.attempt)
			.execute();
		return true;
	});
	if (!written) return false;
	await findPrintedFaces(ctx, cardId, { id: image.id, sha: croppedSha, rev, bytes });
	return true;
}

/**
 * Fills a draft nobody has written yet from the card's own code, and takes that back when the
 * code is gone. A draft that was read by the AI or edited by the owner is left alone.
 */
async function finishPreparation(ctx: AppContext, cardId: string, rev: number) {
	return writeTransaction(ctx.db, async (tx) => {
		const card = await cardAtRevision(tx, cardId, rev);
		if (card === null) return "out_of_date";
		const at = now(ctx);
		const patch: Partial<CardTable> = {
			process_status: "ready",
			process_error: "",
			updated_at: at,
		};
		if (card.status === "draft" && (card.draft_source === "none" || card.draft_source === "qr")) {
			const facts = await cardQrFacts(tx, cardId);
			const found = hasQrFacts(facts);
			patch.draft_json = found ? JSON.stringify(draftFromQr(facts)) : null;
			patch.search_text = cardSearchText({ ...card, ...patch }, await defaultRegion(tx));
			patch.draft_source = found ? "qr" : "none";
		}
		await tx.updateTable("card").set(patch).where("id", "=", cardId).execute();
		if (card.status !== "draft" || card.extraction_status !== "pending") return "nothing";
		await enqueueRead(tx, at, cardId, rev);
		return "read";
	});
}

async function preparePictures(
	ctx: AppContext,
	request: PrepareJobPayload,
	run: JobRun,
): Promise<unknown> {
	const { cardId, rev, prepared } = request;
	if (!(await patchCard(ctx, cardId, rev, { process_status: "running", process_error: "" }))) {
		return { skipped: "out_of_date" };
	}
	const sides = await sidesOf(ctx.db, cardId);
	for (const image of sides) {
		run.signal.throwIfAborted();
		if (prepared.includes(image.id)) continue;
		if (!(await prepareSide(ctx, request, run, image))) return { skipped: "out_of_date" };
		prepared.push(image.id);
	}

	const photos = await ctx.db
		.selectFrom("person_photo")
		.select("id")
		.where("card_id", "=", cardId)
		.orderBy("id")
		.execute();
	for (const photo of photos) {
		run.signal.throwIfAborted();
		try {
			await scanPersonPhoto(ctx, photo.id, JOB_ACTOR);
		} catch (error) {
			// The photo is stored; the faces in it are looked for again at the next start.
			ctx.log.warn("a portrait could not be searched for faces", {
				cardId,
				photoId: photo.id,
				error,
			});
		}
	}

	const next = await retryCardWrite(ctx, run, () => finishPreparation(ctx, cardId, rev));
	if (next === "out_of_date") return { skipped: "out_of_date" };
	const refresh = await refreshAfterJob(ctx, { cardId, rev }, run);
	ctx.events.publish({ type: "card", cardId });
	if (next === "read") ctx.events.publish({ type: "job" });
	return { sides: sides.length, portraits: photos.length, next, ...refresh };
}

async function prepareCard(ctx: AppContext, payload: unknown, run: JobRun): Promise<unknown> {
	const request = prepareJobPayloadSchema.parse(payload);
	const { cardId, rev } = request;
	if ((await cardAtRevision(ctx.db, cardId, rev)) === null) return { skipped: "out_of_date" };
	try {
		return await preparePictures(ctx, request, run);
	} catch (error) {
		// Shutdown or a lost claim is not a failure of the card: the job simply runs again.
		if (run.signal.aborted) throw error;
		if (!isRetryable(error) || run.attempt >= run.maxAttempts) {
			await patchCard(ctx, cardId, rev, {
				process_status: "failed",
				process_error: formatFailure(describeFailure(error)),
			});
		}
		throw error;
	}
}

// ---------------------------------------------------------------------------------------------
// card.read
// ---------------------------------------------------------------------------------------------

/**
 * Turns the front picture the way the reading says its text runs. A picture whose outline or
 * orientation the owner set by hand is theirs and stays as it is.
 */
async function turnFrontUpright(
	ctx: AppContext,
	cardId: string,
	rev: number,
	turn: QuarterTurn,
): Promise<void> {
	if (turn === 0) return;
	const front = await ctx.db
		.selectFrom("card_image")
		.selectAll()
		.where("card_id", "=", cardId)
		.where("side", "=", "front")
		.executeTakeFirst();
	if (
		front === undefined ||
		front.crop_method === "manual" ||
		front.crop_method === "supplied" ||
		(await isRestored(ctx.db, front))
	)
		return;
	const quad = storedQuad(front) ?? fullFrameQuad(front.original_width, front.original_height);
	const rotation = quarterTurn(front.rotation + turn);
	const cropped = await warpWith(ctx.imaging, await ctx.blobs.get(front.original_sha), quad, {
		rotation,
	});
	const thumb = await makeThumbnail(cropped.bytes);
	const croppedSha = await saveBlob(ctx, ctx.db, cropped);
	const thumbSha = await saveBlob(ctx, ctx.db, thumb);
	const at = now(ctx);
	const written = await ctx.db.transaction().execute(async (tx) => {
		if ((await cardAtRevision(tx, cardId, rev)) === null) return false;
		const result = await tx
			.updateTable("card_image")
			.set({
				cropped_sha: croppedSha,
				thumb_sha: thumbSha,
				rotation,
				faces_model: "",
				updated_at: at,
			})
			.where("id", "=", front.id)
			.where("original_sha", "=", front.original_sha)
			.where("crop_method", "!=", "manual")
			.executeTakeFirst();
		if (Number(result.numUpdatedRows) === 0) return false;
		await reframePrintedFaces(tx, at, front, { quad, rotation });
		return true;
	});
	if (!written) return;
	// A portrait that lay on its side is only found now.
	await findPrintedFaces(ctx, cardId, { id: front.id, sha: croppedSha, rev, bytes: cropped.bytes });
}

/** Watch before the last check so a change during that query cannot slip past the listener. */
async function readCurrentDraft(
	ctx: AppContext,
	{ cardId, rev }: CardJobPayload,
	run: JobRun,
	llm: StructuredLLM,
	input: ReadCardInput,
	destination?: ReadDestination,
) {
	const stale = new AbortController();
	const signal = AbortSignal.any([run.signal, stale.signal]);
	let checking = false;
	let again = false;

	async function check(phase: "before" | "during") {
		checking = true;
		do {
			again = false;
			try {
				const current = await cardAtRevision(ctx.db, cardId, rev);
				// A quick detach or restore can return the card to drafts at the same image revision.
				if (current?.status !== "draft" || !UNFINISHED_READINGS.includes(current.extraction_status))
					stale.abort();
			} catch (error) {
				// Only start a call we know we can use. Once started, the final write also checks.
				if (phase === "before") throw error;
				ctx.log.warn("could not check a card during reading", { cardId, error });
			}
		} while (again && !signal.aborted);
		checking = false;
	}

	const unsubscribe = ctx.events.subscribe((event) => {
		if (event.type !== "card" || event.cardId !== cardId || signal.aborted) return;
		if (checking) again = true;
		else void check("during");
	});
	try {
		await check("before");
		signal.throwIfAborted();
		// Settings can change while images load. Dispatch only through the already pinned adapter.
		if (destination && !sameAiServer(await getAiSettingsView(ctx), destination))
			return "destination_changed" as const;
		return await readCard(llm, { ...input, signal });
	} catch (error) {
		if (stale.signal.aborted && !run.signal.aborted) return null;
		throw error;
	} finally {
		unsubscribe();
		again = false;
	}
}

type ReadingResult =
	| { status: "done"; reading: ReadCardResult }
	| { status: "skipped" | "failed" | "running" | "not_requested"; error: string };

/** Store this attempt's answer without consuming a request made after its claim. */
async function finishReading(
	ctx: AppContext,
	{ cardId, rev, replaceVersion }: ReadJobPayload,
	jobId: string,
	result: ReadingResult,
) {
	return writeTransaction(ctx.db, async (tx) => {
		const current = await cardAtRevision(tx, cardId, rev);
		if (current === null || current.status !== "draft") return "out_of_date";
		// COMMIT can succeed even if the connection drops before it is acknowledged.
		if (current.extraction_status === "done") {
			return current.draft_source === "ai" ? "draft_replaced" : "draft_kept";
		}
		if (!UNFINISHED_READINGS.includes(current.extraction_status)) return "out_of_date";
		const next = await tx
			.selectFrom("job")
			.select("id")
			.where("dedupe_key", "=", cardJobKey("read", cardId, rev))
			.where("status", "=", "queued")
			.where("after_job_id", "=", jobId)
			.executeTakeFirst();
		const patch: Partial<CardTable> = {
			extraction_status: next ? "pending" : result.status,
			extraction_error: next || result.status === "done" ? "" : result.error,
			updated_at: now(ctx),
		};
		// An owner edit released for replacement by the next reading stays until it arrives.
		const released = current.draft_source === "none" && current.draft_json !== null;
		// The card holds the active grant for exactly the base in this job. A later save or
		// reset revokes that grant, including when the owner goes back to the same text.
		const replace =
			current.import_draft_json !== null
				? !next && current.replace_draft_hash === replaceVersion
				: current.draft_source !== "owner" && !(next && released);
		if (!next && result.status !== "running") patch.replace_draft_hash = null;
		if (!next && result.status === "not_requested") {
			patch.import_destination_json = null;
			patch.extraction_provider = "";
			patch.extraction_model = "";
		}
		if (result.status === "done") {
			patch.extraction_model = result.reading.model;
			patch.extraction_json = JSON.stringify(result.reading.extraction);
			if (replace) {
				patch.draft_json = JSON.stringify(draftFromExtraction(result.reading.extraction));
				patch.search_text = cardSearchText({ ...current, ...patch }, await defaultRegion(tx));
				patch.draft_source = "ai";
			}
		}
		await tx.updateTable("card").set(patch).where("id", "=", cardId).execute();
		return patch.draft_source === "ai" ? "draft_replaced" : "draft_kept";
	});
}

async function readCardJob(
	ctx: AppContext,
	payload: unknown,
	run: JobRun,
	evalOwner?: AppContext,
): Promise<unknown> {
	const request = readJobPayloadSchema.parse(payload);
	if (request.superseded) return { skipped: "superseded" };
	const { cardId, rev } = request;
	const card = await cardAtRevision(ctx.db, cardId, rev);
	if (card === null) return { skipped: "out_of_date" };
	// Only a draft is read, and only once per request: a reading costs money.
	if (card.status !== "draft") return { skipped: "not_a_draft" };
	if (!UNFINISHED_READINGS.includes(card.extraction_status)) {
		return { skipped: "already_read" };
	}

	const store = (result: ReadingResult) =>
		retryCardWrite(ctx, run, () => finishReading(ctx, request, run.id, result));
	async function changedDestination() {
		await store({ status: "not_requested", error: "" });
		ctx.events.publish({ type: "card", cardId });
		return { skipped: "destination_changed" };
	}
	const settings = await resolveLlmSettings(ctx);
	if (
		card.import_draft_json !== null &&
		(!request.destination || !settings || !sameAiServer(settings, request.destination))
	)
		return changedDestination();
	if (settings === null) {
		const outcome = await store({ status: "skipped", error: "" });
		if (outcome === "out_of_date") return { skipped: outcome };
		ctx.events.publish({ type: "card", cardId });
		return { skipped: "no_provider" };
	}
	const marked = await patchCard(ctx, cardId, rev, {
		extraction_status: "running",
		extraction_provider: settings.provider,
		extraction_model: settings.model,
	});
	if (!marked) return { skipped: "out_of_date" };

	let reading: ReadCardResult | null;
	let outcome: Awaited<ReturnType<typeof finishReading>>;
	try {
		const images: LlmImage[] = [];
		for (const side of await sidesOf(ctx.db, cardId)) {
			const picture = await ctx.blobs.get(side.cropped_sha ?? side.original_sha);
			images.push({ mime: "image/jpeg", bytes: (await toModelImage(picture)).bytes });
		}
		const qr = await cardQrFacts(ctx.db, cardId);
		const { language } = await readSetting(ctx.db, "preferences");
		const llm = meteredLLM(evalOwner ?? ctx, evalOwner ? "eval" : "card_read", {
			...settings,
			timeoutMs: READ_TIMEOUT_MS,
		});
		const result = await readCurrentDraft(
			ctx,
			{ cardId, rev },
			run,
			llm,
			{
				images,
				language,
				...(hasQrFacts(qr) ? { qr } : {}),
			},
			request.destination,
		);
		if (result === "destination_changed") return changedDestination();
		reading = result;
		if (reading === null) return { skipped: "out_of_date" };

		outcome = await store({ status: "done", reading });
		if (outcome === "out_of_date") return { skipped: "out_of_date" };
	} catch (error) {
		if (run.signal.aborted) throw error;
		// While another attempt is coming the card says so; after the last one it says why not.
		const final = !isRetryable(error) || run.attempt >= run.maxAttempts;
		const outcome = await store({
			status:
				error instanceof AppError && error.code === "quota_exceeded"
					? "skipped"
					: final
						? "failed"
						: "running",
			error: formatFailure(describeFailure(error)),
		});
		if (outcome !== "out_of_date") ctx.events.publish({ type: "card", cardId });
		throw error;
	}

	// Nothing after the commit belongs in the reading's failure handler.
	try {
		await turnFrontUpright(
			ctx,
			cardId,
			rev,
			quarterTurn(Number(reading.extraction.uprightRotation)),
		);
	} catch (error) {
		ctx.log.warn("a card picture could not be turned upright", { cardId, error });
	}
	const refresh = await refreshAfterJob(ctx, { cardId, rev }, run);
	ctx.events.publish({ type: "card", cardId });
	return { model: reading.model, usage: reading.usage, draft: outcome, ...refresh };
}

// ---------------------------------------------------------------------------------------------
// faces.backfill
// ---------------------------------------------------------------------------------------------

/** Photos and card pictures the installed face models have not looked at. */
async function unseenByFaceModels(db: Queryable, model: string) {
	const photos = await db
		.selectFrom("person_photo")
		.select("id")
		.where("faces_model", "!=", model)
		.orderBy("id")
		.execute();
	// A card whose pictures are still being prepared gets its faces from that job.
	const images = await db
		.selectFrom("card_image")
		.innerJoin("card", "card.id", "card_image.card_id")
		.select(["card_image.id as id", "card_image.cropped_sha as sha", "card.image_rev as rev"])
		.where("card_image.faces_model", "!=", model)
		.where("card_image.cropped_sha", "is not", null)
		.where("card.process_status", "=", "ready")
		.orderBy("card_image.id")
		.execute();
	return { photos, images };
}

/**
 * Looks for faces in everything stored before the face models were installed (or before they
 * were replaced). Runs once at start when there is such a backlog.
 */
async function backfillFaces(ctx: AppContext, run: JobRun): Promise<unknown> {
	const engine = ctx.faces;
	if (engine === null) return { skipped: "no_face_models" };
	const { photos, images } = await unseenByFaceModels(ctx.db, engine.model);
	const refresh = (tx: Queryable, at: string, cardId: string) =>
		refreshDraftCandidates(tx, at, cardId, "backfill");
	let failed = 0;
	for (const photo of photos) {
		run.signal.throwIfAborted();
		try {
			await scanPersonPhoto(ctx, photo.id, JOB_ACTOR, refresh);
		} catch (error) {
			failed += 1;
			ctx.log.warn("a portrait could not be searched for faces", { photoId: photo.id, error });
		}
	}
	for (const image of images) {
		run.signal.throwIfAborted();
		if (image.sha === null) continue;
		try {
			const bytes = await ctx.blobs.get(image.sha);
			await detectCardImageFaces(
				ctx,
				{ id: image.id, sha: image.sha, rev: image.rev, bytes },
				refresh,
			);
		} catch (error) {
			failed += 1;
			ctx.log.warn("a card picture could not be searched for faces", { imageId: image.id, error });
		}
	}
	if (photos.length > 0 || images.length > 0) ctx.events.publish({ type: "system" });
	return { photos: photos.length, cardPictures: images.length, failed };
}

// ---------------------------------------------------------------------------------------------
// Start, stop, and picking up after a restart
// ---------------------------------------------------------------------------------------------

export function cardJobHandlers(
	ctx: AppContext,
	evalOwner?: AppContext,
): {
	pictures: Record<string, JobHandler>;
	maintenance: Record<string, JobHandler>;
	reading: Record<string, JobHandler>;
} {
	return {
		pictures: {
			[CARD_JOBS.prepare]: (payload, run) => prepareCard(ctx, payload, run),
			[CARD_JOBS.candidates]: (payload) => retryCandidates(ctx, payload),
			[CARD_JOBS.faces]: (_payload, run) => backfillFaces(ctx, run),
		},
		maintenance: {
			[pictureJob]: pictureHandler(ctx),
			[CALIBRATION_JOB]: (payload, run) => runCalibration(ctx, payload, run),
			...duplicateScanHandlers(ctx),
		},
		reading: {
			[CARD_JOBS.read]: (payload, run) => readCardJob(ctx, payload, run, evalOwner),
			// Tags asked of the provider wait on it as a reading does, and share its limit.
			...tagJobHandlers(ctx),
			[researchJob]: (payload, run) => runResearch(ctx, payload, run),
		},
	};
}

export interface Reconciliation {
	/** Cards whose pictures were queued again. */
	prepare: number;
	/** Cards queued again for reading. */
	read: number;
	/** Cards still waiting after their job ended. */
	failed: number;
	/** Whether a search for faces in older photos was queued. */
	faces: boolean;
}

type CardStep = "prepare" | "read";

function waitingCards(db: Queryable, kind: CardStep) {
	const cards = db.selectFrom("card").select(["id", "image_rev"]);
	if (kind === "prepare") return cards.where("process_status", "in", ["queued", "running"]);
	return cards
		.where("status", "=", "draft")
		.where("process_status", "=", "ready")
		.where("extraction_status", "in", UNFINISHED_READINGS);
}

async function settle(
	tx: Queryable,
	at: string,
	kind: CardStep,
	card: Pick<CardTable, "id" | "image_rev">,
): Promise<CardStep | "failed" | null> {
	// The handler commits the card before the worker calls completeJob or, on a throw,
	// failJob (retry or give up). Under the SQLite writer or Postgres installation lock
	// we therefore see the new card state or a still-active job. Lock the Postgres row
	// too, since single-statement card updates can bypass the installation lock.
	let current = waitingCards(tx, kind)
		.where("id", "=", card.id)
		.where("image_rev", "=", card.image_rev);
	if (isPostgres(tx)) current = current.forUpdate();
	if ((await current.executeTakeFirst()) === undefined) return null;

	const key = cardJobKey(kind, card.id, card.image_rev);
	if ((await findActiveJob(tx, key)) !== null) return null;
	const last = await tx
		.selectFrom("job")
		.select(["status", "last_error"])
		.where("dedupe_key", "=", key)
		.orderBy("id", "desc")
		.limit(1)
		.executeTakeFirst();
	if (last === undefined) {
		const enqueue = kind === "prepare" ? enqueuePrepare : enqueueRead;
		const job = await enqueue(tx, at, card.id, card.image_rev);
		return job.created ? kind : null;
	}

	// A done job with the card still waiting is inconsistent. Make it retryable by
	// the owner instead of silently repeating imaging or a potentially paid reading.
	const why = formatFailure({
		code: "internal",
		reason: last.status === "done" ? null : "gave_up",
		message:
			last.status === "done"
				? "The job finished but the card is still waiting"
				: last.last_error || "The work was interrupted every time",
	});
	await tx
		.updateTable("card")
		.set(
			kind === "prepare"
				? { process_status: "failed", process_error: why, updated_at: at }
				: { extraction_status: "failed", extraction_error: why, updated_at: at },
		)
		.where("id", "=", card.id)
		.execute();
	return "failed";
}

/**
 * Makes the queue agree with the cards. Normally it does: a card and its job are written in one
 * transaction. They part ways when a process dies on every attempt and the queue gives the job
 * up without its handler ever recording why. Recover missing jobs and report terminal ones.
 */
export async function reconcileCards(
	ctx: AppContext,
	phase: "startup" | "periodic" = "periodic",
): Promise<Reconciliation> {
	const transaction = phase === "startup" ? startupTransaction : writeTransaction;
	const result: Reconciliation = { prepare: 0, read: 0, failed: 0, faces: false };

	for (const kind of ["prepare", "read"] as const) {
		const cards = await waitingCards(ctx.db, kind).orderBy("id").execute();
		for (const card of cards) {
			const outcome = await transaction(ctx.db, (tx) => settle(tx, now(ctx), kind, card));
			if (outcome === null) continue;
			result[outcome] += 1;
			if (outcome === "failed") ctx.events.publish({ type: "card", cardId: card.id });
		}
	}

	if (ctx.faces !== null) {
		const unseen = await unseenByFaceModels(ctx.db, ctx.faces.model);
		if (unseen.photos.length > 0 || unseen.images.length > 0) {
			await enqueueFaceBackfill(ctx.db, now(ctx));
			result.faces = true;
		}
	}
	if (result.prepare > 0 || result.read > 0 || result.faces) ctx.events.publish({ type: "job" });
	return result;
}

export interface CardWorkOptions
	extends Pick<WorkerOptions, "pollMs" | "leaseMs" | "retryDelayMs"> {
	/** Cards read by the AI provider at the same time. Default 3. */
	readConcurrency?: number;
	/** How often the queue is checked against the cards while running. Default 10 minutes. */
	reconcileMs?: number;
}

export interface CardWork {
	/** Picks up what an earlier run left unfinished, then starts working. */
	start(): Promise<Reconciliation>;
	/** Starts workers when the server already reconciled the queue before listening. */
	startWorkers(): void;
	/** Interrupts what is running and hands it back to the queue. */
	stop(): Promise<void>;
	/** Resolves once every card job that is due has run. */
	idle(): Promise<void>;
}

/**
 * The background work of this process. One card at a time keeps the imaging worker busy
 * without queuing more full-resolution decoded pictures in memory.
 * Calibration and duplicate scans take turns on a separate worker so pictures needn't wait.
 * Readings wait on a provider instead, so several run side by side, and a slow answer never
 * keeps the next captured card from being flattened.
 */
export function createCardWork(ctx: AppContext, options: CardWorkOptions = {}): CardWork {
	const handlers = cardJobHandlers(ctx);
	const shared: WorkerOptions = {
		...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
		...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
		...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
	};
	const workers = [
		// LINE downloads can start picture preparation, which can start a reading.
		createJobWorker(ctx, handlers.maintenance, { ...shared, concurrency: 1 }),
		createJobWorker(ctx, handlers.pictures, { ...shared, concurrency: 1 }),
		createJobWorker(ctx, handlers.reading, {
			...shared,
			concurrency: Math.max(1, options.readConcurrency ?? 3),
		}),
	];
	const kinds = Object.values(handlers).flatMap(Object.keys);
	let timer: NodeJS.Timeout | undefined;
	let stopListening: (() => void) | undefined;
	/** The checks asked for while running, one after the other. `idle` and `stop` wait for them. */
	let checking: Promise<void> = Promise.resolve();

	const check = (): void => {
		checking = checking.then(async () => {
			try {
				await reconcileCards(ctx, "periodic");
			} catch (error) {
				ctx.log.error("cards could not be checked against the queue", { error });
			}
		});
	};

	const due = async (): Promise<boolean> => {
		const row = await unblockedJobs(ctx.db)
			.where("next.status", "=", "queued")
			.where("next.kind", "in", kinds)
			.where("next.run_after", "<=", now(ctx))
			.limit(1)
			.executeTakeFirst();
		return row !== undefined;
	};

	function startWorkers() {
		for (const worker of workers) worker.start();
		timer = setInterval(check, options.reconcileMs ?? 600_000);
		timer.unref();
		// Face models that arrive while running: the photos stored without them are looked at
		// now, not at the next round.
		stopListening = ctx.faceModels.onReady(check);
	}

	return {
		async start() {
			const found = await reconcileCards(ctx, "startup");
			startWorkers();
			return found;
		},
		startWorkers,
		async stop() {
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
			stopListening?.();
			stopListening = undefined;
			await checking;
			await Promise.all(workers.map((worker) => worker.stop()));
		},
		async idle() {
			do {
				await checking;
				// Drain in dependency order. A follow-up may already be running when we check due().
				for (const worker of workers) await worker.idle();
				// A reading may have been queued by the pictures, and the other way round.
			} while (await due());
		},
	};
}
