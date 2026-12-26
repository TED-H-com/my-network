import type { AiProvider } from "../../shared/vocab.ts";

/**
 * Model ids for the settings screen.
 *
 * Every id below was read off the provider's own model list on 2026-12-26:
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/models/overview
 * - Gemini: https://aistudio.google.com/docs/models (where ai.google.dev/gemini-api/docs/models
 *   redirects), and the per-model pages for gemini-helium and gemini-3.5-flash-lite
 * - OpenAI: https://developers.openai.com/api/docs/models
 *
 * Ids go out of date; `StructuredLLM.listModels()` asks the provider for what a key can really
 * use. An OpenAI-compatible server has no default, because its model ids are whatever the owner
 * loaded into it.
 */
export const DEFAULT_MODELS: Readonly<Record<AiProvider, string | null>> = {
	gemini: "gemini-helium",
	anthropic: "claude-opus-5-5",
	openai: "gpt-6.2-sol",
	"openai-compatible": null,
};

export interface SuggestedModel {
	id: string;
	note: string;
}

/**
 * A short list per provider, default first. The pages above list image input for every one of
 * them. Schema-constrained output is stated per model only for gemini-helium and
 * gemini-3.5-flash-lite; for the others it rests on the providers' general statements, and
 * `probe()` is what settles it for a given key and model.
 */
export const SUGGESTED_MODELS: Readonly<Record<AiProvider, readonly SuggestedModel[]>> = {
	gemini: [
		{ id: "gemini-helium", note: "Default. The model Google recommends for new projects." },
		{ id: "gemini-4-neon", note: "Frontier-level model that finishes tasks fast." },
		{ id: "gemini-4-carbon", note: "Strongest reasoning in the Gemini range." },
		{ id: "gemini-3.5-flash-lite", note: "Lightweight; also recommended for new projects." },
	],
	anthropic: [
		{ id: "claude-opus-5-5", note: "Default. Opus tier." },
		{ id: "claude-opus-5-6", note: "Newest Opus; the model Anthropic suggests starting with." },
		{ id: "claude-sonnet-5-6", note: "Mid tier; costs less than Opus." },
		{ id: "claude-sonnet-5-5", note: "Previous Sonnet." },
		{ id: "claude-haiku-5-5", note: "Fastest and cheapest; made for high-volume extraction." },
		{ id: "claude-fable-5-2", note: "Most capable and most expensive." },
	],
	openai: [
		{ id: "gpt-6.2-sol", note: "Default. OpenAI's general model for everyday work." },
		{ id: "gpt-6.3-astra", note: "Flagship; the model OpenAI suggests starting with." },
		{ id: "gpt-6.1-terra", note: "Fast and efficient; aimed at visual reasoning." },
		{ id: "gpt-6-luna", note: "Most efficient; for focused, high-volume tasks." },
	],
	"openai-compatible": [],
};
