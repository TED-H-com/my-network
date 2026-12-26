import type { Box, Point } from "../../shared/geometry.ts";
import type { EncodedImage } from "../imaging/normalize.ts";

/** Five landmarks in YuNet order: right eye, left eye, nose tip, right mouth corner, left mouth corner. */
export type FaceLandmarks = [Point, Point, Point, Point, Point];

export interface DetectedFace {
	/** Face box in pixels of the image as stored (upright). */
	box: Box;
	landmarks: FaceLandmarks;
	/** Detector confidence, 0 to 1. */
	score: number;
}

export interface DetectOptions {
	/** Faces below this confidence are dropped. Default 0.8. */
	minScore?: number;
	/** Keep at most this many faces, highest confidence first. Default 20. */
	maxFaces?: number;
	/**
	 * Faces whose box is narrower or shorter than this many pixels are dropped. Default
	 * `MIN_FACE_SIDE`: below it the embedding no longer resembles the same face at full size.
	 */
	minSide?: number;
}

/**
 * Smallest face worth comparing, in pixels. Measured on the fixture portraits scaled down: at 48 px
 * every same-person pair still matched, at 40 px and 32 px one of 54 did not, at 24 px five did not.
 */
export const MIN_FACE_SIDE = 40;

/** Length of an SFace embedding. */
export const EMBEDDING_SIZE = 128;

/**
 * Finds faces and turns each into a 128-number embedding. Two photos of the same person give
 * embeddings with a high cosine similarity. Everything runs on this machine; no image leaves it.
 */
export interface FaceEngine {
	/** Identifies the models, stored with every embedding so a model change is detectable. */
	readonly model: string;
	detect(image: Uint8Array, options?: DetectOptions): Promise<DetectedFace[]>;
	/** L2-normalised embedding of one detected face. */
	embed(image: Uint8Array, face: DetectedFace): Promise<Float32Array>;
	/** Square crop around the face with a margin, for avatars and confirmation prompts. */
	crop(image: Uint8Array, face: DetectedFace, size?: number): Promise<EncodedImage>;
	close(): Promise<void>;
}
