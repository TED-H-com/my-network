import { createHash } from "node:crypto";
import {
	concatTransformationMatrix,
	drawObject,
	PDFDocument,
	type PDFImage,
	type PDFPage,
	popGraphicsState,
	pushGraphicsState,
	rgb,
} from "pdf-lib";
import sharp from "sharp";
import { AppError, badRequest } from "../../shared/errors.ts";
import type { CardSide } from "../../shared/vocab.ts";

export const PAPER_SIZES_MM = {
	A4: { width: 210, height: 297 },
	Letter: { width: 215.9, height: 279.4 },
} as const;

/** Common business card sizes, landscape, in millimetres. */
export const CARD_SIZES_MM = {
	"90x54": { width: 90, height: 54 },
	"91x55": { width: 91, height: 55 },
	"88.9x50.8": { width: 88.9, height: 50.8 },
	"85x55": { width: 85, height: 55 },
	"85.6x54": { width: 85.6, height: 54 },
} as const;

export interface SheetCard {
	front: Uint8Array;
	back: Uint8Array | null;
	copies?: number;
}

export interface SheetOptions {
	paper: keyof typeof PAPER_SIZES_MM;
	card: { width: number; height: number };
	marginMm?: number;
	gapMm?: number;
	cropMarks?: boolean;
	backs: "none" | "beside" | "duplex";
	createdAt: Date;
}

export interface SheetResult {
	pdf: Uint8Array;
	pages: number;
	slotsPerPage: number;
	columns: number;
	rows: number;
}

const PT = 72 / 25.4;

function gridFor({
	paper,
	card,
	marginMm: margin = 10,
	gapMm: gap = 5,
	backs,
	createdAt,
}: SheetOptions) {
	if (
		!Object.hasOwn(PAPER_SIZES_MM, paper) ||
		!["none", "beside", "duplex"].includes(backs) ||
		!(createdAt instanceof Date) ||
		!Number.isFinite(createdAt.getTime())
	) {
		throw badRequest("Invalid paper, backs mode or creation date");
	}
	const { width, height } = card;
	if (
		![width, height, margin, gap].every(Number.isFinite) ||
		width < height ||
		height < 30 ||
		width > 120 ||
		margin < 0 ||
		margin > 30 ||
		gap < 0 ||
		gap > 20
	) {
		throw badRequest("Invalid card size, margin or gap");
	}
	const page = PAPER_SIZES_MM[paper];
	// Allow for roundoff when the final slot ends exactly at the margin.
	const count = (length: number, size: number) =>
		Math.floor((length - 2 * margin + gap) / (size + gap) + 1e-10);
	const columns = count(page.width, width);
	const rows = count(page.height, height);
	if (!columns || !rows) throw badRequest("No card fits inside the margins");
	return {
		columns,
		rows,
		slotsPerPage: columns * rows,
		page,
		gap,
		width,
		height,
		left: (page.width - columns * width - (columns - 1) * gap) / 2,
		top: (page.height - rows * height - (rows - 1) * gap) / 2,
	};
}

export function sheetCapacity(options: SheetOptions): number {
	return gridFor(options).slotsPerPage;
}

type Grid = ReturnType<typeof gridFor>;
interface Placement {
	index: number;
	side: CardSide;
	bytes: Uint8Array;
	slot: number;
}

function paginate(cards: readonly SheetCard[], mode: SheetOptions["backs"], grid: Grid) {
	if (!cards.length) throw badRequest("Supply at least one card");
	const pages: Placement[][] = [];
	let fronts: Placement[] = [];
	let backs: Placement[] = [];
	let slot = 0;
	let used = 0;
	function nextPage() {
		if (fronts.length) pages.push(fronts);
		if (backs.length) pages.push(backs);
		fronts = [];
		backs = [];
		slot = 0;
	}
	for (const [index, card] of cards.entries()) {
		const copies = card.copies ?? 1;
		if (!Number.isInteger(copies) || copies < 1 || copies > 50) {
			throw badRequest("Copies must be an integer from 1 to 50");
		}
		const back = mode === "none" ? null : card.back;
		used += copies * (back ? 2 : 1);
		if (used > 500) throw badRequest("A scan sheet may contain at most 500 occupied slots");
		for (let copy = 0; copy < copies; copy++) {
			const pair = mode === "beside" && back !== null;
			if (pair && grid.columns > 1 && slot % grid.columns === grid.columns - 1) slot++;
			if (slot >= grid.slotsPerPage) nextPage();
			fronts.push({ index, side: "front", bytes: card.front, slot });
			if (back && mode === "duplex") {
				const mirrored = slot + grid.columns - 1 - 2 * (slot % grid.columns);
				backs.push({ index, side: "back", bytes: back, slot: mirrored });
			}
			slot++;
			if (back && pair) {
				if (slot === grid.slotsPerPage) nextPage();
				fronts.push({ index, side: "back", bytes: back, slot });
				slot++;
			}
		}
	}
	nextPage();
	return pages;
}

