import sharp from "sharp";

export interface TestCardOptions {
	width?: number;
	height?: number;
	lines?: string[];
	background?: string;
	format?: "jpeg" | "png";
}

/** Renders a plain card-like image with real text, for tests that need a decodable photo. */
export async function renderTestCard(options: TestCardOptions = {}): Promise<Buffer> {
	const width = options.width ?? 900;
	const height = options.height ?? 540;
	const lines = options.lines ?? ["王大明 David Wang", "範例科技股份有限公司", "+886 2 2345 6789"];
	const text = lines
		.map(
			(line, index) =>
				`<text x="60" y="${120 + index * 90}" font-family="Noto Sans CJK TC, sans-serif" font-size="48" fill="#111827">${line
					.replaceAll("&", "&amp;")
					.replaceAll("<", "&lt;")}</text>`,
		)
		.join("");
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${options.background ?? "#fdfcf7"}"/>${text}</svg>`;
	const image = sharp(Buffer.from(svg));
	return options.format === "png" ? image.png().toBuffer() : image.jpeg({ quality: 92 }).toBuffer();
}
