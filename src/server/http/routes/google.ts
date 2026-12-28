import type { Hono } from "hono";
import { googleImportApplySchema, jsonTextSchema } from "../../../shared/api.ts";
import { AppError } from "../../../shared/errors.ts";
import {
	googleClientSchema,
	googleOptionsInputSchema,
	googleSendAgainSchema,
	googleStartOverSchema,
} from "../../../shared/google.ts";
import type { AppContext } from "../../context.ts";
import { saveSettingForm } from "../../domain/settings.ts";
import { checkStoppedPerson, requireId } from "../../entity-ids.ts";
import { googleImportJob, readGooglePreview } from "../../google/import.ts";
import {
	cancelSend,
	googleStatus,
	queueGoogleImport,
	queueReceive,
	queueSend,
} from "../../google/jobs.ts";
import {
	authorizeGoogle,
	disconnectGoogle,
	finishGoogle,
	startGoogle,
} from "../../google/oauth.ts";
import { exclusiveGoogle, sendAgainGoogle, startOverGoogle } from "../../google/sync.ts";
import { type AppEnv, ownerOnly, sessionId } from "../auth.ts";

export function registerGoogleRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	app.get("/api/google/status", async (c) =>
		c.json(await googleStatus(ctx, c.get("principal").kind === "session")),
	);
	app.post("/api/google/start", ownerOnly, async (c) => {
		const input = googleClientSchema.nullable().parse(jsonTextSchema.parse(await c.req.text()));
		return c.json(await exclusiveGoogle(ctx, () => startGoogle(ctx, sessionId(c), input)));
	});
	app.get("/api/google/authorize", ownerOnly, async (c) =>
		c.redirect(await authorizeGoogle(ctx, sessionId(c), c.req.query("state") ?? "")),
	);
	app.get("/api/google/callback", ownerOnly, async (c) => {
		const settings = "/settings?section=google";
		try {
			await exclusiveGoogle(ctx, () =>
				finishGoogle(ctx, sessionId(c), c.req.query("state") ?? "", c.req.query("code") ?? ""),
			);
			return c.redirect(settings);
		} catch (error) {
			if (error instanceof AppError && c.req.header("sec-fetch-mode") === "navigate") {
				const reason = error.details?.reason;
				const authorization =
					reason === "google_busy" ? "busy" : reason === "google_email" ? "email" : "failed";
				return c.redirect(`${settings}&authorization=${authorization}`);
			}
			throw error;
		}
	});
	app.post("/api/google/start-over", ownerOnly, async (c) => {
		const confirmed = googleStartOverSchema.parse(jsonTextSchema.parse(await c.req.text()));
		await exclusiveGoogle(ctx, () => startOverGoogle(ctx, confirmed));
		return c.body(null, 204);
	});
	app.post("/api/google/disconnect", ownerOnly, async (c) =>
		c.json(await exclusiveGoogle(ctx, () => disconnectGoogle(ctx))),
	);
	app.put("/api/google/options", ownerOnly, async (c) => {
		const { base, ...options } = googleOptionsInputSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		if (options.tagIds?.length === 0) throw new AppError("bad_request", "Choose at least one tag.");
		await saveSettingForm(ctx, "googleOptions", options, base);
		ctx.events.publish({ type: "system" });
		return c.json(options);
	});
	app.post("/api/google/send-again", ownerOnly, async (c) => {
		const input = googleSendAgainSchema.parse(jsonTextSchema.parse(await c.req.text()));
		checkStoppedPerson(input.personId);
		return c.json(await sendAgainGoogle(ctx, input));
	});
	app.post("/api/google/import/preview", ownerOnly, async (c) =>
		c.json(await queueGoogleImport(ctx, null), 202),
	);
	app.get("/api/google/import/preview", ownerOnly, async (c) =>
		c.json(await readGooglePreview(ctx.db)),
	);
	app.post("/api/google/import/apply", ownerOnly, async (c) => {
		const input = googleImportApplySchema.parse(jsonTextSchema.parse(await c.req.text()));
		return c.json(await queueGoogleImport(ctx, input), 202);
	});
	app.get("/api/google/import/jobs/:id", ownerOnly, async (c) =>
		c.json(await googleImportJob(ctx.db, requireId(c.req.param("id"), "Import job"))),
	);
	app.post("/api/google/receive", ownerOnly, async (c) => c.json(await queueReceive(ctx), 202));
	app.post("/api/google/send", ownerOnly, async (c) =>
		c.json(await queueSend(ctx, c.req.query("retry") === "confirmed"), 202),
	);
	app.post("/api/google/cancel", ownerOnly, async (c) => {
		await cancelSend(ctx);
		return c.body(null, 204);
	});
}
