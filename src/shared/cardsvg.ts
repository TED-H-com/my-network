import QRCode from "qrcode";
import type { Bilingual } from "./bilingual.ts";
import { badRequest } from "./errors.ts";
import { type ContactKind, PHONE_KINDS } from "./vocab.ts";

export interface DigitalCardContact {
	kind: ContactKind;
	label: string;
	value: string;
	valueLatin: string;
	extension: string;
}

export interface DigitalCard {
	name: Bilingual;
	reading: string;
	organization: Bilingual;
	department: Bilingual;
	titles: Bilingual[];
	contacts: DigitalCardContact[];
	qrText: string;
	photoDataUrl: string | null;
}

export const CARD_TEMPLATES = ["classic", "modern", "minimal"] as const;
type CardTemplate = (typeof CARD_TEMPLATES)[number];

export interface CardSvgOptions {
	template: CardTemplate;
	script: "both" | "local" | "latin";
	widthMm: number;
	heightMm: number;
	accent: string;
	kindLabels: Partial<Record<ContactKind, string>>;
	fontFamily?: string;
}

interface CardSvgResult {
	qrMatrix: QRCode.BitMatrix | undefined;
	svg: string;
	overflow: string[];
}

const FONT =
	"'Noto Sans TC','Noto Sans CJK TC','PingFang TC','Microsoft JhengHei',system-ui,sans-serif";
const INK = "#0f172a";
const SLATE = "#475569";
const WIDE =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6\p{Extended_Pictographic}]/u;

