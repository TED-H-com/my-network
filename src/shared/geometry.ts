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

export function intersectionOverUnion(a: Box, b: Box): number {
	const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
	const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
	if (width <= 0 || height <= 0) return 0;
	const intersection = width * height;
	return intersection / (a.width * a.height + b.width * b.height - intersection);
}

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

/** Pixel dimensions used by the perspective warp, before any clockwise turn. */
export function warpSize(quad: Quad, maxSide = 2400) {
	const size = quadOutputSize(quad);
	const scale = Math.min(1, maxSide / Math.max(size.width, size.height));
	return {
		width: Math.max(1, Math.round(size.width * scale)),
		height: Math.max(1, Math.round(size.height * scale)),
	};
}

/** Project the unit square onto a convex quad. The fourth corner fixes the perspective terms g,h. */
function squareToQuad([p, q, r, s]: Quad) {
	const dx = p.x - q.x + r.x - s.x;
	const dy = p.y - q.y + r.y - s.y;
	const det = (q.x - r.x) * (s.y - r.y) - (s.x - r.x) * (q.y - r.y);
	const g = (dx * (s.y - r.y) - dy * (s.x - r.x)) / det;
	const h = (dy * (q.x - r.x) - dx * (q.y - r.y)) / det;
	const a = q.x * (1 + g) - p.x;
	const b = s.x * (1 + h) - p.x;
	const d = q.y * (1 + g) - p.y;
	const e = s.y * (1 + h) - p.y;
	return {
		forward({ x, y }: Point): Point {
			const w = g * x + h * y + 1;
			return { x: (a * x + b * y + p.x) / w, y: (d * x + e * y + p.y) / w };
		},
		inverse({ x, y }: Point): Point {
			// Multiply through by w and solve the two linear equations for the square coordinates.
			const ax = a - g * x;
			const bx = b - h * x;
			const dy = d - g * y;
			const ey = e - h * y;
			const w = ax * ey - bx * dy;
			return {
				x: ((x - p.x) * ey - (y - p.y) * bx) / w,
				y: ((y - p.y) * ax - (x - p.x) * dy) / w,
			};
		},
	};
}

/** Map between two convex quads whose corners correspond in order. */
export function homography(from: Quad, to: Quad) {
	const { inverse } = squareToQuad(from);
	const { forward } = squareToQuad(to);
	return (point: Point) => forward(inverse(point));
}

interface Crop {
	quad: Quad;
	rotation: number;
}

/** Output corners in the order of the original quad, including the turn after flattening. */
function cropFrame({ quad, rotation }: Crop) {
	const size = warpSize(quad);
	const sideways = rotation === 90 || rotation === 270;
	const width = sideways ? size.height : size.width;
	const height = sideways ? size.width : size.height;
	const corners = fullFrameQuad(width, height);
	const turn = rotation / 90;
	return { width, height, corners: [...corners.slice(turn), ...corners.slice(0, turn)] as Quad };
}

/** Undo the old warp and turn, then project through the original image into the new crop. */
export function cropMapping(from: Crop, to: Crop) {
	const { width, height, corners } = cropFrame(to);
	const original = homography(cropFrame(from).corners, from.quad);
	const cropped = homography(to.quad, corners);
	const point = (p: Point) => cropped(original(p));
	/**
	 * The bounding box of the mapped corners in the new crop's coordinates, which may lie partly or
	 * wholly outside the new frame. Null when a corner cannot be mapped (it lies on the new crop's
	 * vanishing line).
	 */
	function bounds(box: Box): Box | null {
		const mapped = fullFrameQuad(box.width, box.height).map(({ x, y }) =>
			point({ x: x + box.x, y: y + box.y }),
		);
		const xs = mapped.map((p) => p.x);
		const ys = mapped.map((p) => p.y);
		const x = Math.min(...xs);
		const y = Math.min(...ys);
		const right = Math.max(...xs);
		const bottom = Math.max(...ys);
		if (![x, y, right, bottom].every(Number.isFinite) || right <= x || bottom <= y) return null;
		return { x, y, width: right - x, height: bottom - y };
	}
	/** The part of the mapped box inside the new frame, or null when none of it is. */
	function box(from: Box): Box | null {
		const all = bounds(from);
		if (all === null) return null;
		const x = Math.max(0, all.x);
		const y = Math.max(0, all.y);
		const right = Math.min(width, all.x + all.width);
		const bottom = Math.min(height, all.y + all.height);
		return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
	}
	return { point, box, bounds };
}
