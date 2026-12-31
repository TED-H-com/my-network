import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import { z } from "zod";
import type {
	CardCandidate,
	CardCaptureResult,
	CardDetail,
	CardImage,
	CardImageAdjust,
	CardList,
	CardSummary,
	CardsQuery,
} from "../../shared/api.ts";
import {
	cardImageAdjustSchema,
	importCornersSchema,
	importDraftSchema,
	type ReadDestination,
	readDestinationSchema,
	sameAiServer,
} from "../../shared/api.ts";
import type { Bilingual } from "../../shared/bilingual.ts";
import { emptyRelationship, type Relationship, relationshipSchema } from "../../shared/confirm.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import {
	type CardDraft,
	cardDraftSchema,
	draftFromExtraction,
	emptyDraft,
	type OmittedQrCode,
	storedExtractionSchema,
} from "../../shared/extraction.ts";
import {
	type Box,
	cropMapping,
	fullFrameQuad,
	isConvexQuad,
	orderQuad,
	type Point,
	type Quad,
	quadSchema,
	quadSignedArea,
	scaleQuad,
} from "../../shared/geometry.ts";
import { isId, newId, nowIso } from "../../shared/ids.ts";
import type { PersonCandidate } from "../../shared/review.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { CardSide, DraftSource } from "../../shared/vocab.ts";
import { saveBlob } from "../blobs/blobs.ts";
import { sha256Hex } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import { adjustments, latestPicture } from "../db/picture-history.ts";
import type { CardImageTable, CardTable, Queryable } from "../db/schema.ts";
import { containsPattern, isPostgres, likeEscaped, writeTransaction } from "../db/util.ts";
import { collectQrFacts, hasQrFacts } from "../extract/qr.ts";
import { draftFromQr } from "../extract/read.ts";
import { makeThumbnail, normalizePhoto } from "../imaging/normalize.ts";
import { parseQrPayload } from "../qr/payload.ts";
import { checkAiQuota } from "./ai-usage.ts";
import { draftOf } from "./card-draft.ts";
import { enqueuePrepare, enqueueReadBatch, requestRead } from "./card-queue.ts";
import { cardSearchTerms, cardSearchText, meetingColumns } from "./card-search.ts";
import { recordChange } from "./changelog.ts";
import { findPersonCandidates, probeFromDraft, worthAsking } from "./dedupe.ts";
import {
	clearAvatarsForRemovedFaces,
	faceIdsOfCard,
	faceMatchesForFaces,
	getCardFaces,
	insertPersonPhoto,
	type StoredPhoto,
	storePhotoBlobs,
} from "./faces.ts";
import { UNFINISHED_READINGS } from "./lifecycle.ts";
import { loadPersonSummaries, refreshPersonSearch, selectFaces, toFace } from "./people-read.ts";
import { askReviewItem, closeReviewItems } from "./review.ts";
import { defaultRegion, getAiSettingsView, readSetting } from "./settings.ts";

type Ctx = Pick<AppContext, "db" | "blobs" | "now" | "events">;

export interface NewCardInput {
	front: Uint8Array;
	back?: Uint8Array;
	/** A photo of the person, taken or chosen while the card was captured. */
	portrait?: Uint8Array;
	/** When and how the owner came by the card, if they said so while capturing it. */
	relationship?: Relationship;
	/**
	 * Chosen by the client for one capture. Sending the capture again with the same key (a retry
	 * after a lost connection) returns the card made the first time.
	 */
	clientKey?: string;
}

/** A card as `createCard` returns it. */
export type NewCard = CardCaptureResult & {
	/** False when the same capture had been stored before and that card is returned. */
	created: boolean;
};

export interface CardWithDraftInput extends NewCardInput {
	creationFacts?: { walletContentDigest: string };
	draft: CardDraft;
	/** Fractions of each upright, normalized original. */
	corners?: Partial<Record<CardSide, Quad | undefined>>;
	/** Finished pictures that cannot be reconstructed from the outline alone. */
	cropped?: Partial<Record<CardSide, Uint8Array>>;
}

interface StoredSide {
	quad: Quad | null;
	croppedSha: string | null;
	side: CardSide;
	originalSha: string;
	thumbSha: string;
	width: number;
	height: number;
}

/** Decodes and stores one photographed side. Fails for a file that is not an image. */
async function storeSide(
	ctx: Ctx,
	side: CardSide,
	bytes: Uint8Array,
	corners?: Quad,
	cropped?: Uint8Array,
): Promise<StoredSide> {
	const original = await normalizePhoto(bytes);
	const quad =
		corners === undefined
			? null
			: checkedOutline(scaleQuad(corners, original.width, original.height), side);
	const display = cropped === undefined ? null : await normalizePhoto(cropped);
	const thumb = await makeThumbnail((display ?? original).bytes);
	return {
		side,
		quad,
		originalSha: await saveBlob(ctx, ctx.db, original),
		croppedSha: display ? await saveBlob(ctx, ctx.db, display) : null,
		thumbSha: await saveBlob(ctx, ctx.db, thumb),
		width: original.width,
		height: original.height,
	};
}

async function insertSide(
	db: Queryable,
	at: string,
	cardId: string,
	stored: StoredSide,
): Promise<void> {
	await db
		.insertInto("card_image")
		.values({
			id: newId(),
			card_id: cardId,
			side: stored.side,
			original_sha: stored.originalSha,
			cropped_sha: stored.croppedSha,
			thumb_sha: stored.thumbSha,
			crop_quad_json: stored.quad ? JSON.stringify(stored.quad) : null,
			crop_method: stored.croppedSha ? "supplied" : stored.quad ? "manual" : "",
			rotation: 0,
			original_width: stored.width,
			original_height: stored.height,
			faces_model: "",
			created_at: at,
			updated_at: at,
		})
		.execute();
}

async function findIntroducer(db: Queryable, id: string | null) {
	if (id === null) return null;
	const person = await db.selectFrom("person").select("id").where("id", "=", id).executeTakeFirst();
	return person?.id ?? null;
}

export function lookupCapture(db: Queryable, clientKey: string) {
	return db
		.selectFrom("capture_key")
		.leftJoin("card", "card.client_key", "capture_key.client_key")
		.select("card.id")
		.where("capture_key.client_key", "=", clientKey)
		.executeTakeFirst();
}

