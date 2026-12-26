import sharp, { type Sharp } from "sharp";
import { expect, it } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { fullFrameQuad, type Quad } from "../../shared/geometry.ts";
import { detectCardQuad } from "./detect.ts";
import { loadOpenCv, withCvResources } from "./opencv.ts";
import { generateScene } from "./synthetic.ts";
import { warpCard } from "./warp.ts";

it("rejects crossed, concave, non-finite and degenerate crops", async () => {
	const image = await renderTestCard();
	const [a, b, c, d] = fullFrameQuad(900, 540);
	const invalid: Quad[] = [
		[a, c, b, d],
		[a, b, { x: 5, y: 5 }, d],
		[a, b, c, c],
		[a, { x: Number.NaN, y: 0 }, c, d],
		[a, b, { x: Infinity, y: 540 }, d],
		[a, b, { x: 450, y: 270 }, d],
		fullFrameQuad(0.1, 0.1),
	];
	for (const quad of invalid) {
		await expect(warpCard(image, quad)).rejects.toMatchObject({
			name: "AppError",
			code: "bad_request",
		});
	}
	await expect(warpCard(image, [a, b, c, d], { maxSide: 0 })).rejects.toMatchObject({
		code: "bad_request",
	});
	await expect(warpCard(Buffer.from("broken"), [a, b, c, d])).rejects.toMatchObject({
		code: "unsupported_media",
	});
});

it.each([0, 90, 180, 270] as const)(
	"applies a clockwise %i degree turn after cropping",
	async (rotation) => {
		const image = await sharp(
			Buffer.from(`<svg width="500" height="300">
		<rect width="500" height="300" fill="white"/>
		<rect width="100" height="100" fill="black"/>
	</svg>`),
		)
			.png()
			.toBuffer();
		const result = await warpCard(image, fullFrameQuad(500, 300), { rotation, maxSide: 250 });
		const sideways = rotation === 90 || rotation === 270;
		const width = sideways ? 150 : 250;
		const height = sideways ? 250 : 150;
		expect(result).toMatchObject({ width, height, mime: "image/jpeg" });
		expect(await sharp(result.bytes).metadata()).toMatchObject({
			width,
			height,
			format: "jpeg",
			space: "srgb",
		});
		const x = rotation === 90 || rotation === 180 ? width - 20 : 20;
		const y = rotation === 180 || rotation === 270 ? height - 20 : 20;
		const pixel = await sharp(result.bytes)
			.extract({ left: x, top: y, width: 1, height: 1 })
			.raw()
			.toBuffer();
		expect(Math.max(...pixel)).toBeLessThan(10);
	},
);

it("applies EXIF before interpreting the manual crop", async () => {
	const image = await sharp(
		Buffer.from(`<svg width="320" height="200">
		<rect width="320" height="200" fill="white"/>
		<rect width="80" height="200" fill="red"/>
	</svg>`),
	)
		.withMetadata({ orientation: 6 })
		.jpeg()
		.toBuffer();
	const result = await warpCard(image, fullFrameQuad(200, 75));
	const { channels } = await sharp(result.bytes).stats();
	expect(channels[0]?.mean).toBeGreaterThan(245);
	expect(channels[1]?.mean).toBeLessThan(10);
});

it("replicates edges outside the frame without enlarging the output to maxSide", async () => {
	const image = await renderTestCard({ width: 300, height: 180, lines: [], background: "#ffc065" });
	const quad: Quad = [
		{ x: -8, y: -5 },
		{ x: 300, y: 0 },
		{ x: 300, y: 180 },
		{ x: 0, y: 180 },
	];
	const result = await warpCard(image, quad);
	expect(result).toMatchObject({ width: 304, height: 183 });
	const { channels } = await sharp(result.bytes).stats();
	expect(channels[0]?.min).toBeGreaterThan(245);
});

function correlation(a: Buffer, b: Buffer) {
	const mean = (values: Buffer) => values.reduce((sum, v) => sum + v, 0) / values.length;
	const ax = mean(a);
	const bx = mean(b);
	let cross = 0;
	let aa = 0;
	let bb = 0;
	for (const [i, value] of a.entries()) {
		const x = value - ax;
		const y = (b[i] ?? 0) - bx;
		cross += x * y;
		aa += x * x;
		bb += y * y;
	}
	return cross / Math.sqrt(aa * bb);
}

it("recovers the card face through detection and rectification", async () => {
	const scene = await generateScene({
		seed: 1,
		background: "wood",
		shadow: true,
		blur: true,
		noise: true,
	});
	const { quad } = await detectCardQuad(scene.image);
	const result = await warpCard(scene.image, quad);
	const thumbnail = (image: Sharp) =>
		image.removeAlpha().greyscale().resize(270, 162, { fit: "fill" }).raw().toBuffer();
	const original = await thumbnail(sharp(scene.face.data, { raw: scene.face }));
	const recovered = await thumbnail(sharp(result.bytes));
	const match = correlation(original, recovered);
	process.stdout.write(`Round-trip correlation ${match.toFixed(4)}\n`);
	expect(match).toBeGreaterThan(0.85);
});

it("reuses WASM memory for 20 consecutive 4096×3072 warps with the default cap", async () => {
	const cv = await loadOpenCv();
	const heapSize = () =>
		withCvResources((own) => own(new cv.Mat(1, 1, cv.CV_8UC1)).data.buffer.byteLength);
	const image = await renderTestCard({ width: 4096, height: 3072 });
	const quad = fullFrameQuad(4096, 3072);
	const first = await warpCard(image, quad);
	expect(first).toMatchObject({ width: 2400, height: 1800 });
	const initial = heapSize();
	for (let i = 0; i < 20; i++) {
		const result = await warpCard(image, quad);
		expect(result.bytes.equals(first.bytes)).toBe(true);
	}
	expect(heapSize()).toBe(initial);
	process.stdout.write(`WASM heap after warm-up and 20 warps ${initial} bytes\n`);
}, 90_000);

it("measures wall time at 3000×2250 after warm-up", async () => {
	const { image } = await generateScene({
		width: 3000,
		height: 2250,
		seed: 32,
		background: "wood",
	});
	const detect: number[] = [];
	const warp: number[] = [];
	for (let i = 0; i <= 5; i++) {
		const start = performance.now();
		const result = await detectCardQuad(image);
		const middle = performance.now();
		const output = await warpCard(image, result.quad);
		const end = performance.now();
		expect(result.method).not.toBe("full-frame");
		expect(output.bytes.length).toBeGreaterThan(0);
		if (i > 0) {
			detect.push(middle - start);
			warp.push(end - middle);
		}
	}
	const median = (values: number[]) => values.sort((a, b) => a - b)[2]?.toFixed(1);
	process.stdout.write(
		`3000×2250 median of 5 after warm-up — detect ${median(detect)} ms, warp ${median(warp)} ms\n`,
	);
}, 60_000);
