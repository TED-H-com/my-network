import type { Context, Hono } from "hono";
import {
	cardCandidateListSchema,
	cardCaptureResultSchema,
	cardCaptureSchema,
	cardDetachResultSchema,
	cardDetachSchema,
	cardDetailSchema,
	cardDraftSaveSchema,
	cardFiltersSchema,
	cardImageAdjustSchema,
	cardImageSchema,
	cardListSchema,
	cardNeighboursSchema,
	cardRelationshipSaveSchema,
	cardReprocessSchema,
	cardSideUploadSchema,
	cardsQuerySchema,
	compareReadingsSchema,
	comparisonQueuedSchema,
	readingComparisonSchema,
	readWaitingCardsSchema,
	readWaitingResultSchema,
} from "../../../shared/api.ts";
import {
	cardBaseSchema,
	confirmPreviewSchema,
	confirmRequestSchema,
	confirmResultSchema,
	type PreviewRequest,
	previewRequestSchema,
	type Relationship,
} from "../../../shared/confirm.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import { isId } from "../../../shared/ids.ts";
import {
	acceptResearchSchema,
	researchAcceptedSchema,
	researchListSchema,
	researchQueuedSchema,
} from "../../../shared/research.ts";
import { readBlob } from "../../blobs/blobs.ts";
import type { AppContext } from "../../context.ts";
import { readTransaction } from "../../db/util.ts";
import {
	adjustCardImage,
	cardNeighbours,
	createCard,
	createCardWithDraft,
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
import { getComparison, queueComparison } from "../../domain/reading-compare.ts";
import { acceptResearch, listResearch, queueResearch } from "../../domain/research.ts";
import { checkOrganizationId, requireId } from "../../entity-ids.ts";
import { enhanceCrop } from "../../imaging/normalize.ts";
import { withWork } from "../../jobs/maintenance.ts";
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

function checkIntroducer(relationship: Relationship | undefined) {
	if (relationship?.introducerPersonId != null && !isId(relationship.introducerPersonId))
		throw badRequest("The introducer does not exist");
}

function checkDraft(input: Pick<PreviewRequest, "personId" | "draft">) {
	if (input.personId !== null) requireId(input.personId, "Person");
	for (const role of input.draft.identities) {
		checkOrganizationId(role.organizationId);
		if (role.identityId !== null && !isId(role.identityId))
			throw badRequest("A role in the draft is linked to a role this person does not have");
	}
}

export function registerCardRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	const detail = async (id: string) =>
		cardDetailSchema.parse(await readTransaction(ctx.db, (tx) => getCardDetail(tx, id)));

	app.post("/api/cards", (c) =>
		withWork(ctx.db, "capture", async () => {
			const parsed = cardCaptureSchema.safeParse(await multipartBody(c));
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				const part =
					issue?.path.join(".") || (issue?.code === "unrecognized_keys" && issue.keys[0]);
				throw badRequest(`Invalid ${part || "multipart form"}: ${issue?.message}`);
			}
			const {
				front,
				back,
				portrait,
				relationship,
				clientKey,
				draft,
				corners,
				frontCropped,
				backCropped,
			} = parsed.data;
			checkIntroducer(relationship);
			const input = {
				front: await front.bytes(),
				...(back === undefined ? {} : { back: await back.bytes() }),
				...(portrait === undefined ? {} : { portrait: await portrait.bytes() }),
				...(relationship === undefined ? {} : { relationship }),
				...(clientKey === undefined ? {} : { clientKey }),
			};
			const actor = c.get("principal").actor;
			const card =
				draft === undefined
					? await createCard(ctx, input, actor)
					: await createCardWithDraft(
							ctx,
							{
								...input,
								draft,
								...(corners && { corners }),
								cropped: {
									...(frontCropped && { front: await frontCropped.bytes() }),
									...(backCropped && { back: await backCropped.bytes() }),
								},
							},
							actor,
						);
			return c.json(cardCaptureResultSchema.parse(card), card.created ? 201 : 200);
		}),
	);

	app.get("/api/cards", async (c) => {
		const query = cardsQuerySchema.parse(c.req.query());
		return c.json(cardListSchema.parse(await listCards(ctx.db, query)));
	});

	app.get("/api/cards/:id/neighbours", async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const filters = cardFiltersSchema.parse(c.req.query());
		return c.json(cardNeighboursSchema.parse(await cardNeighbours(ctx.db, id, filters)));
	});

	app.get("/api/cards/:id", rejectCrossSite, async (c) =>
		c.json(await detail(requireId(c.req.param("id"), "Card"))),
	);

	app.put("/api/cards/:id/draft", async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const parsed = cardDraftSaveSchema.safeParse(await jsonBody(c));
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			if (issue?.code === "too_big" || (issue?.path.length === 1 && issue.code === "custom")) {
				const field = issue.path.join(".");
				throw badRequest(`Invalid ${field}: ${issue.message}`, { field });
			}
			throw parsed.error;
		}
		const { draft, base } = parsed.data;
		await saveCardDraft(ctx, id, draft, base);
		return c.json(await detail(id));
	});

	app.delete("/api/cards/:id/draft", ownerOnly, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const [to, extra] = c.req.queries("to") ?? [];
		if (extra !== undefined || (to !== undefined && to !== "reading"))
			throw badRequest("Invalid to parameter. Supply to=reading once or omit it.");
		const [base, duplicate] = c.req.queries("cardBase") ?? [];
		if (duplicate !== undefined) throw badRequest("Supply cardBase only once.");
		await resetCardDraft(ctx, id, to, cardBaseSchema.optional().parse(base));
		return c.json(await detail(id));
	});

	app.put("/api/cards/:id/relationship", async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const { base, ...relationship } = cardRelationshipSaveSchema.parse(await jsonBody(c));
		checkIntroducer(relationship);
		if (base?.introducerPersonId != null && !isId(base.introducerPersonId))
			throw new AppError("conflict", "The relationship changed since you opened it.");
		await saveCardRelationship(ctx, id, relationship, c.get("principal").actor, base);
		return c.json(await detail(id));
	});

	app.put("/api/cards/:id/sides/:side", ownerOnly, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const side = cardImageSchema.shape.side.parse(c.req.param("side"));
		const { image } = cardSideUploadSchema.parse(await multipartBody(c));
		await setCardSide(ctx, id, side, await image.bytes(), c.get("principal").actor);
		return c.json(await detail(id));
	});

	app.delete("/api/cards/:id/sides/back", ownerOnly, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		await removeCardBack(ctx, id, c.get("principal").actor);
		return c.json(await detail(id));
	});

	app.post("/api/cards/:id/sides/:side/adjust", async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const side = cardImageSchema.shape.side.parse(c.req.param("side"));
		const adjust = cardImageAdjustSchema.parse(await jsonBody(c));
		await adjustCardImage(ctx, id, side, adjust, c.get("principal").actor);
		return c.json(await detail(id));
	});

	app.post("/api/cards/:id/sides/:side/undo-adjust", ownerOnly, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const side = cardImageSchema.shape.side.parse(c.req.param("side"));
		await adjustCardImage(
			ctx,
			id,
			side,
			{ undo: true, expected: c.req.query("change") },
			c.get("principal").actor,
		);
		return c.json(await detail(id));
	});

	app.get("/api/cards/:id/sides/:side/enhanced", rejectCrossSite, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const side = cardImageSchema.shape.side.parse(c.req.param("side"));
		const image = await ctx.db
			.selectFrom("card_image")
			.select("cropped_sha")
			.where("card_id", "=", id)
			.where("side", "=", side)
			.executeTakeFirst();
		if (!image?.cropped_sha) throw new AppError("not_found", "No crop available for this side");
		const crop = await readBlob(ctx, image.cropped_sha);
		const bytes = await enhanceCrop(crop.bytes);
		return c.body(new Uint8Array(bytes), 200, {
			"Content-Type": "image/jpeg",
			"Content-Length": String(bytes.byteLength),
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		});
	});

	app.post("/api/cards/:id/reprocess", async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const options = cardReprocessSchema.parse(await jsonBody(c));
		await reprocessCard(ctx, id, options, () => sessionId(c));
		return c.json(await detail(id));
	});

	app.post("/api/cards/readings/compare", rejectCrossSite, ownerOnly, async (c) => {
		const { cardIds } = compareReadingsSchema.parse(await jsonBody(c));
		return c.json(comparisonQueuedSchema.parse(await queueComparison(ctx, cardIds)), 202);
	});

	app.get("/api/cards/readings/compare/:comparisonId", rejectCrossSite, async (c) => {
		const id = requireId(c.req.param("comparisonId"), "Comparison");
		return c.json(readingComparisonSchema.parse(await getComparison(ctx, id)));
	});

	app.post("/api/cards/read-waiting", async (c) => {
		const options = readWaitingCardsSchema.parse(await jsonBody(c));
		return c.json(readWaitingResultSchema.parse({ queued: await readWaitingCards(ctx, options) }));
	});

	app.get("/api/cards/:id/candidates", rejectCrossSite, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const items = await readTransaction(ctx.db, (tx) => getCardCandidates(tx, id));
		return c.json(cardCandidateListSchema.parse({ items }));
	});

	app.post("/api/cards/:id/research", ownerOnly, rejectCrossSite, async (c) =>
		c.json(
			researchQueuedSchema.parse(await queueResearch(ctx, requireId(c.req.param("id"), "Card"))),
			202,
		),
	);
	app.get("/api/cards/:id/research", rejectCrossSite, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		return c.json(
			researchListSchema.parse(await readTransaction(ctx.db, (db) => listResearch(db, id))),
		);
	});
	app.post("/api/cards/:id/research/:researchId/accept", ownerOnly, rejectCrossSite, async (c) => {
		const id = requireId(c.req.param("id"), "Card");
		const researchId = requireId(c.req.param("researchId"), "Research");
		const { findings } = acceptResearchSchema.parse(await jsonBody(c));
		return c.json(
			researchAcceptedSchema.parse(
				await acceptResearch(ctx, id, researchId, findings, c.get("principal").actor),
			),
		);
	});
	registerConfirmationRoutes(app, ctx, detail);
}

