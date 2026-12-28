import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFStream } from "pdf-lib";
import sharp from "sharp";
import { expect, it } from "vitest";
import { renderScanSheet } from "./sheet.ts";

const options = {
	paper: "A4",
	card: { width: 90, height: 54 },
	marginMm: 30,
	backs: "beside",
	createdAt: new Date("2026-01-01T00:00:00Z"),
} as const;
const scan = (width: number) =>
	sharp({ create: { width, height: 54, channels: 3, background: "#123abc" } });

it("starts a new page with the back when a one-column sheet ends on the front", async () => {
	const front = await scan(90).png().toBuffer();
	const back = await scan(88).png().toBuffer();
	const result = await renderScanSheet(
		[
			{ front, back: null, copies: 3 },
			{ front, back },
		],
		options,
	);
	expect(result).toMatchObject({ columns: 1, rows: 4, pages: 2 });
	const pdf = await PDFDocument.load(result.pdf);
	const widths = pdf.getPages().map((page) => {
		const images = page.node.Resources()?.lookup(PDFName.of("XObject"), PDFDict);
		return images
			?.keys()
			.map((key) =>
				images.lookup(key, PDFStream).dict.lookup(PDFName.of("Width"), PDFNumber).asNumber(),
			);
	});
	expect(widths).toEqual([[90, 90, 90, 90], [88]]);
});

it("identifies the exact card and side for a decodable but unsupported TIFF scan", async () => {
	const front = await scan(90).png().toBuffer();
	const back = await scan(90).tiff().toBuffer();
	await expect(
		renderScanSheet(
			[
				{ front, back: null },
				{ front, back },
			],
			options,
		),
	).rejects.toMatchObject({
		code: "unsupported_media",
		message: "Cannot read card 1 back scan",
		details: { index: 1, side: "back" },
		cause: { message: "Unsupported scan format" },
	});
});
