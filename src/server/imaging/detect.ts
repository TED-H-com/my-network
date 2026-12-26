import type { Mat } from "@techstark/opencv-js";
import sharp from "sharp";
import { AppError } from "../../shared/errors.ts";
import {
	fullFrameQuad,
	isConvexQuad,
	orderQuad,
	type Point,
	type Quad,
	quadArea,
	quadOutputSize,
	scaleQuad,
} from "../../shared/geometry.ts";
import { loadOpenCv, withCvResources } from "./opencv.ts";
import type { QuadDetection } from "./types.ts";

type Cv = Awaited<ReturnType<typeof loadOpenCv>>;
type Method = Exclude<QuadDetection["method"], "full-frame">;
const MIN_SHARE = 0.08;
const MAX_SHARE = 0.95;

// A good outline needs evidence on all four sides. A dense patch of text or a
// rounded object can otherwise have a very convincing polygon approximation.
function sideSupport(a: Point, b: Point, edges: Mat, radius: number): number {
	const { rows, cols, data } = edges;
	let hits = 0;
	const samples = 64;
	for (let i = 0; i < samples; i++) {
		const t = (i + 0.5) / samples;
		const x = Math.round(a.x + t * (b.x - a.x));
		const y = Math.round(a.y + t * (b.y - a.y));
		for (let row = Math.max(y - radius, 0); row <= Math.min(y + radius, rows - 1); row++) {
			const start = row * cols + Math.max(0, x - radius);
			const end = row * cols + Math.min(cols, x + radius + 1);
			if (end > start && data.subarray(start, end).some(Boolean)) {
				hits++;
				break;
			}
		}
	}
	return hits / samples;
}

function score(
	quad: Quad,
	method: Method,
	regionArea: number,
	edges: Mat,
): QuadDetection | undefined {
	const area = quadArea(quad);
	const share = area / (edges.rows * edges.cols);
	if (share < MIN_SHARE || share > MAX_SHARE || !isConvexQuad(quad)) return;
	const { width, height } = quadOutputSize(quad);
	const aspect = Math.max(width, height) / Math.min(width, height);
	const rectangularity = Math.min(1, area / (width * height));
	const fit = Math.min(regionArea / area, area / regionArea);
	if (aspect < 1.2 || aspect > 2.4 || rectangularity < 0.83 || fit < 0.9) return;

	const radius = method === "contour" ? 3 : 5;
	const [a, b, c, d] = quad;
	const support = [
		sideSupport(a, b, edges, radius),
		sideSupport(b, c, edges, radius),
		sideSupport(c, d, edges, radius),
		sideSupport(d, a, edges, radius),
	];
	const mean = support.reduce((sum, value) => sum + value, 0) / 4;
	if (Math.min(...support) < 0.4 || mean < 0.72) return;

	const aspectFit = 1 - Math.abs(aspect - 1.65) / 0.8;
	const reliability = method === "contour" ? 1 : method === "flood" ? 0.85 : 0.65;
	const confidence =
		reliability *
		(0.4 * mean +
			0.2 * aspectFit +
			0.15 * rectangularity +
			0.15 * fit +
			0.1 * Math.min(1, share / 0.6));
	return { quad, method, confidence };
}

function approximate(cv: Cv, curve: Mat, polygon: Mat): Quad | undefined {
	const perimeter = cv.arcLength(curve, true);
	for (const fraction of [0.008, 0.015, 0.025, 0.04]) {
		cv.approxPolyDP(curve, polygon, fraction * perimeter, true);
		if (polygon.rows < 4) break;
		if (polygon.rows === 4 && cv.isContourConvex(polygon)) {
			return orderQuad(
				Array.from({ length: 4 }, (_, i) => ({
					x: polygon.intAt(i, 0),
					y: polygon.intAt(i, 1),
				})),
			);
		}
	}
	return undefined;
}

