import {
	decodePDFRawStream,
	PDFArray,
	PDFDict,
	PDFDocument,
	PDFName,
	PDFNumber,
	type PDFPage,
	PDFRawStream,
} from "pdf-lib";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { CARD_SIZES_MM } from "../../shared/card-sizes.ts";
import { renderScanSheet, type SheetCard, type SheetOptions } from "./sheet.ts";

const pt = 72 / 25.4;
const defaults: SheetOptions = {
	paper: "A4",
	card: CARD_SIZES_MM["90x54"],
	backs: "none",
	createdAt: new Date("2026-01-01T12:34:56Z"),
};
const solid = (width: number, height: number) =>
	sharp({ create: { width, height, channels: 3, background: "#24648c" } });
const front = await solid(900, 540).jpeg().toBuffer();
const portrait = await solid(540, 900).webp().toBuffer();
const single = { front, back: null };

async function render(cards: SheetCard[], options: Partial<SheetOptions> = {}) {
	const result = await renderScanSheet(cards, { ...defaults, ...options });
	const doc = await PDFDocument.load(result.pdf, { updateMetadata: false });
	expect(doc.getPageCount()).toBe(result.pages);
	return { ...result, doc };
}

function content(page: PDFPage) {
	const contents = page.node.Contents();
	if (!(contents instanceof PDFArray)) throw new Error("Missing PDF streams");
	return contents
		.asArray()
		.map((_, i) =>
			Buffer.from(decodePDFRawStream(contents.lookup(i, PDFRawStream)).decode()).toString("ascii"),
		)
		.join("\n");
}

function matrices(page: PDFPage) {
	const stream = content(page);
	const result = [...stream.matchAll(/^([-\d. ]+) cm\n\/\S+ Do$/gm)].map((match) => {
		const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = String(match[1]).split(" ").map(Number);
		return {
			a,
			b,
			c,
			d,
			e,
			f,
			x: e + Math.min(a, c, 0),
			y: f + Math.min(b, d, 0),
			w: Math.abs(a + c),
			h: Math.abs(b + d),
		};
	});
	expect(result.length).toBe(stream.match(/ Do\n/g)?.length ?? 0);
	return result;
}

function images(doc: PDFDocument) {
	return doc.context.enumerateIndirectObjects().flatMap(([, obj]) => {
		if (
			!(obj instanceof PDFRawStream) ||
			obj.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")
		)
			return [];
		const size = (key: string) => obj.dict.lookup(PDFName.of(key), PDFNumber).asNumber();
		return [{ width: size("Width"), height: size("Height"), jpeg: obj.contents }];
	});
}

