import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	APIUserAbortError,
} from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import {
	rejection,
	SAMPLE_SCHEMA,
	SAMPLE_VALUE,
	testImage,
	useMockUpstream,
} from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import {
	type AnthropicMessage,
	classifyAnthropicError,
	createAnthropicClient,
	createAnthropicLLM,
	interpretAnthropicMessage,
} from "./anthropic.ts";
import type { FailureScope } from "./errors.ts";
import { adapterConfig } from "./settings.ts";
import type { LlmSettings, StructuredRequest } from "./types.ts";

const SCOPE: FailureScope = { provider: "anthropic", model: "claude-configured", secrets: [] };
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

function message(overrides: Partial<AnthropicMessage> = {}): AnthropicMessage {
	return {
		content: [{ type: "text", text: JSON.stringify(SAMPLE_VALUE) }],
		stop_reason: "end_turn",
		model: "claude-reported",
		usage: { input_tokens: 120, output_tokens: 45 },
		...overrides,
	};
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

describe("interpretAnthropicMessage", () => {
	it("returns the parsed answer, the reported model and the token counts", () => {
		expect(interpretAnthropicMessage(SCOPE, message())).toEqual({
			value: SAMPLE_VALUE,
			model: "claude-reported",
			usage: { inputTokens: 120, outputTokens: 45 },
		});
	});

	it("reads the last text block, past thinking and fallback markers", () => {
		const result = interpretAnthropicMessage(
			SCOPE,
			message({
				content: [
					{ type: "thinking" },
					{ type: "text", text: '{"draft": true}' },
					{ type: "fallback" },
					{ type: "text", text: '{"final": true}' },
				],
			}),
		);
		expect(result.value).toEqual({ final: true });
	});

	it("counts cached input as input", () => {
		const result = interpretAnthropicMessage(
			SCOPE,
			message({
				usage: {
					input_tokens: 100,
					cache_creation_input_tokens: 20,
					cache_read_input_tokens: 300,
					output_tokens: 7,
				},
			}),
		);
		expect(result.usage).toEqual({ inputTokens: 420, outputTokens: 7 });
	});

	it("reports 0 tokens where the provider left the counts out", () => {
		expect(interpretAnthropicMessage(SCOPE, message({ usage: {} })).usage).toEqual({
			inputTokens: 0,
			outputTokens: 0,
		});
		const nulls = { input_tokens: null, output_tokens: null, cache_read_input_tokens: null };
		expect(interpretAnthropicMessage(SCOPE, message({ usage: nulls })).usage).toEqual({
			inputTokens: 0,
			outputTokens: 0,
		});
	});

	it("falls back to the configured model when the response names none", () => {
		expect(interpretAnthropicMessage(SCOPE, message({ model: "" })).model).toBe(
			"claude-configured",
		);
	});

	it("reports a refusal as refused, whatever text came with it", () => {
		const error = failure(() =>
			interpretAnthropicMessage(SCOPE, message({ stop_reason: "refusal" })),
		);
		expect(error.code).toBe("upstream_failed");
		expect(error.details).toMatchObject({ reason: "refused", stop: "refusal", status: 200 });
	});

	it.each(["max_tokens", "model_context_window_exceeded"])(
		"reports stop reason %s as truncated, even when the text parses",
		(stop) => {
			const error = failure(() =>
				interpretAnthropicMessage(
					SCOPE,
					message({ stop_reason: stop, content: [{ type: "text", text: '{"a":1}' }] }),
				),
			);
			expect(error.details).toMatchObject({ reason: "truncated", stop });
		},
	);

	it.each(["tool_use", "pause_turn", "stop_sequence", "schema_enforcement_failed", "compaction"])(
		"reports stop reason %s as malformed",
		(stop) => {
			const error = failure(() => interpretAnthropicMessage(SCOPE, message({ stop_reason: stop })));
			expect(error.details).toMatchObject({ reason: "malformed", stop });
		},
	);

	it("reports a missing stop reason as malformed", () => {
		const error = failure(() => interpretAnthropicMessage(SCOPE, message({ stop_reason: null })));
		expect(error.details).toMatchObject({ reason: "malformed" });
		expect(error.details).not.toHaveProperty("stop");
	});

	it("reports an answer without a text block as malformed", () => {
		for (const content of [[], [{ type: "thinking" }], [{ type: "text", text: 42 }]]) {
			const error = failure(() => interpretAnthropicMessage(SCOPE, message({ content })));
			expect(error.details).toMatchObject({ reason: "malformed", stop: "end_turn" });
		}
	});

	it("reports text that is not JSON as malformed", () => {
		const content = [{ type: "text", text: "I could not read the card." }];
		const error = failure(() => interpretAnthropicMessage(SCOPE, message({ content })));
		expect(error.details).toMatchObject({ reason: "malformed" });
		expect(error.message).not.toContain("could not read");
	});
});

describe("classifyAnthropicError", () => {
	const body = (type: string, details?: Record<string, unknown>) => ({
		type: "error",
		error: { type, message: "Explanation from the API.", ...(details ? { details } : {}) },
		request_id: "req_from_body",
	});

	it("reduces an HTTP error to status, wait, type and request id", () => {
		const headers = new Headers({ "retry-after": "2", "request-id": "req_abc" });
		const error = APIError.generate(429, body("rate_limit_error"), undefined, headers);
		expect(classifyAnthropicError(error)).toEqual({
			kind: "http",
			status: 429,
			retryAfterMs: 2000,
			retryAllowed: null,
			credentialProblem: false,
			upstreamCode: "rate_limit_error",
			requestId: "req_abc",
		});
	});

	it("prefers the stable error code over the broad type", () => {
		const error = APIError.generate(
			400,
			body("invalid_request_error", { error_code: "model_not_available" }),
			undefined,
			new Headers(),
		);
		expect(classifyAnthropicError(error)).toMatchObject({
			status: 400,
			upstreamCode: "model_not_available",
			requestId: null,
		});
	});

	it("carries the provider's own retry verdict", () => {
		const headers = new Headers({ "x-should-retry": "false" });
		const error = APIError.generate(500, body("api_error"), undefined, headers);
		expect(classifyAnthropicError(error)).toMatchObject({ status: 500, retryAllowed: false });
	});

	it("handles statuses the SDK has no class for, and bodies that are not JSON objects", () => {
		const overloaded = APIError.generate(529, body("overloaded_error"), undefined, new Headers());
		expect(classifyAnthropicError(overloaded)).toMatchObject({
			status: 529,
			upstreamCode: "overloaded_error",
		});
		const html = APIError.generate(502, undefined, "<html>Bad gateway</html>", new Headers());
		expect(classifyAnthropicError(html)).toMatchObject({ status: 502, upstreamCode: null });
	});

	it("tells a timeout from other connection failures", () => {
		expect(classifyAnthropicError(new APIConnectionTimeoutError())).toMatchObject({
			kind: "timeout",
			status: null,
		});
		const refused = new APIConnectionError({ cause: new Error("connect ECONNREFUSED") });
		expect(classifyAnthropicError(refused)).toMatchObject({ kind: "connection", status: null });
	});

	it("returns null for what is not an upstream failure", () => {
		expect(classifyAnthropicError(new APIUserAbortError())).toBeNull();
		expect(classifyAnthropicError(new TypeError("Cannot read properties of undefined"))).toBeNull();
		expect(classifyAnthropicError("a thrown string")).toBeNull();
		expect(classifyAnthropicError(undefined)).toBeNull();
	});
});

describe("createAnthropicClient", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function config(overrides: Partial<LlmSettings> = {}) {
		return adapterConfig(
			"anthropic",
			{
				provider: "anthropic",
				model: "claude-configured",
				apiKey: "sk-ant-configured",
				baseUrl: null,
				...overrides,
			},
			{},
			{ apiKey: true, defaultBaseUrl: "https://api.anthropic.com" },
		);
	}

	it("leaves retrying to the adapter and hands the SDK the time limit", () => {
		const client = createAnthropicClient(config({ timeoutMs: 12_000 }));
		expect(client.maxRetries).toBe(0);
		expect(client.timeout).toBe(12_000);
	});

	it("drops a version that was pasted into the base URL", () => {
		const client = createAnthropicClient(config({ baseUrl: "https://gateway.example/claude/v1/" }));
		expect(client.baseURL).toBe("https://gateway.example/claude");
	});

	it("keeps the SDK from logging and tracing, whatever the environment asks for", () => {
		vi.stubEnv("ANTHROPIC_LOG", "debug");
		vi.stubEnv("ANTHROPIC_OPEN_TELEMETRY", "true");
		vi.stubEnv("ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE", "content");
		const client = createAnthropicClient(config());
		expect(client.logLevel).toBe("off");
		expect(client.openTelemetry.traces).toMatchObject({
			enabled: false,
			contentMode: "metadata_only",
		});
	});

	it("takes the key and the address from the settings, not from ANTHROPIC_* variables", () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-from-environment");
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "token-from-environment");
		vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
		const client = createAnthropicClient(config());
		expect(client.apiKey).toBe("sk-ant-configured");
		expect(client.authToken).toBeNull();
		expect(client.baseURL).toBe("https://api.anthropic.com");
	});
});

