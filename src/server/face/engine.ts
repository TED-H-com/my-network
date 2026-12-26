import { join } from "node:path";
import { InferenceSession, Tensor } from "onnxruntime-node";
import sharp from "sharp";
import { AppError } from "../../shared/errors.ts";
import { ALIGNED_SIDE, alignedFootprint, alignFace, type RGBImage } from "./align.ts";
import { checkModels, FACE_MODEL_FILES, FACE_MODEL_ID } from "./models.ts";
import { EMBEDDING_SIZE, type FaceEngine, type FaceLandmarks } from "./types.ts";
import { DETECTOR_SIDE, decodeFaces, letterbox } from "./yunet.ts";

async function decode(image: Uint8Array): Promise<RGBImage> {
	try {
		const { data, info } = await sharp(image, { failOn: "error", limitInputPixels: 80_000_000 })
			.rotate()
			.flatten({ background: "#ffffff" })
			.toColourspace("srgb")
			.raw()
			.toBuffer({ resolveWithObject: true });
		if (info.channels !== 3) throw new Error(`Decoded to ${info.channels} channels`);
		return { data, width: info.width, height: info.height };
	} catch (cause) {
		throw new AppError("bad_request", "Could not decode face image", { cause });
	}
}

/**
 * The aligned square is sampled two pixels by two. Straight from a phone photo, where a face can
 * be a thousand pixels wide, that reads one pixel in ten and takes the sensor noise with it: on
 * the fixture portraits enlarged five times with noise added, the embedding drifted to a cosine of
 * 0.83 from the original's. Reducing the face region properly first, to twice the aligned size,
 * keeps it at 0.95 or better.
 */
const SMALLEST_DIRECT_SCALE = 0.5;

async function alignedInput(image: RGBImage, landmarks: FaceLandmarks): Promise<Float32Array> {
	const region = alignedFootprint(landmarks, image.width, image.height);
	if (region === null) throw new AppError("bad_request", "The face lies outside the image");
	if (region.scale >= SMALLEST_DIRECT_SCALE) return alignFace(image, landmarks);
	const factor = region.scale / SMALLEST_DIRECT_SCALE;
	const width = Math.max(1, Math.round(region.width * factor));
	const height = Math.max(1, Math.round(region.height * factor));
	const data = await sharp(image.data, {
		raw: { width: image.width, height: image.height, channels: 3 },
	})
		.extract({ left: region.left, top: region.top, width: region.width, height: region.height })
		.resize(width, height, { fit: "fill" })
		.raw()
		.toBuffer();
	// A pixel's centre keeps its place: centre x of the region lands on (x + 0.5) * k - 0.5.
	const kx = width / region.width;
	const ky = height / region.height;
	const moved = landmarks.map((point) => ({
		x: (point.x + 0.5 - region.left) * kx - 0.5,
		y: (point.y + 0.5 - region.top) * ky - 0.5,
	})) as FaceLandmarks;
	return alignFace({ data, width, height }, moved);
}

async function load(path: string, threads: number) {
	try {
		return await InferenceSession.create(path, {
			logSeverityLevel: 3,
			executionProviders: ["cpu"],
			intraOpNumThreads: threads,
			graphOptimizationLevel: "all",
		});
	} catch (cause) {
		throw new AppError("not_configured", `Could not load face model at ${path}`, { cause });
	}
}

export async function createFaceEngine({
	modelDir,
	threads = 2,
	verify = true,
}: {
	modelDir: string;
	threads?: number;
	verify?: boolean;
}): Promise<FaceEngine> {
	const { missing, damaged } = await checkModels(modelDir, FACE_MODEL_FILES, verify);
	const problems = [...missing, ...damaged];
	if (problems.length) {
		const paths = problems.map((file) => join(modelDir, file.name));
		throw new AppError("not_configured", `Missing or damaged face models at ${paths.join(", ")}`);
	}

	const detector = await load(join(modelDir, FACE_MODEL_FILES[0].name), threads);
	const recognizer = await load(join(modelDir, FACE_MODEL_FILES[1].name), threads).catch(
		async (cause: unknown) => {
			await detector.release();
			throw cause;
		},
	);

	// Queue decoding too so only one full-resolution pixel buffer is needed at a time.
	let pending = Promise.resolve();
	let closing: Promise<void> | null = null;
	function enqueue<T>(work: () => Promise<T>): Promise<T> {
		if (closing !== null) return Promise.reject(new AppError("internal", "Face engine is closed"));
		const result = pending.then(work).catch((cause: unknown) => {
			if (cause instanceof AppError) throw cause;
			throw new AppError("internal", "Face processing failed", { cause });
		});
		pending = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	return {
		model: FACE_MODEL_ID,
		detect(image, options) {
			return enqueue(async () => {
				const original = await decode(image);
				for (const half of [false, true]) {
					const { input, mapping } = await letterbox(original, half);
					const outputs = await detector.run({
						input: new Tensor("float32", input, [1, 3, DETECTOR_SIDE, DETECTOR_SIDE]),
					});
					const faces = decodeFaces(outputs, mapping, options);
					if (faces.length) return faces;
				}
				return [];
			});
		},
		embed(image, face) {
			return enqueue(async () => {
				const aligned = await alignedInput(await decode(image), face.landmarks);
				const outputs = await recognizer.run({
					data: new Tensor("float32", aligned, [1, 3, ALIGNED_SIDE, ALIGNED_SIDE]),
				});
				const vector = outputs.fc1?.data;
				if (!(vector instanceof Float32Array) || vector.length !== EMBEDDING_SIZE) {
					throw new AppError("internal", "Unexpected SFace embedding format");
				}
				const norm = Math.hypot(...vector);
				if (!Number.isFinite(norm) || norm === 0) {
					throw new AppError("internal", "Invalid SFace embedding");
				}
				return vector.map((value) => value / norm);
			});
		},
		crop(image, { box }, size = 256) {
			return enqueue(async () => {
				if (!Number.isSafeInteger(size) || size < 1 || size > 16383) {
					throw new AppError("bad_request", "Invalid WebP crop size");
				}
				const { data, width, height } = await decode(image);
				const side = Math.min(width, height, Math.round(1.5 * Math.max(box.width, box.height)));
				const left = Math.max(
					0,
					Math.min(width - side, Math.round(box.x + (box.width - side) / 2)),
				);
				const top = Math.max(
					0,
					Math.min(height - side, Math.round(box.y + (box.height - side) / 2)),
				);
				const bytes = await sharp(data, { raw: { width, height, channels: 3 } })
					.extract({ left, top, width: side, height: side })
					.resize(size, size)
					.webp({ quality: 78 })
					.toBuffer();
				return { bytes, mime: "image/webp" as const, width: size, height: size };
			});
		},
		close() {
			// Work already accepted finishes first. Closing twice waits for the same release.
			closing ??= enqueue(async () => {
				try {
					await detector.release();
				} finally {
					await recognizer.release();
				}
			});
			return closing;
		},
	};
}
