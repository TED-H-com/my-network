import { describe, expect, it } from "vitest";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import {
	SAMPLE_SCHEMA,
	SAMPLE_VALUE,
	useMockUpstream,
} from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import { AI_PROVIDERS, type AiProvider } from "../../shared/vocab.ts";
import { createStructuredLLM } from "./factory.ts";
import type { LlmSettings } from "./types.ts";

const MODELS: Readonly<Record<AiProvider, string>> = {
	anthropic: "mock-claude-large",
	gemini: "mock-gemini-large",
	openai: "mock-gpt-large",
	"openai-compatible": "mock-gpt-small",
};

const GENERATE_PATHS: Readonly<Record<AiProvider, string>> = {
	anthropic: "/v1/messages",
	gemini: "/v1/models/mock-gemini-large:generateContent",
	openai: "/v1/responses",
	"openai-compatible": "/v1/chat/completions",
};

const HOSTED = ["anthropic", "gemini", "openai"] as const;
const NO_PROVIDER = "No AI provider is selected, or the selected one is not supported.";

/** Settings as they come out of storage, where nothing guarantees their shape. */
function stored(row: Record<string, unknown>): LlmSettings {
	return JSON.parse(JSON.stringify(row)) as LlmSettings;
}

function failure(run: () => unknown): AppError {
	try {
		run();
	} catch (error) {
		if (error instanceof AppError) return error;
		throw error;
	}
	throw new Error("Expected an AppError.");
}

