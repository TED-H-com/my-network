import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import sharp from "sharp";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { AppError } from "../../shared/errors.ts";

export interface DecodedCode {
	format: string;
	text: string;
}

async function loadReader() {
	// Pass bytes directly so Emscripten never needs its default CDN.
	const path = createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm");
	const wasmBinary = new Uint8Array(await readFile(path)).buffer;
	await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
}

let reader: Promise<void> | undefined;

async function pixels(image: Uint8Array) {
	try {
		const { data, info } = await sharp(image)
			.flatten({ background: "white" })
			.toColourspace("srgb")
			.ensureAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });
		return {
			width: info.width,
			height: info.height,
			colorSpace: "srgb" as const,
			data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length),
		};
	} catch (cause) {
		throw new AppError("unsupported_media", "Cannot read code image", { cause });
	}
}

export async function decodeCodes(image: Uint8Array): Promise<DecodedCode[]> {
	const input = await pixels(image);
	try {
		reader ??= loadReader();
		await reader;
		const codes = await readBarcodes(input, {
			formats: ["QRCode", "DataMatrix", "Aztec"],
			maxNumberOfSymbols: 0,
			textMode: "Plain",
		});
		return codes.filter((code) => code.isValid).map(({ format, text }) => ({ format, text }));
	} catch (cause) {
		reader = undefined;
		throw new AppError("internal", "Barcode reader failed", { cause });
	}
}
