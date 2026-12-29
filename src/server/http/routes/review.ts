import type { Hono } from "hono";
import { jsonTextSchema, reviewQuerySchema } from "../../../shared/api.ts";
import { AppError } from "../../../shared/errors.ts";
import { isId } from "../../../shared/ids.ts";
import {
	reviewAnswerResultSchema,
	reviewAnswerSchema,
	reviewListSchema,
} from "../../../shared/review-answer.ts";
import type { AppContext } from "../../context.ts";
import { answerReviewItem, listReviewWithContext } from "../../domain/review-actions.ts";
import { requireId } from "../../entity-ids.ts";
import type { AppEnv } from "../auth.ts";

export function registerReviewRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/review", async (c) => {
		const principal = c.get("principal");
		const query = {
			...reviewQuerySchema.parse(c.req.query()),
			excludeGoogle: principal.kind === "token",
		};
		return c.json(
			reviewListSchema.parse(await listReviewWithContext(ctx.db, query, ctx.now, principal.scope)),
		);
	});

	app.post("/api/review/:id/answer", async (c) => {
		const answer = reviewAnswerSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const itemId = requireId(c.req.param("id"), "Review item");
		if (answer.action === "merge") requireId(answer.keepPersonId, "Person");
		if (answer.action === "assign_face") requireId(answer.personId, "Person");
		if (
			answer.action === "google_deleted" &&
			answer.mergedWith &&
			!isId(answer.mergedWith.personId)
		)
			throw new AppError("conflict", "The contact changed. Review both values again.");
		const result = await answerReviewItem(ctx, itemId, answer, c.get("principal").actor);
		ctx.events.publish({ type: "review" });
		if (result.personId !== null) ctx.events.publish({ type: "person", personId: result.personId });
		return c.json(reviewAnswerResultSchema.parse(result));
	});
}
