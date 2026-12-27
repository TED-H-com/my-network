import sharp from "sharp";
import { AppError } from "../../shared/errors.ts";
import {
	isConvexQuad,
	type Quad,
	quadOutputSize,
	quadSchema,
	quadSignedArea,
} from "../../shared/geometry.ts";
import type { EncodedImage } from "./normalize.ts";
import type { WarpOptions } from "./types.ts";
import { type ImagingWorker, standaloneWorker } from "./worker.ts";

function outputSize(quad: Quad, maxSide: number) {
	if (!quadSchema.safeParse(quad).success || !Number.isSafeInteger(maxSide) || maxSide < 1) {
		throw new AppError("bad_request", "Invalid crop coordinates or size");
	}
	// Validate at the precision used by getPerspectiveTransform.
	const points = quad.map(({ x, y }) => ({ x: Math.fround(x), y: Math.fround(y) })) as Quad;
	const area = quadSignedArea(points);
	if (!Number.isFinite(area) || area < 1 || !isConvexQuad(points)) {
		throw new AppError("bad_request", "The crop needs four distinct clockwise corners");
	}
	const size = quadOutputSize(quad);
	const scale = Math.min(1, maxSide / Math.max(size.width, size.height));
	const width = Math.max(1, Math.round(size.width * scale));
	const height = Math.max(1, Math.round(size.height * scale));
	if (width * height > 80_000_000 || Math.max(width, height) >= 32767) {
		throw new AppError("bad_request", "Crop exceeds the image size limit");
	}
	return { width, height };
}

export async function warpWith(
	worker: ImagingWorker,
	image: Uint8Array,
	quad: Quad,
	options: WarpOptions = {},
): Promise<EncodedImage> {
	const { rotation = 0, maxSide = 2400 } = options;
	if (![0, 90, 180, 270].includes(rotation)) {
		throw new AppError("bad_request", "Rotation must be a quarter turn");
	}
	const { width, height } = outputSize(quad, maxSide);
	const { data, info } = await decode(image);
	const pixels = await worker.run({
		kind: "warp",
		data,
		width: info.width,
		height: info.height,
		quad,
		output: { width, height },
	});
	try {
		const result = await sharp(pixels, { raw: { width, height, channels: 3 } })
			.rotate(rotation)
			.toColourspace("srgb")
			.jpeg({ quality: 90 })
			.toBuffer({ resolveWithObject: true });
		return {
			bytes: result.data,
			mime: "image/jpeg",
			width: result.info.width,
			height: result.info.height,
		};
	} catch (cause) {
		throw new AppError("internal", "Could not flatten the card", { cause });
	}
}

export const warpCard = warpWith.bind(null, standaloneWorker);

async function decode(image: Uint8Array) {
	try {
		return await sharp(image, { failOn: "error", limitInputPixels: 80_000_000 })
			.rotate()
			.flatten({ background: "#ffffff" })
			.toColourspace("srgb")
			.raw()
			.toUint8Array();
	} catch (cause) {
		throw new AppError("unsupported_media", "Could not read the card image", { cause });
	}
}
