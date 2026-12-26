import type { Hono } from "hono";
import {
	aiCheckResultSchema,
	aiSettingsInputSchema,
	aiSettingsViewSchema,
	faceSettingsInputSchema,
	faceSettingsSchema,
	faceStatusSchema,
	jsonTextSchema,
	preferencesInputSchema,
	preferencesSchema,
	settingsSchema,
} from "../../../shared/api.ts";
import { AppError } from "../../../shared/errors.ts";
import { createStructuredLLM } from "../../ai/factory.ts";
import type { AppContext } from "../../context.ts";
import {
	getAiSettingsView,
	readSetting,
	resolveLlmSettings,
	saveAiSettings,
	writeSetting,
} from "../../domain/settings.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";

export function registerSettingsRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/settings", async (c) => {
		const [preferences, ai, face] = await Promise.all([
			readSetting(ctx.db, "preferences"),
			getAiSettingsView(ctx),
			readSetting(ctx.db, "face"),
		]);
		return c.json(
			settingsSchema.parse({ preferences, ai, face, faceModels: ctx.faceModels.status() }),
		);
	});

	app.put("/api/settings/preferences", ownerOnly, async (c) => {
		const input = preferencesInputSchema.parse(jsonTextSchema.parse(await c.req.text()));
		await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", input);
		ctx.events.publish({ type: "system" });
		return c.json(preferencesSchema.parse(input));
	});

	app.put("/api/settings/ai", ownerOnly, async (c) => {
		const input = aiSettingsInputSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const view = await saveAiSettings(ctx, input);
		ctx.events.publish({ type: "system" });
		return c.json(aiSettingsViewSchema.parse(view));
	});

	app.put("/api/settings/face", ownerOnly, async (c) => {
		const input = faceSettingsInputSchema.parse(jsonTextSchema.parse(await c.req.text()));
		await writeSetting(ctx.db, ctx.now().toISOString(), "face", input);
		ctx.events.publish({ type: "system" });
		return c.json(faceSettingsSchema.parse(input));
	});

	app.get("/api/settings/face-models", (c) =>
		c.json(faceStatusSchema.parse(ctx.faceModels.status())),
	);

	app.post("/api/settings/face-models/install", ownerOnly, (c) => {
		const models = ctx.faceModels;
		const { mode } = models.status();
		if (mode === "off") throw new AppError("not_configured", "Face features are switched off");
		if (mode === "auto") models.installInBackground();
		else {
			// Automatic installation is disabled in manual mode. An explicit request still runs once.
			void models
				.install()
				.catch((error) => ctx.log.warn("Face model installation failed", { error }));
		}
		return c.json(faceStatusSchema.parse(models.status()), 202);
	});

	app.post("/api/settings/ai/check", ownerOnly, async (c) => {
		const settings = await resolveLlmSettings(ctx);
		if (settings === null) throw new AppError("not_configured", "Choose an AI provider first");
		const llm = createStructuredLLM({ ...settings, timeoutMs: 30_000, maxRetries: 0 });
		const started = ctx.now().getTime();
		const { signal } = c.req.raw;
		try {
			await llm.probe(signal);
		} catch (error) {
			if (signal.aborted) return new Response(null, { status: 499 });
			throw error;
		}
		const latencyMs = Math.max(0, ctx.now().getTime() - started);
		return c.json(
			aiCheckResultSchema.parse({ ok: true, provider: llm.provider, model: llm.model, latencyMs }),
		);
	});
}