export async function cardIdOfClientKey(db: Queryable, clientKey: string): Promise<string | null> {
	const row = await lookupCapture(db, clientKey);
	if (row === undefined) return null;
	if (row.id === null) {
		throw new AppError("conflict", "This capture was already uploaded and deleted", {
			details: { reason: "capture_deleted" },
		});
	}
	return row.id;
}

/**
 * Stores a captured card: its sides, the portrait taken with it, and what the owner said about
 * the meeting. Everything else (flattening, codes, faces, the reading) is queued and happens in
 * the background, so the capture is safe as soon as this returns.
 *
 * Every photo is decoded before the card is inserted.
 */
export async function createCard(
	ctx: Ctx,
	input: NewCardInput,
	actor = "owner",
	/** Recheck the authority to store a background capture under the writer lock. */
	beforeInsert?: (tx: Queryable) => Promise<void>,
): Promise<NewCard> {
	return insertCard(ctx, input, actor, null, beforeInsert);
}

/** Supply known fields atomically with the pictures, before any job can see them. */
export async function createCardWithDraft(
	ctx: Ctx,
	input: CardWithDraftInput,
	actor = "owner",
): Promise<NewCard> {
	const draft = checkedDraft(input.draft);
	if (input.relationship !== undefined) {
		const parsed = relationshipSchema.strict().safeParse(input.relationship);
		if (!parsed.success)
			throw badRequest(`Invalid relationship: ${parsed.error.issues[0]?.message}`);
	}
	const corners = importCornersSchema.safeParse(input.corners ?? {});
	if (!corners.success)
		throw badRequest(`Invalid corners.${corners.error.issues[0]?.path.join(".")}`);
	if (input.back === undefined) {
		if (corners.data.back) throw badRequest("corners.back requires a back picture");
		if (input.cropped?.back !== undefined) throw badRequest("backCropped requires a back picture");
	}
	return insertCard(ctx, input, actor, {
		json: JSON.stringify(draft),
		creationFacts: input.creationFacts,
		corners: corners.data,
		cropped: input.cropped ?? {},
	});
}

