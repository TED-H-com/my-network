import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { InferenceSession, Tensor } from "onnxruntime-node";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFaceEngine } from "./engine.ts";
import { FACE_MODEL_FILES, FACE_MODEL_ID } from "./models.ts";
import {
	type DetectedFace,
	EMBEDDING_SIZE,
	type FaceEngine,
	type FaceLandmarks,
	MIN_FACE_SIDE,
} from "./types.ts";
import { decodeFaces, letterbox } from "./yunet.ts";

const root = resolve(import.meta.dirname, "../../..");
const modelDir = resolve(root, process.env.MYNETWORK_MODEL_DIR ?? "./models");
const fixtureDir = join(root, "test/fixtures/faces");
interface Fixture {
	file: string;
	person: string | null;
	expectedFaces: number;
}
const manifest: Fixture[] = JSON.parse(readFileSync(join(fixtureDir, "manifest.json"), "utf8"));
const portraits = manifest.filter((f) => f.expectedFaces === 1);
const sample = "abraham-lincoln-1.jpg";
function photo(file = sample) {
	return readFile(join(fixtureDir, file));
}
function first(faces: DetectedFace[]) {
	const face = faces[0];
	if (!face) throw new Error("Expected at least one detected face");
	return face;
}

const absent = FACE_MODEL_FILES.filter((file) => !existsSync(join(modelDir, file.name)));
if (absent.length) {
	const reason = `Missing ${absent.map((f) => f.name).join(", ")} in ${modelDir}. Run downloadModels("./models") from src/server/face/models.ts or set MYNETWORK_MODEL_DIR to an installed model directory.`;
	if (process.env.MYNETWORK_REQUIRE_MODELS === "1") throw new Error(reason);
	process.stdout.write(`Skipping real face engine tests. ${reason}\n`);
}

