import { type WordingRequest, wordingDestination, wordingSchema } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { wordingPrompt } from "../assist/followup-wording.ts";
import type { AppContext } from "../context.ts";
import { meteredLLM } from "./ai-usage.ts";
import { readSetting, resolveLlmSettings } from "./settings.ts";

function validateWording(value: unknown) {
	if (!wordingSchema.safeParse(value).success) {
		throw new AppError("upstream_failed", "The model returned invalid wording", {
			details: { reason: "malformed" },
		});
	}
}

export async function suggestWording(
	ctx: AppContext,
	input: WordingRequest,
	signal: AbortSignal,
	destination?: string,
) {
	if (!(await readSetting(ctx.db, "followupWording")).enabled) {
		throw new AppError("not_configured", "AI wording suggestions are off", {
			details: { reason: "wording_off" },
		});
	}
	const settings = await resolveLlmSettings(ctx);
	if (!settings) {
		throw new AppError("not_configured", "Suggesting wording needs an AI provider.", {
			details: { feature: "followup_wording" },
		});
	}
	if (destination !== undefined && destination !== wordingDestination(settings)) {
		throw new AppError("conflict", "The AI destination changed", {
			details: { reason: "destination_changed" },
		});
	}
	const llm = meteredLLM(
		ctx,
		"letter",
		{ ...settings, timeoutMs: 45_000, maxRetries: 1 },
		validateWording,
	);
	const result = await llm.generate({ ...wordingPrompt(input), signal });
	return result.value;
}
