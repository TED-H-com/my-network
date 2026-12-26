import { AppError } from "../../shared/errors.ts";
import type { Point } from "../../shared/geometry.ts";
import type { FaceLandmarks } from "./types.ts";

export const ALIGNED_SIDE = 112;
export const TEMPLATE: FaceLandmarks = [
	{ x: 38.2946, y: 51.6963 },
	{ x: 73.5318, y: 51.5014 },
	{ x: 56.0252, y: 71.7366 },
	{ x: 41.5493, y: 92.3655 },
	{ x: 70.7299, y: 92.2041 },
];

export interface RGBImage {
	data: Uint8Array;
	width: number;
	height: number;
}

function centroid(points: readonly Point[]): Point {
	let x = 0;
	let y = 0;
	for (const p of points) {
		x += p.x;
		y += p.y;
	}
	return { x: x / points.length, y: y / points.length };
}

/** Least-squares fit of (x,y) -> (ax - by + tx, bx + ay + ty), without reflection. */
export function similarityTransform(source: readonly Point[], target: readonly Point[]) {
	if (source.length < 2 || source.length !== target.length) {
		throw new AppError("bad_request", "Need at least two corresponding point pairs");
	}
	const from = centroid(source);
	const to = centroid(target);
	let dot = 0;
	let cross = 0;
	let energy = 0;
	for (const [i, p] of source.entries()) {
		const q = target[i] as Point;
		const x = p.x - from.x;
		const y = p.y - from.y;
		const u = q.x - to.x;
		const v = q.y - to.y;
		dot += x * u + y * v;
		cross += x * v - y * u;
		energy += x * x + y * y;
	}
	const a = dot / energy;
	const b = cross / energy;
	const determinant = a * a + b * b;
	if (!Number.isFinite(determinant) || determinant === 0) {
		throw new AppError("bad_request", "Cannot align degenerate face landmarks");
	}
	return { a, b, tx: to.x - a * from.x + b * from.y, ty: to.y - b * from.x - a * from.y };
}

export interface Footprint {
	/** The part of the image the aligned square is drawn from, with a margin, in whole pixels. */
	left: number;
	top: number;
	width: number;
	height: number;
	/** Aligned pixels per image pixel. A tenth means the face is ten times larger than SFace reads it. */
	scale: number;
}

/**
 * Where in the image the aligned square comes from. Null when the landmarks put it wholly outside
 * the image, which means they belong to another picture.
 */
export function alignedFootprint(
	landmarks: FaceLandmarks,
	width: number,
	height: number,
): Footprint | null {
	const { a, b, tx, ty } = similarityTransform(landmarks, TEMPLATE);
	const det = a * a + b * b;
	const scale = Math.sqrt(det);
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	const last = ALIGNED_SIDE - 1;
	for (const [col, row] of [
		[0, 0],
		[last, 0],
		[0, last],
		[last, last],
	] as const) {
		const u = col - tx;
		const v = row - ty;
		const x = (a * u + b * v) / det;
		const y = (a * v - b * u) / det;
		minX = Math.min(minX, x);
		minY = Math.min(minY, y);
		maxX = Math.max(maxX, x);
		maxY = Math.max(maxY, y);
	}
	// Room for the resampling kernel when the region is reduced before sampling.
	const margin = 2 / scale;
	const left = Math.max(0, Math.floor(minX - margin));
	const top = Math.max(0, Math.floor(minY - margin));
	const right = Math.min(width, Math.ceil(maxX + margin) + 1);
	const bottom = Math.min(height, Math.ceil(maxY + margin) + 1);
	if (right <= left || bottom <= top) return null;
	return { left, top, width: right - left, height: bottom - top, scale };
}

/** Sample the inverse transform directly into SFace's three RGB planes. */
export function alignFace(
	{ data, width, height }: RGBImage,
	landmarks: FaceLandmarks,
): Float32Array {
	if (width < 1 || height < 1 || data.length !== width * height * 3) {
		throw new AppError("bad_request", "Invalid RGB image dimensions");
	}
	const { a, b, tx, ty } = similarityTransform(landmarks, TEMPLATE);
	const det = a * a + b * b;
	const plane = ALIGNED_SIDE ** 2;
	const result = new Float32Array(plane * 3);
	for (let row = 0; row < ALIGNED_SIDE; row++) {
		for (let col = 0; col < ALIGNED_SIDE; col++) {
			const u = col - tx;
			const v = row - ty;
			const x = Math.max(0, Math.min(width - 1, (a * u + b * v) / det));
			const y = Math.max(0, Math.min(height - 1, (a * v - b * u) / det));
			const left = Math.floor(x);
			const top = Math.floor(y);
			const dx = x - left;
			const dy = y - top;
			const offset = 3 * (top * width + left);
			const right = left + 1 < width ? 3 : 0;
			const down = top + 1 < height ? 3 * width : 0;
			for (let c = 0; c < 3; c++) {
				const i = offset + c;
				const upper = (1 - dx) * (data[i] as number) + dx * (data[i + right] as number);
				const lower =
					(1 - dx) * (data[i + down] as number) + dx * (data[i + down + right] as number);
				result[c * plane + row * ALIGNED_SIDE + col] = (1 - dy) * upper + dy * lower;
			}
		}
	}
	return result;
}
