import { z } from "zod";
import type { AppContext } from "../context.ts";
import type { Credentials } from "./token.ts";
import { lineRequest, malformed } from "./transport.ts";

export const botSchema = z.object({
	userId: z.string().regex(/^U[0-9a-f]{32}$/i),
	basicId: z.string().min(1),
	displayName: z.string().min(1),
});

export function botInfo(ctx: AppContext, credentials: Credentials) {
	return ctx.lineTokens.authorized(ctx, credentials, async (token) => {
		const bot = await lineRequest(
			ctx,
			"/v2/bot/info",
			{ headers: { Authorization: `Bearer ${token}` } },
			botSchema,
		);
		// A misbehaving upstream must not turn reflected credentials into public profile fields.
		for (const field of Object.values(bot)) {
			if (field.includes(token) || field.includes(credentials.channelSecret)) malformed();
		}
		return bot;
	});
}
