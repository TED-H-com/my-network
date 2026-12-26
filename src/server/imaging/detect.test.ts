import sharp from "sharp";
import { expect, it } from "vitest";
import {
	distance,
	fullFrameQuad,
	isConvexQuad,
	orderQuad,
	type Quad,
	quadArea,
} from "../../shared/geometry.ts";
import { detectCardQuad } from "./detect.ts";
import { loadOpenCv, withCvResources } from "./opencv.ts";
import { generateScene } from "./synthetic.ts";

it("shares one ready OpenCV runtime and releases native allocations on failure", async () => {
	const first = loadOpenCv();
	expect(loadOpenCv()).toBe(first);
	const cv = await first;
	const mat = new cv.Mat();
	expect(() =>
		withCvResources((own) => {
			own(mat);
			throw new Error("interrupted");
		}),
	).toThrow("interrupted");
	expect(mat.isDeleted()).toBe(true);
});

it.each([
	[1, 1],
	[20, 10],
	[1024, 768],
])("keeps a solid %ix%i frame", async (width, height) => {
	const image = await sharp({ create: { width, height, channels: 3, background: "#968270" } })
		.png()
		.toBuffer();
	expect(await detectCardQuad(image)).toEqual({
		method: "full-frame",
		confidence: 0,
		quad: fullFrameQuad(width, height),
	});
});

it("rejects unreadable input", async () => {
	await expect(detectCardQuad(Buffer.from("broken"))).rejects.toMatchObject({
		code: "unsupported_media",
	});
});

function drawing(shape: string, background = "#111111") {
	return sharp(
		Buffer.from(`<svg width="800" height="600" xmlns="http://www.w3.org/2000/svg">
		<rect width="800" height="600" fill="${background}"/>${shape}
	</svg>`),
	);
}

it.each([
	'<rect x="3" y="3" width="794" height="594" fill="white"/>',
	'<rect x="90" y="255" width="620" height="90" fill="white"/>',
	'<ellipse cx="400" cy="300" rx="300" ry="180" fill="white"/>',
	'<rect x="100" y="100" width="100" height="60" fill="white"/>',
])("leaves implausible shapes uncropped (%s)", async (shape) => {
	const image = await drawing(shape).png().toBuffer();
	expect(await detectCardQuad(image)).toEqual({
		method: "full-frame",
		confidence: 0,
		quad: fullFrameQuad(800, 600),
	});
});

it("reports corners in upright portrait coordinates after applying EXIF", async () => {
	const image = await drawing('<rect x="100" y="80" width="500" height="300" fill="white"/>')
		.withMetadata({ orientation: 6 })
		.jpeg()
		.toBuffer();
	const result = await detectCardQuad(image);
	expect(result.method).toBe("contour");
	const expected: Quad = [
		{ x: 220, y: 100 },
		{ x: 520, y: 100 },
		{ x: 520, y: 600 },
		{ x: 220, y: 600 },
	];
	for (const [index, point] of expected.entries()) {
		expect(distance(point, result.quad[index as 0 | 1 | 2 | 3])).toBeLessThan(5);
	}
});

it("uses chromatic separation for equal-luminance cards and fits clipped corners conservatively", async () => {
	const flat = await drawing(
		'<rect x="100" y="120" width="600" height="360" fill="#008200"/>',
		"#ff0000",
	)
		.png()
		.toBuffer();
	const cut = await drawing(
		'<path d="M150 120H650L700 170V430L650 480H150L100 430V170Z" fill="#008200"/>',
		"#ff0000",
	)
		.png()
		.toBuffer();
	const flood = await detectCardQuad(flat);
	const rect = await detectCardQuad(cut);
	expect(flood.method).toBe("flood");
	expect(rect.method).toBe("min-area-rect");
	expect(rect.confidence).toBeGreaterThan(0);
	expect(rect.confidence).toBeLessThan(flood.confidence);
	const expected: Quad = [
		{ x: 100, y: 120 },
		{ x: 700, y: 120 },
		{ x: 700, y: 480 },
		{ x: 100, y: 480 },
	];
	for (const result of [flood, rect]) expect(cornerError(result.quad, expected)).toBeLessThan(12);
});

function cornerError(actual: Quad, expected: Quad): number {
	return Math.min(
		...expected.map((_, offset) => {
			const sum = actual.reduce(
				(total, p, i) => total + distance(p, expected[((i + offset) % 4) as 0 | 1 | 2 | 3]),
				0,
			);
			return sum / 4;
		}),
	);
}

it("generates reproducible scenes from a seed", async () => {
	const options = {
		seed: 99,
		width: 400,
		height: 300,
		shadow: true,
		gradient: true,
		blur: true,
		noise: true,
	};
	const a = await generateScene(options);
	const b = await generateScene(options);
	expect(a.image.equals(b.image)).toBe(true);
	expect(a.quad).toEqual(b.quad);
	await expect(generateScene({ ...options, width: 0 })).rejects.toMatchObject({
		code: "bad_request",
	});
});

it("locates cards within 2% of the diagonal across lighting, texture and perspective", async () => {
	let total = 0;
	let hits = 0;
	const count = 10;
	for (const face of ["light", "dark", "low-contrast"] as const) {
		for (const background of ["plain", "wood", "texture"] as const) {
			let successes = 0;
			const misses: string[] = [];
			for (let i = 0; i < count; i++) {
				const seed = ++total;
				const scene = await generateScene({ seed, face, background });
				const share = quadArea(scene.quad) / (scene.width * scene.height);
				expect(share).toBeGreaterThanOrEqual(0.25);
				expect(share).toBeLessThanOrEqual(0.8);
				const result = await detectCardQuad(scene.image);
				expect(isConvexQuad(result.quad)).toBe(true);
				expect(result.quad).toEqual(orderQuad(result.quad));
				expect(result.confidence).toBeGreaterThanOrEqual(0);
				expect(result.confidence).toBeLessThanOrEqual(1);
				expect(result.confidence === 0).toBe(result.method === "full-frame");
				const error = cornerError(result.quad, scene.quad) / Math.hypot(scene.width, scene.height);
				if (error < 0.02) successes++;
				else misses.push(`seed ${seed} ${result.method} ${(error * 100).toFixed(2)}%`);
			}
			hits += successes;
			process.stdout.write(
				`${face} / ${background} ${successes}/${count} ${(100 * successes) / count}% ${misses.join(", ")}\n`,
			);
		}
	}
	process.stdout.write(`Overall ${hits}/${total} ${((100 * hits) / total).toFixed(1)}%\n`);
	expect(hits / total).toBeGreaterThanOrEqual(0.9);
}, 120_000);
