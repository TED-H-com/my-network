import sharp from "sharp";
import { AppError, badRequest } from "../../shared/errors.ts";

async function inlinePortrait(svg: string): Promise<string> {
	// The bundled SVG reader handles JPEG and PNG but silently skips WebP.
	const webp = svg.match(/<image\b[^>]*\bhref="data:image\/webp;base64,([a-zA-Z0-9+/]+=*)"/u);
	if (!webp?.[1]) return svg;
	const png = await sharp(Buffer.from(webp[1], "base64"), { limitInputPixels: 80_000_000 })
		.autoOrient()
		.png()
		.toBuffer();
	return svg.replace(
		`data:image/webp;base64,${webp[1]}`,
		`data:image/png;base64,${png.toString("base64")}`,
	);
}

/** Rasterises a card SVG (from renderCardSvg) to PNG at the given resolution. */
export async function cardSvgToPng(svg: string, dpi = 300): Promise<Uint8Array> {
	if (!Number.isFinite(dpi) || dpi < 72 || dpi > 1200) {
		throw badRequest("Card resolution must be between 72 and 1200 dpi");
	}
	// librsvg resolves physical units at the requested density and libvips also
	// scales the viewport by density / 72. Supply a 72 dpi pixel viewport once.
	const source = svg.replace(/^<svg\b[^>]*>/u, (root) =>
		root.replace(
			/\b(width|height)="([\d.]+)mm"/gu,
			(_, dimension: string, mm: string) => `${dimension}="${(Number(mm) * 72) / 25.4}px"`,
		),
	);
	try {
		return await sharp(Buffer.from(await inlinePortrait(source)), { density: dpi })
			.flatten({ background: "white" })
			.withMetadata({ density: dpi })
			.png()
			.toBuffer();
	} catch (cause) {
		throw new AppError("unsupported_media", "Cannot rasterise card SVG", { cause });
	}
}
