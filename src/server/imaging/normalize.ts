import sharp, { type Sharp } from "sharp";
import { AppError } from "../../shared/errors.ts";

export interface EncodedImage {
	bytes: Buffer;
	mime: "image/jpeg" | "image/webp" | "image/png";
	width: number;
	height: number;
}

/** Longest side kept for a stored photo. Enough for small print on a card, small enough to upload. */
const MAX_STORED_SIDE = 4096;
/** Decoding refuses anything larger, which bounds memory on a hostile upload. */
export const MAX_INPUT_PIXELS = 80_000_000;

function decode(input: Uint8Array): Sharp {
	return sharp(input, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS });
}

function unsupported(error: unknown): AppError {
	return new AppError("unsupported_media", "The file is not an image this server can read", {
		cause: error,
	});
}

/** Restrict LINE attachments to the three picture formats accepted for display. */
export async function checkPictureFormat(input: Uint8Array): Promise<void> {
	const { format } = await decode(input)
		.metadata()
		.catch((error: unknown) => {
			throw unsupported(error);
		});
	if (format !== "jpeg" && format !== "png" && format !== "webp")
		throw new AppError("unsupported_media", "Expected JPEG, PNG or WebP");
}

/**
 * Turns an uploaded photo into the form that is stored as the "original": upright pixels (the
 * EXIF orientation is applied), sRGB JPEG, longest side at most `MAX_STORED_SIDE`, and no
 * metadata. Dropping metadata removes the GPS position a phone embeds in every photo.
 *
 * Plain libjpeg-turbo encoding, not mozjpeg: on a 3000x2250 card photo mozjpeg took 852 ms
 * against 216 ms for files 15 % smaller (median of 5 on the development machine). The owner
 * waits for this on every photographed side, so speed wins over the disk it saves.
 */
export async function normalizePhoto(
	input: Uint8Array,
	maxSide: number = MAX_STORED_SIDE,
): Promise<EncodedImage> {
	try {
		const { data, info } = await decode(input)
			.rotate()
			.resize({ width: maxSide, height: maxSide, fit: "inside", withoutEnlargement: true })
			.flatten({ background: "#ffffff" })
			.toColourspace("srgb")
			.jpeg({ quality: 90 })
			.toBuffer({ resolveWithObject: true });
		return { bytes: data, mime: "image/jpeg", width: info.width, height: info.height };
	} catch (error) {
		throw unsupported(error);
	}
}

/** A display-only JPEG. The source is already an upright stored crop. */
export async function enhanceCrop(input: Uint8Array): Promise<Buffer> {
	try {
		return await decode(input).normalise().sharpen({ sigma: 0.8 }).jpeg({ quality: 90 }).toBuffer();
	} catch (error) {
		throw unsupported(error);
	}
}

/** Small WebP preview for lists and the photo wall. */
export async function makeThumbnail(input: Uint8Array, maxSide = 480): Promise<EncodedImage> {
	try {
		const { data, info } = await decode(input)
			.rotate()
			.resize({ width: maxSide, height: maxSide, fit: "inside", withoutEnlargement: true })
			.webp({ quality: 78 })
			.toBuffer({ resolveWithObject: true });
		return { bytes: data, mime: "image/webp", width: info.width, height: info.height };
	} catch (error) {
		throw unsupported(error);
	}
}

/** Longest side of a picture sent to a language model. Small print stays legible at this size. */
const MAX_MODEL_SIDE = 2048;

/**
 * The picture as a language model is given it: JPEG, longest side at most `MAX_MODEL_SIDE`. A
 * stored card can be several megabytes; this keeps a two-sided request well inside every
 * provider's limits without costing the model anything it could read.
 */
export async function toModelImage(input: Uint8Array): Promise<EncodedImage> {
	try {
		const { data, info } = await decode(input)
			.rotate()
			.resize({
				width: MAX_MODEL_SIDE,
				height: MAX_MODEL_SIDE,
				fit: "inside",
				withoutEnlargement: true,
			})
			.flatten({ background: "#ffffff" })
			.toColourspace("srgb")
			.jpeg({ quality: 88 })
			.toBuffer({ resolveWithObject: true });
		return { bytes: data, mime: "image/jpeg", width: info.width, height: info.height };
	} catch (error) {
		throw unsupported(error);
	}
}

/** Inspect the source orientation before applying it. A metadata probe alone
 * would accept a readable header followed by a broken pixel stream. */
export async function inspectPhoto(input: Uint8Array) {
	try {
		const { format, orientation } = await decode(input).metadata();
		if (format !== "jpeg" && format !== "png" && format !== "webp") throw unsupported(format);
		await makeThumbnail(input);
		return orientation ?? 1;
	} catch (error) {
		throw unsupported(error);
	}
}