function byContours(cv: Cv, rgb: Mat): QuadDetection | undefined {
	return withCvResources((own) => {
		const gray = own(new cv.Mat());
		const edges = own(new cv.Mat());
		const dilated = own(new cv.Mat());
		const kernel = own(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
		const contours = own(new cv.MatVector());
		const hierarchy = own(new cv.Mat());
		const polygon = own(new cv.Mat());
		cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
		cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 1.2);
		let best: QuadDetection | undefined;
		for (const [low, high] of [
			[50, 140],
			[20, 60],
			[8, 24],
			[5, 14],
		] as const) {
			// Average out sensor noise before the most sensitive pass.
			if (low === 5) cv.GaussianBlur(gray, gray, new cv.Size(13, 13), 2.4);
			cv.Canny(gray, edges, low, high);
			cv.dilate(edges, dilated, kernel);
			cv.findContours(dilated, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
			for (let i = 0; i < contours.size(); i++) {
				const contour = contours.get(i);
				try {
					const area = cv.contourArea(contour);
					if (area < rgb.rows * rgb.cols * MIN_SHARE) continue;
					const quad = approximate(cv, contour, polygon);
					if (!quad) continue;
					const candidate = score(quad, "contour", area, edges);
					if (candidate && (!best || candidate.confidence > best.confidence)) best = candidate;
				} finally {
					contour.delete();
				}
			}
		}
		return best;
	});
}

function percentile(values: number[], fraction: number): number {
	values.sort((a, b) => a - b);
	return values[Math.floor(values.length * fraction)] ?? 0;
}

// Estimate both the background colour and its variation from a narrow rim.
function borderDistance(rgb: Mat, distances: Mat): number {
	const { rows, cols, data } = rgb;
	const rim: number[] = [];
	for (let y = 0; y < rows; y++) {
		for (let x = 0; x < cols; x++) {
			if (Math.min(x, y, cols - 1 - x, rows - 1 - y) < 3) rim.push(y * cols + x);
		}
	}
	const median = (channel: number) =>
		percentile(
			rim.map((i) => data[3 * i + channel] ?? 0),
			0.5,
		);
	const red = median(0);
	const green = median(1);
	const blue = median(2);
	// Opposite rim samples estimate the illumination change across the desk.
	const difference = (a: number, b: number) => (data[3 * a + 1] ?? 0) - (data[3 * b + 1] ?? 0);
	const dx =
		percentile(
			Array.from({ length: rows }, (_, y) => difference((y + 1) * cols - 1, y * cols)),
			0.5,
		) /
		(cols - 1);
	const dy =
		percentile(
			Array.from({ length: cols }, (_, x) => difference((rows - 1) * cols + x, x)),
			0.5,
		) /
		(rows - 1);
	const out = distances.data;
	for (let i = 0; i < out.length; i++) {
		const light = dx * ((i % cols) - (cols - 1) / 2) + dy * (Math.floor(i / cols) - (rows - 1) / 2);
		const r = (data[3 * i] ?? 0) - red - light;
		const g = (data[3 * i + 1] ?? 0) - green - light;
		const b = (data[3 * i + 2] ?? 0) - blue - light;
		out[i] = Math.min(255, Math.sqrt(r * r + g * g + b * b));
	}
	return percentile(
		rim.map((i) => out[i] ?? 0),
		0.8,
	);
}

function byColour(cv: Cv, rgb: Mat): QuadDetection | undefined {
	return withCvResources((own) => {
		const smooth = own(new cv.Mat());
		const distances = own(new cv.Mat(rgb.rows, rgb.cols, cv.CV_8UC1));
		const mask = own(new cv.Mat());
		const edges = own(new cv.Mat());
		const kernel = own(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7)));
		const contours = own(new cv.MatVector());
		const hierarchy = own(new cv.Mat());
		const hull = own(new cv.Mat());
		const polygon = own(new cv.Mat());
		cv.GaussianBlur(rgb, smooth, new cv.Size(0, 0), 4);
		const spread = borderDistance(smooth, distances);
		cv.threshold(distances, mask, Math.max(8, spread * 1.2 + 3), 255, cv.THRESH_BINARY);
		cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, kernel);
		cv.morphologyEx(mask, mask, cv.MORPH_OPEN, kernel);
		cv.Canny(mask, edges, 50, 150);
		cv.findContours(mask, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
		let largest = 0;
		for (let i = 0; i < contours.size(); i++) {
			const region = contours.get(i);
			try {
				const area = cv.contourArea(region);
				if (area > largest) {
					largest = area;
					cv.convexHull(region, hull);
				}
			} finally {
				region.delete();
			}
		}
		if (largest < rgb.rows * rgb.cols * MIN_SHARE) return;
		const quad = approximate(cv, hull, polygon);
		if (quad) {
			const candidate = score(quad, "flood", largest, edges);
			if (candidate) return candidate;
		}
		const rect = orderQuad(cv.RotatedRect.points(cv.minAreaRect(hull)));
		return score(rect, "min-area-rect", largest, edges);
	});
}

async function preview(image: Uint8Array) {
	try {
		const source = sharp(image, { failOn: "error", limitInputPixels: 80_000_000 });
		const { autoOrient } = await source.metadata();
		const { data, info } = await source
			.rotate()
			.resize({ width: 800, height: 800, fit: "inside", withoutEnlargement: true })
			.flatten({ background: "#ffffff" })
			.toColourspace("srgb")
			.raw()
			.toBuffer({ resolveWithObject: true });
		return { data, info, ...autoOrient };
	} catch (cause) {
		throw new AppError("unsupported_media", "Could not read the card image", { cause });
	}
}

export async function detectCardQuad(image: Uint8Array): Promise<QuadDetection> {
	const { data, info, width, height } = await preview(image);
	const fallback: QuadDetection = {
		quad: fullFrameQuad(width, height),
		method: "full-frame",
		confidence: 0,
	};
	if (Math.min(info.width, info.height) < 32) return fallback;
	const cv = await loadOpenCv();
	try {
		const found = withCvResources((own) => {
			const rgb = own(cv.matFromArray(info.height, info.width, cv.CV_8UC3, data));
			return byContours(cv, rgb) ?? byColour(cv, rgb);
		});
		if (!found) return fallback;
		const quad = orderQuad(scaleQuad(found.quad, width / info.width, height / info.height));
		return { ...found, quad };
	} catch (cause) {
		throw new AppError("internal", "Could not detect the card outline", { cause });
	}
}