describe("scan sheet geometry", () => {
	it.each([
		[1, 1],
		[10, 2],
		[11, 2],
	])("prints %i copies on %i A4 pages", async (copies, pages) => {
		const result = await render([{ ...single, copies }]);
		expect(result).toMatchObject({ pages, columns: 2, rows: 4, slotsPerPage: 8 });
		const scans = result.doc.getPages().flatMap((page) => {
			expect(page.getWidth()).toBeCloseTo(210 * pt, 4);
			expect(page.getHeight()).toBeCloseTo(297 * pt, 4);
			return matrices(page);
		});
		expect(scans).toHaveLength(copies);
		for (const [i, { x, y, w, h }] of scans.entries()) {
			expect(w).toBeCloseTo(90 * pt, 2);
			expect(h).toBeCloseTo(54 * pt, 2);
			expect(x).toBeCloseTo((12.5 + (i % 2) * 95) * pt, 2);
			expect(y).toBeCloseTo((210 - Math.floor((i % 8) / 2) * 59) * pt, 2);
		}
	});
	it("centres letterboxed and pillarboxed images at their original aspect ratio", async () => {
		const wide = await solid(1000, 400).png().toBuffer();
		const square = await solid(800, 800).jpeg().toBuffer();
		const { doc } = await render([{ front: wide, back: square }], { backs: "beside" });
		const [first, second] = matrices(doc.getPage(0));
		expect(first?.w).toBeCloseTo(90 * pt, 2);
		expect(first?.h).toBeCloseTo(36 * pt, 2);
		expect(first?.y).toBeCloseTo(219 * pt, 2);
		expect(second?.w).toBeCloseTo(54 * pt, 2);
		expect(second?.h).toBeCloseTo(54 * pt, 2);
		expect(second?.x).toBeCloseTo(125.5 * pt, 2);
	});
	it("applies EXIF before rotating, and aligns the top edge of a portrait with its mirrored back", async () => {
		const rotated = await solid(900, 540).withMetadata({ orientation: 6 }).jpeg().toBuffer();
		const { doc } = await render(
			[{ front: rotated, back: portrait }, single, { front, back: front }],
			{ backs: "duplex" },
		);
		const page = doc.getPage(0);
		const fronts = matrices(page);
		const backs = matrices(doc.getPage(1));
		expect(backs).toHaveLength(2);
		expect(images(doc)[0]).toMatchObject({ width: 540, height: 900 });
		const a = fronts[0];
		const b = backs[0];
		if (!a || !b) throw new Error("Missing portrait");
		expect(a.b).toBeCloseTo(54 * pt, 2);
		expect(a.c).toBeCloseTo(-90 * pt, 2);
		expect(b.b).toBeCloseTo(-54 * pt, 2);
		expect(b.c).toBeCloseTo(90 * pt, 2);
		// The image top is v=1 in PDF space. Reflect its two endpoints
		// (u,1) across the page centre and compare to the back at (1-u,1).
		for (const u of [0, 1]) {
			expect(page.getWidth() - (a.a * u + a.c + a.e)).toBeCloseTo(b.a * (1 - u) + b.c + b.e, 2);
			expect(a.b * u + a.d + a.f).toBeCloseTo(b.b * (1 - u) + b.d + b.f, 2);
		}
		expect(backs[1]?.x).toBeCloseTo(107.5 * pt, 2);
		expect(backs[1]?.y).toBeCloseTo(151 * pt, 2);
		expect(backs[1]?.a).toBeCloseTo(90 * pt, 2);
	});
	it("skips empty back pages and keeps the occupied back slots", async () => {
		const { doc } = await render(
			[{ ...single, copies: 8 }, single, { front, back: front }, { ...single, copies: 8 }],
			{ backs: "duplex" },
		);
		expect(doc.getPages().map((p) => matrices(p).length)).toEqual([8, 8, 1, 2]);
		expect(matrices(doc.getPage(2))[0]?.x).toBeCloseTo(12.5 * pt, 2);
	});
	it("moves a pair to the next row and uses the same rotation for both", async () => {
		const { doc } = await render([single, { front: portrait, back: portrait }], {
			backs: "beside",
		});
		const [, a, b] = matrices(doc.getPage(0));
		expect(a?.x).toBeCloseTo(12.5 * pt, 2);
		expect(b?.x).toBeCloseTo(107.5 * pt, 2);
		expect(a?.y).toBeCloseTo(151 * pt, 2);
		expect(a?.y).toEqual(b?.y);
		expect(a?.b).toEqual(b?.b);
	});
	it("stacks pairs on a single-column Letter page", async () => {
		const { doc, columns } = await render([{ front, back: front }], {
			paper: "Letter",
			card: { width: 120, height: 72 },
			backs: "beside",
		});
		const page = doc.getPage(0);
		expect(columns).toBe(1);
		expect(page.getSize()).toEqual({ width: expect.closeTo(612), height: expect.closeTo(792) });
		const [a, b] = matrices(page);
		expect(a?.x).toEqual(b?.x);
		expect(Number(a?.y) - Number(b?.y)).toBeCloseTo(77 * pt, 2);
	});
	it.each([
		[5, 64],
		[2, 24],
	])("keeps every crop mark outside all images with %i mm gaps", async (gapMm, count) => {
		const { doc } = await render([{ ...single, copies: 8 }], { gapMm });
		const page = doc.getPage(0);
		const boxes = matrices(page);
		const lines = [...content(page).matchAll(/([-\d.]+) ([-\d.]+) m\n([-\d.]+) ([-\d.]+) l/g)];
		expect(lines).toHaveLength(count);
		expect(content(page).match(/0 0 0 RG\n0\.25 w/g)).toHaveLength(count);
		for (const line of lines) {
			const [, x = 0, y = 0, endX = 0, endY = 0] = line.map(Number);
			expect(Math.hypot(endX - x, endY - y)).toBeCloseTo(3 * pt, 4);
			const distances = boxes.map((box) =>
				Math.hypot(
					Math.max(0, box.x - x, x - box.x - box.w),
					Math.max(0, box.y - y, y - box.y - box.h),
				),
			);
			expect(Math.min(...distances)).toBeCloseTo(pt, 4);
			for (const box of boxes) {
				expect(
					Math.max(x, endX) < box.x ||
						Math.min(x, endX) > box.x + box.w ||
						Math.max(y, endY) < box.y ||
						Math.min(y, endY) > box.y + box.h,
				).toBe(true);
			}
		}
	});
});