async function insertCard(
	ctx: Ctx,
	input: NewCardInput,
	actor: string,
	supplied: {
		json: string;
		creationFacts: CardWithDraftInput["creationFacts"];
		corners: NonNullable<CardWithDraftInput["corners"]>;
		cropped: Partial<Record<CardSide, Uint8Array>>;
	} | null,
	beforeInsert?: (tx: Queryable) => Promise<void>,
): Promise<NewCard> {
	const clientKey = input.clientKey === undefined ? null : input.clientKey.trim();
	if (clientKey !== null) {
		if (clientKey.length < 8 || clientKey.length > 100) {
			throw new AppError("bad_request", "The client key must be 8 to 100 characters long");
		}
		const existing = await cardIdOfClientKey(ctx.db, clientKey);
		if (existing !== null) return { ...(await getCard(ctx.db, existing)), created: false };
	}
	const relationship = input.relationship ?? emptyRelationship();
	const requested = relationship.introducerPersonId;
	if (requested !== null && !isId(requested)) throw badRequest("The introducer does not exist");

	// Bytes are stored before the transaction opens, so the database is never held locked during
	// file or network I/O. A failure after this point leaves only unreferenced blobs behind.
	const store = (side: CardSide, bytes: Uint8Array) =>
		storeSide(ctx, side, bytes, supplied?.corners[side], supplied?.cropped[side]);
	const sides = [await store("front", input.front)];
	if (input.back !== undefined) sides.push(await store("back", input.back));
	const portrait: StoredPhoto | null =
		input.portrait === undefined ? null : await storePhotoBlobs(ctx, input.portrait);

	const cardId = newId();
	const at = nowIso(ctx.now());
	let stored: CardCaptureResult;
	try {
		stored = await writeTransaction(ctx.db, async (tx) => {
			await beforeInsert?.(tx);
			// A contact can disappear while a capture waits offline or its photos are stored.
			const introducerId = await findIntroducer(tx, requested);
			if (clientKey !== null) {
				await tx
					.insertInto("capture_key")
					.values({ client_key: clientKey, created_at: at })
					.execute();
			}
			const fields = {
				...meetingColumns(relationship),
				introducer_person_id: introducerId,
				draft_json: supplied?.json ?? null,
			};
			await tx
				.insertInto("card")
				.values({
					id: cardId,
					person_id: null,
					status: "draft",
					...fields,
					search_text: cardSearchText(fields, await defaultRegion(tx)),
					process_status: "queued",
					process_error: "",
					extraction_status: supplied ? "not_requested" : "pending",
					extraction_provider: "",
					extraction_model: "",
					extraction_error: "",
					extraction_json: null,
					...(supplied && { import_draft_json: supplied.json }),
					draft_source: supplied ? "import" : "none",
					image_rev: 0,
					client_key: clientKey,
					created_at: at,
					updated_at: at,
					confirmed_at: null,
				})
				.execute();
			for (const side of sides) await insertSide(tx, at, cardId, side);
			if (portrait !== null) {
				await insertPersonPhoto(tx, at, portrait, { personId: null, cardId });
			}
			await recordChange(tx, at, {
				groupId: newId(),
				actor,
				entityType: "card",
				entityId: cardId,
				action: "create",
				after: {
					...supplied?.creationFacts,
					sides: sides.map((side) => side.side),
					portrait: portrait !== null,
				},
			});
			await enqueuePrepare(tx, at, cardId, 0);
			// Read here, not after the job is announced: the answer is the card as it was captured,
			// whether or not a worker has already begun on it by the time the answer is written.
			const card = await getCard(tx, cardId);
			return introducerId === requested ? card : { ...card, introducerCleared: true as const };
		});
	} catch (error) {
		// Two copies of one capture arriving together: the second finds the first's card.
		const existing = clientKey === null ? null : await cardIdOfClientKey(ctx.db, clientKey);
		if (existing === null) throw error;
		return { ...(await getCard(ctx.db, existing)), created: false };
	}
	ctx.events.publish({ type: "card", cardId });
	ctx.events.publish({ type: "job" });
	return { ...stored, created: true };
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

export async function loadCardRow(db: Queryable, id: string, lock = false): Promise<CardTable> {
	let query = db.selectFrom("card").selectAll().where("id", "=", id);
	if (lock && isPostgres(db)) query = query.forUpdate();
	const card = await query.executeTakeFirst();
	if (card === undefined) throw new AppError("not_found", "Card not found");
	return card;
}

export { draftOf } from "./card-draft.ts";

export function extractionOf(card: Pick<CardTable, "extraction_json">): CardDetail["extraction"] {
	if (card.extraction_json === null) return null;
	try {
		const parsed = storedExtractionSchema.safeParse(JSON.parse(card.extraction_json));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export async function getCard(db: Queryable, id: string): Promise<CardSummary> {
	const card = await loadCardRow(db, id);
	const images = await db.selectFrom("card_image").selectAll().where("card_id", "=", id).execute();
	return toCardSummary(card, images);
}

type CardFilters = Pick<CardsQuery, "status" | "personId" | "q">;

function filteredCards(db: Queryable, { status, personId, q = "" }: CardFilters) {
	let select = db.selectFrom("card");
	select =
		status === "active"
			? select.where("status", "!=", "archived")
			: select.where("status", "=", status);
	for (const term of cardSearchTerms(q)) {
		select = select.where(likeEscaped("card.search_text", containsPattern(term)));
	}
	if (personId === undefined) return select;
	return isId(personId)
		? select.where("person_id", "=", personId)
		: select.where((eb) => eb.or([]));
}

/** Only the two seeks are filtered. The anchor may just have left the list. */
export async function cardNeighbours(db: Queryable, id: string, filters: CardFilters) {
	const matches = filteredCards(db, filters).select("id").limit(1);
	const result = await db
		.selectFrom("card")
		.where("id", "=", id)
		.select([
			matches.where("id", ">", id).orderBy("id", "asc").as("previous"),
			matches.where("id", "<", id).orderBy("id", "desc").as("next"),
		])
		.executeTakeFirst();
	if (!result) throw new AppError("not_found", "Card not found");
	return result;
}

/** Cards, newest first. Ids are time-ordered, so the id is both the sort key and the cursor. */
export async function listCards(db: Queryable, query: CardsQuery): Promise<CardList> {
	let select = filteredCards(db, query).selectAll();
	if (query.cursor !== undefined) select = select.where("id", "<", query.cursor);
	const rows = await select
		.orderBy("id", "desc")
		.limit(query.limit + 1)
		.execute();

	const page = rows.slice(0, query.limit);
	const images =
		page.length === 0
			? []
			: await db
					.selectFrom("card_image")
					.selectAll()
					.where(
						"card_id",
						"in",
						page.map((card) => card.id),
					)
					.execute();
	const bySide = new Map<string, CardImageTable[]>();
	for (const image of images) {
		const list = bySide.get(image.card_id);
		if (list === undefined) bySide.set(image.card_id, [image]);
		else list.push(image);
	}

	return {
		items: page.map((card) => toCardSummary(card, bySide.get(card.id) ?? [])),
		nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
	};
}

const SIDE_ORDER: Record<CardSide, number> = { front: 0, back: 1 };
const NO_NAME: Bilingual = { local: "", latin: "" };

function toCardSummary(card: CardTable, images: CardImageTable[]): CardSummary {
	const draft = draftOf(card);
	const main = draft.identities.find((identity) => identity.isPrimary) ?? draft.identities[0];
	return {
		id: card.id,
		status: card.status,
		processStatus: card.process_status,
		extractionStatus: card.extraction_status,
		...(card.import_draft_json != null && { hasImportDraft: true as const }),
		personId: card.person_id,
		receivedDate: card.received_date,
		name: { ...draft.person.name },
		organization: main === undefined ? { ...NO_NAME } : { ...main.organization },
		createdAt: card.created_at,
		updatedAt: card.updated_at,
		images: [...images].sort((a, b) => SIDE_ORDER[a.side] - SIDE_ORDER[b.side]).map(toCardImage),
	};
}

/** The outline stored with a card picture, in pixels of the photo; null before one was found. */
export function storedQuad(row: Pick<CardImageTable, "crop_quad_json">): Quad | null {
	if (row.crop_quad_json === null) return null;
	try {
		const parsed = quadSchema.safeParse(JSON.parse(row.crop_quad_json));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function toCardImage(row: CardImageTable): CardImage {
	return {
		id: row.id,
		side: row.side,
		originalSha: row.original_sha,
		croppedSha: row.cropped_sha,
		thumbSha: row.thumb_sha,
		width: row.original_width,
		height: row.original_height,
		quad: storedQuad(row),
		cropMethod: row.crop_method,
		rotation: row.rotation,
	};
}

/** What the codes printed on a card say, gathered over both sides. */
export async function cardQrCodes(db: Queryable, cardId: string) {
	const rows = await db
		.selectFrom("qr_payload")
		.innerJoin("card_image", "card_image.id", "qr_payload.card_image_id")
		.select(["qr_payload.id as id", "qr_payload.text as text"])
		.where("card_image.card_id", "=", cardId)
		.orderBy("qr_payload.id")
		.execute();
	return parseCodes(rows);
}

function parseCodes(rows: { id: string; text: string }[]) {
	return rows.map((row) => ({ ...parseQrPayload(row.text), codeId: row.id }));
}

export async function cardQrFacts(db: Queryable, cardId: string) {
	return collectQrFacts(await cardQrCodes(db, cardId));
}

/**
 * People already stored who may be the holder of a card: the same e-mail address or number, the
 * same name, or a face that resembles one found in the card's photos. For the owner to choose
 * from; nothing is linked on the strength of this.
 */
async function findCardCandidates(
	db: Queryable,
	cardId: string,
	draft: CardDraft,
): Promise<PersonCandidate[]> {
	const faceMatches = await faceMatchesForFaces(db, [...(await faceIdsOfCard(db, cardId))]);
	return findPersonCandidates(db, probeFromDraft(draft), {
		defaultRegion: await defaultRegion(db),
		faceMatches,
	});
}

async function cardCandidates(db: Queryable, card: CardTable, draft: CardDraft) {
	const found = card.status === "draft" ? await findCardCandidates(db, card.id, draft) : [];

	const wanted = new Set(found.map((candidate) => candidate.personId));
	if (card.person_id !== null) wanted.add(card.person_id);
	if (card.introducer_person_id !== null) wanted.add(card.introducer_person_id);
	const people = new Map(
		(await loadPersonSummaries(db, [...wanted])).map((person) => [person.id, person]),
	);
	const { strongThreshold } = await readSetting(db, "face");
	const candidates: CardCandidate[] = [];
	for (const candidate of found) {
		const person = people.get(candidate.personId);
		if (person === undefined) continue;
		const strength = worthAsking(candidate, strongThreshold) ? "likely" : "possible";
		candidates.push({ ...candidate, person, strength });
	}

	return { people, candidates };
}

export async function getCardCandidates(db: Queryable, id: string): Promise<CardCandidate[]> {
	const card = await loadCardRow(db, id);
	return (await cardCandidates(db, card, draftOf(card))).candidates;
}

function relationshipOf(card: CardTable): Relationship {
	return {
		receivedDate: card.received_date,
		occasion: card.occasion,
		introducerText: card.introducer_text,
		introducerPersonId: card.introducer_person_id,
		note: card.note,
	};
}

/** Use saved content because two corrections can have the same timestamp. A new reading
 * can change the reset target even when it leaves the working draft alone. */
export function cardBaseOf(card: CardTable, expected?: string): string {
	const current = sha256Hex(
		Buffer.from(
			JSON.stringify([
				card.id,
				card.draft_json,
				relationshipOf(card),
				card.image_rev,
				card.extraction_json,
			]),
		),
	);
	if (expected !== undefined && expected !== current)
		throw new AppError("conflict", "The card changed. Review it again.", {
			details: { cardChanged: true },
		});
	return current;
}

export async function getCardDetail(db: Queryable, id: string): Promise<CardDetail> {
	const card = await loadCardRow(db, id);
	const images = await db.selectFrom("card_image").selectAll().where("card_id", "=", id).execute();
	const sideOf = new Map(images.map((image) => [image.id, image.side]));
	const codes =
		images.length === 0
			? []
			: await db
					.selectFrom("qr_payload")
					.selectAll()
					.where(
						"card_image_id",
						"in",
						images.map((image) => image.id),
					)
					.orderBy("id")
					.execute();
	const { photos, printed } = await getCardFaces(db, id);
	const draft = draftOf(card);
	const { people, candidates } = await cardCandidates(db, card, draft);

	const extraction = extractionOf(card);
	const omittedQrCodes: OmittedQrCode[] = [];
	// A failed retake can leave the previous reading on file. Its code IDs belong to the old picture.
	if (codes.length && (!extraction || card.extraction_status !== "done"))
		collectQrFacts(parseCodes(codes), omittedQrCodes);
	const summary = toCardSummary(card, images);
	for (const change of await adjustments(db, id).execute()) {
		const image = summary.images.find((item) => item.side === change.side);
		if (image) image.undoAdjustmentId = change.id;
	}
	return {
		...summary,
		processError: card.process_error,
		extractionProvider: card.extraction_provider,
		extractionModel: card.extraction_model,
		extractionError: card.extraction_error,
		draftSource: card.draft_source,
		draft,
		extraction,
		...(omittedQrCodes.length && { omittedQrCodes }),
		relationship: relationshipOf(card),
		codes: codes.map((code) => ({
			id: code.id,
			imageId: code.card_image_id,
			side: sideOf.get(code.card_image_id) ?? "front",
			format: code.format,
			kind: code.kind,
			text: code.text,
		})),
		photos,
		printedFaces: printed,
		person: card.person_id === null ? null : (people.get(card.person_id) ?? null),
		introducer:
			card.introducer_person_id === null ? null : (people.get(card.introducer_person_id) ?? null),
		candidates,
		cardBase: cardBaseOf(card),
		imageRev: card.image_rev,
		confirmedAt: card.confirmed_at,
	};
}

// ---------------------------------------------------------------------------------------------
// The draft
// ---------------------------------------------------------------------------------------------

/**
 * Brings the "this card may belong to someone you already have" question up to date with the
 * card's draft and faces: asked or refreshed while someone is worth asking about, withdrawn when
 * nobody is. The question names only those people; the rest stay on the card's own list. A
 * question the owner has already answered is not asked again. Returns everyone found.
 */
export async function refreshCardCandidates(
	ctx: Pick<AppContext, "db" | "now" | "events">,
	cardId: string,
): Promise<PersonCandidate[]> {
	const at = ctx.now().toISOString();
	const { candidates, changed } = await ctx.db
		.transaction()
		.execute((tx) => refreshDraftCandidates(tx, at, cardId));
	if (changed) ctx.events.publish({ type: "review" });
	return candidates;
}

/** Also used inside a face backfill transaction so the question and scan marker commit together. */
export async function refreshDraftCandidates(
	tx: Queryable,
	at: string,
	cardId: string,
	source: "edit" | "backfill" = "edit",
) {
	const subjectKey = reviewSubject.duplicateCard(cardId);
	const card = await tx
		.selectFrom("card")
		.select(["status", "draft_json"])
		.where("id", "=", cardId)
		.executeTakeFirst();
	if (card === undefined || card.status !== "draft") return { candidates: [], changed: false };
	const found = await findCardCandidates(tx, cardId, draftOf(card));
	const { strongThreshold } = await readSetting(tx, "face");
	const likely = found.filter((candidate) => worthAsking(candidate, strongThreshold));
	const withdrawn = { reason: source === "backfill" ? "face_rescan" : "no_candidates" };
	if (likely.length === 0) {
		const closed = await closeReviewItems(tx, at, { subjectKey }, "dismissed", withdrawn);
		return { candidates: found, changed: closed > 0 };
	}
	// A draft may be scanned before the face that used to match it. Restore only a
	// question withdrawn by the backfill itself, never one the owner dismissed.
	const reopen =
		source === "backfill" &&
		(await tx
			.selectFrom("review_item")
			.select("id")
			.where("subject_key", "=", subjectKey)
			.where("status", "=", "dismissed")
			.where("resolution_json", "=", JSON.stringify(withdrawn))
			.executeTakeFirst()) !== undefined;
	await askReviewItem(
		tx,
		at,
		{
			kind: "duplicate_person",
			subjectKey,
			cardId,
			payload: { scope: "card", candidates: likely },
		},
		{ reopen },
	);
	return { candidates: found, changed: true };
}

function assertDraft(card: Pick<CardTable, "status">, what: string): void {
	if (card.status === "confirmed") {
		throw new AppError("conflict", `This card is confirmed; ${what}`);
	}
	if (card.status === "archived") {
		throw new AppError("conflict", "This card is archived. Restore it first.");
	}
}

export function checkedDraft(draft: CardDraft): CardDraft {
	const result = importDraftSchema.safeParse(draft);
	if (!result.success) {
		const issue = result.error.issues[0];
		const field = ["draft", ...(issue?.path ?? [])].join(".");
		throw badRequest(`Invalid ${field}: ${issue?.message}`, { field });
	}
	return result.data;
}

/**
 * A changed draft becomes the owner's. A reading that finishes later is kept beside it.
 * Replaying identical content leaves the draft source and timestamp alone.
 */
export async function saveCardDraft(
	ctx: Ctx,
	cardId: string,
	draft: CardDraft,
	base?: CardDraft,
): Promise<void> {
	const at = ctx.now().toISOString();
	const card = await loadCardRow(ctx.db, cardId);
	assertDraft(card, "edit the person instead.");
	const next = JSON.stringify(checkedDraft(draft));
	const stored = JSON.stringify(draftOf(card));
	if (stored === next) return;
	const conflict = () => new AppError("conflict", "The draft changed since you opened it.");
	await writeTransaction(ctx.db, async (tx) => {
		// A meeting edit may have landed since the optimistic draft check.
		const meeting = await tx
			.selectFrom("card")
			.select(["occasion", "introducer_text", "note"])
			.where("id", "=", cardId)
			.executeTakeFirst();
		if (!meeting) throw conflict();
		let update = tx
			.updateTable("card")
			.set({
				draft_json: next,
				search_text: cardSearchText({ ...meeting, draft_json: next }, await defaultRegion(tx)),
				draft_source: "owner",
				updated_at: at,
				replace_draft_hash: null,
			})
			.where("id", "=", cardId)
			.where("status", "=", "draft");
		if (base !== undefined) {
			if (stored !== JSON.stringify(cardDraftSchema.parse(base))) throw conflict();
			// Compare the exact bytes read, including the initial SQL NULL.
			update =
				card.draft_json === null
					? update.where("draft_json", "is", null)
					: update.where("draft_json", "=", card.draft_json);
		}
		const result = await update.executeTakeFirst();
		if (result.numUpdatedRows === 0n) throw conflict();
	});
	// A corrected e-mail address or name may point at someone already stored.
	await refreshCardCandidates(ctx, cardId);
	ctx.events.publish({ type: "card", cardId });
}

/** Imported fields are the reset point even after an explicit AI reading. */
async function resetDraftValue(
	db: Queryable,
	card: CardTable,
	to?: "reading",
): Promise<{ source: DraftSource; json: string }> {
	if (to === undefined && card.import_draft_json !== null)
		return { source: "import", json: card.import_draft_json };
	const extraction = extractionOf(card);
	if (extraction !== null)
		return { source: "ai", json: JSON.stringify(draftFromExtraction(extraction)) };
	if (to === "reading") {
		throw new AppError("conflict", "This card has no stored AI reading.", {
			details: { reason: "no_reading" },
		});
	}
	const qr = await cardQrFacts(db, card.id);
	return hasQrFacts(qr)
		? { source: "qr", json: JSON.stringify(draftFromQr(qr)) }
		: { source: "none", json: JSON.stringify(emptyDraft()) };
}

// An ordinary reset can precede the read job itself (e.g. during a retake). Keep that
// choice on the card until this reading settles. The empty string is never a version hash.
export const RESET_DURING_READ = "";

export async function resetCardDraft(
	ctx: Ctx,
	cardId: string,
	to?: "reading",
	cardBase?: string,
): Promise<DraftSource> {
	const at = ctx.now().toISOString();
	const source = await writeTransaction(ctx.db, async (tx) => {
		const card = await loadCardRow(tx, cardId, true);
		const { source, json } = await resetDraftValue(tx, card, to);
		cardBaseOf(card, cardBase);
		const update = await tx
			.updateTable("card")
			.set({
				draft_json: json,
				search_text: cardSearchText({ ...card, draft_json: json }, await defaultRegion(tx)),
				draft_source: source,
				replace_draft_hash:
					card.import_draft_json === null && UNFINISHED_READINGS.includes(card.extraction_status)
						? RESET_DURING_READ
						: null,
				updated_at: at,
			})
			.where("id", "=", cardId)
			.where("status", "=", "draft")
			.executeTakeFirst();
		if (update.numUpdatedRows === 0n) throw new AppError("conflict", "Only a draft can be reset.");
		return source;
	});
	await refreshCardCandidates(ctx, cardId);
	ctx.events.publish({ type: "card", cardId });
	return source;
}

function canonicalRelationship(value: Relationship): Relationship {
	const parsed = relationshipSchema.parse(value);
	return {
		...parsed,
		occasion: parsed.occasion.trim(),
		introducerText: parsed.introducerText.trim(),
		note: parsed.note.trim(),
	};
}

/** Saves when and how the owner came by the card. Allowed at any time, confirmed or not. */
export async function saveCardRelationship(
	ctx: Ctx,
	cardId: string,
	relationship: Relationship,
	actor: string,
	base?: Relationship,
): Promise<void> {
	const at = ctx.now().toISOString();
	const conflict = () => new AppError("conflict", "The relationship changed since you opened it.");
	const changed = await writeTransaction(ctx.db, async (tx) => {
		const card = await loadCardRow(tx, cardId);
		const before = canonicalRelationship(relationshipOf(card));
		const after = canonicalRelationship(relationship);
		const stored = JSON.stringify(before);
		if (stored === JSON.stringify(after)) return false;
		if (base !== undefined && stored !== JSON.stringify(canonicalRelationship(base)))
			throw conflict();
		if ((await findIntroducer(tx, after.introducerPersonId)) !== after.introducerPersonId)
			throw badRequest("The introducer does not exist");
		if (after.introducerPersonId !== null && after.introducerPersonId === card.person_id)
			throw badRequest("A person cannot be their own introducer");
		const meeting = meetingColumns(after);
		let update = tx
			.updateTable("card")
			.set({
				...meeting,
				search_text: cardSearchText({ ...card, ...meeting }, await defaultRegion(tx)),
				updated_at: at,
			})
			.where("id", "=", cardId);
		if (base !== undefined) {
			update = update
				.where("occasion", "=", card.occasion)
				.where("introducer_text", "=", card.introducer_text)
				.where("note", "=", card.note)
				.where("received_date", card.received_date === null ? "is" : "=", card.received_date)
				.where(
					"introducer_person_id",
					card.introducer_person_id === null ? "is" : "=",
					card.introducer_person_id,
				);
		}
		const result = await update.executeTakeFirst();
		if (result.numUpdatedRows === 0n) throw conflict();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: "relationship",
			before,
			after,
		});
		if (card.person_id !== null) await refreshPersonSearch(tx, card.person_id);
		return true;
	});
	if (changed) ctx.events.publish({ type: "card", cardId });
}

// ---------------------------------------------------------------------------------------------
// The pictures
// ---------------------------------------------------------------------------------------------

/**
 * Forgets what was found on a picture that is about to change: its codes and the faces nobody
 * has claimed. A face the owner confirmed stays with its person, with the crop it was shown as.
 */
async function forgetFindings(db: Queryable, at: string, imageId: string): Promise<void> {
	await db.deleteFrom("qr_payload").where("card_image_id", "=", imageId).execute();
	await forgetUnclaimedFaces(db, at, imageId);
}

async function forgetUnclaimedFaces(db: Queryable, at: string, imageId: string) {
	const unclaimed = await db
		.deleteFrom("face")
		.where("card_image_id", "=", imageId)
		.where("person_id", "is", null)
		.returning(["id", "person_id"])
		.execute();
	await clearAvatarsForRemovedFaces(db, at, unclaimed);
	for (const face of unclaimed) {
		await closeReviewItems(db, at, { subjectKey: reviewSubject.faceMatch(face.id) }, "dismissed", {
			reason: "picture_changed",
		});
	}
}

/** A new crop of the same original invalidates detections but preserves the owner's claims. */
export async function reframePrintedFaces(
	tx: Queryable,
	at: string,
	image: CardImageTable,
	next: { quad: Quad; rotation: number } | null,
) {
	await forgetUnclaimedFaces(tx, at, image.id);
	const faces = await selectFaces(tx)
		.where("card_image_id", "=", image.id)
		.where("person_id", "is not", null)
		.execute();
	if (!faces.length) return;
	const quad = storedQuad(image) ?? fullFrameQuad(image.original_width, image.original_height);
	// An independent display (even with corners) or a retake has no known transform.
	const mapping =
		next && image.crop_method !== "supplied"
			? cropMapping({ quad, rotation: image.rotation }, next)
			: null;
	for (const row of faces) {
		const face = toFace(row);
		// A portrait cut out of the new crop keeps its claim and thumbnail, but its geometry still
		// moves into the new crop's coordinates, now outside the frame. Left at its old place, it
		// could pair the claim with whichever face the next scan finds there.
		const outside = outsideFrame(face.box);
		// Once a claim loses its coordinates, further outline changes cannot recover them.
		if (face.box.x === outside.x && face.box.y === outside.y) continue;
		const mapped = mapping?.box(face.box) ?? mapping?.bounds(face.box);
		const box = mapped ?? outside;
		const shift = { x: box.x - face.box.x, y: box.y - face.box.y };
		const landmarks = face.landmarks.map((point) =>
			mapped && mapping ? mapping.point(point) : { x: point.x + shift.x, y: point.y + shift.y },
		);
		await tx
			.updateTable("face")
			.set({ box_json: JSON.stringify(box), landmarks_json: JSON.stringify(landmarks) })
			.where("id", "=", face.id)
			.execute();
	}
}

/** Above and left of any frame, where no detection can overlap it. */
function outsideFrame(box: Box): Box {
	return { x: -box.width - 1, y: -box.height - 1, width: box.width, height: box.height };
}

/** Marks the card's pictures as changed and queues the work on them again. */
async function bumpPictures(db: Queryable, at: string, card: CardTable): Promise<number> {
	const rev = card.image_rev + 1;
	await db
		.updateTable("card")
		.set({
			image_rev: rev,
			replace_draft_hash: null,
			process_status: "queued",
			process_error: "",
			// An image edit never opts a card into AI, even after its draft source changes.
			...(card.status === "draft" && card.extraction_status !== "not_requested"
				? { extraction_status: "pending" as const, extraction_error: "" }
				: {}),
			updated_at: at,
		})
		.where("id", "=", card.id)
		.execute();
	await enqueuePrepare(db, at, card.id, rev);
	return rev;
}

export function assertNotArchived(card: Pick<CardTable, "status">): void {
	if (card.status === "archived") {
		throw new AppError("conflict", "This card is archived. Restore it first.");
	}
}

/**
 * Adds the other side of a card, or replaces a side with a new photo. The side is flattened and
 * searched for codes and faces again; a draft is read again, unless the owner has edited it.
 */
export async function setCardSide(
	ctx: Ctx,
	cardId: string,
	side: CardSide,
	bytes: Uint8Array,
	actor: string,
): Promise<void> {
	assertNotArchived(await loadCardRow(ctx.db, cardId));
	const stored = await storeSide(ctx, side, bytes);
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const card = await loadCardRow(tx, cardId);
		assertNotArchived(card);
		const existing = await tx
			.selectFrom("card_image")
			.selectAll()
			.where("card_id", "=", cardId)
			.where("side", "=", side)
			.executeTakeFirst();
		if (existing === undefined) {
			await insertSide(tx, at, cardId, stored);
		} else {
			await tx.deleteFrom("qr_payload").where("card_image_id", "=", existing.id).execute();
			await reframePrintedFaces(tx, at, existing, null);
			await tx
				.updateTable("card_image")
				.set({
					original_sha: stored.originalSha,
					cropped_sha: null,
					thumb_sha: stored.thumbSha,
					crop_quad_json: null,
					crop_method: "",
					rotation: 0,
					original_width: stored.width,
					original_height: stored.height,
					faces_model: "",
					updated_at: at,
				})
				.where("id", "=", existing.id)
				.execute();
		}
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: existing === undefined ? "add_side" : "replace_side",
			before: existing === undefined ? undefined : { side, originalSha: existing.original_sha },
			after: { side, originalSha: stored.originalSha },
		});
		await bumpPictures(tx, at, card);
	});
	ctx.events.publish({ type: "card", cardId });
	ctx.events.publish({ type: "job" });
}

