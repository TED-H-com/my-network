import { describe, expect, it } from "vitest";
import {
	cropMapping,
	fullFrameQuad,
	homography,
	isConvexQuad,
	orderQuad,
	type Point,
	type Quad,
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

describe("crop mapping", () => {
	const frame = { quad: fullFrameQuad(200, 120), rotation: 0 };
	const trapezoid: Quad = [
		{ x: 0, y: 0 },
		{ x: 200, y: 0 },
		{ x: 150, y: 120 },
		{ x: 50, y: 120 },
	];
	function check(actual: Point, x: number, y: number) {
		expect(actual.x).toBeCloseTo(x, 8);
		expect(actual.y).toBeCloseTo(y, 8);
	}

	it("preserves points under an identity homography and crop", () => {
		const crop = { quad: trapezoid, rotation: 270 };
		const point = { x: 70, y: 48 };
		check(homography(trapezoid, trapezoid)(point), 70, 48);
		check(cropMapping(crop, crop).point(point), 70, 48);
	});

	it.each([
		[90, 105, 32],
		[180, 168, 105],
		[270, 15, 168],
	] as const)("maps points through a clockwise turn of %i degrees", (rotation, x, y) => {
		const turned = { ...frame, rotation };
		check(cropMapping(frame, turned).point({ x: 32, y: 15 }), x, y);
		check(cropMapping(turned, frame).point({ x, y }), 32, 15);
	});

	it("flattens a trapezoid using its diagonal intersection and edge lengths", () => {
		// Diagonals cross at (100,80), the centre of the flattened 150 by 130 card.
		const map = cropMapping(frame, { quad: trapezoid, rotation: 0 });
		check(map.point({ x: 100, y: 80 }), 75, 65);
		check(map.point({ x: 200 / 3, y: 80 }), 37.5, 65);
		check(map.point(trapezoid[2]), 150, 130);
	});

	it("round trips between two perspective crops with different turns", () => {
		const old = { quad: trapezoid, rotation: 90 };
		const next = {
			quad: orderQuad([
				{ x: 10, y: 8 },
				{ x: 180, y: 2 },
				{ x: 192, y: 110 },
				{ x: 20, y: 95 },
			]),
			rotation: 180,
		};
		const forward = cropMapping(old, next);
		const back = cropMapping(next, old);
		for (const point of [
			{ x: 24, y: 40 },
			{ x: 75, y: 96 },
			{ x: 105, y: 18 },
		])
			check(back.point(forward.point(point)), point.x, point.y);
	});

	it("clips boxes to the scaled warp and skips boxes entirely outside it", () => {
		const map = cropMapping(
			{ quad: fullFrameQuad(6000, 3000), rotation: 0 },
			{ quad: fullFrameQuad(3000, 1500), rotation: 90 },
		);
		expect(map.box({ x: 1190, y: 590, width: 40, height: 40 })).toEqual({
			x: 0,
			y: 2380,
			width: 20,
			height: 20,
		});
		expect(map.box({ x: 1400, y: 700, width: 40, height: 40 })).toBeNull();
	});

	it("still places a box cut out of the new crop in its coordinates, outside the frame", () => {
		const map = cropMapping(
			{ quad: fullFrameQuad(6000, 3000), rotation: 0 },
			{ quad: fullFrameQuad(3000, 1500), rotation: 90 },
		);
		const outside = map.bounds({ x: 1400, y: 700, width: 40, height: 40 });
		if (outside === null) throw new Error("Expected a mapped box");
		check(outside, -280, 2800);
		expect(outside.width).toBeCloseTo(80, 8);
		expect(outside.height).toBeCloseTo(80, 8);
		// Partly inside: the bounds keep the whole box, the frame keeps the visible part.
		const partly = map.bounds({ x: 1190, y: 590, width: 40, height: 40 });
		if (partly === null) throw new Error("Expected a mapped box");
		check(partly, -60, 2380);
		// And back: the old crop gets the box it had.
		const back = cropMapping(
			{ quad: fullFrameQuad(3000, 1500), rotation: 90 },
			{ quad: fullFrameQuad(6000, 3000), rotation: 0 },
		).bounds(outside);
		if (back === null) throw new Error("Expected a mapped box");
		check(back, 1400, 700);
		expect(back.width).toBeCloseTo(40, 8);
	});
});
