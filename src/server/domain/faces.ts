import type { FaceUnassign } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { boxSchema, intersectionOverUnion } from "../../shared/geometry.ts";
import { newId } from "../../shared/ids.ts";
import type { Face, PersonPhoto } from "../../shared/model.ts";
import { faceMatchPayloadSchema, reviewSubject } from "../../shared/review.ts";
import type { FaceState } from "../../shared/vocab.ts";
import { saveBlob } from "../blobs/blobs.ts";
import type { AppContext } from "../context.ts";
import type { FaceTable, Queryable, ReviewItemTable } from "../db/schema.ts";
import { groupBy, inChunks } from "../db/util.ts";
import { type DetectedFace, EMBEDDING_SIZE, type FaceEngine } from "../face/types.ts";
import { makeThumbnail, normalizePhoto } from "../imaging/normalize.ts";
import { recordChange } from "./changelog.ts";
import { advancePeople, nextUpdatedAt } from "./edit-version.ts";
import { facesWithPicture, unmatchedFaces } from "./face-status.ts";
import { selectFaces, toFace } from "./people-read.ts";
import {
	closeReviewItems,
	closeReviewRow,
	compareFaceMatches,
	type FaceSource,
	openReviewItem,
	type ReviewChange,
	reviewPayload,
	updateReviewRow,
} from "./review.ts";
import { faceSettingsSchema, readSetting } from "./settings.ts";

/**
 * Faces link cards to people: a face found in a photo is compared with the faces the owner has
 * already confirmed, and the people it resembles are offered. Whose face it is stays the owner's
 * decision every time; nothing here assigns a face because it looks similar.
 */

// ---------------------------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------------------------

/** Little-endian float32 bytes, the storage form of an embedding on both backends. */
export function embeddingToBytes(vector: Float32Array): Buffer {
	if (vector.length !== EMBEDDING_SIZE) {
		throw new AppError("internal", `A face embedding must have ${EMBEDDING_SIZE} numbers`);
	}
	const bytes = Buffer.alloc(vector.length * 4);
	for (const [index, value] of vector.entries()) bytes.writeFloatLE(value, index * 4);
	return bytes;
}

export function bytesToEmbedding(bytes: Uint8Array): Float32Array {
	if (bytes.byteLength !== EMBEDDING_SIZE * 4) {
		throw new AppError("internal", "A stored face embedding has the wrong length");
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const vector = new Float32Array(EMBEDDING_SIZE);
	for (let index = 0; index < EMBEDDING_SIZE; index++) {
		vector[index] = view.getFloat32(index * 4, true);
	}
	return vector;
}

/** Cosine similarity. Embeddings are stored L2-normalised, but this does not rely on it. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let index = 0; index < a.length; index++) {
		const x = a[index] ?? 0;
		const y = b[index] ?? 0;
		dot += x * y;
		normA += x * x;
		normB += y * y;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / Math.sqrt(normA * normB);
}

// ---------------------------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------------------------

export interface FaceCandidate {
	personId: string;
	/** Best cosine similarity among the person's confirmed faces, 0 to 1. */
	similarity: number;
	/** The confirmed face that matched best, to show next to the new one. */
	faceId: string;
}

export interface MatchOptions {
	/** Only faces embedded by the same model are comparable. */
	model: string;
	threshold: number;
	limit?: number;
	/** People the owner already said this face is not. */
	excludePersonIds?: ReadonlySet<string>;
}

/**
 * People whose confirmed faces resemble an embedding, best first. Every confirmed face is
 * compared: a few thousand 128-number vectors take a few milliseconds, and nothing approximate
 * stands between the owner and a possible match.
 */
export async function matchEmbedding(
	db: Queryable,
	embedding: Float32Array,
	options: MatchOptions,
): Promise<FaceCandidate[]> {
	const confirmed = await confirmedFaces(db, [options.model]);
	return scoreFaces(confirmed, embedding, options).candidates;
}

// Load and decode once per refresh, even when many questions share a model.
async function confirmedFaces(db: Queryable, models: string[]) {
	const rows = await db
		.selectFrom("face")
		.innerJoin("person", "person.id", "face.person_id")
		.select(["face.id", "person.id as personId", "face.embedding", "face.model"])
		.where("face.model", "in", models)
		.where("person.status", "=", "active")
		.orderBy("face.id")
		.execute();
	return groupBy(
		rows
			.filter((row) => row.embedding.byteLength === EMBEDDING_SIZE * 4)
			.map((row) => ({ ...row, embedding: bytesToEmbedding(row.embedding) })),
		(row) => row.model,
	);
}

function scoreFaces(
	confirmed: Awaited<ReturnType<typeof confirmedFaces>>,
	embedding: Float32Array,
	options: MatchOptions,
) {
	const best = new Map<string, FaceCandidate>();
	const sources: FaceSource[] = [];
	for (const { id, personId, embedding: reference } of confirmed.get(options.model) ?? []) {
		if (options.excludePersonIds?.has(personId)) continue;
		const similarity = cosineSimilarity(embedding, reference);
		if (similarity < options.threshold) continue;
		sources.push({ personId, similarity, evidenceFaceId: id });
		const current = best.get(personId);
		if (current === undefined || similarity > current.similarity) {
			best.set(personId, { personId, similarity, faceId: id });
		}
	}
	return {
		candidates: [...best.values()].sort(compareFaceMatches).slice(0, options.limit ?? 5),
		sources,
	};
}

async function loadFace(db: Queryable, faceId: string): Promise<FaceTable> {
	const row = await db.selectFrom("face").selectAll().where("id", "=", faceId).executeTakeFirst();
	if (row === undefined) throw new AppError("not_found", "Face not found");
	return row;
}