it("identifies missing, truncated and wrong-hash models by path", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mn-engine-"));
	const [detector, recognizer] = FACE_MODEL_FILES;
	const path = join(dir, detector.name);
	try {
		await expect(createFaceEngine({ modelDir: dir })).rejects.toMatchObject({
			code: "not_configured",
			message: expect.stringContaining(join(dir, recognizer.name)),
		});
		const bytes = existsSync(join(modelDir, detector.name))
			? (await readFile(join(modelDir, detector.name))).subarray(0, 1024)
			: Buffer.alloc(1024);
		await writeFile(path, bytes);
		for (const verify of [true, false]) {
			await expect(createFaceEngine({ modelDir: dir, verify })).rejects.toMatchObject({
				code: "not_configured",
				message: expect.stringContaining(path),
			});
		}
		await writeFile(path, Buffer.alloc(detector.bytes));
		await expect(createFaceEngine({ modelDir: dir })).rejects.toMatchObject({
			code: "not_configured",
			message: expect.stringContaining(path),
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

interface Pair {
	files: string;
	cosine: number;
}

function accuracy(same: Pair[], different: Pair[]) {
	same.sort((a, b) => a.cosine - b.cosine);
	different.sort((a, b) => b.cosine - a.cosine);
	function stats(label: string, pairs: Pair[]) {
		const scores = pairs.map((p) => p.cosine);
		const mean = scores.reduce((sum, s) => sum + s, 0) / scores.length;
		return `${label} (n=${pairs.length}) min ${Math.min(...scores).toFixed(6)} mean ${mean.toFixed(6)} max ${Math.max(...scores).toFixed(6)}`;
	}
	function extremes(pairs: Pair[]) {
		return pairs.slice(0, 3).map((p) => `  ${p.cosine.toFixed(6)}  ${p.files}`);
	}
	const lines = [
		"SFace cosine similarity",
		stats("Same person", same),
		stats("Different people", different),
		"Highest different-person pairs",
		...extremes(different),
		"Lowest same-person pairs",
		...extremes(same),
	];
	for (const threshold of [0.363, 0.4, 0.45, 0.5]) {
		const misses = same.filter((p) => p.cosine < threshold).length;
		const falseMatches = different.filter((p) => p.cosine >= threshold).length;
		lines.push(
			`Threshold ${threshold}  misses ${misses}/${same.length}  false matches ${falseMatches}/${different.length}`,
		);
	}
	process.stdout.write(`${lines.join("\n")}\n`);
}

describe.skipIf(absent.length > 0)("YuNet and SFace on CPU", () => {
	let engine: FaceEngine;
	beforeAll(async () => {
		engine = await createFaceEngine({ modelDir });
	});
	afterAll(async () => {
		await engine?.close();
	});

	it("reuses the sessions for 30 consecutive detect and embed calls", async () => {
		expect(engine.model).toBe(FACE_MODEL_ID);
		const input = await photo();
		async function run() {
			return engine.embed(input, first(await engine.detect(input)));
		}
		const expected = await run();
		const before = process.memoryUsage.rss();
		for (let i = 0; i < 30; i++) {
			const vector = await run();
			expect(vector).toEqual(expected);
		}
		const after = process.memoryUsage.rss();
		process.stdout.write(
			`30 detect + embed cycles RSS ${(before / 2 ** 20).toFixed(1)} -> ${(after / 2 ** 20).toFixed(1)} MiB (limit +128 MiB)\n`,
		);
		expect(after - before).toBeLessThan(128 * 2 ** 20);
	}, 120_000); // 31 cycles take about 3 s alone and over 30 s beside three other full suites.

	it.each(manifest)("finds $expectedFaces face(s) in $file", async ({ file, expectedFaces }) => {
		const input = await photo(file);
		const faces = await engine.detect(input, { minSide: 24 });
		expect(faces).toHaveLength(expectedFaces);
		const { width, height } = await sharp(input).metadata();
		for (const face of faces) {
			const { box, landmarks } = face;
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.y).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(width);
			expect(box.y + box.height).toBeLessThanOrEqual(height);
			if (expectedFaces > 1) {
				const vector = await engine.embed(input, face);
				expect(vector).toHaveLength(EMBEDDING_SIZE);
				expect(Math.hypot(...vector)).toBeCloseTo(1, 6);
				continue;
			}
			const [rightEye, leftEye, nose, rightMouth, leftMouth] = landmarks;
			expect(rightEye.x).toBeLessThan(nose.x);
			expect(leftEye.x).toBeGreaterThan(nose.x);
			expect(nose.y).toBeGreaterThan(Math.max(rightEye.y, leftEye.y));
			expect(rightMouth.x).toBeLessThan(leftMouth.x);
			expect(nose.y).toBeLessThan(Math.min(rightMouth.y, leftMouth.y));
			for (const point of landmarks) {
				expect(point.x).toBeGreaterThanOrEqual(box.x - 2);
				expect(point.x).toBeLessThanOrEqual(box.x + box.width + 2);
				expect(point.y).toBeGreaterThanOrEqual(box.y - 2);
				expect(point.y).toBeLessThanOrEqual(box.y + box.height + 2);
			}
		}
	});

	it("compares every unordered pair of portraits using unit embeddings", async () => {
		const previous: { fixture: Fixture; vector: Float32Array }[] = [];
		const same: Pair[] = [];
		const different: Pair[] = [];
		for (const fixture of portraits) {
			const input = await photo(fixture.file);
			const face = first(await engine.detect(input));
			const vector = await engine.embed(input, face);
			expect(vector).toBeInstanceOf(Float32Array);
			expect(vector).toHaveLength(128);
			expect(Math.hypot(...vector)).toBeCloseTo(1, 6);
			expect(await engine.embed(input, face)).toEqual(vector);
			for (const other of previous) {
				const cosine = vector.reduce((sum, x, i) => sum + x * (other.vector[i] as number), 0);
				const pairs = fixture.person === other.fixture.person ? same : different;
				pairs.push({ cosine, files: `${other.fixture.file} / ${fixture.file}` });
			}
			previous.push({ fixture, vector });
		}
		accuracy(same, different);
		expect(same).toHaveLength(27);
		expect(different).toHaveLength(501);
		// Measured 2026-12-26: same person 0.4299 at the lowest, different people 0.4235 at the
		// highest, four of 501 different pairs at or above 0.363 and none at or above 0.5. The
		// limits leave a hair of room; a change in preprocessing that moves them is worth a look.
		expect(same[0]?.cosine).toBeGreaterThanOrEqual(0.42);
		expect(different.filter((p) => p.cosine >= 0.363).length).toBeLessThanOrEqual(4);
		expect(different[0]?.cosine).toBeLessThan(0.43);
		expect(different.filter((p) => p.cosine >= 0.5)).toEqual([]);
		expect(same.filter((p) => p.cosine < 0.5).length).toBeLessThanOrEqual(8);
	}, 120_000); // About 4 s alone and over 30 s beside three other full suites.

	it("recovers a frame-filling portrait only on the half-size pass", async () => {
		const input = await sharp(await photo("abraham-lincoln-3.jpg"))
			.extract({ left: 154, top: 142, width: 269, height: 359 })
			.png()
			.toBuffer();
		const { data, info } = await sharp(input)
			.toColourspace("srgb")
			.raw()
			.toBuffer({ resolveWithObject: true });
		const detector = await InferenceSession.create(join(modelDir, FACE_MODEL_FILES[0].name), {
			executionProviders: ["cpu"],
			logSeverityLevel: 3,
			intraOpNumThreads: 2,
		});
		async function singlePass(half: boolean) {
			const prepared = await letterbox({ data, width: info.width, height: info.height }, half);
			const outputs = await detector.run({
				input: new Tensor("float32", prepared.input, [1, 3, 640, 640]),
			});
			return decodeFaces(outputs, prepared.mapping);
		}
		try {
			expect(await singlePass(false)).toEqual([]);
			const retry = await singlePass(true);
			expect(retry).toHaveLength(1);
			expect(await engine.detect(input)).toEqual(retry);
		} finally {
			await detector.release();
		}
	});

	it("filters by confidence and keeps the strongest detections", async () => {
		const image = await photo("group-3.jpg");
		const all = await engine.detect(image, { minSide: 24 });
		expect(all).toHaveLength(5);
		expect(all).toEqual([...all].sort((a, b) => b.score - a.score));
		expect(await engine.detect(image, { minSide: 24, maxFaces: 2 })).toEqual(all.slice(0, 2));
		const minScore = first(all.slice(2)).score;
		expect(await engine.detect(image, { minSide: 24, minScore })).toEqual(all.slice(0, 3));
		expect(await engine.detect(image, { minSide: 24, minScore: 1 })).toEqual([]);
	});

	it("leaves out the faces too small to compare unless asked for them", async () => {
		// Five men in a row, their faces 38 to 44 pixels wide.
		const image = await photo("group-3.jpg");
		const all = await engine.detect(image, { minSide: 24 });
		const large = all.filter((f) => Math.min(f.box.width, f.box.height) >= MIN_FACE_SIDE);
		expect(large).toHaveLength(4);
		expect(await engine.detect(image)).toEqual(large);
		// A portrait shrunk until its face is some 30 pixels wide is found only on request.
		const tiny = await sharp(await photo())
			.resize(60)
			.png()
			.toBuffer();
		expect(await engine.detect(tiny)).toEqual([]);
		const found = first(await engine.detect(tiny, { minSide: 16 }));
		expect(found.box.width).toBeGreaterThan(24);
		expect(found.box.width).toBeLessThan(MIN_FACE_SIDE);
	});

	it("reads a face a thousand pixels wide as it reads the same face small", async () => {
		// A phone photo: four times the size, with the grain of a dim room on every pixel.
		const input = await photo("sun-yat-sen-2.jpg");
		const small = first(await engine.detect(input));
		const expected = await engine.embed(input, small);
		const { data, info } = await sharp(input)
			.resize({ width: 610 * 4, kernel: "lanczos3" })
			.raw()
			.toBuffer({ resolveWithObject: true });
		let seed = 20261226;
		const uniform = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return (seed + 0.5) / 2 ** 32;
		};
		for (let i = 0; i < data.length; i++) {
			const noise = 20 * Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
			data[i] = Math.max(0, Math.min(255, Math.round((data[i] as number) + noise)));
		}
		const large = await sharp(data, {
			raw: { width: info.width, height: info.height, channels: 3 },
		})
			.jpeg({ quality: 90 })
			.toBuffer();
		const face = first(await engine.detect(large));
		expect(face.box.width).toBeGreaterThan(small.box.width * 3.6);
		const vector = await engine.embed(large, face);
		const cosine = vector.reduce((sum, x, i) => sum + x * (expected[i] as number), 0);
		process.stdout.write(`Enlarged x4 with noise: cosine ${cosine.toFixed(4)} to the original\n`);
		expect(cosine).toBeGreaterThan(0.95);
	}, 30_000);

	it("refuses landmarks that lie outside the image instead of embedding its border", async () => {
		const input = await photo();
		const face = first(await engine.detect(input));
		const elsewhere = face.landmarks.map((p) => ({
			x: p.x + 5000,
			y: p.y + 5000,
		})) as FaceLandmarks;
		await expect(engine.embed(input, { ...face, landmarks: elsewhere })).rejects.toMatchObject({
			code: "bad_request",
		});
		expect(await engine.embed(input, face)).toHaveLength(EMBEDDING_SIZE);
	});

	it("returns no detections on a blank image", async () => {
		const input = await sharp({
			create: { width: 500, height: 700, channels: 3, background: "#fff" },
		})
			.png()
			.toBuffer();
		expect(await engine.detect(input)).toEqual([]);
	});

	it("rejects unreadable bytes for every operation without poisoning the queue", async () => {
		const face = first(await engine.detect(await photo()));
		const bad = Buffer.from("not an image");
		await expect(engine.detect(bad)).rejects.toMatchObject({ code: "bad_request" });
		await expect(engine.embed(bad, face)).rejects.toMatchObject({ code: "bad_request" });
		await expect(engine.crop(bad, face)).rejects.toMatchObject({ code: "bad_request" });
		expect(await engine.detect(await photo())).toEqual([face]);
	});

	it("applies EXIF orientation before detection, alignment and cropping", async () => {
		const input = await photo();
		const rotated = await sharp(input)
			.rotate(270)
			.png()
			.withMetadata({ orientation: 6 })
			.toBuffer();
		expect((await sharp(rotated).metadata()).orientation).toBe(6);
		const faces = await engine.detect(input);
		expect(await engine.detect(rotated)).toEqual(faces);
		const face = first(faces);
		expect(await engine.embed(rotated, face)).toEqual(await engine.embed(input, face));
		expect(await engine.crop(rotated, face)).toEqual(await engine.crop(input, face));
	});

	it("crops centred, edge and oversized boxes to the exact in-frame square as WebP", async () => {
		const input = await photo();
		const detected = first(await engine.detect(input));
		for (const { box, left, top, side, size } of [
			{
				box: { x: 253, y: 320, width: 100, height: 160 },
				left: 183,
				top: 280,
				side: 240,
				size: undefined,
			},
			{
				box: { x: 506, y: 640, width: 100, height: 160 },
				left: 366,
				top: 560,
				side: 240,
				size: 96,
			},
			{ box: { x: 0, y: 0, width: 560, height: 700 }, left: 0, top: 47, side: 606, size: 128 },
		]) {
			const crop = await engine.crop(input, { ...detected, box }, size);
			const width = size ?? 256;
			expect(crop).toMatchObject({ width, height: width, mime: "image/webp" });
			expect(await sharp(crop.bytes).metadata()).toMatchObject({
				width,
				height: width,
				format: "webp",
			});
			const expected = await sharp(input)
				.extract({ left, top, width: side, height: side })
				.resize(width, width)
				.webp({ quality: 78 })
				.toBuffer();
			expect(crop.bytes.equals(expected)).toBe(true);
		}
	});

	it("returns sequential results under eight concurrent uploads", async () => {
		const photos = await Promise.all(portraits.slice(0, 8).map((f) => photo(f.file)));
		const sequential = [];
		for (const image of photos) sequential.push(await engine.detect(image));
		expect(await Promise.all(photos.map((image) => engine.detect(image)))).toEqual(sequential);
	});

	it("drains accepted work before closing and rejects later calls", async () => {
		const other = await createFaceEngine({ modelDir, verify: false, threads: 1 });
		const input = await photo();
		const detection = other.detect(input);
		const closing = other.close();
		const face = first(await detection);
		await closing;
		// Closing again is not an error: whoever asks gets the same ending.
		await other.close();
		await expect(other.detect(input)).rejects.toMatchObject({ code: "internal" });
		await expect(other.embed(input, face)).rejects.toMatchObject({ code: "internal" });
		await expect(other.crop(input, face)).rejects.toMatchObject({ code: "internal" });
	});
});
