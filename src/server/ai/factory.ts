import { createAnthropicLLM } from "./anthropic.ts";
import { notConfiguredError } from "./errors.ts";
import { createGeminiLLM } from "./gemini.ts";
import { createOpenAiLLM } from "./openai.ts";
import { createOpenAiCompatibleLLM } from "./openai-compatible.ts";
import type { AdapterInternals } from "./settings.ts";
import type { LlmSettings, StructuredLLM } from "./types.ts";

/**
 * The adapter for the configured provider.
 *
 * Throws `not_configured` when the provider is unknown, when the model or the API key is empty,
 * or when an OpenAI-compatible server has no base URL. Such a server may work without a key, so
 * an empty key is accepted there. Nothing is sent anywhere until the adapter is used.
 *
 * `internals` exists for tests; product code passes the settings alone.
 */
export function createStructuredLLM(
	settings: LlmSettings,
	internals: AdapterInternals = {},
): StructuredLLM {
	switch (settings.provider) {
		case "anthropic":
			return createAnthropicLLM(settings, internals);
		case "gemini":
			return createGeminiLLM(settings, internals);
		case "openai":
			return createOpenAiLLM(settings, internals);
		case "openai-compatible":
			return createOpenAiCompatibleLLM(settings, internals);
		default:
			// Settings are stored data, so the provider can be a value the types rule out.
			throw notConfiguredError(
				settings.provider,
				"provider",
				"No AI provider is selected, or the selected one is not supported.",
			);
	}
}