async function prepareMatches(db: Queryable, ids: string[]) {
	const faces = await inChunks(ids, (part) =>
		facesWithPicture(db)
			.selectAll("face")
			.select((eb) =>
				eb.fn.coalesce("person_photo.faces_model", "card_image.faces_model").as("scanned"),
			)
			.where("face.id", "in", part)
			.execute(),
	);
	const probes = new Map(faces.map((face) => [face.id, face]));
	const rejected = groupBy(
		await inChunks(ids, (part) =>
			db
				.selectFrom("face_rejection")
				.select(["face_id", "person_id"])
				.where("face_id", "in", part)
				.execute(),
		),
		(row) => row.face_id,
	);
	function probe(faceId: string) {
		const face = probes.get(faceId);
		if (!face) throw new AppError("not_found", "Face not found");
		return face;
	}
	const { suggestThreshold, strongThreshold } = await readSetting(db, "face");
	const confirmed = await confirmedFaces(db, [...new Set(faces.map((face) => face.model)), ""]);
	function match(face: (typeof faces)[number]) {
		// A missed confirmation must not serve as an old-model probe for its own card.
		if (face.scanned !== face.model) return { candidates: [], sources: [] };
		return scoreFaces(confirmed, bytesToEmbedding(face.embedding), {
			model: face.model,
			threshold: suggestThreshold,
			excludePersonIds: new Set(rejected.get(face.id)?.map((row) => row.person_id)),
		});
	}
	return { probes, probe, match, strongThreshold };
}

/** People a stored face may be, leaving out those the owner has ruled out for it. */
export async function matchFace(db: Queryable, faceId: string): Promise<FaceCandidate[]> {
	const { probe, match } = await prepareMatches(db, [faceId]);
	return match(probe(faceId)).candidates;
}

/**
 * Best face similarity per person over several new faces, for the duplicate check of a card:
 * "this card's portrait looks like someone you already have".
 */
export async function faceMatchesForFaces(
	db: Queryable,
	faceIds: readonly string[],
): Promise<Map<string, number>> {
	const best = new Map<string, number>();
	for (const faceId of faceIds) {
		for (const candidate of await matchFace(db, faceId)) {
			const current = best.get(candidate.personId) ?? 0;
			if (candidate.similarity > current) best.set(candidate.personId, candidate.similarity);
		}
	}
	return best;
}

/** The card a face was captured with: the card it is printed on, or the one its photo was taken with. */
async function cardOfFace(
	db: Queryable,
	face: Pick<FaceTable, "card_image_id" | "person_photo_id">,
): Promise<string | null> {
	if (face.card_image_id !== null) {
		const image = await db
			.selectFrom("card_image")
			.select("card_id")
			.where("id", "=", face.card_image_id)
			.executeTakeFirst();
		return image?.card_id ?? null;
	}
	if (face.person_photo_id !== null) {
		const photo = await db
			.selectFrom("person_photo")
			.select("card_id")
			.where("id", "=", face.person_photo_id)
			.executeTakeFirst();
		return photo?.card_id ?? null;
	}
	return null;
}

const DEFAULT_STRONG_THRESHOLD = faceSettingsSchema.parse({}).strongThreshold;
const NO_CANDIDATES = { reason: "no_candidates" };
const RESCAN_RESOLUTION = { reason: "face_rescan" };

/**
 * Asks the owner whose face this is, when it strongly resembles someone stored and nobody has
 * claimed it. The question names only those people. A milder resemblance is not worth a question
 * of its own; it is returned all the same, for whoever is looking at the face.
 *
 * A question the owner already answered is not asked again, unless `reopenFor` names a person
 * who has become a candidate since, a rescan changes the evidence or a rejection leaves other matches.
 */
export async function suggestForFace(
	db: Queryable,
	at: string,
	faceId: string,
	subject: {
		cardId?: string | null;
		reopenFor?: string;
		rejected?: string[];
		question?: ReviewItemTable | undefined;
		rescan?: boolean;
		batch?: Awaited<ReturnType<typeof prepareMatches>>;
		changes?: ReviewChange[] | undefined;
	} = {},
): Promise<FaceCandidate[]> {
	const { probe, match, strongThreshold } = subject.batch ?? (await prepareMatches(db, [faceId]));
	const face = probe(faceId);
	if (face.person_id !== null) return [];
	const subjectKey = reviewSubject.faceMatch(faceId);
	const { candidates, sources } = match(face);
	const strong = candidates.filter((candidate) => candidate.similarity >= strongThreshold);
	if (strong.length === 0) {
		const resolution = subject.rejected ? { rejected: subject.rejected } : NO_CANDIDATES;
		if (subject.question) await closeReviewRow(db, at, subject.question, "dismissed", resolution);
		else await closeReviewItems(db, at, { subjectKey }, "dismissed", resolution);
		return candidates;
	}
	let reopen = subject.rejected !== undefined;
	if (subject.rescan || strong.some((candidate) => candidate.personId === subject.reopenFor)) {
		const earlier = await db
			.selectFrom("review_item")
			.select(["payload_json", "resolution_json"])
			.where("subject_key", "=", subjectKey)
			.executeTakeFirst();
		const offered =
			earlier === undefined
				? undefined
				: faceMatchPayloadSchema.safeParse(JSON.parse(earlier.payload_json)).data;
		// A rescan can withdraw a question until the matching confirmation is scanned later.
		// Respect an owner's dismissal unless a new person is now worth asking about.
		reopen =
			earlier?.resolution_json === JSON.stringify(RESCAN_RESOLUTION) ||
			strong.some(
				({ personId }) =>
					(subject.rescan || personId === subject.reopenFor) &&
					offered?.candidates.every((entry) => entry.personId !== personId),
			);
	}
	// Keep the lower strong scores for the displayed people as well. A later
	// erasure may remove the winning face but leave a different one of theirs.
	const shown = new Set(strong.map((c) => c.personId));
	const faceSources = sources
		.filter((s) => shown.has(s.personId) && s.similarity >= strongThreshold)
		.sort(compareFaceMatches);
	const payload = {
		faceId,
		candidates: strong.map(({ personId, similarity }) => ({ personId, similarity })),
	};
	if (subject.question) {
		const before = subject.question;
		const after = {
			person_id: before.person_id,
			subject_key: before.subject_key,
			payload_json: JSON.stringify({ ...payload, candidateSources: faceSources }),
		};
		if (before.payload_json !== after.payload_json) {
			await updateReviewRow(db, before, after);
			subject.changes?.push({ before, after });
		}
	} else {
		const cardId = subject.cardId ?? (await cardOfFace(db, face));
		await openReviewItem(
			db,
			at,
			{ kind: "face_match", subjectKey, cardId, payload, faceSources },
			{ reopen },
		);
	}
	return candidates;
}

