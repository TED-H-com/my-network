import sharp from "sharp";
import { AppError } from "../../shared/errors.ts";
import type { Box } from "../../shared/geometry.ts";
import type { RGBImage } from "./align.ts";
import { type DetectedFace, type DetectOptions, MIN_FACE_SIDE } from "./types.ts";

export const DETECTOR_SIDE = 640;

interface Mapping {
	width: number;
	height: number;
	left: number;
	top: number;
	scaleX: number;
	scaleY: number;
}

export async function letterbox({ data, width, height }: RGBImage, halfSize = false) {
	const scale = (halfSize ? DETECTOR_SIDE / 2 : DETECTOR_SIDE) / Math.max(width, height);
	const w = Math.max(1, Math.round(width * scale));
	const h = Math.max(1, Math.round(height * scale));
	const left = Math.floor((DETECTOR_SIDE - w) / 2);
	const top = Math.floor((DETECTOR_SIDE - h) / 2);
	const pixels = await sharp(data, { raw: { width, height, channels: 3 } })
		.resize(w, h, { fit: "fill" })
		.raw()
		.toBuffer()
		.catch((cause: unknown) => {
			throw new AppError("internal", "Could not resize image for YuNet", { cause });
		});
	const plane = DETECTOR_SIDE ** 2;
	const input = new Float32Array(3 * plane);
	let src = 0;
	for (let y = 0; y < h; y++) {
		let dst = (y + top) * DETECTOR_SIDE + left;
		for (let x = 0; x < w; x++, dst++, src += 3) {
			input[dst] = pixels[src + 2] as number;
			input[dst + plane] = pixels[src + 1] as number;
			input[dst + 2 * plane] = pixels[src] as number;
		}
	}
	// Rounding the shorter side changes its scale slightly.
	return { input, mapping: { width, height, left, top, scaleX: w / width, scaleY: h / height } };
}

function overlaps(a: Box, b: Box) {
	const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
	const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
	if (width <= 0 || height <= 0) return false;
	const intersection = width * height;
	return intersection / (a.width * a.height + b.width * b.height - intersection) > 0.3;
}

function clamp01(value: number) {
	return Math.max(0, Math.min(1, value));
}

type Outputs = Record<string, { readonly data: unknown }>;

function values(outputs: Outputs, key: string, length: number) {
	const data = outputs[key]?.data;
	if (!(data instanceof Float32Array) || data.length !== length) {
		throw new AppError("internal", `Invalid YuNet output ${key}`);
	}
	return data;
}

export function decodeFaces(
	outputs: Outputs,
	{ width, height, left, top, scaleX, scaleY }: Mapping,
	{ minScore = 0.8, maxFaces = 20, minSide = MIN_FACE_SIDE }: DetectOptions = {},
): DetectedFace[] {
	// Below eight pixels a box is noise whatever the caller asks for.
	const smallest = Math.max(8, minSide);
	const candidates: DetectedFace[] = [];
	for (const stride of [8, 16, 32]) {
		const cols = DETECTOR_SIDE / stride;
		const count = cols ** 2;
		const cls = values(outputs, `cls_${stride}`, count);
		const obj = values(outputs, `obj_${stride}`, count);
		const boxes = values(outputs, `bbox_${stride}`, count * 4);
		const points = values(outputs, `kps_${stride}`, count * 10);
		for (let i = 0; i < count; i++) {
			const score = Math.sqrt(clamp01(cls[i] as number) * clamp01(obj[i] as number));
			if (!(score >= minScore)) continue;
			const col = i % cols;
			const row = Math.floor(i / cols);
			const cx = ((col + (boxes[i * 4] as number)) * stride - left) / scaleX;
			const cy = ((row + (boxes[i * 4 + 1] as number)) * stride - top) / scaleY;
			const halfW = (Math.exp(boxes[i * 4 + 2] as number) * stride) / (2 * scaleX);
			const halfH = (Math.exp(boxes[i * 4 + 3] as number) * stride) / (2 * scaleY);
			const x = Math.max(0, cx - halfW);
			const y = Math.max(0, cy - halfH);
			const w = Math.min(width, cx + halfW) - x;
			const h = Math.min(height, cy + halfH) - y;
			if (!(w >= smallest && h >= smallest)) continue;
			const landmark = (n: number) => ({
				x: ((col + (points[i * 10 + n * 2] as number)) * stride - left) / scaleX,
				y: ((row + (points[i * 10 + n * 2 + 1] as number)) * stride - top) / scaleY,
			});
			candidates.push({
				score,
				box: { x, y, width: w, height: h },
				landmarks: [landmark(0), landmark(1), landmark(2), landmark(3), landmark(4)],
			});
		}
	}

	const kept: DetectedFace[] = [];
	for (const face of candidates.sort((a, b) => b.score - a.score)) {
		if (kept.length >= maxFaces) break;
		if (!kept.some((other) => overlaps(face.box, other.box))) kept.push(face);
	}
	return kept;
}
