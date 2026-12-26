import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import QRCode from "qrcode";
import sharp from "sharp";
import { beforeAll, expect, it } from "vitest";
import { prepareZXingModule, writeBarcode } from "zxing-wasm/writer";
import { decodeCodes } from "./decode.ts";
import { parseQrPayload } from "./payload.ts";

const url = "https://example.test/card/42";
const card = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1500">
<rect width="100%" height="100%" fill="#f8f8f6"/>
<g font-family="sans-serif" fill="#203045" font-size="76">
<text x="140" y="230">Example Technology Co., Ltd.</text>
<text x="140" y="740" font-size="128">David Wang</text>
<text x="140" y="930">Director of Operations</text>
<text x="140" y="1310">david@example.test</text>
<text x="1610" y="1120">Save contact</text>
</g></svg>`);
let image: Buffer;
beforeAll(async () => {
	const input = await QRCode.toBuffer(url, { width: 432 });
	image = await sharp(card)
		.composite([{ input, left: 1650, top: 510 }])
		.png()
		.toBuffer();
});
it("reads a standalone PNG", async () => {
	expect(await decodeCodes(await QRCode.toBuffer("Hello"))).toEqual([
		{ format: "QRCode", text: "Hello" },
	]);
});
it.each([0, 90, 12])("reads an 18%%-width QR on a card rotated %i degrees", async (angle) => {
	const rotated = await sharp(image).rotate(angle, { background: "white" }).png().toBuffer();
	expect(await decodeCodes(rotated)).toEqual([{ format: "QRCode", text: url }]);
});
it.each(["webp", "jpeg"] as const)("reads a %s card", async (format) => {
	expect(await decodeCodes(await sharp(image).toFormat(format).toBuffer())).toEqual([
		{ format: "QRCode", text: url },
	]);
});
it("returns both QR codes", async () => {
	const values = ["first", "second"];
	const inputs = await Promise.all(values.map((text) => QRCode.toBuffer(text, { width: 320 })));
	const bytes = await sharp({
		create: { width: 950, height: 500, channels: 3, background: "white" },
	})
		.composite(inputs.map((input, i) => ({ input, left: 60 + i * 510, top: 90 })))
		.png()
		.toBuffer();
	expect((await decodeCodes(bytes)).map((c) => c.text).sort()).toEqual(values);
});
it("passes UTF-8 and CRLF intact to the vCard parser", async () => {
	const text =
		"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:王大明\r\nN:王;大明;;;\r\nORG:範例科技\r\nEND:VCARD\r\n";
	const [code] = await decodeCodes(await QRCode.toBuffer(text, { width: 600 }));
	expect(code?.text).toEqual(text);
	expect(parseQrPayload(code?.text ?? "")).toMatchObject({
		kind: "vcard",
		cards: [{ formattedName: "王大明", orgs: [{ name: "範例科技" }] }],
	});
});
it("returns no codes for ordinary artwork", async () => {
	expect(await decodeCodes(await sharp(card).png().toBuffer())).toEqual([]);
});
it("reports unreadable bytes as unsupported media", async () => {
	for (const bytes of [new Uint8Array(), Buffer.from("not an image")]) {
		await expect(decodeCodes(bytes)).rejects.toMatchObject({
			name: "AppError",
			code: "unsupported_media",
		});
	}
});
it.each(["MicroQRCode", "DataMatrix", "Aztec"] as const)("reads %s", async (format) => {
	const path = createRequire(import.meta.url).resolve("zxing-wasm/writer/zxing_writer.wasm");
	prepareZXingModule({ overrides: { wasmBinary: new Uint8Array(await readFile(path)).buffer } });
	const result = await writeBarcode("12345", { format, scale: 8 });
	expect(result.error).toBe("");
	expect(
		await decodeCodes(new Uint8Array((await result.image?.arrayBuffer()) ?? new ArrayBuffer(0))),
	).toEqual([{ format, text: "12345" }]);
});
