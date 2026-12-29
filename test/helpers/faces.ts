import sharp from "sharp";
import { expect } from "vitest";
import { saveBlob } from "../../src/server/blobs/blobs.ts";
import type { AppContext } from "../../src/server/context.ts";
import { type CardCrop, embeddingToBytes, matchFace } from "../../src/server/domain/faces.ts";
import { reviewPayload } from "../../src/server/domain/review.ts";
import { readSetting } from "../../src/server/domain/settings.ts";
import { type DetectedFace, EMBEDDING_SIZE, type FaceEngine } from "../../src/server/face/types.ts";
import type { EncodedImage } from "../../src/server/imaging/normalize.ts";
import { newId } from "../../src/shared/ids.ts";

export const TEST_FACE_MODEL = "test-model";

/**
 * A unit vector built from a few weighted axes. Two vectors on the same axis have similarity 1,
 * on different axes 0, and a mixture gives a known value in between, so matching logic can be
 * tested without running a neural network.
 */
export function embedding(weights: Record<number, number>): Float32Array {
	const vector = new Float32Array(EMBEDDING_SIZE);
	for (const [axis, weight] of Object.entries(weights)) vector[Number(axis)] = weight;
	const norm = Math.hypot(...vector);
	return norm === 0 ? vector : vector.map((value) => value / norm);
}

/** Use the stored front as a full-frame crop for tests that scan without the pictures worker. */
export async function frontCrop(ctx: AppContext, cardId: string): Promise<CardCrop> {
	const { id, sha, rev } = await ctx.db
		.selectFrom("card_image")
		.innerJoin("card", "card.id", "card_image.card_id")
		.select(["card_image.id", "card_image.original_sha as sha", "card.image_rev as rev"])
		.where("card.id", "=", cardId)
		.where("card_image.side", "=", "front")
		.executeTakeFirstOrThrow();
	await ctx.db.updateTable("card_image").set({ cropped_sha: sha }).where("id", "=", id).execute();
	return { id, sha, rev, bytes: await ctx.blobs.get(sha) };
}

/** Stores a small real image as a portrait photo and returns its id. */
export async function insertPhoto(
	ctx: AppContext,
	options: {
		personId?: string | null;
		cardId?: string | null;
		shade?: number;
		/** Which engine has looked at the photo. Default: the test engine. Empty: none yet. */
		facesModel?: string;
	} = {},
): Promise<string> {
	const shade = options.shade ?? Math.floor(Math.random() * 255);
	const bytes = await sharp({
		create: { width: 64, height: 64, channels: 3, background: { r: shade, g: 120, b: 200 } },
	})
		.jpeg()
		.toBuffer();
	const sha = await saveBlob(ctx, ctx.db, { bytes, mime: "image/jpeg", width: 64, height: 64 });
	const id = newId();
	await ctx.db
		.insertInto("person_photo")
		.values({
			id,
			person_id: options.personId ?? null,
			card_id: options.cardId ?? null,
			original_sha: sha,
			thumb_sha: sha,
			width: 64,
			height: 64,
			faces_model: options.facesModel ?? TEST_FACE_MODEL,
			created_at: ctx.now().toISOString(),
		})
		.execute();
	return id;
}

/** Stores a face with the given embedding, optionally already confirmed as a person. */
export async function insertFace(
	ctx: AppContext,
	vector: Float32Array,
	options: { personId?: string | null; photoId?: string; model?: string } = {},
): Promise<string> {
	const photoId =
		options.photoId ?? (await insertPhoto(ctx, { personId: options.personId ?? null }));
	const photo = await ctx.db
		.selectFrom("person_photo")
		.select("thumb_sha")
		.where("id", "=", photoId)
		.executeTakeFirstOrThrow();
	const id = newId();
	const at = ctx.now().toISOString();
	await ctx.db
		.insertInto("face")
		.values({
			id,
			person_photo_id: photoId,
			card_image_id: null,
			box_json: JSON.stringify({ x: 8, y: 8, width: 40, height: 40 }),
			landmarks_json: "[]",
			score: 0.99,
			embedding: embeddingToBytes(vector),
			model: options.model ?? TEST_FACE_MODEL,
			crop_sha: photo.thumb_sha,
			person_id: options.personId ?? null,
			assigned_at: options.personId == null ? null : at,
			created_at: at,
		})
		.execute();
	return id;
}