/** Takes the back off a card again. The front cannot be removed: a card is at least its front. */
export async function removeCardBack(ctx: Ctx, cardId: string, actor: string): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const card = await loadCardRow(tx, cardId);
		assertNotArchived(card);
		const back = await tx
			.selectFrom("card_image")
			.select(["id", "original_sha"])
			.where("card_id", "=", cardId)
			.where("side", "=", "back")
			.executeTakeFirst();
		if (back === undefined) throw new AppError("not_found", "This card has no back side");
		const claimed = await tx
			.selectFrom("face")
			.select("id")
			.where("card_image_id", "=", back.id)
			.where("person_id", "is not", null)
			.limit(1)
			.executeTakeFirst();
		if (claimed !== undefined) {
			throw new AppError(
				"conflict",
				"A face on this side is confirmed as a person. Unlink that face first.",
			);
		}
		await forgetFindings(tx, at, back.id);
		await tx.deleteFrom("card_image").where("id", "=", back.id).execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: "remove_side",
			before: { side: "back", originalSha: back.original_sha },
		});
		await bumpPictures(tx, at, card);
	});
	ctx.events.publish({ type: "card", cardId });
	ctx.events.publish({ type: "job" });
}

/** Smallest outline accepted, in square pixels of the stored photo. */
const MIN_QUAD_AREA = 400;

