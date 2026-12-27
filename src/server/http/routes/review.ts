import type { Hono } from "hono";
import { jsonTextSchema, reviewQuerySchema } from "../../../shared/api.ts";
import {
	reviewAnswerResultSchema,
	reviewAnswerSchema,
	reviewListSchema,
} from "../../../shared/review-answer.ts";
import type { AppContext } from "../../context.ts";
import { answerReviewItem, listReviewWithContext } from "../../domain/review-actions.ts";
import type { AppEnv } from "../auth.ts";

export function registerReviewRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/review", async (c) => {
		const query = {
			...reviewQuerySchema.parse(c.req.query()),
			excludeGoogle: c.get("principal").kind === "token",
		};
		return c.json(reviewListSchema.parse(await listReviewWithContext(ctx.db, query)));
	});

	app.post("/api/review/:id/answer", async (c) => {
		const answer = reviewAnswerSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await answerReviewItem(ctx, c.req.param("id"), answer, c.get("principal").actor);
		ctx.events.publish({ type: "review" });
		if (result.personId !== null) ctx.events.publish({ type: "person", personId: result.personId });
		return c.json(reviewAnswerResultSchema.parse(result));
	});
}