// A rejection copied or removed by a merge can hide both endpoints, and a
// person just outside the five best can enter on a split. Include every open
// question and automatic withdrawal, never an owner's answer.
export async function refreshFaceQuestions(db: Queryable, at: string, changes?: ReviewChange[]) {
	const rows = await db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "face_match")
		.where((eb) =>
			eb.or([eb("status", "=", "open"), eb("resolution_json", "=", JSON.stringify(NO_CANDIDATES))]),
		)
		.execute();
	if (!rows.length) return;
	const questions = rows.map((row) => ({ row, faceId: reviewPayload(row, "face_match").faceId }));
	const batch = await prepareMatches(
		db,
		questions.map((q) => q.faceId),
	);
	for (const { row, faceId } of questions) {
		if (!batch.probes.has(faceId)) continue;
		await suggestForFace(db, at, faceId, {
			batch,
			question: row.status === "open" ? row : undefined,
			changes,
		});
	}
}

/**
 * A newly confirmed face is new evidence. Every face nobody has claimed that strongly resembles
 * it is put to the owner: this is how a second card, photographed with the same person, finds its
 * way to the person the first card belongs to. Returns the faces that were asked about.
 */
async function askAboutLookalikes(
	db: Queryable,
	at: string,
	confirmed: FaceTable,
	personId: string,
	rescan?: { drafts: Set<string>; unclaimedIds: string[] },
): Promise<string[]> {
	if (confirmed.embedding.byteLength !== EMBEDDING_SIZE * 4) return [];
	const { strongThreshold } = await readSetting(db, "face");
	const reference = bytesToEmbedding(confirmed.embedding);
	const unclaimed = await db
		.selectFrom("face")
		.select(["id", "embedding", "card_image_id", "person_photo_id"])
		.where("person_id", "is", null)
		.where("model", "=", confirmed.model)
		// Asked in the order the faces were found, whatever order the database reads them in:
		// the questions are listed by when they were asked.
		.orderBy("id")
		.execute();
	const eligible: string[] = [];
	for (const row of unclaimed) {
		if (row.id === confirmed.id || row.embedding.byteLength !== EMBEDDING_SIZE * 4) continue;
		if (cosineSimilarity(reference, bytesToEmbedding(row.embedding)) < strongThreshold) continue;
		if (rescan) {
			if (rescan.unclaimedIds.includes(row.id)) continue;
			const cardId = await cardOfFace(db, row);
			if (cardId !== null && (await isDraft(db, cardId))) {
				rescan.drafts.add(cardId);
				continue;
			}
		}
		eligible.push(row.id);
	}
	if (!eligible.length) return [];
	const batch = await prepareMatches(db, eligible);
	const asked: string[] = [];
	for (const id of eligible) {
		const candidates = await suggestForFace(db, at, id, { reopenFor: personId, batch });
		// Not asked when the owner has already said this face is not this person.
		if (candidates.some((candidate) => candidate.personId === personId)) asked.push(id);
	}
	return asked;
}

// ---------------------------------------------------------------------------------------------
// The owner's decisions
// ---------------------------------------------------------------------------------------------

interface Change {
	actor: string;
	groupId?: string;
}

async function clearOwnerAvatar(db: Queryable, personId: string, faceId: string) {
	await db
		.updateTable("person")
		.set({ avatar_face_id: null })
		.where("id", "=", personId)
		.where("avatar_face_id", "=", faceId)
		.execute();
}

/** "This face is this person." Also files the photo it came from under that person. */
export async function assignFace(
	db: Queryable,
	at: string,
	faceId: string,
	personId: string,
	change: Change & { personAlreadyUpdated?: boolean; question?: ReviewItemTable },
): Promise<void> {
	const face = await loadFace(db, faceId);
	const person = await db
		.selectFrom("person")
		.select("status")
		.where("id", "=", personId)
		.executeTakeFirst();
	if (person === undefined) throw new AppError("not_found", "Person not found");
	if (person.status === "merged") {
		throw new AppError("conflict", "This person was merged into another one");
	}
	if (face.person_id !== personId) {
		await db
			.updateTable("face")
			.set({ person_id: personId, assigned_at: at })
			.where("id", "=", faceId)
			.execute();
		await db
			.deleteFrom("face_rejection")
			.where("face_id", "=", faceId)
			.where("person_id", "=", personId)
			.execute();
		if (face.person_photo_id !== null) {
			// A portrait nobody is filed under yet becomes this person's photo.
			await db
				.updateTable("person_photo")
				.set({ person_id: personId })
				.where("id", "=", face.person_photo_id)
				.where("person_id", "is", null)
				.execute();
		}
		const changed = change.personAlreadyUpdated ? [] : [personId];
		if (face.person_id !== null) {
			await clearOwnerAvatar(db, face.person_id, faceId);
			changed.push(face.person_id);
		}
		await advancePeople(db, at, changed);
		await recordChange(db, at, {
			groupId: change.groupId ?? newId(),
			actor: change.actor,
			entityType: "face",
			entityId: faceId,
			action: "assign",
			before: { personId: face.person_id },
			after: { personId },
		});
	}
	if (change.question) await closeReviewRow(db, at, change.question, "resolved", { personId });
	else
		await closeReviewItems(db, at, { subjectKey: reviewSubject.faceMatch(faceId) }, "resolved", {
			personId,
		});
	if (face.person_id !== personId) await askAboutLookalikes(db, at, face, personId);
}

