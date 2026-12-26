import { describe, expect, it } from "vitest";
import {
	fullFrameQuad,
	isConvexQuad,
	orderQuad,
	type Point,
	quadArea,
	quadOutputSize,
	scaleQuad,
} from "./geometry.ts";

function rotate(points: Point[], degrees: number, cx: number, cy: number): Point[] {
	const rad = (degrees * Math.PI) / 180;
	return points.map((p) => ({
		x: cx + (p.x - cx) * Math.cos(rad) - (p.y - cy) * Math.sin(rad),
		y: cy + (p.x - cx) * Math.sin(rad) + (p.y - cy) * Math.cos(rad),
	}));
}

describe("orderQuad", () => {
	const card: Point[] = [
		{ x: 100, y: 100 },
		{ x: 460, y: 100 },
		{ x: 460, y: 300 },
		{ x: 100, y: 300 },
	];

	it("orders shuffled corners clockwise from top-left", () => {
		const shuffled = [card[2], card[0], card[3], card[1]] as Point[];
		expect(orderQuad(shuffled)).toEqual(card);
	});

	it.each([-40, -20, 10, 30, 44])("keeps neighbours adjacent at %i degrees", (degrees) => {
		const rotated = rotate(card, degrees, 280, 200);
		const shuffled = [rotated[3], rotated[1], rotated[0], rotated[2]] as Point[];
		const ordered = orderQuad(shuffled);
		expect(isConvexQuad(ordered)).toBe(true);
		expect(quadArea(ordered)).toBeCloseTo(360 * 200, 3);
		// Long edge first: the top edge of a landscape card stays the long one.
		const size = quadOutputSize(ordered);
		expect(size.width).toBeGreaterThan(size.height);
	});

	it("rejects anything but four points", () => {
		expect(() => orderQuad(card.slice(0, 3))).toThrow(RangeError);
	});
});

describe("quad helpers", () => {
	it("scales and measures", () => {
		const quad = fullFrameQuad(400, 200);
		expect(quadArea(quad)).toBe(80_000);
		expect(quadOutputSize(scaleQuad(quad, 2))).toEqual({ width: 800, height: 400 });
	});

	it("detects a bow-tie as non-convex", () => {
		expect(
			isConvexQuad([
				{ x: 0, y: 0 },
				{ x: 10, y: 10 },
				{ x: 10, y: 0 },
				{ x: 0, y: 10 },
			]),
		).toBe(false);
	});
});