function registerConfirmationRoutes(
	app: Hono<AppEnv>,
	ctx: AppContext,
	detail: (id: string) => ReturnType<typeof getCardDetail>,
) {
	app.post("/api/cards/:id/preview", async (c) => {
		const input = previewRequestSchema.parse(await jsonBody(c));
		checkDraft(input);
		return c.json(
			confirmPreviewSchema.parse(
				await previewConfirm(ctx, requireId(c.req.param("id"), "Card"), input),
			),
		);
	});

	app.post("/api/cards/:id/confirm", async (c) => {
		const input = confirmRequestSchema.parse(await jsonBody(c));
		checkDraft(input);
		checkIntroducer(input.relationship);
		if (!input.faceIds.every(isId))
			throw badRequest("A chosen face does not come from this card's photos");
		const result = await confirmCard(
			ctx,
			requireId(c.req.param("id"), "Card"),
			input,
			c.get("principal").actor,
		);
		ctx.events.publish({ type: "card", cardId: result.cardId });
		ctx.events.publish({ type: "person", personId: result.personId });
		ctx.events.publish({ type: "review" });
		return c.json(confirmResultSchema.parse(result));
	});

	app.post("/api/cards/:id/detach", async (c) => {
		const cardId = requireId(c.req.param("id"), "Card");
		const options = cardDetachSchema.parse(await jsonBody(c));
		const result = await detachCard(ctx, cardId, options, c.get("principal").actor);
		ctx.events.publish({ type: "card", cardId });
		ctx.events.publish({ type: "person", personId: result.personId });
		ctx.events.publish({ type: "review" });
		return c.json(cardDetachResultSchema.parse(result));
	});

	app.post("/api/cards/:id/archive", async (c) => {
		const cardId = requireId(c.req.param("id"), "Card");
		await archiveCard(ctx, cardId, c.get("principal").actor);
		ctx.events.publish({ type: "card", cardId });
		const archived = await detail(cardId);
		if (archived.personId !== null)
			ctx.events.publish({ type: "person", personId: archived.personId });
		return c.json(archived);
	});

	app.post("/api/cards/:id/restore", async (c) => {
		const cardId = requireId(c.req.param("id"), "Card");
		await restoreCard(ctx, cardId, c.get("principal").actor);
		ctx.events.publish({ type: "card", cardId });
		return c.json(await detail(cardId));
	});

	app.delete("/api/cards/:id", ownerOnly, async (c) => {
		const cardId = requireId(c.req.param("id"), "Card");
		const { person_id: personId } = await loadCardRow(ctx.db, cardId);
		await deleteCard(ctx, cardId, c.get("principal").actor);
		if (personId !== null) ctx.events.publish({ type: "person", personId });
		ctx.events.publish({ type: "card", cardId });
		ctx.events.publish({ type: "review" });
		return c.body(null, 204);
	});
}