/** Takes back "this face is this person". The face and its photo stay stored. */
export async function unassignFace(
	db: Queryable,
	at: string,
	faceId: string,
	change: Change,
	expectedPersonId?: string,
): Promise<void> {
	const face = await loadFace(db, faceId);
	if (expectedPersonId !== undefined && face.person_id !== expectedPersonId) {
		throw new AppError("conflict", "This face is no longer confirmed as that person");
	}
	if (face.person_id === null) return;
	const result = await db
		.updateTable("face")
		.set({ person_id: null, assigned_at: null })
		.where("id", "=", faceId)
		.where("person_id", "=", face.person_id)
		.executeTakeFirst();
	if (!result.numUpdatedRows) throw new AppError("conflict", "The face assignment changed");
	await clearOwnerAvatar(db, face.person_id, faceId);
	await refreshFaceQuestions(db, at);
	await advancePeople(db, at, [face.person_id]);
	await recordChange(db, at, {
		groupId: change.groupId ?? newId(),
		actor: change.actor,
		entityType: "face",
		entityId: faceId,
		action: "unassign",
		before: { personId: face.person_id },
		after: { personId: null },
	});
}

/** "This face is none of these people." They are not offered for this face again. */
export async function rejectFace(
	db: Queryable,
	at: string,
	faceId: string,
	personIds: readonly string[],
	change?: Change,
	question?: ReviewItemTable,
): Promise<FaceCandidate[]> {
	await loadFace(db, faceId);
	const rejected = [...new Set(personIds)];
	for (const personId of rejected) {
		await db
			.insertInto("face_rejection")
			.values({ face_id: faceId, person_id: personId, created_at: at })
			.onConflict((conflict) =>
				conflict
					.columns(["face_id", "person_id"])
					.doUpdateSet({ copied_by_merge: null, created_at: at })
					.where("face_rejection.copied_by_merge", "is not", null),
			)
			.execute();
	}
	if (change) {
		await recordChange(db, at, {
			groupId: change.groupId ?? newId(),
			actor: change.actor,
			entityType: "face",
			entityId: faceId,
			action: "reject",
			after: { personIds: rejected },
		});
	}
	return suggestForFace(db, at, faceId, { rejected, question });
}

/** Chooses which confirmed face is shown as the person's avatar. Null goes back to automatic. */
export async function setAvatar(
	ctx: Pick<AppContext, "db" | "now">,
	personId: string,
	faceId: string | null,
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const person = await tx
			.selectFrom("person")
			.select(["status", "avatar_face_id", "updated_at"])
			.where("id", "=", personId)
			.executeTakeFirst();
		if (person === undefined) throw new AppError("not_found", "Person not found");
		if (faceId !== null) {
			const face = await loadFace(tx, faceId);
			if (face.person_id !== personId) {
				throw new AppError("bad_request", "That face is not confirmed as this person");
			}
		}
		await tx
			.updateTable("person")
			.set({ avatar_face_id: faceId, updated_at: nextUpdatedAt(at, person.updated_at) })
			.where("id", "=", personId)
			.execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "person",
			entityId: personId,
			action: "avatar",
			before: { avatarFaceId: person.avatar_face_id },
			after: { avatarFaceId: faceId },
		});
	});
}

// ---------------------------------------------------------------------------------------------
// Photos in, faces out
// ---------------------------------------------------------------------------------------------

interface PreparedFace {
	detected: DetectedFace;
	embedding: Float32Array;
	cropSha: string;
}

type PriorFace = Pick<
	FaceTable,
	"id" | "person_id" | "box_json" | "model" | "crop_sha" | "embedding"
>;
type RefreshDraft = (db: Queryable, at: string, cardId: string) => Promise<unknown>;
export interface CardCrop {
	id: string;
	sha: string;
	rev: number;
	bytes: Uint8Array;
}

type Picture =
	{ kind: "person_photo"; id: string } | ({ kind: "card_image" } & Omit<CardCrop, "bytes">);

/** Reserve the best overlaps first, including unclaimed faces. Ties follow id and detector order. */
async function matchDetections(
	tx: Queryable,
	previous: PriorFace[],
	faces: PreparedFace[],
	model: string,
) {
	const used = new Set<string>();
	const matches = new Map<PreparedFace, PriorFace>();
	const pairs: { old: PriorFace; face: PreparedFace; score: number }[] = [];
	function takeBest() {
		for (const { old, face } of pairs.sort((a, b) => b.score - a.score)) {
			if (used.has(old.id) || matches.has(face)) continue;
			used.add(old.id);
			matches.set(face, old);
		}
		pairs.length = 0;
	}
	for (const old of previous) {
		const box = boxSchema.safeParse(JSON.parse(old.box_json));
		if (!box.success) continue;
		for (const face of faces) {
			const score = intersectionOverUnion(box.data, face.detected.box);
			// Half the union tolerates detector drift without accepting a glancing overlap.
			if (score >= 0.5) pairs.push({ old, face, score });
		}
	}
	takeBest();

	// A changed crop can shift the detector's box. Only compare embeddings from the same model.
	const claims = previous.filter(
		(old) =>
			old.person_id !== null &&
			old.model === model &&
			!used.has(old.id) &&
			old.embedding.byteLength === EMBEDDING_SIZE * 4,
	);
	if (claims.length && matches.size < faces.length) {
		const { strongThreshold } = await readSetting(tx, "face");
		const threshold = Math.max(strongThreshold, DEFAULT_STRONG_THRESHOLD);
		for (const old of claims) {
			const reference = bytesToEmbedding(old.embedding);
			for (const face of faces) {
				if (matches.has(face)) continue;
				const score = cosineSimilarity(reference, face.embedding);
				if (score >= threshold) pairs.push({ old, face, score });
			}
		}
		takeBest();
	}
	return { matches, used };
}