interface Scan {
	image: PDFImage;
	width: number;
	height: number;
	portrait: boolean;
}

async function embedScan(
	doc: PDFDocument,
	{ bytes, index, side }: Placement,
	grid: Grid,
): Promise<Scan> {
	try {
		const input = sharp(bytes, { failOn: "error", limitInputPixels: 80_000_000 });
		const {
			format,
			autoOrient: { width, height },
		} = await input.metadata();
		if (!["jpeg", "png", "webp"].includes(format)) throw new Error("Unsupported scan format");
		const portrait = height > width;
		// Keep the original aspect ratio in the PDF even when pixel counts must round down.
		const scale = Math.min(
			grid.width / Math.max(width, height),
			grid.height / Math.min(width, height),
		);
		const pixels = (n: number) => Math.max(1, Math.min(n, Math.floor((n * scale * 600) / 25.4)));
		const jpeg = await input
			.autoOrient()
			.resize(pixels(width), pixels(height), { fit: "fill", withoutEnlargement: true })
			.flatten({ background: "white" })
			.toColourspace("srgb")
			.jpeg({ quality: 90 })
			.toBuffer();
		return {
			image: await doc.embedJpg(jpeg),
			portrait,
			width: Math.max(width, height) * scale * PT,
			height: Math.min(width, height) * scale * PT,
		};
	} catch (cause) {
		throw new AppError("unsupported_media", `Cannot read card ${index} ${side} scan`, {
			cause,
			details: { index, side },
		});
	}
}

function marks(page: PDFPage, grid: Grid, x: number, y: number, column: number, row: number) {
	function line(a: number, b: number, dx: number, dy: number) {
		page.drawLine({
			start: { x: a + dx * PT, y: b + dy * PT },
			end: { x: a + 4 * dx * PT, y: b + 4 * dy * PT },
			thickness: 0.25,
			color: rgb(0, 0, 0),
		});
	}
	for (const dx of [-1, 1]) {
		for (const dy of [-1, 1]) {
			const a = x + (dx > 0 ? grid.width * PT : 0);
			const b = y + (dy > 0 ? grid.height * PT : 0);
			if (grid.gap >= 4 || column === (dx < 0 ? 0 : grid.columns - 1)) line(a, b, dx, 0);
			if (grid.gap >= 4 || row === (dy > 0 ? 0 : grid.rows - 1)) line(a, b, 0, dy);
		}
	}
}

function drawScan(page: PDFPage, scan: Scan, x: number, y: number, reverse: boolean) {
	const { width: w, height: h, image, portrait } = scan;
	// In PDF coordinates +90° pivots about the bottom right, -90° about the top left.
	// Thus the top of a portrait faces the opposite edge after a long-edge flip.
	let transform = concatTransformationMatrix(w, 0, 0, h, x, y);
	if (portrait) {
		transform = reverse
			? concatTransformationMatrix(0, -h, w, 0, x, y + h)
			: concatTransformationMatrix(0, h, -w, 0, x + w, y);
	}
	page.pushOperators(
		pushGraphicsState(),
		transform,
		drawObject(page.node.newXObject("Scan", image.ref)),
		popGraphicsState(),
	);
}

export async function renderScanSheet(
	cards: readonly SheetCard[],
	options: SheetOptions,
): Promise<SheetResult> {
	const grid = gridFor(options);
	const { columns, rows, slotsPerPage } = grid;
	const pages = paginate(cards, options.backs, grid);
	const doc = await PDFDocument.create({ updateMetadata: false });
	doc.setTitle("My Network scan sheet");
	doc.setCreator("My Network");
	doc.setProducer("My Network");
	doc.setCreationDate(options.createdAt);
	doc.setModificationDate(options.createdAt);
	const scans = new Map<string, Scan>();
	const digests = new WeakMap<Uint8Array, string>();
	for (const placements of pages) {
		const page = doc.addPage([grid.page.width * PT, grid.page.height * PT]);
		for (const placement of placements) {
			const { bytes, slot } = placement;
			const key = digests.get(bytes) ?? createHash("sha256").update(bytes).digest("hex");
			digests.set(bytes, key);
			let scan = scans.get(key);
			if (!scan) {
				scan = await embedScan(doc, placement, grid);
				scans.set(key, scan);
			}
			const column = slot % columns;
			const row = Math.floor(slot / columns);
			const x = (grid.left + column * (grid.width + grid.gap)) * PT;
			const y = (grid.page.height - grid.top - row * (grid.height + grid.gap) - grid.height) * PT;
			drawScan(
				page,
				scan,
				x + (grid.width * PT - scan.width) / 2,
				y + (grid.height * PT - scan.height) / 2,
				options.backs === "duplex" && placement.side === "back",
			);
			if (options.cropMarks ?? true) marks(page, grid, x, y, column, row);
		}
	}
	return { pdf: await doc.save(), pages: pages.length, columns, rows, slotsPerPage };
}