describe("createStructuredLLM", () => {
	const mock = useMockUpstream();

	function settings(provider: AiProvider, overrides: Partial<LlmSettings> = {}): LlmSettings {
		return {
			provider,
			model: MODELS[provider],
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
			timeoutMs: 5000,
			...overrides,
		};
	}

	it.each(AI_PROVIDERS)("builds the %s adapter without calling anything", (provider) => {
		const llm = createStructuredLLM(settings(provider));
		expect(llm.provider).toBe(provider);
		expect(llm.model).toBe(MODELS[provider]);
		expect(mock().control.requests).toHaveLength(0);
	});

	it.each(AI_PROVIDERS)(
		"builds a %s adapter that speaks that provider's protocol",
		async (provider) => {
			mock().control.enqueue({ value: SAMPLE_VALUE });
			const result = await createStructuredLLM(settings(provider)).generate({
				system: "",
				prompt: "Answer with the sample.",
				images: [],
				schema: SAMPLE_SCHEMA,
				schemaName: "sample",
			});
			expect(result.value).toEqual(SAMPLE_VALUE);
			expect(mock().control.requests).toHaveLength(1);
			expect(mock().control.requests[0]).toMatchObject({
				provider,
				operation: "generate",
				path: GENERATE_PATHS[provider],
				responseStatus: 200,
			});
		},
	);

	it.each(AI_PROVIDERS)("hands the test knobs on to the %s adapter", async (provider) => {
		mock().control.enqueue({ status: 503 }, { value: SAMPLE_VALUE });
		let draws = 0;
		const llm = createStructuredLLM(settings(provider), {
			retryBaseDelayMs: 1,
			random: () => {
				draws += 1;
				return 0;
			},
		});
		await llm.generate({
			system: "",
			prompt: "Answer with the sample.",
			images: [],
			schema: SAMPLE_SCHEMA,
			schemaName: "sample",
		});
		// One backoff between the two calls, timed with the jitter source that was passed in.
		expect(draws).toBe(1);
		expect(mock().control.requests).toHaveLength(2);
	});

	it.each(HOSTED)("builds the %s adapter for the provider's own API origin", (provider) => {
		const llm = createStructuredLLM(settings(provider, { baseUrl: null }));
		expect(llm.provider).toBe(provider);
		expect(mock().control.requests).toHaveLength(0);
	});

	it.each(["mistral", "", "Anthropic", " openai", "openai compatible", null, 42, ["gemini"]])(
		"refuses the provider %j",
		(provider) => {
			const error = failure(() =>
				createStructuredLLM(
					stored({ provider, model: "some-model", apiKey: MOCK_API_KEY, baseUrl: mock().url }),
				),
			);
			expect(error.code).toBe("not_configured");
			expect(error.status).toBe(409);
			expect(error.message).toBe(NO_PROVIDER);
			expect(error.details).toEqual({ provider: "unknown", missing: "provider" });
		},
	);

	it("refuses settings that are empty", () => {
		const error = failure(() => createStructuredLLM(stored({})));
		expect(error.code).toBe("not_configured");
		expect(error.details).toEqual({ provider: "unknown", missing: "provider" });
	});

	it.each(AI_PROVIDERS)(
		"refuses %s settings that name the provider and nothing else",
		(provider) => {
			const error = failure(() => createStructuredLLM(stored({ provider })));
			expect(error.code).toBe("not_configured");
			expect(error.details).toEqual({
				provider,
				// Only the server whose key is optional gets as far as asking for the model.
				missing: provider === "openai-compatible" ? "model" : "apiKey",
			});
		},
	);

	it.each(HOSTED)("refuses %s settings without an API key", (provider) => {
		for (const apiKey of ["", "   "]) {
			const error = failure(() => createStructuredLLM(settings(provider, { apiKey })));
			expect(error.code).toBe("not_configured");
			expect(error.message).toBe("No API key is set for the AI provider.");
			expect(error.details).toEqual({ provider, missing: "apiKey" });
		}
	});

	it("builds an OpenAI-compatible adapter without an API key", () => {
		const llm = createStructuredLLM(settings("openai-compatible", { apiKey: "" }));
		expect(llm.provider).toBe("openai-compatible");
	});

	it.each(AI_PROVIDERS)(
		"refuses %s settings without a model instead of picking one",
		(provider) => {
			for (const model of ["", " \t"]) {
				const error = failure(() => createStructuredLLM(settings(provider, { model })));
				expect(error.code).toBe("not_configured");
				expect(error.message).toBe("No model is set for the AI provider.");
				expect(error.details).toEqual({ provider, missing: "model" });
			}
		},
	);

	it("refuses an OpenAI-compatible server without a base URL", () => {
		for (const baseUrl of [null, "", "  "]) {
			const error = failure(() => createStructuredLLM(settings("openai-compatible", { baseUrl })));
			expect(error.code).toBe("not_configured");
			expect(error.message).toBe("An OpenAI-compatible server needs its base URL to be set.");
			expect(error.details).toEqual({ provider: "openai-compatible", missing: "baseUrl" });
		}
	});

	it.each(AI_PROVIDERS)("refuses a %s base URL that is not an http(s) URL", (provider) => {
		for (const baseUrl of ["localhost:11434", "ftp://models.example", "not a url"]) {
			const error = failure(() => createStructuredLLM(settings(provider, { baseUrl })));
			expect(error.code).toBe("not_configured");
			expect(error.message).toBe("The AI base URL is not a valid http(s) URL.");
			expect(error.details).toEqual({ provider, missing: "baseUrl" });
		}
	});

	it.each(AI_PROVIDERS)("keeps the API key out of %s configuration errors", (provider) => {
		const apiKey = "configured-key-91c5e07d3ab2";
		const errors = [
			failure(() => createStructuredLLM(settings(provider, { apiKey, model: "" }))),
			failure(() =>
				createStructuredLLM(settings(provider, { apiKey, baseUrl: `ftp://${apiKey}` })),
			),
			failure(() => createStructuredLLM(stored({ provider: apiKey, apiKey, model: "m" }))),
		];
		for (const error of errors) {
			expect(error.code).toBe("not_configured");
			expect(`${error.message} ${JSON.stringify(error.details)} ${error.stack}`).not.toContain(
				apiKey,
			);
			expect(error.cause).toBeUndefined();
		}
	});
});