function checkedOutline(points: readonly Point[], side: CardSide): Quad {
	const quad = orderQuad(points);
	if (!isConvexQuad(quad) || quadSignedArea(quad) < MIN_QUAD_AREA) {
		throw badRequest(`Invalid corners.${side}: the outline needs four corners that span the card`);
	}
	return quad;
}

const outlineSchema = z.object({
	side: z.enum(["front", "back"]),
	...cardImageAdjustSchema.shape,
	method: z.string(),
	suppliedSha: z.string().optional(),
	thumbSha: z.string().nullable().optional(),
});
type Outline = z.infer<typeof outlineSchema>;

function manualOutline(image: CardImageTable, adjust: CardImageAdjust): Outline {
	const { side, original_width: width, original_height: height } = image;
	const quad =
		adjust.quad === null
			? (storedQuad(image) ?? fullFrameQuad(width, height))
			: checkedOutline(
					adjust.quad.map((point) => ({
						x: Math.min(width, Math.max(0, point.x)),
						y: Math.min(height, Math.max(0, point.y)),
					})),
					side,
				);
	return { side, quad, rotation: adjust.rotation, method: "manual" };
}

async function previousOutline(db: Queryable, cardId: string, current: Outline, expected?: string) {
	const change = await latestPicture(db, cardId, current.side)
		.select(["id", "action", "before_json", "after_json"])
		.executeTakeFirst();
	if (change?.action !== "adjust_picture") {
		throw new AppError("not_found", "There is no outline change to undo");
	}
	const before = outlineSchema.parse(JSON.parse(change.before_json ?? "null"));
	const after = outlineSchema.parse(JSON.parse(change.after_json ?? "null"));
	if ((expected !== undefined && expected !== change.id) || !isDeepStrictEqual(after, current)) {
		throw new AppError("conflict", "The picture changed after this adjustment", {
			details: { reason: "picture_changed" },
		});
	}
	// Earlier releases logged the method but no key for an independent supplied crop.
	if (before.method === "supplied" && !before.suppliedSha) {
		throw new AppError("not_found", "The supplied picture was not recorded");
	}
	return before;
}

