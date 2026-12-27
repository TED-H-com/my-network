import type { Context, Hono } from "hono";
import {
	cardCandidateListSchema,
	cardCaptureSchema,
	cardDetachResultSchema,
	cardDetachSchema,
	cardDetailSchema,
	cardDraftSaveSchema,
	cardImageAdjustSchema,
	cardImageSchema,
	cardListSchema,
	cardRelationshipSaveSchema,
	cardReprocessSchema,
	cardSideUploadSchema,
	cardSummarySchema,
	cardsQuerySchema,
	readWaitingCardsSchema,
	readWaitingResultSchema,
} from "../../../shared/api.ts";
import {
	confirmPreviewSchema,
	confirmRequestSchema,
	confirmResultSchema,
	previewRequestSchema,
} from "../../../shared/confirm.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import type { AppContext } from "../../context.ts";
import {
	adjustCardImage,
	createCard,
	getCardCandidates,
	getCardDetail,
	listCards,
	loadCardRow,
	readWaitingCards,
	removeCardBack,
	reprocessCard,
	resetCardDraft,
	saveCardDraft,
	saveCardRelationship,
	setCardSide,
} from "../../domain/cards.ts";
import { confirmCard, detachCard, previewConfirm } from "../../domain/confirm.ts";
import { archiveCard, deleteCard, restoreCard } from "../../domain/lifecycle.ts";
import { type AppEnv, ownerOnly, rejectCrossSite, sessionId } from "../auth.ts";

export async function multipartBody(c: Context<AppEnv>): Promise<unknown> {
	const mediaType = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (mediaType !== "multipart/form-data") {
		throw new AppError("unsupported_media", "Send the photos as multipart/form-data");
	}
	try {
		// Keep duplicate fields visible so a second file cannot silently replace the first.
		return await c.req.parseBody({ all: true });
	} catch {
		throw badRequest("Malformed multipart form");
	}
}

export async function jsonBody(c: Context<AppEnv>): Promise<unknown> {
	try {
		return await c.req.json<unknown>();
	} catch (error) {
		if (error instanceof SyntaxError) throw badRequest("Malformed JSON body");
		throw error;
	}
}

