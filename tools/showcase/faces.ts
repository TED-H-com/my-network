import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { cosineSimilarity } from "../../src/server/domain/faces.ts";
import { similarityTransform, TEMPLATE } from "../../src/server/face/align.ts";
import { createFaceEngine } from "../../src/server/face/engine.ts";
import type { FaceEngine, FaceLandmarks } from "../../src/server/face/types.ts";
import { normalizePhoto } from "../../src/server/imaging/normalize.ts";
import { loadOpenCv, withCvResources } from "../../src/server/imaging/opencv.ts";
import { AppError } from "../../src/shared/errors.ts";
import manifest from "../../test/fixtures/faces/manifest.json" with { type: "json" };

const root = join(import.meta.dirname, "../..");
const side = 400;
const threshold = 0.363;

export function selectBlend(trial: number) {
	// Rank individual photos reproducibly, then take only the first photo of each person.
	const ranked = manifest
		.filter((f) => f.person && f.expectedFaces === 1)
		.map((f) => ({ ...f, rank: createHash("sha256").update(`${trial}/${f.file}`).digest() }))
		.sort((a, b) => a.rank.compare(b.rank));
	const people = new Set<string>();
	const files: string[] = [];
	for (const { file, person } of ranked) {
		if (!person || people.has(person)) continue;
		people.add(person);
		files.push(file);
		if (files.length === 3 + (trial % 3)) break;
	}
	if (files.length < 3)
		throw new AppError("not_configured", "Need three distinct portrait subjects");
	return files;
}

async function align(bytes: Buffer, landmarks: FaceLandmarks) {
	const { data, info } = await sharp(bytes).greyscale().raw().toBuffer({ resolveWithObject: true });
	const target = TEMPLATE.map(({ x, y }) => ({
		x: side / 2 + (x - 56) * 2.55,
		y: side / 2 + (y - 64) * 2.55,
	}));
	const { a, b, tx, ty } = similarityTransform(landmarks, target);
	const cv = await loadOpenCv();
	return withCvResources((own) => {
		const source = own(cv.matFromArray(info.height, info.width, cv.CV_8UC1, data));
		const map = own(cv.matFromArray(2, 3, cv.CV_64F, [a, -b, tx, b, a, ty]));
		const output = own(new cv.Mat());
		cv.warpAffine(
			source,
			output,
			map,
			new cv.Size(side, side),
			cv.INTER_LINEAR,
			cv.BORDER_REPLICATE,
		);
		return Buffer.from(output.data);
	});
}

async function references(engine: FaceEngine) {
	const vectors: Float32Array[] = [];
	const aligned = new Map<string, Buffer>();
	for (const { file, expectedFaces, person } of manifest) {
		const bytes = await readFile(join(root, "test/fixtures/faces", file));
		const faces = await engine.detect(bytes, { minSide: 24 });
		if (faces.length !== expectedFaces)
			throw new AppError("internal", `Incomplete face reference set in ${file}`);
		for (const face of faces) {
			vectors.push(await engine.embed(bytes, face));
			if (person && expectedFaces === 1) aligned.set(file, await align(bytes, face.landmarks));
		}
	}
	return { vectors, aligned };
}

async function average(files: string[], aligned: Map<string, Buffer>, hue: number) {
	const sum = new Uint16Array(side * side);
	for (const file of files) {
		const pixels = aligned.get(file);
		if (!pixels) throw new AppError("internal", `Missing portrait ${file}`);
		for (let i = 0; i < sum.length; i++) sum[i] = (sum[i] ?? 0) + (pixels[i] ?? 0);
	}
	const gray = Buffer.from(sum.map((x) => Math.round(x / files.length)));
	return sharp(gray, { raw: { width: side, height: side, channels: 1 } })
		.pipelineColourspace("srgb")
		.normalise()
		.sharpen({ sigma: 1.5 })
		.tint({ h: hue, s: 12, l: 50 })
		.png()
		.toBuffer();
}

export interface Portrait {
	bytes: Buffer;
	recipe: {
		sources: string[];
		hue: number;
		detected: number;
		normalizedDetected: number;
		referenceFaces: number;
		maxSimilarity: number;
	};
}

export async function buildPortraits(count: number) {
	const engine = await createFaceEngine({ modelDir: join(root, "models") });
	try {
		const { vectors, aligned } = await references(engine);
		const portraits: Portrait[] = [];
		const seen = new Set<string>();
		// Try compositions that have worked well on these fixtures first. Still verify every one.
		const preferred = [17, 23, 27, 28, 41, 50, 53, 59, 68, 77];
		for (const trial of [...preferred, ...Array.from({ length: 500 }, (_, i) => i)]) {
			if (portraits.length === count) break;
			const sources = selectBlend(trial);
			const key = sources.toSorted().join(",");
			if (seen.has(key)) continue;
			seen.add(key);
			const hue = (28 + portraits.length * 137) % 360;
			const bytes = await average(sources, aligned, hue);
			// The server re-encodes uploads. Require both versions to pass, including against group photos.
			const scores: number[] = [];
			for (const image of [bytes, (await normalizePhoto(bytes)).bytes]) {
				const faces = await engine.detect(image);
				if (faces.length !== 1 || !faces[0]) break;
				const vector = await engine.embed(image, faces[0]);
				const score = Math.max(...vectors.map((v) => cosineSimilarity(v, vector)));
				if (!(score < threshold)) break;
				scores.push(score);
			}
			if (scores.length === 2)
				portraits.push({
					bytes,
					recipe: {
						sources,
						hue,
						detected: 1,
						normalizedDetected: 1,
						referenceFaces: vectors.length,
						maxSimilarity: Math.max(...scores),
					},
				});
		}
		if (portraits.length !== count)
			throw new AppError(
				"internal",
				`Only ${portraits.length} safe composites for ${count} people`,
			);
		return portraits;
	} finally {
		await engine.close();
	}
}
