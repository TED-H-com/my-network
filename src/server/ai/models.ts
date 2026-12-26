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
	note: { zh: string; en: string };
}

/**
 * A short list per provider, default first. The pages above list image input for every one of
 * them. Schema-constrained output is stated per model only for gemini-helium and
 * gemini-3.5-flash-lite; for the others it rests on the providers' general statements, and
 * `probe()` is what settles it for a given key and model.
 */
export const SUGGESTED_MODELS: Readonly<Record<AiProvider, readonly SuggestedModel[]>> = {
	gemini: [
		{
			id: "gemini-helium",
			note: {
				zh: "預設模型。Google 建議新專案使用這個模型。",
				en: "Default. The model Google recommends for new projects.",
			},
		},
		{
			id: "gemini-4-neon",
			note: {
				zh: "具備頂尖水準，能快速完成任務。",
				en: "Frontier-level model that finishes tasks fast.",
			},
		},
		{
			id: "gemini-4-carbon",
			note: {
				zh: "Gemini 系列中推理能力最強的模型。",
				en: "Strongest reasoning in the Gemini range.",
			},
		},
		{
			id: "gemini-3.5-flash-lite",
			note: {
				zh: "輕量模型，也推薦用於新專案。",
				en: "Lightweight; also recommended for new projects.",
			},
		},
	],
	anthropic: [
		{
			id: "claude-opus-5-5",
			note: { zh: "預設模型，屬於 Opus 等級。", en: "Default. Opus tier." },
		},
		{
			id: "claude-opus-5-6",
			note: {
				zh: "最新的 Opus 模型。Anthropic 建議從這個模型開始。",
				en: "Newest Opus; the model Anthropic suggests starting with.",
			},
		},
		{
			id: "claude-sonnet-5-6",
			note: { zh: "中階模型，費用比 Opus 低。", en: "Mid tier; costs less than Opus." },
		},
		{ id: "claude-sonnet-5-5", note: { zh: "上一代 Sonnet 模型。", en: "Previous Sonnet." } },
		{
			id: "claude-haiku-5-5",
			note: {
				zh: "速度最快、費用最低，專為大量資料擷取而設計。",
				en: "Fastest and cheapest; made for high-volume extraction.",
			},
		},
		{
			id: "claude-fable-5-2",
			note: { zh: "能力最強，費用也最高。", en: "Most capable and most expensive." },
		},
	],
	openai: [
		{
			id: "gpt-6.2-sol",
			note: {
				zh: "預設模型。OpenAI 為日常工作設計的通用模型。",
				en: "Default. OpenAI's general model for everyday work.",
			},
		},
		{
			id: "gpt-6.3-astra",
			note: {
				zh: "旗艦模型。OpenAI 建議從這個模型開始。",
				en: "Flagship; the model OpenAI suggests starting with.",
			},
		},
		{
			id: "gpt-6.1-terra",
			note: {
				zh: "速度快、效率高，著重視覺推理。",
				en: "Fast and efficient; aimed at visual reasoning.",
			},
		},
		{
			id: "gpt-6-luna",
			note: {
				zh: "效率最高，適合大量處理目標明確的任務。",
				en: "Most efficient; for focused, high-volume tasks.",
			},
		},
	],
	"openai-compatible": [],
};