/** Claim the scan with a conditional write. A concurrent scan waits, then sees the new marker. */
async function markScanned(db: Queryable, picture: Picture, model: string) {
	if (picture.kind === "person_photo") {
		return db
			.updateTable("person_photo")
			.set({ faces_model: model })
			.where("id", "=", picture.id)
			.where("faces_model", "!=", model)
			.returning(["person_id", "card_id"])
			.executeTakeFirst();
	}
	const image = await db
		.updateTable("card_image")
		.set({ faces_model: model })
		.where("id", "=", picture.id)
		.where("faces_model", "!=", model)
		// A turn can change the crop at the same revision. An outline edit can do the reverse.
		.where("cropped_sha", "=", picture.sha)
		.where(({ exists, selectFrom }) =>
			exists(
				selectFrom("card")
					.select("id")
					.whereRef("card.id", "=", "card_image.card_id")
					.where("image_rev", "=", picture.rev),
			),
		)
		.returning("card_id")
		.executeTakeFirst();
	return image && { ...image, person_id: null };
}

/** Replace the detector's findings while leaving ownership and rejection rows intact. */
async function storeDetections(
	tx: Queryable,
	at: string,
	picture: Picture,
	model: string,
	prepared: PreparedFace[],
	change: Required<Change>,
) {
	const printed = picture.kind === "card_image";
	const people = new Set<string>();
	const column = printed ? "card_image_id" : "person_photo_id";
	const previous = await tx
		.selectFrom("face")
		.select(["id", "person_id", "box_json", "model", "crop_sha", "embedding"])
		.where(column, "=", picture.id)
		.orderBy("id")
		.execute();
	const { matches, used } = await matchDetections(tx, previous, prepared, model);
	const discarded = [];
	for (const row of previous) {
		if (row.person_id !== null) {
			people.add(row.person_id);
			continue;
		}
		await closeReviewItems(
			tx,
			at,
			{ subjectKey: reviewSubject.faceMatch(row.id) },
			"dismissed",
			RESCAN_RESOLUTION,
		);
		if (!used.has(row.id)) {
			await tx.deleteFrom("face").where("id", "=", row.id).where("person_id", "is", null).execute();
			discarded.push(row);
		}
	}
	await clearAvatarsForRemovedFaces(tx, at, discarded);

	const faceIds: string[] = [];
	const unclaimedIds: string[] = [];
	const refreshed: FaceTable[] = [];
	for (const face of prepared) {
		const old = matches.get(face);
		const values = {
			box_json: JSON.stringify(face.detected.box),
			landmarks_json: JSON.stringify(face.detected.landmarks),
			score: face.detected.score,
			embedding: embeddingToBytes(face.embedding),
			model,
			crop_sha: face.cropSha,
		};
		if (old) {
			const updated = await tx
				.updateTable("face")
				.set(values)
				.where("id", "=", old.id)
				.returningAll()
				.executeTakeFirstOrThrow();
			faceIds.push(old.id);
			if (updated.person_id === null) {
				unclaimedIds.push(old.id);
				continue;
			}
			refreshed.push(updated);
			await recordChange(tx, at, {
				...change,
				entityType: "face",
				entityId: old.id,
				action: "reembed",
				before: { model: old.model, cropSha: old.crop_sha },
				after: { model, cropSha: values.crop_sha },
			});
		} else {
			const id = newId();
			await tx
				.insertInto("face")
				.values({
					...values,
					id,
					person_photo_id: printed ? null : picture.id,
					card_image_id: printed ? picture.id : null,
					person_id: null,
					assigned_at: null,
					created_at: at,
				})
				.execute();
			faceIds.push(id);
			unclaimedIds.push(id);
		}
	}

	return { faceIds, unclaimedIds, refreshed, people, hadFaces: previous.length > 0 };
}

async function scanPicture(
	ctx: PhotoContext,
	engine: FaceEngine,
	picture: Picture,
	image: Uint8Array,
	actor: string,
	refreshDraft?: RefreshDraft,
): Promise<PhotoScan> {
	const model = engine.model;
	const printed = picture.kind === "card_image";
	const prepared: PreparedFace[] = [];
	for (const detected of await engine.detect(image)) {
		// A weak detection on a card is more likely a logo or pattern.
		if (printed && detected.score < 0.9) continue;
		const embedding = await engine.embed(image, detected);
		const crop = await engine.crop(image, detected);
		prepared.push({ detected, embedding, cropSha: await saveBlob(ctx, ctx.db, crop) });
	}
	const at = ctx.now().toISOString();
	const scan = await ctx.db.transaction().execute(async (tx) => {
		const source = await markScanned(tx, picture, model);
		if (!source) return;
		const cardId = source.card_id;
		const change = { actor, groupId: newId() };
		const { faceIds, unclaimedIds, refreshed, people, hadFaces } = await storeDetections(
			tx,
			at,
			picture,
			model,
			prepared,
			change,
		);
		const drafts = new Set<string>();

		// A single remaining detection beside a missed confirmation is not a solo portrait.
		const only = people.size === 0 && unclaimedIds.length === 1 ? unclaimedIds[0] : undefined;
		if (
			source.person_id !== null &&
			only !== undefined &&
			!(await tx
				.selectFrom("face_rejection")
				.select("face_id")
				.where("face_id", "=", only)
				.where("person_id", "=", source.person_id)
				.executeTakeFirst())
		) {
			await assignFace(tx, at, only, source.person_id, change);
			if (refreshDraft) people.add(source.person_id);
		}
		const draft = cardId !== null && (await isDraft(tx, cardId));
		if (draft) drafts.add(cardId);
		const suggestions: PhotoResult["suggestions"] = [];
		for (const faceId of unclaimedIds) {
			const candidates = draft
				? await candidatesOfUnclaimed(tx, faceId)
				: await suggestForFace(tx, at, faceId, { cardId, rescan: hadFaces });
			if (candidates.length) suggestions.push({ faceId, candidates });
		}
		// Earlier pictures in a backfill may have had no current confirmations to compare with.
		for (const updated of refreshed) {
			if (updated.person_id !== null)
				await askAboutLookalikes(tx, at, updated, updated.person_id, { drafts, unclaimedIds });
		}
		if (refreshDraft) {
			for (const id of drafts) await refreshDraft(tx, at, id);
		}
		// Uploads and imports already publish their own first-scan notifications.
		return {
			faceIds,
			suggestions,
			cardId,
			people,
			notify: hadFaces || (faceIds.length > 0 && (printed || refreshDraft !== undefined)),
		};
	});
	if (!scan) return { faceIds: [], suggestions: [] };
	for (const personId of scan.people) ctx.events.publish({ type: "person", personId });
	if (scan.notify) {
		if (scan.cardId !== null) ctx.events.publish({ type: "card", cardId: scan.cardId });
		ctx.events.publish({ type: "review" });
	}
	return { faceIds: scan.faceIds, suggestions: scan.suggestions };
}

