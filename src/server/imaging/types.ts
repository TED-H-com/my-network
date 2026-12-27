import type * as cv from "@techstark/opencv-js";
import type { Quad } from "../../shared/geometry.ts";

export type Mat = cv.Mat;
export type Cv = typeof cv;

export const CROP_METHODS = ["contour", "flood", "min-area-rect", "full-frame", "manual"] as const;
export type CropMethod = (typeof CROP_METHODS)[number];

/** Where the card is in a photo, and how sure the detector is. */
export interface QuadDetection {
	/**
	 * Card corners in pixels of the image as stored (upright, EXIF orientation already applied),
	 * ordered top-left, top-right, bottom-right, bottom-left.
	 */
	quad: Quad;
	/** Which stage of the cascade found it. `full-frame` means nothing card-like was found. */
	method: Exclude<CropMethod, "manual">;
	/** 0 to 1. Always 0 for `full-frame`, where the whole photo is kept untouched. */
	confidence: number;
}

export type QuarterTurn = 0 | 90 | 180 | 270;

export interface WarpOptions {
	/** Clockwise rotation applied after flattening, for cards photographed sideways. */
	rotation?: QuarterTurn;
	/** Cap on the longest side of the flattened card. Default 2400 px. */
	maxSide?: number;
}
