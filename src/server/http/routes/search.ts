import type { Hono } from "hono";
import { askRequestSchema, askResultSchema, jsonTextSchema } from "../../../shared/api.ts";
import type { AppContext } from "../../context.ts";
import { askPeople } from "../../domain/ask.ts";
import type { AppEnv } from "../auth.ts";

export function registerSearchRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.post("/api/search/ask", async (c) => {
		const input = askRequestSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const { signal } = c.req.raw;
		try {
			const result = await askPeople(ctx, input, { signal });
			return c.json(askResultSchema.parse(result));
		} catch (error) {
			if (signal.aborted) return new Response(null, { status: 499 });
			throw error;
		}
	});
}
