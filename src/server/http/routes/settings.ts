import type { Hono } from "hono";
import {
	type AiModelsInput,
	aiCheckResultSchema,
	aiLimitsInputSchema,
	aiModelsInputSchema,
	aiModelsResultSchema,
	aiSettingsInputSchema,
	aiSettingsPutSchema,
	aiSettingsViewSchema,
	aiUsageQuerySchema,
	faceSettingsPutSchema,
	faceSettingsSchema,
	faceStatusSchema,
	followupWordingPutSchema,
	jsonTextSchema,
	preferencesPutSchema,
	preferencesSchema,
	sameAiServer,
	settingsSchema,
	signatureInputSchema,
	unmatchedFaceSchema,
} from "../../../shared/api.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import { lineDeleteSchema, linePutSchema } from "../../../shared/line.ts";
import { researchPutSchema, researchSettingSchema } from "../../../shared/research.ts";
import { AI_PROVIDERS } from "../../../shared/vocab.ts";
import { DEFAULT_MODELS, SUGGESTED_MODELS } from "../../ai/models.ts";
import type { AppContext } from "../../context.ts";
import { getAiUsage, meteredLLM } from "../../domain/ai-usage.ts";
import {
	calibrationStatus,
	cancelCalibration,
	queueCalibration,
} from "../../domain/face-calibration-job.ts";
import { confirmedFaceCounts, listUnmatchedFaces } from "../../domain/face-status.ts";
import { checkLine, deleteLineSettings, lineStatus, saveLineSettings } from "../../domain/line.ts";
import {
	getAiSettingsView,
	readFollowupSignatures,
	readSetting,
	resolveLlmSettings,
	saveAiSettings,
	saveSettingForm,
	updateFollowupSignatures,
} from "../../domain/settings.ts";
import { requireId } from "../../entity-ids.ts";
import { checkRelease } from "../../release-check.ts";
import { appVersion } from "../../version.ts";
import { type AppEnv, ownerOnly, rejectCrossSite } from "../auth.ts";

const aiModels = Object.fromEntries(
	AI_PROVIDERS.map((provider) => [
		provider,
		{ default: DEFAULT_MODELS[provider], suggested: SUGGESTED_MODELS[provider] },
	]),
);

const checkInput = aiModelsInputSchema.extend({
	model: aiSettingsInputSchema.shape.model.optional(),
});

/** Empty checks use the saved configuration. Environment settings always win. */
async function connectionSettings(
	ctx: AppContext,
	input?: AiModelsInput & { model?: string | undefined },
) {
	if (!input || ctx.config.ai.provider !== null) {
		const settings = await resolveLlmSettings(ctx);
		if (!settings) throw new AppError("not_configured", "Choose an AI provider first");
		return settings;
	}
	if (input.apiKey !== null) return { ...input, model: input.model ?? "", apiKey: input.apiKey };
	const stored = await resolveLlmSettings(ctx);
	if (!stored || !sameAiServer(stored, input)) {
		throw badRequest("Enter an API key for the new provider or server address.");
	}
	return { ...stored, model: input.model ?? stored.model };
}

async function faceStatus(ctx: AppContext) {
	const status = ctx.faceModels.status();
	return faceStatusSchema.parse({
		...status,
		confirmed: await confirmedFaceCounts(ctx.db, status.model),
	});
}