async function isDraft(db: Queryable, cardId: string) {
	const card = await db
		.selectFrom("card")
		.select("status")
		.where("id", "=", cardId)
		.executeTakeFirst();
	return card?.status === "draft";
}

export interface NewPhotoInput {
	bytes: Uint8Array;
	/** The person this is a photo of, when the owner already said so. */
	personId: string | null;
	/** The card it was taken with, when it comes from the capture flow. */
	cardId: string | null;
}

export interface PhotoResult {
	photo: PersonPhoto;
	/** For each face nobody has claimed: who it may be. */
	suggestions: Array<{ faceId: string; candidates: FaceCandidate[] }>;
}

type PhotoContext = Pick<AppContext, "db" | "blobs" | "now" | "faces" | "events">;

/** Why there is no face engine, said so that the owner knows what to do about it. */
const NO_ENGINE: Record<Exclude<FaceState, "ready">, string> = {
	off: "Face features are switched off on this installation (MYNETWORK_FACE_MODELS=off).",
	missing:
		"The face models are not installed. Install them from the settings page, or run `mynetwork models fetch`.",
	downloading: "The face models are still being downloaded. Try again in a moment.",
	failed:
		"The face models could not be loaded. The settings page says why; `mynetwork models fetch` installs them again.",
};

function requireEngine(ctx: Pick<AppContext, "faces" | "faceModels">): FaceEngine {
	const engine = ctx.faces;
	if (engine !== null) return engine;
	const { state } = ctx.faceModels.status();
	throw new AppError("not_configured", NO_ENGINE[state === "ready" ? "missing" : state], {
		details: { faceModels: state },
	});
}

/** A photo whose bytes are stored. No record refers to them until `insertPersonPhoto`. */
export interface StoredPhoto {
	originalSha: string;
	thumbSha: string;
	width: number;
	height: number;
}

/** Normalises a photo and stores its bytes and its preview. Fails for a file that is no image. */
export async function storePhotoBlobs(
	ctx: Pick<AppContext, "db" | "blobs" | "now">,
	bytes: Uint8Array,
): Promise<StoredPhoto> {
	const original = await normalizePhoto(bytes);
	const thumb = await makeThumbnail(original.bytes);
	return {
		originalSha: await saveBlob(ctx, ctx.db, original),
		thumbSha: await saveBlob(ctx, ctx.db, thumb),
		width: original.width,
		height: original.height,
	};
}

/** Records a stored photo. The faces in it are found afterwards, by `scanPersonPhoto`. */
export async function insertPersonPhoto(
	db: Queryable,
	at: string,
	stored: StoredPhoto,
	owner: { personId: string | null; cardId: string | null },
): Promise<string> {
	const photoId = newId();
	await db
		.insertInto("person_photo")
		.values({
			id: photoId,
			person_id: owner.personId,
			card_id: owner.cardId,
			original_sha: stored.originalSha,
			thumb_sha: stored.thumbSha,
			width: stored.width,
			height: stored.height,
			faces_model: "",
			created_at: at,
		})
		.execute();
	return photoId;
}

/**
 * Stores a photo of a person without looking at it yet. This is all a capture does while the
 * phone waits: nothing slow and nothing that can fail for reasons of its own stands between the
 * owner and a saved photo. `scanPersonPhoto` finds the faces afterwards.
 */
export async function storePersonPhoto(
	ctx: Pick<AppContext, "db" | "blobs" | "now">,
	input: NewPhotoInput,
): Promise<string> {
	const stored = await storePhotoBlobs(ctx, input.bytes);
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		if (input.personId !== null) {
			const person = await tx
				.selectFrom("person")
				.select("status")
				.where("id", "=", input.personId)
				.executeTakeFirst();
			if (person === undefined) throw new AppError("not_found", "Person not found");
			if (person.status === "merged") {
				throw new AppError("conflict", "This person was merged into another one");
			}
		}
		if (input.cardId !== null) {
			const card = await tx
				.selectFrom("card")
				.select("id")
				.where("id", "=", input.cardId)
				.executeTakeFirst();
			if (card === undefined) throw new AppError("not_found", "Card not found");
		}
		return insertPersonPhoto(tx, at, stored, { personId: input.personId, cardId: input.cardId });
	});
}

export interface PhotoScan {
	/** Faces this scan stored. Empty when the photo had been looked at before. */
	faceIds: string[];
	/** For each of those that nobody has claimed: who it may be. */
	suggestions: PhotoResult["suggestions"];
}

/**
 * Finds the faces in a stored photo, once per face model: a photo the current models have looked
 * at is left alone, so this can be called again after a restart or a failed attempt.
 *
 * When the photo belongs to a person and shows exactly one face, that face is theirs: the owner
 * said so by choosing the photo. With several faces, or with no person given, every face stays
 * unclaimed and the people it resembles are offered instead.
 */
