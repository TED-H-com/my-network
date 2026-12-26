import { describe, expect, it } from "vitest";
import { alignedFootprint, alignFace, similarityTransform, TEMPLATE } from "./align.ts";
import type { FaceLandmarks } from "./types.ts";

describe("five point alignment", () => {
	it("recovers rotation, uniform scale and translation", () => {
		const angle = 0.72;
		const a = 2.5 * Math.cos(angle);
		const b = 2.5 * Math.sin(angle);
		const target = TEMPLATE.map(({ x, y }) => ({ x: a * x - b * y + 41, y: b * x + a * y - 19 }));
		const fit = similarityTransform(TEMPLATE, target);
		expect(fit.a).toBeCloseTo(a, 6);
		expect(fit.b).toBeCloseTo(b, 6);
		expect(fit.tx).toBeCloseTo(41, 6);
		expect(fit.ty).toBeCloseTo(-19, 6);
	});

	it("maps the template to itself", () => {
		expect(similarityTransform(TEMPLATE, TEMPLATE)).toEqual({ a: 1, b: 0, tx: 0, ty: 0 });
	});

	it("rejects unmatched or coincident points", () => {
		expect(() => similarityTransform(TEMPLATE, TEMPLATE.slice(1))).toThrow(/pairs/);
		expect(() => similarityTransform([TEMPLATE[0], TEMPLATE[0]], TEMPLATE.slice(0, 2))).toThrow(
			/degenerate/,
		);
	});

	it("moves five red marks in a rotated, scaled image to within a pixel of the template", () => {
		const width = 240;
		const data = Buffer.alloc(width * 200 * 3);
		const points = TEMPLATE.map(({ x, y }) => ({
			x: 225.5 - 2 * y,
			y: 10.5 + 2 * x,
		})) as FaceLandmarks;
		for (const { x, y } of points) {
			const offset = 3 * (Math.round(y) * width + Math.round(x));
			data[offset] = 255;
		}
		const result = alignFace({ data, width, height: 200 }, points);
		const red = result.subarray(0, 112 * 112);
		const marks = [...red.keys()].filter((i) => (red[i] as number) > 0);
		expect(marks).toHaveLength(5);
		for (const point of TEMPLATE) {
			const distances = marks.map((i) =>
				Math.hypot((i % 112) - point.x, Math.floor(i / 112) - point.y),
			);
			expect(Math.min(...distances)).toBeLessThan(1);
		}
		expect(result.subarray(112 * 112).every((x) => x === 0)).toBe(true);
	});

	it("says where the aligned square comes from and how much smaller it is drawn", () => {
		// A face ten times the aligned size. Its square runs from 300.5 to 1410.5 across and from
		// 200.5 to 1310.5 down; the margin is two aligned pixels, twenty here.
		const big = TEMPLATE.map(({ x, y }) => ({
			x: 300.5 + 10 * x,
			y: 200.5 + 10 * y,
		})) as FaceLandmarks;
		const region = alignedFootprint(big, 4000, 3000);
		expect(region?.scale).toBeCloseTo(0.1, 9);
		expect(region).toMatchObject({ left: 280, top: 180, width: 1152, height: 1152 });
		// The image ends before the square does: the region stops with it.
		expect(alignedFootprint(big, 1000, 800)).toMatchObject({
			left: 280,
			top: 180,
			width: 720,
			height: 620,
		});
		// A face already at the aligned size is taken as it is.
		expect(alignedFootprint(TEMPLATE, 112, 112)).toEqual({
			left: 0,
			top: 0,
			width: 112,
			height: 112,
			scale: 1,
		});
		// Landmarks of some other picture.
		expect(alignedFootprint(big, 250, 150)).toBeNull();
		const before = TEMPLATE.map(({ x, y }) => ({ x: x - 500, y: y - 500 })) as FaceLandmarks;
		expect(alignedFootprint(before, 112, 112)).toBeNull();
	});

	it("interpolates all four neighbours in RGB order and replicates each border", () => {
		const data = Buffer.from([0, 10, 20, 100, 110, 120, 40, 50, 60, 60, 70, 80]);
		const points = TEMPLATE.map(({ x, y }) => ({ x: x - 50.5, y: y - 50.5 })) as FaceLandmarks;
		const out = alignFace({ width: 2, height: 2, data }, points);
		const pixel = (x: number, y: number) => [0, 1, 2].map((c) => out[c * 112 * 112 + y * 112 + x]);
		expect(pixel(51, 51)).toEqual([50, 60, 70]);
		expect(pixel(0, 0)).toEqual([0, 10, 20]);
		expect(pixel(111, 0)).toEqual([100, 110, 120]);
		expect(pixel(0, 111)).toEqual([40, 50, 60]);
		expect(pixel(111, 111)).toEqual([60, 70, 80]);
		expect(out.every(Number.isFinite)).toBe(true);
	});
});