describe("createAnthropicLLM against the mock", () => {
	const mock = useMockUpstream();

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function settings(overrides: Partial<LlmSettings> = {}): LlmSettings {
		return {
			provider: "anthropic",
			model: "mock-claude-large",
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
			timeoutMs: 5000,
			...overrides,
		};
	}

	function request(overrides: Partial<StructuredRequest> = {}): StructuredRequest {
		return {
			system: "You transcribe business cards.",
			prompt: "Read the card.",
			images: [],
			schema: SAMPLE_SCHEMA,
			schemaName: "sample",
			...overrides,
		};
	}

	const FAST = { retryBaseDelayMs: 1 };

	it("exposes provider and model, and calls nothing while it is being built", () => {
		const llm = createAnthropicLLM(settings({ model: "  mock-claude-small " }));
		expect(llm.provider).toBe("anthropic");
		expect(llm.model).toBe("mock-claude-small");
		expect(mock().control.requests).toHaveLength(0);
	});

	it("reaches the configured server with the configured key, whatever ANTHROPIC_* says", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-from-environment");
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "token-from-environment");
		vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
		await createAnthropicLLM(settings()).generate(request());
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			path: "/v1/messages",
			authValid: true,
			responseStatus: 200,
		});
	});

	it("refuses to be built without a key or a model", () => {
		for (const overrides of [{ apiKey: "" }, { model: "" }]) {
			const error = failure(() => createAnthropicLLM(settings(overrides)));
			expect(error.code).toBe("not_configured");
			expect(error.details).toMatchObject({ provider: "anthropic" });
		}
	});

	it("sends Messages requests the API accepts: key, version, images first, schema", async () => {
		mock().control.enqueue({ value: SAMPLE_VALUE });
		const image = await testImage("image/png");
		const result = await createAnthropicLLM(settings()).generate(request({ images: [image] }));
		expect(result.value).toEqual(SAMPLE_VALUE);
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "anthropic",
			operation: "generate",
			path: "/v1/messages",
			model: "mock-claude-large",
			structuredOutput: "json_schema",
			imageCount: 1,
			imageBytes: [image.bytes.byteLength],
			imageMediaTypes: ["image/png"],
			imagesBeforeText: true,
			promptLength: "Read the card.".length,
			systemLength: "You transcribe business cards.".length,
			authValid: true,
			responseStatus: 200,
		});
	});

	it("leaves a blank system prompt out of the request", async () => {
		await createAnthropicLLM(settings()).generate(request({ system: "  " }));
		expect(mock().control.requests[0]).toMatchObject({ systemLength: 0, responseStatus: 200 });
	});

	it("sends the output limit with room for thinking, and the probe's as it is", async () => {
		const llm = createAnthropicLLM(settings());
		await llm.generate(request());
		await llm.generate(request({ maxOutputTokens: 100 }));
		await llm.probe();
		expect(mock().control.requests.map((record) => record.maxOutputTokens)).toEqual([
			16_096, 12_100, 16,
		]);
	});

	it("accepts a base URL that already ends in /v1", async () => {
		const llm = createAnthropicLLM(settings({ baseUrl: `${mock().url}/v1/` }));
		await llm.generate(request());
		expect(mock().control.requests[0]).toMatchObject({ path: "/v1/messages", responseStatus: 200 });
	});

	it("does not ask for the refusal fallback on a model that is not known to take it", async () => {
		const llm = createAnthropicLLM(settings({ model: "claude-haiku-5-5" }));
		await llm.generate(request());
		await llm.probe();
		expect(mock().control.requests.map((record) => record.betas)).toEqual([[], []]);
	});

	it.each(["claude-opus-5-5", "claude-sonnet-5-6", "claude-fable-5-2"])(
		"asks for the refusal fallback on %s, in generate and in probe",
		async (model) => {
			const llm = createAnthropicLLM(settings({ model }));
			const result = await llm.generate(request());
			await llm.probe();
			expect(result.model).toBe(model);
			expect(mock().control.requests.map((record) => record.betas)).toEqual([
				[FALLBACK_BETA],
				[FALLBACK_BETA],
			]);
			expect(mock().control.requests.every((record) => record.responseStatus === 200)).toBe(true);
		},
	);

	it("drops the fallback for good once a 400 goes away without it", async () => {
		mock().control.enqueue({ status: 400 }, { value: SAMPLE_VALUE });
		const llm = createAnthropicLLM(settings({ model: "claude-opus-5-5" }), FAST);
		const result = await llm.generate(request());
		expect(result.value).toEqual(SAMPLE_VALUE);
		await llm.generate(request());
		expect(
			mock().control.requests.map((record) => [record.betas.length, record.responseStatus]),
		).toEqual([
			[1, 400],
			[0, 200],
			[0, 200],
		]);
	});

	it("keeps the fallback when the request fails without it as well", async () => {
		mock().control.enqueue({ status: 400 }, { status: 400 });
		const llm = createAnthropicLLM(settings({ model: "claude-opus-5-5" }), FAST);
		const error = await rejection(llm.generate(request()));
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: "upstream_failed",
			details: { reason: "server", status: 400, attempts: 1 },
		});
		await llm.generate(request());
		expect(
			mock().control.requests.map((record) => [record.betas.length, record.responseStatus]),
		).toEqual([
			[1, 400],
			[0, 400],
			[1, 200],
		]);
	});

	it("does not take a failure other than 400 as a verdict on the fallback", async () => {
		mock().control.enqueue({ status: 500 }, { value: SAMPLE_VALUE });
		const llm = createAnthropicLLM(settings({ model: "claude-opus-5-5" }), FAST);
		expect((await llm.generate(request())).value).toEqual(SAMPLE_VALUE);
		expect(mock().control.requests.map((record) => record.betas.length)).toEqual([1, 1]);
	});

	it("lists the models that can read cards, deprecated ones included", async () => {
		const models = await createAnthropicLLM(settings()).listModels();
		// mock-claude-text-only says outright that it takes no images.
		expect(models).toEqual(["mock-claude-large", "mock-claude-small", "mock-claude-deprecated"]);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "anthropic",
			operation: "list-models",
			path: "/v1/models",
			authValid: true,
		});
	});

	it("reports the request id of a failed call, and nothing of what the API said", async () => {
		mock().control.enqueue({ status: 404 });
		const error = await rejection(createAnthropicLLM(settings(), FAST).generate(request()));
		expect(error).toMatchObject({
			code: "upstream_failed",
			message: "Anthropic did not find the model or endpoint (HTTP 404).",
			details: {
				provider: "anthropic",
				model: "mock-claude-large",
				reason: "server",
				status: 404,
				attempts: 1,
				upstreamCode: "not_found_error",
				requestId: "req_mock_1",
			},
		});
		expect((error as AppError).cause).toBeUndefined();
	});
});