/** Manual adjustments and their single-step undo invalidate exactly the same findings. */
export async function adjustCardImage(
	ctx: Ctx,
	cardId: string,
	side: CardSide,
	adjust: CardImageAdjust | { undo: true; expected: string | undefined },
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await writeTransaction(ctx.db, async (tx) => {
		const card = await loadCardRow(tx, cardId, true);
		assertNotArchived(card);
		const image = await tx
			.selectFrom("card_image")
			.selectAll()
			.where("card_id", "=", cardId)
			.where("side", "=", side)
			.executeTakeFirst();
		if (image === undefined) throw new AppError("not_found", `This card has no ${side} side`);

		const before = outlineSchema.parse({
			side,
			quad: storedQuad(image),
			rotation: image.rotation,
			method: image.crop_method,
			...(image.crop_method === "supplied" && {
				suppliedSha: image.cropped_sha,
				thumbSha: image.thumb_sha,
			}),
		});
		const undo = "undo" in adjust;
		const after = undo
			? await previousOutline(tx, cardId, before, adjust.expected)
			: manualOutline(image, adjust);
		const { quad, rotation, method, suppliedSha, thumbSha } = after;
		await tx
			.updateTable("card_image")
			.set({
				crop_quad_json: quad === null ? null : JSON.stringify(quad),
				crop_method: method,
				rotation,
				...(suppliedSha && { cropped_sha: suppliedSha, thumb_sha: thumbSha }),
				faces_model: "",
				updated_at: at,
			})
			.where("id", "=", image.id)
			.execute();
		await tx.deleteFrom("qr_payload").where("card_image_id", "=", image.id).execute();
		await reframePrintedFaces(
			tx,
			at,
			image,
			suppliedSha
				? null
				: {
						quad: quad ?? fullFrameQuad(image.original_width, image.original_height),
						rotation,
					},
		);
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: undo ? "undo_adjust_picture" : "adjust_picture",
			before,
			after,
		});
		await bumpPictures(tx, at, card);
	});
	ctx.events.publish({ type: "card", cardId });
	ctx.events.publish({ type: "job" });
}

