import type { Hono } from "hono";
import { jsonTextSchema } from "../../../shared/api.ts";
import { richMenuInputSchema } from "../../../shared/line.ts";
import type { AppContext } from "../../context.ts";
import { checkRichMenu, createRichMenu, removeRichMenu } from "../../line/richmenu.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";

export function registerLineRichMenuRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	const path = "/api/settings/line/rich-menu";
	app.post(path, ownerOnly, async (c) => {
		const input = richMenuInputSchema.parse(jsonTextSchema.parse(await c.req.text()));
		return c.json(await createRichMenu(ctx, input));
	});
	app.delete(path, ownerOnly, async (c) => c.json(await removeRichMenu(ctx)));
	app.post(`${path}/check`, ownerOnly, async (c) => c.json(await checkRichMenu(ctx)));
}
