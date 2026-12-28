import type { Context, Hono } from "hono";
import {
	avatarSetSchema,
	cardFacesSchema,
	faceAssignSchema,
	faceRejectSchema,
	faceSearchResultSchema,
	faceSuggestionSchema,
	faceUnassignSchema,
	jsonTextSchema,
	photoResultSchema,
	photoUploadSchema,
} from "../../../shared/api.ts";
import { AppError } from "../../../shared/errors.ts";
import { isId } from "../../../shared/ids.ts";
import { personPhotoSchema } from "../../../shared/model.ts";
import type { AppContext } from "../../context.ts";
import { loadCardRow, refreshCardCandidates, refreshDraftCandidates } from "../../domain/cards.ts";
import {
	addPersonPhoto,
	applyFaceDecision,
	deletePersonPhoto,
	findByFace,
	getCardFaces,
	getPersonPhoto,
	removeUnmatchedFace,
	setAvatar,
} from "../../domain/faces.ts";
import { requireId } from "../../entity-ids.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";
import { jsonBody, multipartBody } from "./cards.ts";

async function photoBytes(c: Context<AppEnv>): Promise<Uint8Array> {
	const { photo } = photoUploadSchema.parse(await multipartBody(c));
	return photo.bytes();
}

export function registerFaceRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.post("/api/people/:id/photos", async (c) => {
		const personId = requireId(c.req.param("id"), "Person");
		const input = { bytes: await photoBytes(c), personId, cardId: null };
		const result = await addPersonPhoto(ctx, input, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId });
		ctx.events.publish({ type: "review" });
		return c.json(photoResultSchema.parse(result), 201);
	});

	app.get("/api/photos/:id", async (c) =>
		c.json(
			personPhotoSchema.parse(await getPersonPhoto(ctx.db, requireId(c.req.param("id"), "Photo"))),
		),
	);

	app.delete("/api/photos/:id", ownerOnly, async (c) => {
		const id = requireId(c.req.param("id"), "Photo");
		const { personId, cardId } = await getPersonPhoto(ctx.db, id);
		await deletePersonPhoto(ctx, id, c.get("principal").actor);
		if (personId !== null) ctx.events.publish({ type: "person", personId });
		if (cardId !== null) {
			await refreshCardCandidates(ctx, cardId);
			ctx.events.publish({ type: "card", cardId });
		}
		ctx.events.publish({ type: "review" });
		return c.body(null, 204);
	});

	app.get("/api/cards/:id/faces", async (c) => {
		const cardId = requireId(c.req.param("id"), "Card");
		await loadCardRow(ctx.db, cardId);
		return c.json(cardFacesSchema.parse(await getCardFaces(ctx.db, cardId)));
	});

	app.delete("/api/faces/:id/unmatched", ownerOnly, async (c) => {
		const faceId = c.req.param("id");
		// A missing confirmation is a stale removal, unlike a face lookup.
		if (!isId(faceId)) {
			if (!ctx.faces?.model) throw new AppError("not_configured", "Face models are not loaded");
			throw new AppError("conflict", "This face is no longer unmatched");
		}
		const cardId = await removeUnmatchedFace(ctx, faceId, c.get("principal").actor);
		if (cardId !== null) await refreshCardCandidates(ctx, cardId);
		return c.body(null, 204);
	});

	app.post("/api/faces/:id/assign", async (c) => {
		const { personId } = faceAssignSchema.parse(await jsonBody(c));
		await applyFaceDecision(
			ctx,
			requireId(c.req.param("id"), "Face"),
			{ action: "assign", personId: requireId(personId, "Person") },
			c.get("principal").actor,
			refreshDraftCandidates,
		);
		return c.body(null, 204);
	});

	app.post("/api/faces/:id/unassign", async (c) => {
		const faceId = requireId(c.req.param("id"), "Face");
		const input = faceUnassignSchema.parse(jsonTextSchema.parse((await c.req.text()) || "{}"));
		if (input.rejectPersonId !== undefined && !isId(input.rejectPersonId))
			throw new AppError("conflict", "This face is no longer confirmed as that person");
		const candidates = await applyFaceDecision(
			ctx,
			faceId,
			{ action: "unassign", ...input },
			c.get("principal").actor,
			refreshDraftCandidates,
		);
		if (input.rejectPersonId === undefined) return c.body(null, 204);
		return c.json(faceSuggestionSchema.parse({ faceId, candidates }));
	});

	app.post("/api/faces/:id/reject", async (c) => {
		const { personIds } = faceRejectSchema.parse(await jsonBody(c));
		for (const id of personIds) requireId(id, "Person");
		await applyFaceDecision(
			ctx,
			requireId(c.req.param("id"), "Face"),
			{ action: "reject", personIds },
			c.get("principal").actor,
			refreshDraftCandidates,
		);
		return c.body(null, 204);
	});

	app.put("/api/people/:id/avatar", async (c) => {
		const personId = requireId(c.req.param("id"), "Person");
		const { faceId } = avatarSetSchema.parse(await jsonBody(c));
		if (faceId !== null) requireId(faceId, "Face");
		await setAvatar(ctx, personId, faceId, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId });
		return c.body(null, 204);
	});

	app.post("/api/people/find-by-face", async (c) =>
		c.json(faceSearchResultSchema.parse(await findByFace(ctx, await photoBytes(c)))),
	);
}
