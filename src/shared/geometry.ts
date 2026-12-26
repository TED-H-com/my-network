import { z } from "zod";

export const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
export type Point = z.infer<typeof pointSchema>;

/**
 * Four corners of a card inside an image, in pixels of that image, ordered
 * top-left, top-right, bottom-right, bottom-left as the card should be read.
 */
export const quadSchema = z.tuple([pointSchema, pointSchema, pointSchema, pointSchema]);
export type Quad = z.infer<typeof quadSchema>;

export const boxSchema = z.object({
	x: z.number().finite(),
	y: z.number().finite(),
	width: z.number().finite().positive(),
	height: z.number().finite().positive(),
});
export type Box = z.infer<typeof boxSchema>;

export function fullFrameQuad(width: number, height: number): Quad {
	return [
		{ x: 0, y: 0 },
		{ x: width, y: 0 },
		{ x: width, y: height },
		{ x: 0, y: height },
	];
}

export function distance(a: Point, b: Point): number {
	return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Signed area by the shoelace formula; positive when the corners run clockwise in image space. */
export function quadSignedArea(quad: Quad): number {
	let sum = 0;
	for (let i = 0; i < 4; i++) {
		const a = quad[i as 0 | 1 | 2 | 3];
		const b = quad[((i + 1) % 4) as 0 | 1 | 2 | 3];
		sum += a.x * b.y - b.x * a.y;
	}
	return sum / 2;
}

export function quadArea(quad: Quad): number {
	return Math.abs(quadSignedArea(quad));
}

export function isConvexQuad(quad: Quad): boolean {
	let sign = 0;
	for (let i = 0; i < 4; i++) {
		const a = quad[i as 0 | 1 | 2 | 3];
		const b = quad[((i + 1) % 4) as 0 | 1 | 2 | 3];
		const c = quad[((i + 2) % 4) as 0 | 1 | 2 | 3];
		const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
		if (Math.abs(cross) < 1e-9) return false;
		const current = Math.sign(cross);
		if (sign === 0) sign = current;
		else if (current !== sign) return false;
	}
	return true;
}

/**
 * Orders four arbitrary corner points as top-left, top-right, bottom-right, bottom-left.
 *
 * Corners are sorted by angle around the centroid, which stays correct for cards rotated close to
 * 45°, where sorting by `y` then `x` swaps neighbours. The corner nearest the image origin among
 * the two candidates for "top-left" starts the cycle.
 */
export function orderQuad(points: readonly Point[]): Quad {
	if (points.length !== 4) throw new RangeError("orderQuad needs exactly four points");
	const cx = points.reduce((sum, p) => sum + p.x, 0) / 4;
	const cy = points.reduce((sum, p) => sum + p.y, 0) / 4;
	const byAngle = [...points].sort(
		(p, q) => Math.atan2(p.y - cy, p.x - cx) - Math.atan2(q.y - cy, q.x - cx),
	);
	// byAngle runs clockwise in image space (y grows downwards). Start at the corner with the
	// smallest x + y, which is the top-left of an upright or moderately rotated card.
	let start = 0;
	let best = Number.POSITIVE_INFINITY;
	byAngle.forEach((p, index) => {
		const score = p.x + p.y;
		if (score < best) {
			best = score;
			start = index;
		}
	});
	const at = (offset: number): Point => {
		const point = byAngle[(start + offset) % 4];
		if (point === undefined) throw new RangeError("orderQuad lost a point");
		return { x: point.x, y: point.y };
	};
	return [at(0), at(1), at(2), at(3)];
}

/** Scales a quad measured on a resized copy back to the coordinates of the original image. */
export function scaleQuad(quad: Quad, factorX: number, factorY: number = factorX): Quad {
	const scale = (p: Point): Point => ({ x: p.x * factorX, y: p.y * factorY });
	return [scale(quad[0]), scale(quad[1]), scale(quad[2]), scale(quad[3])];
}

/** Size of the flattened card implied by a quad: the mean of opposite edge lengths. */
export function quadOutputSize(quad: Quad): { width: number; height: number } {
	const width = (distance(quad[0], quad[1]) + distance(quad[3], quad[2])) / 2;
	const height = (distance(quad[0], quad[3]) + distance(quad[1], quad[2])) / 2;
	return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}
