import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import readerUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
import { printedFields } from "../../../src/web/ocr/fields.ts";
import { readPrint } from "../../../src/web/ocr/recognize.ts";
import { qrFields } from "./qr.ts";

prepareZXingModule({ overrides: { locateFile: () => readerUrl } });
async function codes(file: File) {
	const results = await readBarcodes(file, {
		formats: ["QRCode", "DataMatrix", "Aztec"],
		maxNumberOfSymbols: 8,
		textMode: "Plain",
	});
	return results.filter((result) => result.isValid).map((result) => result.text);
}

export async function scanCard(
	file: File,
	onProgress: (fraction: number) => void,
	signal?: AbortSignal,
) {
	const qr = await codes(file).catch(() => []);
	const text = await readPrint([file], onProgress, signal).catch((error) => {
		if (signal?.aborted || qr.length === 0) throw error;
		return "";
	});
	onProgress(1);
	const fields = { ...printedFields(text), ...qrFields(qr) };
	return { text, qr, fields };
}
