import type { Hono } from "hono";
import {
	cardPngQuerySchema,
	cardSvgQuerySchema,
	scanSheetQuerySchema,
	selfCardsSchema,
} from "../../../shared/api.ts";
import type { AppContext } from "../../context.ts";
import { renderIdentityCard, scanSheet, selfCards } from "../../domain/print.ts";
import { cardSvgToPng } from "../../print/card-png.ts";
import type { AppEnv } from "../auth.ts";
import { attachment } from "./exports.ts";

export function registerPrintRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	app.get("/api/print/scan-sheet.pdf", async (c) => {
		const { pdf } = await scanSheet(ctx, scanSheetQuerySchema.parse(c.req.query()));
		return c.body(new Uint8Array(pdf), 200, attachment(ctx, "pdf"));
	});

	const role = "/api/people/:id/identities/:identityId";
	app.get(`${role}/card.svg`, async (c) => {
		const { id, identityId } = c.req.param();
		const query = cardSvgQuerySchema.parse(c.req.query());
		const { svg, overflow } = await renderIdentityCard(ctx, id, identityId, query);
		return c.body(svg, 200, cardHeaders("image/svg+xml", overflow));
	});
	app.get(`${role}/card.png`, async (c) => {
		const { id, identityId } = c.req.param();
		const query = cardPngQuerySchema.parse(c.req.query());
		const { svg, overflow } = await renderIdentityCard(ctx, id, identityId, query);
		const png = await cardSvgToPng(svg, query.dpi);
		return c.body(new Uint8Array(png), 200, cardHeaders("image/png", overflow));
	});
	app.get("/api/self/cards", async (c) => {
		c.header("Cache-Control", "no-store");
		return c.json(selfCardsSchema.parse(await selfCards(ctx)));
	});
}

function cardHeaders(type: string, overflow: string[]) {
	return {
		"Content-Type": type,
		"X-Card-Overflow": encodeURIComponent(JSON.stringify(overflow)),
		"Cache-Control": "no-store",
	};
}
