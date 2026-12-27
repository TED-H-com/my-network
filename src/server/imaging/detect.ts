import sharp from "sharp";
import { AppError } from "../../shared/errors.ts";
import { fullFrameQuad, orderQuad, scaleQuad } from "../../shared/geometry.ts";
import type { QuadDetection } from "./types.ts";
import { type ImagingWorker, standaloneWorker } from "./worker.ts";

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
			.toUint8Array();
		return { data, info, ...autoOrient };
	} catch (cause) {
		throw new AppError("unsupported_media", "Could not read the card image", { cause });
	}
}

export async function detectWith(worker: ImagingWorker, image: Uint8Array): Promise<QuadDetection> {
	const { data, info, width, height } = await preview(image);
	const fallback: QuadDetection = {
		quad: fullFrameQuad(width, height),
		method: "full-frame",
		confidence: 0,
	};
	if (Math.min(info.width, info.height) < 32) return fallback;
	const found = await worker.run({ kind: "detect", data, width: info.width, height: info.height });
	if (!found) return fallback;
	const quad = orderQuad(scaleQuad(found.quad, width / info.width, height / info.height));
	return { ...found, quad };
}

export const detectCardQuad = detectWith.bind(null, standaloneWorker);