export function registerSettingsRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/settings", async (c) => {
		const [preferences, ai, face, line, followupWording] = await Promise.all([
			readSetting(ctx.db, "preferences"),
			getAiSettingsView(ctx),
			readSetting(ctx.db, "face"),
			lineStatus(ctx),
			readSetting(ctx.db, "followupWording"),
		]);
		return c.json(
			settingsSchema.parse({
				version: appVersion(),
				timeZone: ctx.config.timeZone,
				line,
				followupWording,
				preferences,
				ai,
				aiModels,
				face,
				faceModels: await faceStatus(ctx),
			}),
		);
	});

	app.post("/api/settings/release-check", ownerOnly, async (c) =>
		c.json(await checkRelease(ctx.config, ctx.now)),
	);

	app.put("/api/settings/followup-wording", ownerOnly, async (c) => {
		const { base, ...values } = followupWordingPutSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		const saved = await saveSettingForm(ctx, "followupWording", values, base);
		ctx.events.publish({ type: "system" });
		return c.json(saved);
	});

	const signatures = "/api/settings/followup-signatures";
	app.get(signatures, async (c) => c.json(await readFollowupSignatures(ctx.db)));
	app.post(signatures, ownerOnly, async (c) => {
		const input = signatureInputSchema.safeParse(jsonTextSchema.parse(await c.req.text()));
		if (!input.success) throw badRequest("Enter a signature of 1 to 1,000 UTF-16 code units.");
		return c.json(await updateFollowupSignatures(ctx, input.data.text));
	});
	app.delete(signatures, ownerOnly, async (c) => c.json(await updateFollowupSignatures(ctx, null)));

	app.get("/api/settings/research", ownerOnly, rejectCrossSite, async (c) =>
		c.json(researchSettingSchema.parse(await readSetting(ctx.db, "research"))),
	);
	app.put("/api/settings/research", ownerOnly, rejectCrossSite, async (c) => {
		const { base, ...values } = researchPutSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const saved = await saveSettingForm(ctx, "research", values, base);
		ctx.events.publish({ type: "system" });
		return c.json(researchSettingSchema.parse(saved));
	});

	app.put("/api/settings/line", ownerOnly, async (c) => {
		const input = linePutSchema.parse(jsonTextSchema.parse(await c.req.text()));
		return c.json(await saveLineSettings(ctx, input));
	});
	app.delete("/api/settings/line", ownerOnly, async (c) => {
		const { base } = lineDeleteSchema.parse(jsonTextSchema.parse(await c.req.text()));
		return c.json(await deleteLineSettings(ctx, base));
	});
	app.post("/api/settings/line/check", ownerOnly, async (c) => c.json(await checkLine(ctx)));

	app.put("/api/settings/preferences", ownerOnly, async (c) => {
		const { base, ...input } = preferencesPutSchema.parse(jsonTextSchema.parse(await c.req.text()));
		await saveSettingForm(ctx, "preferences", input, base);
		ctx.events.publish({ type: "system" });
		return c.json(preferencesSchema.parse(input));
	});

	app.get("/api/settings/ai/usage", async (c) => {
		const { month } = aiUsageQuerySchema.parse(c.req.query());
		return c.json(await getAiUsage(ctx, month, c.get("principal").scope));
	});
	app.put("/api/settings/ai/limits", ownerOnly, async (c) => {
		const { base, ...input } = aiLimitsInputSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const limits = await saveSettingForm(ctx, "aiLimits", input, base);
		ctx.events.publish({ type: "system" });
		return c.json(limits);
	});

	app.put("/api/settings/ai", ownerOnly, async (c) => {
		const { base, ...input } = aiSettingsPutSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const view = await saveAiSettings(ctx, input, base);
		ctx.events.publish({ type: "system" });
		return c.json(aiSettingsViewSchema.parse(view));
	});

	app.put("/api/settings/face", ownerOnly, async (c) => {
		const { base, ...input } = faceSettingsPutSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		await saveSettingForm(ctx, "face", input, base);
		ctx.events.publish({ type: "system" });
		return c.json(faceSettingsSchema.parse(input));
	});

	app.get("/api/settings/face-models", async (c) => c.json(await faceStatus(ctx)));
	app.get("/api/settings/face-models/unmatched", ownerOnly, async (c) =>
		c.json(unmatchedFaceSchema.array().parse(await listUnmatchedFaces(ctx))),
	);

	const calibration = "/api/settings/face-models/calibration";
	app.post(calibration, ownerOnly, async (c) => c.json(await queueCalibration(ctx), 202));
	app.get(`${calibration}/:id`, async (c) =>
		c.json(await calibrationStatus(ctx, requireId(c.req.param("id"), "Job"))),
	);
	app.delete(`${calibration}/:id`, ownerOnly, async (c) =>
		c.json(await cancelCalibration(ctx, requireId(c.req.param("id"), "Job"))),
	);

	app.post("/api/settings/face-models/install", ownerOnly, async (c) => {
		const models = ctx.faceModels;
		const { mode } = models.status();
		if (mode === "off") throw new AppError("not_configured", "Face features are switched off");
		// An explicit request joins a download in progress but never waits for a scheduled retry.
		void models
			.install()
			.catch((error) => ctx.log.warn("Face model installation failed", { error }));
		return c.json(await faceStatus(ctx), 202);
	});

	app.post("/api/settings/ai/models", ownerOnly, async (c) => {
		const input = aiModelsInputSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const settings = await connectionSettings(ctx, input);
		const llm = meteredLLM(ctx, "models", {
			...settings,
			// The factory requires a model for diagnostics. Listing never sends it upstream.
			model: DEFAULT_MODELS[settings.provider] ?? "listModels",
			timeoutMs: 15_000,
			maxRetries: 0,
		});
		const { signal } = c.req.raw;
		try {
			const models = [...new Set(await llm.listModels(signal))].sort();
			return c.json(aiModelsResultSchema.parse({ provider: llm.provider, models }));
		} catch (error) {
			if (signal.aborted) return new Response(null, { status: 499 });
			throw error;
		}
	});

	app.post("/api/settings/ai/check", ownerOnly, async (c) => {
		const body = await c.req.text();
		const input = body === "" ? undefined : checkInput.parse(jsonTextSchema.parse(body));
		const settings = await connectionSettings(ctx, input);
		const llm = meteredLLM(ctx, "probe", { ...settings, timeoutMs: 30_000, maxRetries: 0 });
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