/**
 * Has a draft card read again: after a provider was configured, after a failed reading, or
 * because the owner wants a second try. With `replaceDraft` the new reading may replace a draft
 * the owner has edited; without it such a draft is left as it is.
 */
export async function reprocessCard(
	ctx: Ctx & Pick<AppContext, "config">,
	cardId: string,
	options: {
		replaceDraft: boolean;
		base?: CardDraft | undefined;
		destination?: ReadDestination | undefined;
	},
	requireSession?: () => void,
): Promise<void> {
	const at = ctx.now().toISOString();
	await writeTransaction(ctx.db, async (tx) => {
		const card = await loadCardRow(tx, cardId, true);
		// A destination change can withdraw the prior approval while a request is waiting.
		if (options.replaceDraft || card.extraction_status === "not_requested") requireSession?.();
		assertDraft(card, "it is no longer read again.");
		const permission: Partial<CardTable> = { replace_draft_hash: null };
		if (card.import_draft_json !== null) {
			const current = await getAiSettingsView({ config: ctx.config, db: tx });
			const destination = readDestinationSchema.safeParse(options.destination);
			if (!destination.success || !sameAiServer(current, destination.data)) {
				throw new AppError("conflict", "The AI destination changed.", {
					details: { reason: "destination_changed" },
				});
			}
			permission.import_destination_json = JSON.stringify(destination.data);
		}
		if (options.replaceDraft) {
			const base = JSON.stringify(options.base && cardDraftSchema.parse(options.base));
			if (base !== JSON.stringify(draftOf(card)))
				throw new AppError("conflict", "The draft changed.", {
					details: { reason: "draft_changed" },
				});
			// The first approved reading of supplied fields always keeps the draft.
			if (card.extraction_status !== "not_requested" && card.draft_source === "owner")
				permission.replace_draft_hash = sha256Hex(Buffer.from(base));
		}
		const unprepared = await tx
			.selectFrom("card_image")
			.select("id")
			.where("card_id", "=", cardId)
			.where("cropped_sha", "is", null)
			.limit(1)
			.executeTakeFirst();
		const again = unprepared !== undefined || card.process_status === "failed";
		await tx
			.updateTable("card")
			.set({
				extraction_status: "pending",
				extraction_error: "",
				...(again ? { process_status: "queued" as const, process_error: "" } : {}),
				...permission,
				updated_at: at,
			})
			.where("id", "=", cardId)
			.execute();
		// An adjusted picture still shows the old crop until preparation queues the reading.
		if (again) await enqueuePrepare(tx, at, cardId, card.image_rev);
		else if (card.process_status === "ready") await requestRead(tx, at, cardId, card.image_rev);
	});
	ctx.events.publish({ type: "card", cardId });
	ctx.events.publish({ type: "job" });
}

