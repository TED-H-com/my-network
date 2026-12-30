import type { Hono, MiddlewareHandler } from "hono";
import type { AppContext } from "../../context.ts";
import { readSetting } from "../../domain/settings.ts";
import { credentials, issueCode, unlink } from "../../line/webhook.ts";
import { deliver, signed } from "../../line/webhook-delivery.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";

const limit = 128 * 1024;

// Count bytes even when Content-Length is absent or inaccurate.
async function rawBody(request: Request) {
	if (Number(request.headers.get("content-length")) > limit) return null;
	const reader = request.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const bytes = Buffer.alloc(limit);
	let used = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return bytes.subarray(0, used);
		if (used + value.length > limit) {
			void reader.cancel().catch(() => {});
			return null;
		}
		bytes.set(value, used);
		used += value.length;
	}
}

// Reserve a slot before the first body read. Disabled requests go through the
// ordinary upload limit, authentication and API fallback, including for cookies.
export function webhookGate(
	ctx: AppContext,
	upload: MiddlewareHandler<AppEnv>,
): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		const auth = credentials(ctx, await readSetting(ctx.db, "line"));
		if (!auth) return upload(c, next);
		const state = ctx.lineWebhook;
		if (state.busy) {
			state.record("busy");
			return c.body(null, 503);
		}
		state.active++;
		try {
			c.set("webhook", auth);
			await next();
		} finally {
			state.active--;
		}
	};
}

export function registerLineWebhookRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	app.post("/api/line/webhook", async (c, next) => {
		const auth = c.get("webhook");
		if (!auth) return next();
		const state = ctx.lineWebhook;
		try {
			const bytes = await rawBody(c.req.raw);
			if (!bytes) {
				state.record("oversize");
				return c.body(null, 413);
			}
			if (!signed(bytes, c.req.raw.headers.get("x-line-signature"), auth)) {
				state.record("unsigned");
				return c.body(null, 401);
			}
			return c.body(null, await deliver(ctx, auth, bytes));
		} catch {
			state.record("unavailable");
			return c.body(null, 503);
		}
	});
	app.post("/api/settings/line/link-code", ownerOnly, async (c) => c.json(await issueCode(ctx)));
	app.delete("/api/settings/line/link", ownerOnly, async (c) => {
		await unlink(ctx);
		return c.json({ ok: true });
	});
	app.get("/api/settings/line/webhook-status", ownerOnly, (c) =>
		c.json(ctx.lineWebhook.status(ctx)),
	);
}
