import sharp from "sharp";
import { afterAll, expect, it } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { fullFrameQuad } from "../../shared/geometry.ts";
import { detectWith } from "./detect.ts";
import { createImagingWorker } from "./worker.ts";

const worker = createImagingWorker();
afterAll(() => worker.close());

// Same rounded luminance as the grey desk. Only the colour pass sees these edges.
const lowContrast = "#8e7980";

async function detectShape(path: string, fill: string, width = 400, height = 300) {
	const desk = await renderTestCard({
		width,
		height,
		background: "#808080",
		lines: [],
		format: "png",
	});
	const shape = Buffer.from(
		`<svg width="${width}" height="${height}"><path d="${path}" fill="${fill}"/></svg>`,
	);
	const image = await sharp(desk)
		.composite([{ input: shape }])
		.png()
		.toBuffer();
	return detectWith(worker, image);
}

it.each([
	{
		reason: "the outline exceeds 95% of the frame",
		path: "M3 3H797V597H3Z",
		fill: "white",
		width: 800,
		height: 600,
	},
	{
		reason: "the rectangle is too elongated",
		path: "M50 90h300v120H50Z",
		fill: lowContrast,
	},
	{
		reason: "a parallelogram is too skewed",
		path: "M30 90H270L370 210H130Z",
		fill: "white",
	},
	{
		reason: "a deep notch spoils the hull fit",
		path: "M60 60H340V240H60V185H170V115H60Z",
		fill: lowContrast,
	},
	// The notch weakens only the left edge. Clipping all four corners instead
	// leaves each edge above 40% support but their mean below 72%.
	{
		reason: "one side lacks edge support",
		path: "M60 60H340V240H60V224H80V76H60Z",
		fill: lowContrast,
	},
	{
		reason: "clipped corners lower mean support",
		path: "M105 60H295L340 105V195L295 240H105L60 195V105Z",
		fill: lowContrast,
	},
])("keeps the entire photo when $reason", async ({ path, fill, width = 400, height = 300 }) => {
	expect(await detectShape(path, fill, width, height)).toEqual({
		method: "full-frame",
		quad: fullFrameQuad(width, height),
		confidence: 0,
	});
});

it.each([
	{ other: "a triangle", path: "M40 160H360L100 280Z" },
	{ other: "a concave four-point contour", path: "M40 160H360L135 205L40 280Z" },
	{ other: "a larger but less confident card", path: "M80 160h270v120H80Z" },
])("selects the stronger rectangular contour beside $other", async ({ path }) => {
	const result = await detectShape(`M20 20H210V135H20Z${path}`, "white");
	expect(result).toEqual({
		method: "contour",
		quad: [
			{ x: 19, y: 19 },
			{ x: 210, y: 19 },
			{ x: 210, y: 135 },
			{ x: 19, y: 135 },
		],
		confidence: expect.closeTo(0.927926, 6),
	});
});

it("prefers the flood outline over its bounding rectangle when the recessed side still has support", async () => {
	const result = await detectShape("M60 60H340V240H60V200H80V100H60Z", lowContrast);
	expect(result).toEqual({
		method: "flood",
		quad: [
			{ x: 64, y: 62 },
			{ x: 337, y: 64 },
			{ x: 335, y: 237 },
			{ x: 62, y: 235 },
		],
		confidence: expect.closeTo(0.759532, 6),
	});
});

it("rejects a flood quad below 8% but keeps the enclosing rectangle just above 8%", async () => {
	const result = await detectShape("M100 80h130v80H100Z", lowContrast);
	expect(result).toEqual({
		method: "min-area-rect",
		quad: [
			{ x: 101, y: 81 },
			{ x: 228, y: 81 },
			{ x: 228, y: 158 },
			{ x: 101, y: 158 },
		],
		confidence: expect.closeTo(0.593324, 6),
	});
});

it("uses a lower-confidence minimum rectangle when a clipped corner leaves a five-sided hull", async () => {
	const result = await detectShape("M120 60H340V240H60V120Z", lowContrast);
	expect(result.method).toBe("min-area-rect");
	expect(result.confidence).toBeCloseTo(0.583465, 6);
	expect(result.quad.map(({ x, y }) => [Math.round(x), Math.round(y)])).toEqual([
		[61, 61],
		[338, 61],
		[338, 238],
		[61, 238],
	]);
});