export async function scanPersonPhoto(
	ctx: PhotoContext,
	photoId: string,
	actor: string,
	refreshDraft?: RefreshDraft,
): Promise<PhotoScan> {
	const engine = ctx.faces;
	const photo = await ctx.db
		.selectFrom("person_photo")
		.select(["original_sha", "faces_model"])
		.where("id", "=", photoId)
		.executeTakeFirst();
	if (photo === undefined) throw new AppError("not_found", "Photo not found");
	if (engine === null || photo.faces_model === engine.model)
		return { faceIds: [], suggestions: [] };
	return scanPicture(
		ctx,
		engine,
		{ kind: "person_photo", id: photoId },
		await ctx.blobs.get(photo.original_sha),
		actor,
		refreshDraft,
	);
}

/** People a face nobody has claimed may be. Looks only; asks the owner nothing. */
async function candidatesOfUnclaimed(db: Queryable, faceId: string): Promise<FaceCandidate[]> {
	const face = await loadFace(db, faceId);
	return face.person_id === null ? matchFace(db, faceId) : [];
}

/** Stores a photo of a person and the faces in it. */
export async function addPersonPhoto(
	ctx: PhotoContext,
	input: NewPhotoInput,
	actor: string,
): Promise<PhotoResult> {
	const photoId = await storePersonPhoto(ctx, input);
	const { suggestions } = await scanPersonPhoto(ctx, photoId, actor);
	return { photo: await getPersonPhoto(ctx.db, photoId), suggestions };
}

export async function getPersonPhoto(db: Queryable, photoId: string): Promise<PersonPhoto> {
	const photo = await db
		.selectFrom("person_photo")
		.selectAll()
		.where("id", "=", photoId)
		.executeTakeFirst();
	if (photo === undefined) throw new AppError("not_found", "Photo not found");
	// In the order they were found, as `loadPersonDetails` lists them.
	const faces = await selectFaces(db)
		.where("person_photo_id", "=", photoId)
		.orderBy("id")
		.execute();
	return {
		id: photo.id,
		personId: photo.person_id,
		cardId: photo.card_id,
		originalSha: photo.original_sha,
		thumbSha: photo.thumb_sha,
		width: photo.width,
		height: photo.height,
		createdAt: photo.created_at,
		faces: faces.map(toFace),
	};
}

/** Photos and faces that belong to a card's capture: its portrait photos and printed portraits. */
export async function getCardFaces(
	db: Queryable,
	cardId: string,
): Promise<{ photos: PersonPhoto[]; printed: Face[] }> {
	const photos = await db
		.selectFrom("person_photo")
		.select("id")
		.where("card_id", "=", cardId)
		.orderBy("id")
		.execute();
	const printed = await selectFaces(db)
		.where(
			"card_image_id",
			"in",
			db.selectFrom("card_image").select("card_image.id").where("card_image.card_id", "=", cardId),
		)
		.orderBy("id")
		.execute();
	return {
		photos: await Promise.all(photos.map((photo) => getPersonPhoto(db, photo.id))),
		printed: printed.map(toFace),
	};
}

/** Looks for printed portraits once per card picture and model. */
export async function detectCardImageFaces(
	ctx: PhotoContext,
	{ bytes, ...crop }: CardCrop,
	refreshDraft?: RefreshDraft,
): Promise<string[]> {
	const engine = ctx.faces;
	if (engine === null) return [];
	const current = await ctx.db
		.selectFrom("card_image")
		.select("faces_model")
		.where("id", "=", crop.id)
		.executeTakeFirst();
	if (!current || current.faces_model === engine.model) return [];
	const picture: Picture = { kind: "card_image", ...crop };
	return (await scanPicture(ctx, engine, picture, bytes, "job", refreshDraft)).faceIds;
}

export interface FaceSearchResult {
	faces: Array<{
		box: DetectedFace["box"];
		score: number;
		candidates: FaceCandidate[];
	}>;
}

/**
 * "Who is this?" — compares the faces in a photo with everyone stored. The photo is not kept.
 */
export async function findByFace(
	ctx: Pick<AppContext, "db" | "faces" | "faceModels">,
	bytes: Uint8Array,
): Promise<FaceSearchResult> {
	const engine = requireEngine(ctx);
	const image = await normalizePhoto(bytes);
	const { suggestThreshold } = await readSetting(ctx.db, "face");
	const faces: FaceSearchResult["faces"] = [];
	for (const detected of await engine.detect(image.bytes)) {
		const embedding = await engine.embed(image.bytes, detected);
		faces.push({
			box: detected.box,
			score: detected.score,
			candidates: await matchEmbedding(ctx.db, embedding, {
				model: engine.model,
				threshold: suggestThreshold,
				limit: 5,
			}),
		});
	}
	// The largest face is most likely the one the owner means.
	faces.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
	return { faces };
}

/** A face can belong to someone other than the picture owner. Older choices can name it too. */
export async function clearAvatarsForRemovedFaces(
	db: Queryable,
	at: string,
	faces: readonly Pick<FaceTable, "id" | "person_id">[],
	alsoChanged: readonly string[] = [],
) {
	const cleared = await inChunks(
		faces.map((face) => face.id),
		(part) =>
			db
				.updateTable("person")
				.set({ avatar_face_id: null })
				.where("avatar_face_id", "in", part)
				.returning("id")
				.execute(),
	);
	const owners = faces.map((face) => face.person_id).filter((id) => id !== null);
	await advancePeople(db, at, [...alsoChanged, ...owners, ...cleared.map((row) => row.id)]);
}

