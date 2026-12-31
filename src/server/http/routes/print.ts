import type { Hono } from "hono";
import {
	cardPngQuerySchema,
	cardSheetQuerySchema,
	cardSvgQuerySchema,
	qrPixelsSchema,
	qrSvgQuerySchema,
	scanSheetQuerySchema,
	selfCardsSchema,
} from "../../../shared/api.ts";
import { renderQrSvg } from "../../../shared/cardsvg.ts";
import { AppError, notFound } from "../../../shared/errors.ts";
import { isId } from "../../../shared/ids.ts";
import type { AppContext } from "../../context.ts";
import { identityCardSheet, renderIdentityCard, scanSheet, selfCards } from "../../domain/print.ts";
import { identityParams } from "../../entity-ids.ts";
import { cardSvgToPng } from "../../print/card-png.ts";
import { type AppEnv, rejectCrossSite } from "../auth.ts";
import { attachment } from "./exports.ts";

export const CARD_SVG_POLICY =
	"default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; sandbox";

export function registerPrintRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	app.get("/api/print/scan-sheet.pdf", rejectCrossSite, async (c) => {
		const query = scanSheetQuerySchema.parse(c.req.query());
		for (const id of query.cards) if (!isId(id)) throw notFound("Card", id);
		const { pdf } = await scanSheet(ctx, query);
		return c.body(new Uint8Array(pdf), 200, attachment(ctx, "pdf"));
	});

	// X-Card-Qr on SVG, PNG and PDF is "full", "none", or "reduced:" followed by the
	// omitted groups (social,fax,website,address,department,second-script,other-contacts).
	const role = "/api/people/:id/identities/:identityId";
	app.get(`${role}/card.svg`, rejectCrossSite, async (c) => {
		const { id, identityId } = identityParams(c.req.param());
		const query = cardSvgQuerySchema.parse(c.req.query());
		const { svg, overflow, qr } = await renderIdentityCard(ctx, id, identityId, query);
		// The portrait is embedded as a data: image. Opened in a tab, the card would lose it under
		// default-src 'none' alone; an <img> element shows it either way.
		c.header("Content-Security-Policy", CARD_SVG_POLICY);
		return c.body(svg, 200, cardHeaders("image/svg+xml", overflow, qr));
	});
	app.get(`${role}/card.png`, rejectCrossSite, async (c) => {
		const { id, identityId } = identityParams(c.req.param());
		const query = cardPngQuerySchema.parse(c.req.query());
		const { svg, overflow, qr } = await renderIdentityCard(ctx, id, identityId, query);
		const png = await cardSvgToPng(svg, query.dpi);
		return c.body(new Uint8Array(png), 200, cardHeaders("image/png", overflow, qr));
	});
	for (const format of ["svg", "png"] as const) {
		app.get(`${role}/qr.${format}`, rejectCrossSite, async (c) => {
			const { id, identityId } = identityParams(c.req.param());
			const query = qrSvgQuerySchema.parse(c.req.query());
			const px = qrPixelsSchema.parse(format === "png" ? c.req.query("px") : undefined);
			// Only size and script affect QR selection. Never load a portrait for these routes.
			const { qr, qrMatrix } = await renderIdentityCard(
				ctx,
				id,
				identityId,
				cardSvgQuerySchema.parse(query),
			);
			c.header("X-Card-Qr", qr);
			if (!qrMatrix) {
				throw new AppError("conflict", "The public details do not fit in a QR code", {
					details: { reason: "qr_unavailable" },
				});
			}
			const svg = renderQrSvg(qrMatrix, px);
			if (format === "svg") {
				c.header("Content-Security-Policy", CARD_SVG_POLICY);
				return c.body(svg, 200, { "Content-Type": "image/svg+xml" });
			}
			const png = await cardSvgToPng(svg, 72);
			return c.body(new Uint8Array(png), 200, { "Content-Type": "image/png" });
		});
	}
	app.get(`${role}/card-sheet.pdf`, rejectCrossSite, async (c) => {
		const { id, identityId } = identityParams(c.req.param());
		const { pdf, qr } = await identityCardSheet(
			ctx,
			id,
			identityId,
			cardSheetQuerySchema.parse(c.req.query()),
		);
		return c.body(new Uint8Array(pdf), 200, { ...attachment(ctx, "pdf"), "X-Card-Qr": qr });
	});
	app.get("/api/self/cards", async (c) => {
		c.header("Cache-Control", "no-store");
		return c.json(selfCardsSchema.parse(await selfCards(ctx)));
	});
}

function cardHeaders(type: string, overflow: string[], qr: string) {
	return {
		"Content-Type": type,
		"X-Card-Qr": qr,
		"X-Card-Overflow": encodeURIComponent(JSON.stringify(overflow)),
		"Cache-Control": "no-store",
	};
}