function clean(value: string): string {
	return value
		.replace(/[\r\n\t]+/gu, " ")
		.replace(/[\p{Cc}\p{Cs}\ufffe\uffff]/gu, "")
		.trim();
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

// Advances in em for a sans-serif face. Separate narrow and wide Latin glyphs
// before applying averages for capitals, lowercase letters, digits and punctuation.
function advance(char: string): number {
	if (/[\p{M}\u200d]/u.test(char)) return 0;
	if (WIDE.test(char) || char === "…") return 1;
	if (/\s/u.test(char)) return 0.3;
	if (/[ilIjtfr.,:;!'|]/u.test(char)) return 0.34;
	if (/[MWmw@%]/u.test(char)) return 0.91;
	if (/\p{Lu}/u.test(char)) return 0.69;
	if (/\p{N}/u.test(char)) return 0.58;
	if (/\p{P}/u.test(char)) return 0.46;
	return 0.57;
}

export function estimateTextWidth(text: string, fontSize: number): number {
	let width = 0;
	for (const char of text) width += advance(char);
	return width * fontSize;
}

type Level = "L" | "M" | "Q";

function encode(text: string, level: Level) {
	// Even a version 40-L numeric code cannot hold more than 7089 characters.
	if (text.length > 7089) return undefined;
	try {
		return QRCode.create(text, { errorCorrectionLevel: level }).modules;
	} catch {
		return undefined;
	}
}

function pathFor({ size: n, data }: QRCode.BitMatrix, x: number, y: number, pitch: number) {
	const format = (v: number) => Number(v.toFixed(5));
	const runs: string[] = [];
	for (let row = 0; row < n; row++) {
		let col = 0;
		while (col < n) {
			if (!data[row * n + col]) {
				col++;
				continue;
			}
			const start = col;
			while (col < n && data[row * n + col]) col++;
			const left = format(x + start * pitch);
			runs.push(
				`M${left} ${format(y + row * pitch)}H${format(x + col * pitch)}V${format(y + (row + 1) * pitch)}H${left}Z`,
			);
		}
	}
	return { d: runs.join(""), modules: n };
}

/** The origin is the first module, and size is the pitch of one module. */
export function qrPath(text: string, x: number, y: number, size: number, level: Level = "M") {
	if (![x, y, size].every(Number.isFinite) || size <= 0 || !text)
		throw badRequest("Invalid QR parameters");
	const matrix = encode(text, level);
	if (!matrix) throw badRequest("QR text is too long for the card", { reason: "qr_too_long" });
	return pathFor(matrix, x, y, size);
}

function qrArtwork(matrix: QRCode.BitMatrix, pitch: number) {
	const size = (matrix.size + 8) * pitch;
	const { d } = pathFor(matrix, 4 * pitch, 4 * pitch, pitch);
	const artwork = `<rect width="${size}" height="${size}" fill="white"/><path fill="black" shape-rendering="crispEdges" d="${d}"/>`;
	return { size, artwork };
}

/** Use the exact matrix that fit on the card, with an integral number of pixels per module. */
export function renderQrSvg(matrix: QRCode.BitMatrix, px: number) {
	const { size, artwork } = qrArtwork(matrix, Math.floor(px / (matrix.size + 8)));
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${artwork}</svg>`;
}

function cardCode(text: string, limit: number) {
	if (!text) return undefined;
	if (limit < 180) throw badRequest("Card is too small for an 18 mm QR code");
	for (const level of ["M", "L"] as const) {
		const matrix = encode(text, level);
		if (!matrix || (matrix.size + 8) * 2.5 > limit) continue;
		// Four white modules on every side, including when the symbol expands.
		const pitch = Math.min(limit / (matrix.size + 8), Math.max(2.5, 180 / matrix.size));
		const { size, artwork } = qrArtwork(matrix, pitch);
		return {
			matrix,
			size,
			draw: (x: number, y: number) => `<g transform="translate(${x} ${y})">${artwork}</g>`,
		};
	}
	throw badRequest("QR text is too long for the card", { reason: "qr_too_long" });
}

interface Row {
	text: string;
	size: number;
	min: number;
	color: string;
	lines: number;
	bold?: boolean;
	atomic?: boolean;
	/** Rows of one block that share a type size, as the lines of a contact block do in print. */
	uniform?: boolean;
}

function ellipsis(text: string, em: number) {
	if (em < 1) return "";
	let result = "";
	let width = 1;
	for (const char of text) {
		width += advance(char);
		if (width > em) break;
		result += char;
	}
	return `${result.trimEnd()}…`;
}

// Break only at whitespace and between full-width glyphs. Treat a phone,
// email or website row as a unit, including spaces in formatted numbers.
function fitRow(row: Row, width: number, scale: number, fixed?: number) {
	const em = estimateTextWidth(row.text, 1);
	const preferred = row.min + (row.size - row.min) * scale;
	const size =
		fixed ?? Math.max(row.min, Math.min(preferred, Math.floor((width / em) * 100) / 100));
	const capacity = width / size;
	if (em <= capacity) return { row, size, lines: [row.text], clipped: false };
	const lines: string[] = [];
	let rest = row.text;
	while (!row.atomic && lines.length + 1 < row.lines && estimateTextWidth(rest, 1) > capacity) {
		let end = 0;
		let index = 0;
		let used = 0;
		for (const char of rest) {
			if (WIDE.test(char) || /\s/u.test(char)) end = index;
			used += advance(char);
			if (used > capacity) break;
			index += char.length;
			if (WIDE.test(char)) end = index;
		}
		if (!end) break;
		lines.push(rest.slice(0, end).trimEnd());
		rest = rest.slice(end).trimStart();
	}
	const clipped = estimateTextWidth(rest, 1) > capacity;
	lines.push(clipped ? ellipsis(rest, capacity) : rest);
	return { row, size, lines, clipped };
}

// The lines of a contact block share one size: the largest at which every line that cannot wrap
// (a phone number, an email address) still fits. Lines that can wrap, such as an address, wrap
// at that size instead of being set smaller than their neighbours.
function fitGroup(group: Row[], width: number, scale: number) {
	const fitted = group.map((row) => fitRow(row, width, scale));
	const uniform = fitted.filter((item) => item.row.uniform);
	if (uniform.length < 2) return fitted;
	const shared = Math.min(
		...uniform.map((item) =>
			item.row.atomic ? item.size : item.row.min + (item.row.size - item.row.min) * scale,
		),
	);
	return fitted.map((item) => (item.row.uniform ? fitRow(item.row, width, scale, shared) : item));
}

interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

const LEADING = 1.27;

function stack(
	groups: Row[][],
	box: Box,
	overflow: string[],
	align: "top" | "spread" | "center" = "top",
) {
	// Classic reserves the top and bottom even when only the name is supplied.
	const populated = groups
		.map((group) => group.filter((row) => row.text))
		.filter((group) => align === "spread" || group.length);
	const layout = (scale: number) => populated.map((group) => fitGroup(group, box.width, scale));
	const heightOf = (blocks: ReturnType<typeof layout>) =>
		blocks.flat().reduce((sum, item) => sum + item.size * LEADING * item.lines.length, 0);
	const gaps = Math.max(0, populated.length - 1);
	let blocks = layout(1);
	for (let step = 9; step >= 0 && heightOf(blocks) + gaps * 10 > box.height; step--)
		blocks = layout(step / 10);
	const spare = Math.max(0, box.height - heightOf(blocks));
	const gap = gaps ? Math.min(align === "spread" ? Infinity : 18, spare / gaps) : 0;
	let y = box.y + (align === "center" ? (spare - gap * gaps) / 2 : 0);
	let result = "";
	for (const block of blocks) {
		for (const { row, size, lines, clipped } of block) {
			const available = Math.max(0, Math.floor((box.y + box.height - y + 1e-6) / (size * LEADING)));
			if (clipped || available < lines.length) overflow.push(row.text);
			for (const [i, line] of lines.slice(0, available).entries()) {
				const text =
					i === available - 1 && available < lines.length ? ellipsis(line, box.width / size) : line;
				const width = estimateTextWidth(text, size);
				const length =
					width >= box.width * 0.97
						? ` textLength="${Math.min(width, box.width)}" lengthAdjust="spacingAndGlyphs"`
						: "";
				if (text)
					result += `<text x="${box.x}" y="${y + size}" font-size="${size}" fill="${row.color}"${row.bold ? ' font-weight="700"' : ""}${length}>${escapeXml(text)}</text>`;
				y += size * LEADING;
			}
		}
		y += gap;
	}
	return result;
}

function content(card: DigitalCard, options: CardSvgOptions, accent: string) {
	const { script, template, kindLabels } = options;
	function sides({ local, latin }: Bilingual) {
		const a = clean(local);
		const b = clean(latin);
		if (!a || !b || a === b) return [a || b];
		return script === "both" ? [a, b] : [script === "local" ? a : b];
	}
	const both = (field: Bilingual) => sides(field).join("  ");
	const band = template === "modern";
	const minimal = template === "minimal";
	const bandInk = bandText(accent);
	const org = both(card.organization);
	const organization: Row[] = [
		{ text: org, size: 27, min: 19, color: INK, bold: true, lines: 2 },
		{ text: both(card.department), size: 22, min: 17, color: SLATE, lines: 2 },
	];
	const [primary = "", secondary = ""] = sides(card.name);
	const names: Row[] = [
		{
			text: primary,
			size: minimal ? 57 : 48,
			min: 30,
			color: band ? bandInk : accent,
			bold: true,
			lines: 2,
		},
		{ text: secondary, size: 29, min: 21, color: band ? bandInk : INK, lines: 2 },
		{
			text: script !== "latin" ? clean(card.reading) : "",
			size: 19,
			min: 16,
			color: band ? bandInk : SLATE,
			lines: 1,
		},
	];
	const titles: Row[] = card.titles
		.map(both)
		.filter(Boolean)
		.map((text) => ({
			text,
			size: minimal ? 26 : 22,
			min: 17,
			color: band ? bandInk : SLATE,
			lines: minimal ? 1 : 2,
			uniform: true,
		}));
	const contacts: Row[] = [];
	for (const contact of card.contacts) {
		const { kind } = contact;
		const phone = PHONE_KINDS.includes(kind);
		const label = clean(contact.label) || clean(kindLabels[kind] ?? "");
		const value =
			kind === "address"
				? both({ local: contact.value, latin: contact.valueLatin })
				: clean(contact.value) || clean(contact.valueLatin);
		if (!value) continue;
		const extension = phone && clean(contact.extension);
		const text = [label, value + (extension ? ` #${extension}` : "")].filter(Boolean).join(" ");
		contacts.push({
			text,
			size: 23,
			min: 17,
			color: INK,
			lines: kind === "address" ? 4 : 2,
			atomic: phone || kind === "email" || kind === "website",
			uniform: true,
		});
	}
	return { organization, org, names, titles, contacts };
}

function bandText(accent: string) {
	const channel = (index: number) => Number.parseInt(accent.slice(index, index + 2), 16);
	return 0.299 * channel(1) + 0.587 * channel(3) + 0.114 * channel(5) > 150 ? INK : "white";
}

function portrait(url: string, x: number, y: number, side: number) {
	const radius = side / 2;
	return `<defs><clipPath id="portrait"><circle cx="${x + radius}" cy="${y + radius}" r="${radius}"/></clipPath></defs><image x="${x}" y="${y}" width="${side}" height="${side}" preserveAspectRatio="xMidYMid slice" clip-path="url(#portrait)" xlink:href="${url}"/>`;
}

export function renderCardSvg(card: DigitalCard, options: CardSvgOptions): CardSvgResult {
	const { template, widthMm = 90, heightMm = 54, accent = "#1e3a8a", fontFamily = FONT } = options;
	const width = widthMm * 10;
	const height = heightMm * 10;
	if (
		!CARD_TEMPLATES.includes(template) ||
		!["both", "local", "latin"].includes(options.script) ||
		!/^#[0-9a-fA-F]{6}$/u.test(accent) ||
		!Number.isFinite(width) ||
		!Number.isFinite(height) ||
		width <= 0 ||
		height <= 0
	)
		throw badRequest("Invalid card template, script, colour or dimensions");
	const photo = card.photoDataUrl;
	if (
		photo !== null &&
		!/^data:image\/(?:jpeg|png|webp);base64,[a-zA-Z0-9+/]+={0,2}$/u.test(photo)
	) {
		throw badRequest("Portrait must be a JPEG, PNG or WebP data URL");
	}
	const overflow: string[] = [];
	const { organization, org, names, titles, contacts } = content(card, options, accent);
	const pad = Math.min(34, width / 20, height / 15);
	const inner = width - 2 * pad;
	const usable = height - 2 * pad;
	const code = cardCode(card.qrText, Math.min(width * 0.3, height * 0.5));
	const qr = code?.size ?? 0;
	let body = `<rect width="${width}" height="${height}" fill="white"/>`;
	if (template === "classic") {
		const side = photo ? Math.min(132, usable * 0.32, inner * 0.25) : 0;
		const aside = Math.max(side, qr);
		const box = { x: pad, y: pad, width: inner - (aside ? aside + pad * 0.55 : 0), height: usable };
		body += stack([organization, names.concat(titles), contacts], box, overflow, "spread");
		if (photo) body += portrait(photo, width - pad - (aside + side) / 2, pad, side);
		if (code) body += code.draw(width - pad - qr, height - pad - qr);
	} else if (template === "modern") {
		const band = width / 3;
		const inset = pad / 3;
		const side = Math.min(130, band * 0.47, usable * 0.29);
		const center = (band + inset) / 2;
		body += `<rect x="${inset}" y="${inset}" width="${band - inset}" height="${height - inset * 2}" fill="${accent}"/>`;
		const words = org.match(/[\p{L}\p{N}]+/gu) ?? [];
		const first = words[0] ?? "";
		const monogram =
			WIDE.test(first) || words.length < 2
				? Array.from(first).slice(0, 2).join("")
				: words
						.slice(0, 2)
						.map((word) => Array.from(word)[0])
						.join("");
		if (photo) body += portrait(photo, center - side / 2, pad, side);
		else if (monogram) {
			const size = Math.min(29, side * 0.34);
			const text = monogram.toUpperCase();
			body += `<text x="${center - estimateTextWidth(text, size) / 2}" y="${pad + side / 2 + size / 3}" font-weight="700" font-size="${size}" fill="${bandText(accent)}">${escapeXml(text)}</text>`;
		}
		const head = photo || monogram ? side + inset : 0;
		body += stack(
			[names, titles],
			{ x: pad, y: pad + head, width: band - 2 * pad + inset, height: usable - head },
			overflow,
			"center",
		);
		const right = { x: band + pad, y: pad, width: inner - band, height: usable };
		if (code) {
			body += stack([contacts], { ...right, height: usable - qr - inset }, overflow);
			body += stack(
				[organization],
				{ ...right, y: height - pad - qr, height: qr, width: right.width - qr - inset },
				overflow,
				"center",
			);
			body += code.draw(width - pad - qr, height - pad - qr);
		} else body += stack([organization, contacts], right, overflow, "center");
	} else {
		const top = Math.max(usable * 0.48, qr);
		const side = photo ? Math.min(128, top * 0.7, inner * 0.2) : 0;
		const offset = photo ? side + pad / 2 : 0;
		if (photo) body += portrait(photo, pad, pad, side);
		if (code) body += code.draw(width - pad - qr, pad);
		body += stack(
			[names.concat(titles.slice(0, 1)), organization],
			{ x: pad + offset, y: pad, width: inner - offset - (qr ? qr + pad / 2 : 0), height: top },
			overflow,
		);
		for (const row of titles.slice(1)) overflow.push(row.text);
		const rule = pad + top + pad / 3;
		body += `<line x1="${pad}" y1="${rule}" x2="${width - pad}" y2="${rule}" stroke="${accent}" stroke-width="2"/>`;
		const y = rule + pad * 0.65;
		const column = (inner - pad) / 2;
		const split = Math.ceil(contacts.length / 2);
		for (const [i, rows] of [contacts.slice(0, split), contacts.slice(split)].entries()) {
			body += stack(
				[rows],
				{ x: pad + i * (column + pad), y, width: column, height: height - pad - y },
				overflow,
			);
		}
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${widthMm}mm" height="${heightMm}mm" viewBox="0 0 ${width} ${height}" font-family="${escapeXml(clean(fontFamily))}" xml:space="preserve">${body}</svg>`;
	return { svg, overflow, qrMatrix: code?.matrix };
}