/** Removes a portrait photo and its faces. Image bytes are swept later with other unused blobs. */
export async function deletePersonPhoto(
	ctx: Pick<AppContext, "db" | "now">,
	photoId: string,
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const photo = await tx
			.selectFrom("person_photo")
			.selectAll()
			.where("id", "=", photoId)
			.executeTakeFirst();
		if (photo === undefined) throw new AppError("not_found", "Photo not found");
		const faces = await tx
			.selectFrom("face")
			.select(["id", "person_id"])
			.where("person_photo_id", "=", photoId)
			.execute();
		await clearAvatarsForRemovedFaces(
			tx,
			at,
			faces,
			photo.person_id === null ? [] : [photo.person_id],
		);
		for (const { id: faceId } of faces) {
			await closeReviewItems(tx, at, { subjectKey: reviewSubject.faceMatch(faceId) }, "dismissed", {
				reason: "photo_deleted",
			});
		}
		// Faces and their rejections cascade with the photo.
		await tx.deleteFrom("person_photo").where("id", "=", photoId).execute();
		await refreshFaceQuestions(tx, at);
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "face",
			entityId: photoId,
			action: "delete_photo",
			before: {
				personId: photo.person_id,
				cardId: photo.card_id,
				originalSha: photo.original_sha,
				faces: faces.map((face) => ({ id: face.id, personId: face.person_id })),
			},
		});
	});
}

type FaceDecision =
	| { action: "assign"; personId: string }
	| ({ action: "unassign" } & FaceUnassign)
	| { action: "reject"; personIds: readonly string[] };

/** Apply a decision and refresh any affected draft together. Return the remaining face matches. */
export async function applyFaceDecision(
	ctx: Pick<AppContext, "db" | "now" | "events">,
	faceId: string,
	decision: FaceDecision,
	actor: string,
	refreshDraft?: RefreshDraft,
): Promise<FaceCandidate[]> {
	const at = ctx.now().toISOString();
	const change = { actor, groupId: newId() };
	const { previous, cardId, candidates } = await ctx.db.transaction().execute(async (tx) => {
		const face = await loadFace(tx, faceId);
		const previous = face.person_id;
		let candidates: FaceCandidate[] = [];
		switch (decision.action) {
			case "assign":
				// Keep both decisions in the change log for an explicit move.
				if (previous !== null && previous !== decision.personId) {
					await unassignFace(tx, at, faceId, change);
				}
				await assignFace(tx, at, faceId, decision.personId, change);
				break;
			case "unassign":
				await unassignFace(tx, at, faceId, change, decision.rejectPersonId);
				if (decision.rejectPersonId !== undefined) {
					candidates = await rejectFace(tx, at, faceId, [decision.rejectPersonId], change);
				}
				break;
			case "reject": {
				const personIds = [...new Set(decision.personIds)];
				if (personIds.length === 0) throw new AppError("bad_request", "Choose a person to reject");
				if (previous !== null && personIds.includes(previous)) {
					throw new AppError(
						"conflict",
						"Unassign this face before rejecting its confirmed person",
					);
				}
				const people = await inChunks(personIds, (ids) =>
					tx.selectFrom("person").select("id").where("id", "in", ids).execute(),
				);
				if (people.length !== personIds.length) throw new AppError("not_found", "Person not found");
				candidates = await rejectFace(tx, at, faceId, personIds, change);
				break;
			}
		}
		const cardId = await cardOfFace(tx, face);
		if (cardId !== null && refreshDraft) await refreshDraft(tx, at, cardId);
		return { previous, cardId, candidates };
	});
	if (previous !== null) ctx.events.publish({ type: "person", personId: previous });
	if (decision.action === "assign" && decision.personId !== previous) {
		ctx.events.publish({ type: "person", personId: decision.personId });
	}
	if (cardId !== null) ctx.events.publish({ type: "card", cardId });
	ctx.events.publish({ type: "review" });
	return candidates;
}

/** Only the owner can discard an old confirmation. Recheck the list in the delete itself. */
export async function removeUnmatchedFace(ctx: AppContext, faceId: string, actor: string) {
	const model = ctx.faces?.model;
	if (!model) throw new AppError("not_configured", "Face models are not loaded");
	const at = ctx.now().toISOString();
	const { personId, cardId } = await ctx.db.transaction().execute(async (tx) => {
		const face = await tx
			.deleteFrom("face")
			.where("id", "=", faceId)
			.where("id", "in", unmatchedFaces(tx, model).select("face.id"))
			.returningAll()
			.executeTakeFirst();
		if (!face || face.person_id === null) {
			throw new AppError("conflict", "This face is no longer unmatched");
		}
		const personId = face.person_id;
		await clearAvatarsForRemovedFaces(tx, at, [face]);
		await refreshFaceQuestions(tx, at);
		await closeReviewItems(tx, at, { subjectKey: reviewSubject.faceMatch(face.id) }, "dismissed", {
			reason: "face_deleted",
		});
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "face",
			entityId: faceId,
			action: "delete_unmatched",
			before: {
				personId,
				model: face.model,
				cropSha: face.crop_sha,
				personPhotoId: face.person_photo_id,
				cardImageId: face.card_image_id,
			},
		});
		return { personId, cardId: await cardOfFace(tx, face) };
	});
	ctx.events.publish({ type: "person", personId });
	if (cardId !== null) ctx.events.publish({ type: "card", cardId });
	ctx.events.publish({ type: "review" });
	ctx.events.publish({ type: "system" });
	return cardId;
}

/** Faces that were found in the photos of one card: its portrait photos and the card itself. */
export async function faceIdsOfCard(db: Queryable, cardId: string): Promise<Set<string>> {
	const fromPhotos = await db
		.selectFrom("face")
		.innerJoin("person_photo", "person_photo.id", "face.person_photo_id")
		.select("face.id as id")
		.where("person_photo.card_id", "=", cardId)
		.execute();
	const fromImages = await db
		.selectFrom("face")
		.innerJoin("card_image", "card_image.id", "face.card_image_id")
		.select("face.id as id")
		.where("card_image.card_id", "=", cardId)
		.execute();
	return new Set([...fromPhotos, ...fromImages].map((row) => row.id));
}