export interface ScriptedFace {
	vector: Float32Array;
	score?: number;
	/** Side of the square face box in pixels; larger faces are listed first by find-by-face. */
	size?: number;
	x?: number;
	y?: number;
}

/**
 * A face engine that "sees" what the test tells it to. It stands in for the neural networks only:
 * storage, matching and the owner's decisions around it are the real code. Each call to `detect`
 * consumes the next scripted image; an image nobody scripted shows no face.
 */
export class ScriptedFaceEngine implements FaceEngine {
	model = TEST_FACE_MODEL;
	private readonly queue: ScriptedFace[][] = [];
	private readonly vectors = new WeakMap<DetectedFace, Float32Array>();
	closed = false;

	/** What the next image shown to the engine contains. */
	next(...faces: ScriptedFace[]): void {
		this.queue.push(faces);
	}

	async detect(): Promise<DetectedFace[]> {
		const faces = this.queue.shift() ?? [];
		return faces.map((face, index) => {
			const size = face.size ?? 40;
			const x = face.x ?? 4 + index * 2;
			const y = face.y ?? 4;
			const point = (dx: number, dy: number) => ({ x: x + size * dx, y: y + size * dy });
			const detected: DetectedFace = {
				box: { x, y, width: size, height: size },
				landmarks: [
					point(0.3, 0.4),
					point(0.7, 0.4),
					point(0.5, 0.6),
					point(0.35, 0.8),
					point(0.65, 0.8),
				],
				score: face.score ?? 0.99,
			};
			this.vectors.set(detected, face.vector);
			return detected;
		});
	}

	async embed(_image: Uint8Array, face: DetectedFace): Promise<Float32Array> {
		const vector = this.vectors.get(face);
		if (vector === undefined) throw new Error("embed() was given a face detect() did not return");
		return vector;
	}

	async crop(_image: Uint8Array, face: DetectedFace, size = 32): Promise<EncodedImage> {
		// A crop unique to the face, so every face gets its own blob.
		const shade = Math.round(face.box.x * 7 + face.score * 100) % 255;
		const bytes = await sharp({
			create: { width: size, height: size, channels: 3, background: { r: shade, g: 80, b: 80 } },
		})
			.jpeg()
			.toBuffer();
		return { bytes, mime: "image/jpeg", width: size, height: size };
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}

/** A real, decodable photo for the upload paths. */
export async function photoBytes(shade = 128): Promise<Buffer> {
	return sharp({
		create: { width: 96, height: 128, channels: 3, background: { r: shade, g: 160, b: 140 } },
	})
		.jpeg()
		.toBuffer();
}

// Check persisted Review independently of refresh, including the strong cutoff and rank.
export async function expectOpenFaceMatches(ctx: AppContext) {
	const rows = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "face_match")
		.where("status", "=", "open")
		.execute();
	if (!rows.length) return;
	const { strongThreshold } = await readSetting(ctx.db, "face");
	for (const row of rows) {
		const { faceId, candidates } = reviewPayload(row, "face_match");
		const expected = (await matchFace(ctx.db, faceId))
			.filter((c) => c.similarity >= strongThreshold)
			.map(({ personId, similarity }) => ({ personId, similarity }));
		expect(expected.length, row.subject_key).toBeGreaterThan(0);
		expect(candidates, row.subject_key).toEqual(expected);
	}
}

export async function checkFaceStep<T>(ctx: AppContext, step: Promise<T>) {
	const result = await step;
	await expectOpenFaceMatches(ctx);
	return result;
}