export function registerCardRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	const detail = async (id: string) => cardDetailSchema.parse(await getCardDetail(ctx.db, id));

	app.post("/api/cards", async (c) => {
		const { front, back, portrait, relationship, clientKey } = cardCaptureSchema.parse(
			await multipartBody(c),
		);
		const card = await createCard(
			ctx,
			{
				front: await front.bytes(),
				...(back === undefined ? {} : { back: await back.bytes() }),
				...(portrait === undefined ? {} : { portrait: await portrait.bytes() }),
				...(relationship === undefined ? {} : { relationship }),
				...(clientKey === undefined ? {} : { clientKey }),
			},
			c.get("principal").actor,
		);
		return c.json(cardSummarySchema.parse(card), card.created ? 201 : 200);
	});

	app.get("/api/cards", async (c) => {
		const query = cardsQuerySchema.parse(c.req.query());
		return c.json(cardListSchema.parse(await listCards(ctx.db, query)));
	});

	app.get("/api/cards/:id", rejectCrossSite, async (c) => c.json(await detail(c.req.param("id"))));

	app.put("/api/cards/:id/draft", async (c) => {
		const id = c.req.param("id");
		const { draft, base } = cardDraftSaveSchema.parse(await jsonBody(c));
		await saveCardDraft(ctx, id, draft, base);
		return c.json(await detail(id));
	});

	app.delete("/api/cards/:id/draft", ownerOnly, async (c) => {
		const id = c.req.param("id");
		await resetCardDraft(ctx, id);
		return c.json(await detail(id));
	});

	app.put("/api/cards/:id/relationship", async (c) => {
		const id = c.req.param("id");
		const { base, ...relationship } = cardRelationshipSaveSchema.parse(await jsonBody(c));
		await saveCardRelationship(ctx, id, relationship, c.get("principal").actor, base);
		return c.json(await detail(id));
	});

	app.put("/api/cards/:id/sides/:side", ownerOnly, async (c) => {
		const id = c.req.param("id");
		const side = cardImageSchema.shape.side.parse(c.req.param("side"));
		const { image } = cardSideUploadSchema.parse(await multipartBody(c));
		await setCardSide(ctx, id, side, await image.bytes(), c.get("principal").actor);
		return c.json(await detail(id));
	});

	app.delete("/api/cards/:id/sides/back", ownerOnly, async (c) => {
		const id = c.req.param("id");
		await removeCardBack(ctx, id, c.get("principal").actor);
		return c.json(await detail(id));
	});

	app.post("/api/cards/:id/sides/:side/adjust", async (c) => {
		const id = c.req.param("id");
		const side = cardImageSchema.shape.side.parse(c.req.param("side"));
		const adjust = cardImageAdjustSchema.parse(await jsonBody(c));
		await adjustCardImage(ctx, id, side, adjust, c.get("principal").actor);
		return c.json(await detail(id));
	});

	app.post("/api/cards/:id/reprocess", async (c) => {
		const id = c.req.param("id");
		const options = cardReprocessSchema.parse(await jsonBody(c));
		if (options.replaceDraft) sessionId(c);
		await reprocessCard(ctx, id, options);
		return c.json(await detail(id));
	});

	app.post("/api/cards/read-waiting", async (c) => {
		const options = readWaitingCardsSchema.parse(await jsonBody(c));
		return c.json(readWaitingResultSchema.parse({ queued: await readWaitingCards(ctx, options) }));
	});

	app.get("/api/cards/:id/candidates", rejectCrossSite, async (c) => {
		const id = c.req.param("id");
		const items = await getCardCandidates(ctx.db, id);
		return c.json(cardCandidateListSchema.parse({ items }));
	});

	app.post("/api/cards/:id/preview", async (c) => {
		const input = previewRequestSchema.parse(await jsonBody(c));
		return c.json(confirmPreviewSchema.parse(await previewConfirm(ctx, c.req.param("id"), input)));
	});

	app.post("/api/cards/:id/confirm", async (c) => {
		const input = confirmRequestSchema.parse(await jsonBody(c));
		const result = await confirmCard(ctx, c.req.param("id"), input, c.get("principal").actor);
		ctx.events.publish({ type: "card", cardId: result.cardId });
		ctx.events.publish({ type: "person", personId: result.personId });
		ctx.events.publish({ type: "review" });
		return c.json(confirmResultSchema.parse(result));
	});

	app.post("/api/cards/:id/detach", async (c) => {
		const cardId = c.req.param("id");
		const options = cardDetachSchema.parse(await jsonBody(c));
		const result = await detachCard(ctx, cardId, options, c.get("principal").actor);
		ctx.events.publish({ type: "card", cardId });
		ctx.events.publish({ type: "person", personId: result.personId });
		ctx.events.publish({ type: "review" });
		return c.json(cardDetachResultSchema.parse(result));
	});

	app.post("/api/cards/:id/archive", async (c) => {
		const cardId = c.req.param("id");
		await archiveCard(ctx, cardId, c.get("principal").actor);
		ctx.events.publish({ type: "card", cardId });
		const archived = await detail(cardId);
		if (archived.personId !== null)
			ctx.events.publish({ type: "person", personId: archived.personId });
		return c.json(archived);
	});

	app.post("/api/cards/:id/restore", async (c) => {
		const cardId = c.req.param("id");
		await restoreCard(ctx, cardId, c.get("principal").actor);
		ctx.events.publish({ type: "card", cardId });
		return c.json(await detail(cardId));
	});

	app.delete("/api/cards/:id", ownerOnly, async (c) => {
		const cardId = c.req.param("id");
		const { person_id: personId } = await loadCardRow(ctx.db, cardId);
		await deleteCard(ctx, cardId, c.get("principal").actor);
		if (personId !== null) ctx.events.publish({ type: "person", personId });
		ctx.events.publish({ type: "card", cardId });
		ctx.events.publish({ type: "review" });
		return c.body(null, 204);
	});
}
