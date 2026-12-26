import { describe, expect, it } from "vitest";
import { AI_PROVIDERS } from "../../shared/vocab.ts";
import { DEFAULT_MODELS, SUGGESTED_MODELS } from "./models.ts";

describe("DEFAULT_MODELS", () => {
	it("has an entry for every provider and nothing else", () => {
		expect(Object.keys(DEFAULT_MODELS).sort()).toEqual([...AI_PROVIDERS].sort());
	});

	it("names a model for each hosted provider", () => {
		expect(DEFAULT_MODELS.anthropic).toBe("claude-opus-5-5");
		expect(DEFAULT_MODELS.gemini).toBe("gemini-helium");
		expect(DEFAULT_MODELS.openai).toBe("gpt-6.2-sol");
	});

	it("has none for an OpenAI-compatible server, whose models only its owner knows", () => {
		expect(DEFAULT_MODELS["openai-compatible"]).toBeNull();
	});
});

describe("SUGGESTED_MODELS", () => {
	it("has a list for every provider and nothing else", () => {
		expect(Object.keys(SUGGESTED_MODELS).sort()).toEqual([...AI_PROVIDERS].sort());
	});

	it.each(AI_PROVIDERS)("puts the default first for %s", (provider) => {
		const first = SUGGESTED_MODELS[provider][0];
		expect(first?.id ?? null).toBe(DEFAULT_MODELS[provider]);
	});

	it("suggests nothing for an OpenAI-compatible server", () => {
		expect(SUGGESTED_MODELS["openai-compatible"]).toEqual([]);
	});

	it.each(AI_PROVIDERS)("lists distinct, well-formed ids with a note each for %s", (provider) => {
		const suggestions = SUGGESTED_MODELS[provider];
		const ids = suggestions.map((model) => model.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const model of suggestions) {
			expect(model.id).toMatch(/^[a-z0-9][a-z0-9.-]*$/);
			expect(model.note.en.trim()).toBe(model.note.en);
			expect(model.note.en).toMatch(/[a-z].*\.$/);
			expect(model.note.zh.trim()).toBe(model.note.zh);
			expect(model.note.zh).toMatch(/\p{Script=Han}.*。$/u);
		}
	});

	it("keeps each provider's ids in that provider's own naming", () => {
		expect(SUGGESTED_MODELS.anthropic.every((model) => model.id.startsWith("claude-"))).toBe(true);
		expect(SUGGESTED_MODELS.gemini.every((model) => model.id.startsWith("gemini-"))).toBe(true);
		expect(SUGGESTED_MODELS.openai.every((model) => model.id.startsWith("gpt-"))).toBe(true);
	});
});
