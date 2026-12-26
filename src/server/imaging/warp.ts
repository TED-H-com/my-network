import sharp from "sharp";
import { AppError } from "../../shared/errors.ts";
import {
	fullFrameQuad,
	isConvexQuad,
	type Quad,
	quadOutputSize,
	quadSchema,
	quadSignedArea,
} from "../../shared/geometry.ts";
import type { EncodedImage } from "./normalize.ts";
import { loadOpenCv, withCvResources } from "./opencv.ts";
import type { WarpOptions } from "./types.ts";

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

export async function warpCard(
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
	const cv = await loadOpenCv();
	try {
		const pixels = withCvResources((own) => {
			const src = own(cv.matFromArray(info.height, info.width, cv.CV_8UC3, data));
			const dst = own(new cv.Mat());
			const corners = (q: Quad) =>
				own(
					cv.matFromArray(
						4,
						1,
						cv.CV_32FC2,
						q.flatMap(({ x, y }) => [x, y]),
					),
				);
			const map = own(
				cv.getPerspectiveTransform(corners(quad), corners(fullFrameQuad(width, height))),
			);
			cv.warpPerspective(
				src,
				dst,
				map,
				new cv.Size(width, height),
				cv.INTER_LINEAR,
				cv.BORDER_REPLICATE,
			);
			// WASM memory can move during a concurrent request while Sharp encodes.
			return Buffer.from(dst.data);
		});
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

async function decode(image: Uint8Array) {
	try {
		return await sharp(image, { failOn: "error", limitInputPixels: 80_000_000 })
			.rotate()
			.flatten({ background: "#ffffff" })
			.toColourspace("srgb")
			.raw()
			.toBuffer({ resolveWithObject: true });
	} catch (cause) {
		throw new AppError("unsupported_media", "Could not read the card image", { cause });
	}
}