describe("PDF resources", () => {
	it("is reproducible, embeds identical bytes once and needs no fonts", async () => {
		const cards = [{ front, back: Uint8Array.from(front), copies: 10 }];
		const options = { backs: "duplex", cropMarks: false } as const;
		const { doc, pdf } = await render(cards, options);
		expect(Buffer.compare(pdf, (await render(cards, options)).pdf)).toBe(0);
		expect(images(doc)).toHaveLength(1);
		expect(doc.getTitle()).toBe("My Network scan sheet");
		expect(doc.getProducer()).toBe("My Network");
		expect(doc.getCreator()).toBe("My Network");
		expect(doc.getCreationDate()).toEqual(defaults.createdAt);
		expect(doc.getModificationDate()).toEqual(defaults.createdAt);
		for (const page of doc.getPages()) {
			expect(content(page)).not.toContain(" l\n");
			expect(
				page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict)?.keys() ?? [],
			).toHaveLength(0);
		}
	});
	it("caps both axes at 600 dpi without enlarging small images and flattens transparent pixels", async () => {
		const large = await solid(6000, 3600).jpeg().toBuffer();
		const small = await sharp({
			create: { width: 600, height: 360, channels: 4, background: "#00000000" },
		})
			.png()
			.toBuffer();
		const { doc } = await render([{ front: large, back: small }], { backs: "beside" });
		const [a, b] = images(doc);
		expect(a).toMatchObject({
			width: Math.floor((90 * 600) / 25.4),
			height: Math.floor((54 * 600) / 25.4),
		});
		expect(b).toMatchObject({ width: 600, height: 360 });
		const image = sharp(b?.jpeg);
		expect(await image.metadata()).toMatchObject({ format: "jpeg", space: "srgb" });
		expect((await image.stats()).channels.map((c) => c.min)).toEqual([255, 255, 255]);
	});
});

describe("sheet input errors", () => {
	it.each([0, 0.5, 51, NaN])("rejects %s copies", async (copies) => {
		await expect(render([{ ...single, copies }])).rejects.toMatchObject({ code: "bad_request" });
	});
	it("checks empty and oversized jobs before decoding", async () => {
		await expect(render([])).rejects.toMatchObject({ code: "bad_request" });
		const many = Array.from({ length: 5 }, () => ({ front, back: front, copies: 50 }));
		await expect(render([...many, single], { backs: "duplex" })).rejects.toMatchObject({
			code: "bad_request",
		});
	});
	it.each([
		{ marginMm: 31 },
		{ gapMm: -1 },
		{ gapMm: 21 },
		{ card: { width: 50, height: 51 } },
		{ card: { width: 121, height: 60 } },
		{ card: { width: 90, height: 29 } },
		{ createdAt: new Date(NaN) },
	])("rejects invalid options %j", async (options) => {
		await expect(render([single], options)).rejects.toMatchObject({ code: "bad_request" });
	});
	it.each(["front", "back"])("identifies a corrupt %s scan and its card index", async (side) => {
		await expect(
			render([single, { ...single, [side]: new Uint8Array([1, 2, 3]) }], { backs: "duplex" }),
		).rejects.toMatchObject({
			code: "unsupported_media",
			message: expect.stringContaining(`1 ${side}`),
			details: { index: 1, side },
		});
	});
});