function waitingCards(db: Queryable, includeFailed: boolean) {
	return db
		.selectFrom("card")
		.where("status", "=", "draft")
		.where("process_status", "=", "ready")
		.where("extraction_status", "in", includeFailed ? ["skipped", "failed"] : ["skipped"]);
}

/** Draft cards that no provider has read: skipped for lack of a provider or quota, or failed. */
export async function countUnreadCards(
	db: Queryable,
): Promise<{ skipped: number; failed: number }> {
	const rows = await waitingCards(db, true)
		.select(["extraction_status", (eb) => eb.fn.countAll<number>().as("count")])
		.groupBy("extraction_status")
		.execute();
	const counts = { skipped: 0, failed: 0 };
	for (const row of rows) {
		if (row.extraction_status === "skipped") counts.skipped = Number(row.count);
		if (row.extraction_status === "failed") counts.failed = Number(row.count);
	}
	return counts;
}

// Bound the writer lock and the multi-row job insert (16 parameters per job).
const READ_BATCH = 150;

type WaitingCard = Pick<CardTable, "id" | "image_rev" | "updated_at"> & {
	draft_hash: string | null;
};

// Each draft can be 4 MiB. Compare a fingerprint of its exact bytes in both views.
// Postgres provides sha256(bytea) without an extension. SQLite hashes one BLOB at a time.
function waitingVersions(db: Queryable, includeFailed: boolean) {
	const digest = isPostgres(db)
		? sql<string | null>`encode(sha256(convert_to(draft_json, 'UTF8')), 'hex')`
		: sql<string | null>`mn_sha256(cast(draft_json as blob))`;
	return waitingCards(db, includeFailed).select([
		"id",
		"image_rev",
		"updated_at",
		digest.as("draft_hash"),
	]);
}

async function queueWaitingBatch(
	tx: Queryable,
	at: string,
	includeFailed: boolean,
	batch: WaitingCard[],
) {
	const selected = new Map(batch.map((card) => [card.id, card]));
	let live = waitingVersions(tx, includeFailed)
		.select(["import_destination_json", "replace_draft_hash"])
		.where("id", "in", [...selected.keys()])
		.orderBy("id");
	// SQLite already has the writer lock. Also lock against standalone Postgres updates.
	if (isPostgres(tx)) live = live.forUpdate();
	const current = (await live.execute()).filter((card) => {
		const old = selected.get(card.id);
		// A same-millisecond edit can leave updated_at unchanged.
		return (
			old?.image_rev === card.image_rev &&
			old.updated_at === card.updated_at &&
			old.draft_hash === card.draft_hash
		);
	});
	const ids = await enqueueReadBatch(tx, at, current);
	if (ids.length)
		await tx
			.updateTable("card")
			.set({ extraction_status: "pending", extraction_error: "", updated_at: at })
			.where("id", "in", ids)
			.execute();
	return ids;
}

// A snapshot needs a second connection for each write. Concurrent selections could
// otherwise fill the Postgres pool with readers waiting for each other to finish.
// Kysely shares one adapter across all plugin wrappers of the same database.
const activeBulkReads = new WeakSet<object>();

/** Pin eligibility on a separate reader. A high ID alone would admit older cards
 * that became ready later. Commit each page independently, including its jobs. */
export async function readWaitingCards(
	ctx: Pick<AppContext, "db" | "withSnapshot" | "now" | "events" | "config">,
	{ includeFailed }: { includeFailed: boolean },
): Promise<number> {
	const pool = ctx.db.getExecutor().adapter;
	if (activeBulkReads.has(pool))
		throw new AppError(
			"busy",
			"A request to read waiting cards is already in progress. Try again shortly.",
			{ details: { retryAfterSeconds: 3 } },
		);
	activeBulkReads.add(pool);
	try {
		return await ctx.withSnapshot(async (snapshot) => {
			const { total } = await waitingCards(snapshot, includeFailed)
				.select((eb) => eb.fn.countAll<number>().as("total"))
				.executeTakeFirstOrThrow();
			const versions = waitingVersions(snapshot, includeFailed);
			let queued = 0;
			let after = "";
			for (let offset = 0; offset < total; offset += READ_BATCH) {
				const page = await writeTransaction(ctx.db, async (tx) => {
					if (!after) await checkAiQuota({ ...ctx, db: tx }, Number(total));
					const batch = await versions
						.where("id", ">", after)
						.orderBy("id")
						.limit(READ_BATCH)
						.execute();
					const last = batch.at(-1);
					if (!last) return null;
					const ids = await queueWaitingBatch(tx, ctx.now().toISOString(), includeFailed, batch);
					return { ids, after: last.id };
				});
				if (!page) break;
				after = page.after;
				queued += page.ids.length;
				for (const cardId of page.ids) ctx.events.publish({ type: "card", cardId });
				if (page.ids.length) ctx.events.publish({ type: "job" });
			}
			return queued;
		});
	} finally {
		activeBulkReads.delete(pool);
	}
}
