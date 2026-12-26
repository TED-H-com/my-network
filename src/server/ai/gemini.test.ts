import { ApiError } from "@google/genai";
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
import type { FailureScope } from "./errors.ts";
import {
	classifyGeminiError,
	createGeminiLLM,
	type GeminiResponse,
	interpretGeminiResponse,
} from "./gemini.ts";
import type { LlmSettings, StructuredRequest } from "./types.ts";

const SCOPE: FailureScope = { provider: "gemini", model: "gemini-configured", secrets: [] };
const WRONG_KEY = "wrong-key-b83e19c4";

function response(overrides: Partial<GeminiResponse> = {}): GeminiResponse {
	return {
		candidates: [
			{ content: { parts: [{ text: JSON.stringify(SAMPLE_VALUE) }] }, finishReason: "STOP" },
		],
		usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 40 },
		modelVersion: "gemini-reported-001",
		...overrides,
	};
}

function candidate(finishReason: string | undefined, text = JSON.stringify(SAMPLE_VALUE)) {
	return {
		candidates: [
			{ content: { parts: [{ text }] }, ...(finishReason === undefined ? {} : { finishReason }) },
		],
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

describe("interpretGeminiResponse", () => {
	it("returns the parsed answer, the reported model and the token counts", () => {
		expect(interpretGeminiResponse(SCOPE, response())).toEqual({
			value: SAMPLE_VALUE,
			model: "gemini-reported-001",
			usage: { inputTokens: 300, outputTokens: 40 },
		});
	});

	it("accepts a candidate without a finish reason", () => {
		expect(interpretGeminiResponse(SCOPE, response(candidate(undefined))).value).toEqual(
			SAMPLE_VALUE,
		);
	});

	it("joins the text parts and leaves thought summaries out", () => {
		const whole = JSON.stringify(SAMPLE_VALUE);
		const result = interpretGeminiResponse(
			SCOPE,
			response({
				candidates: [
					{
						content: {
							parts: [
								{ text: "Let me look at the card first.", thought: true },
								{ text: whole.slice(0, 10) },
								{},
								{ text: whole.slice(10) },
							],
						},
						finishReason: "STOP",
					},
				],
			}),
		);
		expect(result.value).toEqual(SAMPLE_VALUE);
	});

	it("counts thinking tokens as output", () => {
		const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 70 };
		expect(interpretGeminiResponse(SCOPE, response({ usageMetadata })).usage).toEqual({
			inputTokens: 10,
			outputTokens: 75,
		});
	});

	it("reports 0 tokens where the provider left the counts out", () => {
		const { usageMetadata: _usage, ...bare } = response();
		expect(interpretGeminiResponse(SCOPE, bare).usage).toEqual({ inputTokens: 0, outputTokens: 0 });
		expect(interpretGeminiResponse(SCOPE, response({ usageMetadata: {} })).usage).toEqual({
			inputTokens: 0,
			outputTokens: 0,
		});
	});

	it("falls back to the configured model when the response names none", () => {
		const { modelVersion: _version, ...unnamed } = response();
		expect(interpretGeminiResponse(SCOPE, unnamed).model).toBe("gemini-configured");
		expect(interpretGeminiResponse(SCOPE, response({ modelVersion: "" })).model).toBe(
			"gemini-configured",
		);
	});

	it.each(["SAFETY", "OTHER", "BLOCKLIST", "PROHIBITED_CONTENT", "IMAGE_SAFETY", "JAILBREAK"])(
		"reports a prompt blocked for %s as refused, candidates or not",
		(blockReason) => {
			const blocked = { promptFeedback: { blockReason } };
			for (const body of [blocked, { ...blocked, candidates: [] }, { ...response(), ...blocked }]) {
				const error = failure(() => interpretGeminiResponse(SCOPE, body));
				expect(error.code).toBe("upstream_failed");
				expect(error.details).toMatchObject({ reason: "refused", stop: blockReason, status: 200 });
			}
		},
	);

	it("reports a response without candidates as malformed", () => {
		for (const body of [{}, { candidates: [] }, { usageMetadata: { promptTokenCount: 5 } }]) {
			const error = failure(() => interpretGeminiResponse(SCOPE, body));
			expect(error.details).toMatchObject({ reason: "malformed" });
			expect(error.details).not.toHaveProperty("stop");
		}
	});

	it.each([
		"SAFETY",
		"RECITATION",
		"LANGUAGE",
		"BLOCKLIST",
		"PROHIBITED_CONTENT",
		"SPII",
		"IMAGE_SAFETY",
		"IMAGE_PROHIBITED_CONTENT",
		"IMAGE_RECITATION",
		"MODEL_ARMOR",
	])("reports finish reason %s as refused", (finishReason) => {
		const error = failure(() => interpretGeminiResponse(SCOPE, candidate(finishReason)));
		expect(error.details).toMatchObject({ reason: "refused", stop: finishReason });
	});

	it.each(["MAX_TOKENS", "CONTINUATION"])(
		"reports finish reason %s as truncated, even when the text parses",
		(finishReason) => {
			const error = failure(() => interpretGeminiResponse(SCOPE, candidate(finishReason, "{}")));
			expect(error.details).toMatchObject({ reason: "truncated", stop: finishReason });
		},
	);

	it.each([
		"OTHER",
		"MALFORMED_FUNCTION_CALL",
		"UNEXPECTED_TOOL_CALL",
		"MALFORMED_RESPONSE",
		"NO_IMAGE",
		"FINISH_REASON_UNSPECIFIED",
		"A_REASON_ADDED_LATER",
	])("reports finish reason %s as malformed", (finishReason) => {
		const error = failure(() => interpretGeminiResponse(SCOPE, candidate(finishReason)));
		expect(error.details).toMatchObject({ reason: "malformed", stop: finishReason });
	});

	it("reports a candidate without answer text as malformed", () => {
		const bodies: GeminiResponse[] = [
			{ candidates: [{ finishReason: "STOP" }] },
			{ candidates: [{ content: {}, finishReason: "STOP" }] },
			{ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] },
			{ candidates: [{ content: { parts: [{ text: "  \n" }] }, finishReason: "STOP" }] },
			{
				candidates: [
					{ content: { parts: [{ text: '{"a":1}', thought: true }] }, finishReason: "STOP" },
				],
			},
		];
		for (const body of bodies) {
			const error = failure(() => interpretGeminiResponse(SCOPE, body));
			expect(error.details).toMatchObject({ reason: "malformed", stop: "STOP" });
		}
	});

	it("reports text that is not JSON as malformed, without repeating it", () => {
		const error = failure(() =>
			interpretGeminiResponse(SCOPE, candidate("STOP", "The card says something private.")),
		);
		expect(error.details).toMatchObject({ reason: "malformed" });
		expect(error.message).not.toContain("private");
	});
});

describe("classifyGeminiError", () => {
	/** An error as the SDK throws it: the whole error body, as JSON, is the message. */
	function apiError(status: number, error: Record<string, unknown>): ApiError {
		return new ApiError({ status, message: JSON.stringify({ error }) });
	}

	const errorInfo = (reason: string) => ({
		"@type": "type.googleapis.com/google.rpc.ErrorInfo",
		reason,
		domain: "googleapis.com",
	});
	const retryInfo = (retryDelay: string) => ({
		"@type": "type.googleapis.com/google.rpc.RetryInfo",
		retryDelay,
	});

	it("recognises a wrong key by its ErrorInfo reason, although the status is 400", () => {
		const error = apiError(400, {
			code: 400,
			message: "Something generic.",
			status: "INVALID_ARGUMENT",
			details: [errorInfo("API_KEY_INVALID")],
		});
		expect(classifyGeminiError(error, null)).toEqual({
			kind: "http",
			status: 400,
			retryAfterMs: null,
			retryAllowed: null,
			credentialProblem: true,
			upstreamCode: "API_KEY_INVALID",
			requestId: null,
		});
	});

	it("recognises a wrong key by the message when the body has no ErrorInfo", () => {
		for (const text of [
			"API key not valid. Please pass a valid API key.",
			"The api_key is expired.",
			"Invalid API-Key.",
		]) {
			const error = apiError(400, { code: 400, message: text, status: "INVALID_ARGUMENT" });
			expect(classifyGeminiError(error, null)).toMatchObject({
				status: 400,
				credentialProblem: true,
				upstreamCode: "INVALID_ARGUMENT",
			});
		}
	});

	it("does not take an ordinary bad request, or another status, for a key problem", () => {
		const badRequest = apiError(400, {
			code: 400,
			message: "Invalid JSON payload received.",
			status: "INVALID_ARGUMENT",
		});
		expect(classifyGeminiError(badRequest, null)).toMatchObject({ credentialProblem: false });
		// A message about keys under a 5xx is the server talking, not a verdict on this key.
		const unavailable = apiError(503, {
			code: 503,
			message: "API key service is unavailable.",
			status: "UNAVAILABLE",
		});
		expect(classifyGeminiError(unavailable, null)).toMatchObject({
			status: 503,
			credentialProblem: false,
		});
	});

	it("keeps 403 a 403: the retry layer and the error mapping go by the status", () => {
		const error = apiError(403, {
			code: 403,
			message: "Method doesn't allow unregistered callers.",
			status: "PERMISSION_DENIED",
		});
		expect(classifyGeminiError(error, null)).toMatchObject({
			status: 403,
			credentialProblem: false,
			upstreamCode: "PERMISSION_DENIED",
		});
	});

	it("reads the wait from RetryInfo when no header gives one", () => {
		const error = apiError(429, {
			code: 429,
			message: "Quota exceeded.",
			status: "RESOURCE_EXHAUSTED",
			details: [errorInfo("RATE_LIMIT_EXCEEDED"), retryInfo("3.5s")],
		});
		expect(classifyGeminiError(error, null)).toMatchObject({
			status: 429,
			retryAfterMs: 3500,
			upstreamCode: "RATE_LIMIT_EXCEEDED",
		});
		expect(classifyGeminiError(error, new Headers())).toMatchObject({ retryAfterMs: 3500 });
	});

	it("lets a Retry-After header win over RetryInfo, zero included", () => {
		const error = apiError(429, {
			code: 429,
			message: "Quota exceeded.",
			status: "RESOURCE_EXHAUSTED",
			details: [retryInfo("30s")],
		});
		expect(classifyGeminiError(error, new Headers({ "retry-after": "0" }))).toMatchObject({
			retryAfterMs: 0,
		});
		expect(classifyGeminiError(error, new Headers({ "retry-after": "2" }))).toMatchObject({
			retryAfterMs: 2000,
		});
	});

	it("ignores a retry delay it cannot read", () => {
		const error = apiError(429, {
			code: 429,
			message: "Quota exceeded.",
			status: "RESOURCE_EXHAUSTED",
			details: [retryInfo("soon"), "not an object", { "@type": 7 }],
		});
		expect(classifyGeminiError(error, null)).toMatchObject({ status: 429, retryAfterMs: null });
	});

	it("falls back to the status alone when the message is not the JSON it expects", () => {
		for (const message of ["<html>502 Bad Gateway</html>", '"just a string"', "[1,2]", "{}"]) {
			const error = new ApiError({ status: 502, message });
			expect(classifyGeminiError(error, null)).toEqual({
				kind: "http",
				status: 502,
				retryAfterMs: null,
				retryAllowed: null,
				credentialProblem: false,
				upstreamCode: null,
				requestId: null,
			});
		}
	});

	it("drops a status name that is free text, as a proxy's error page has it", () => {
		const error = apiError(502, { code: 502, message: "<html></html>", status: "Bad Gateway" });
		expect(classifyGeminiError(error, null)).toMatchObject({ status: 502, upstreamCode: null });
	});

	it("takes an aborted or timed-out fetch for a timeout", () => {
		expect(classifyGeminiError(new DOMException("Aborted.", "AbortError"), null)).toMatchObject({
			kind: "timeout",
		});
		expect(classifyGeminiError(new DOMException("Late.", "TimeoutError"), null)).toMatchObject({
			kind: "timeout",
		});
	});

	it("takes a fetch failure with a cause for a broken connection", () => {
		const refused = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
		expect(classifyGeminiError(refused, null)).toMatchObject({ kind: "connection", status: null });
	});

	it("returns null for what is not an upstream failure", () => {
		expect(classifyGeminiError(new TypeError("x is not a function"), null)).toBeNull();
		expect(classifyGeminiError(new Error("response is undefined"), null)).toBeNull();
		expect(classifyGeminiError("a thrown string", null)).toBeNull();
		expect(classifyGeminiError(null, null)).toBeNull();
	});
});

describe("createGeminiLLM against the mock", () => {
	const mock = useMockUpstream();
	const FAST = { retryBaseDelayMs: 1 };

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function settings(overrides: Partial<LlmSettings> = {}): LlmSettings {
		return {
			provider: "gemini",
			model: "mock-gemini-large",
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

	it("exposes provider and model, and calls nothing while it is being built", () => {
		const llm = createGeminiLLM(settings());
		expect(llm.provider).toBe("gemini");
		expect(llm.model).toBe("mock-gemini-large");
		expect(mock().control.requests).toHaveLength(0);
	});

	it("reaches the configured server with the configured key, whatever GOOGLE_* says", async () => {
		vi.stubEnv("GOOGLE_API_KEY", "key-from-environment");
		vi.stubEnv("GOOGLE_GEMINI_BASE_URL", "http://127.0.0.1:9");
		vi.stubEnv("GOOGLE_VERTEX_BASE_URL", "http://127.0.0.1:9");
		vi.stubEnv("GOOGLE_GENAI_API_VERSION", "v1alpha");
		vi.stubEnv("GOOGLE_GENAI_USE_VERTEXAI", "true");
		vi.stubEnv("GOOGLE_GENAI_USE_ENTERPRISE", "true");
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "project-from-environment");
		vi.stubEnv("GOOGLE_CLOUD_LOCATION", "us-central1");
		await createGeminiLLM(settings()).generate(request());
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			path: "/v1/models/mock-gemini-large:generateContent",
			authScheme: "x-goog-api-key",
			authValid: true,
			responseStatus: 200,
		});
	});

	it("refuses to be built without a key or a model", () => {
		for (const overrides of [{ apiKey: " " }, { model: "" }]) {
			const error = failure(() => createGeminiLLM(settings(overrides)));
			expect(error.code).toBe("not_configured");
			expect(error.details).toMatchObject({ provider: "gemini" });
		}
	});

	it("sends generateContent requests the API accepts: key header, images first, schema", async () => {
		mock().control.enqueue({ value: SAMPLE_VALUE });
		const image = await testImage("image/webp");
		const result = await createGeminiLLM(settings()).generate(request({ images: [image] }));
		expect(result).toEqual({
			value: SAMPLE_VALUE,
			model: "mock-gemini-large",
			usage: mock().control.requests[0]?.usage,
		});
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "gemini",
			operation: "generate",
			path: "/v1/models/mock-gemini-large:generateContent",
			model: "mock-gemini-large",
			structuredOutput: "json_schema",
			imageCount: 1,
			imageBytes: [image.bytes.byteLength],
			imageMediaTypes: ["image/webp"],
			imagesBeforeText: true,
			promptLength: "Read the card.".length,
			systemLength: "You transcribe business cards.".length,
			authScheme: "x-goog-api-key",
			authValid: true,
			responseStatus: 200,
		});
	});

	it("leaves a blank system prompt out of the request", async () => {
		await createGeminiLLM(settings()).generate(request({ system: "" }));
		expect(mock().control.requests[0]).toMatchObject({ systemLength: 0, responseStatus: 200 });
	});

	it("sends the output limit with room for thinking, and the probe's as it is", async () => {
		const llm = createGeminiLLM(settings());
		await llm.generate(request());
		await llm.generate(request({ maxOutputTokens: 100 }));
		await llm.probe();
		expect(mock().control.requests.map((record) => record.maxOutputTokens)).toEqual([
			16_096, 12_100, 16,
		]);
	});

	it.each(["/v1", "/v1beta/", "/v1alpha"])(
		"accepts a base URL that already ends in %s",
		async (suffix) => {
			const llm = createGeminiLLM(settings({ baseUrl: `${mock().url}${suffix}` }));
			await llm.generate(request());
			expect(mock().control.requests[0]).toMatchObject({
				path: "/v1/models/mock-gemini-large:generateContent",
				responseStatus: 200,
			});
		},
	);

	it("reports a wrong key as auth after one call, although the API answers 400", async () => {
		const llm = createGeminiLLM(settings({ apiKey: WRONG_KEY }), FAST);
		const error = await rejection(llm.generate(request()));
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: "upstream_failed",
			message: "Gemini rejected the API key (HTTP 400).",
			details: {
				provider: "gemini",
				model: "mock-gemini-large",
				reason: "auth",
				status: 400,
				attempts: 1,
				upstreamCode: "API_KEY_INVALID",
			},
		});
		expect(mock().control.requests).toHaveLength(1);
		const text = `${(error as AppError).message} ${JSON.stringify((error as AppError).details)}`;
		expect(text).not.toContain(WRONG_KEY);
	});

	it("reports an ordinary 400 as a rejected request, not as a key problem", async () => {
		mock().control.enqueue({ status: 400 });
		const error = await rejection(createGeminiLLM(settings(), FAST).generate(request()));
		expect(error).toMatchObject({
			code: "upstream_failed",
			message: "Gemini rejected the request (HTTP 400).",
			details: { reason: "server", status: 400, upstreamCode: "INVALID_ARGUMENT" },
		});
		expect(mock().control.requests).toHaveLength(1);
	});

	it("reports the wait the API asked for when it keeps answering 429", async () => {
		mock().control.enqueue({ status: 429, retryAfterSeconds: 0 });
		mock().control.enqueue({ status: 429, retryAfterSeconds: 0 });
		const llm = createGeminiLLM(settings({ maxRetries: 1 }), FAST);
		const error = await rejection(llm.generate(request()));
		expect(error).toMatchObject({
			code: "rate_limited",
			details: {
				status: 429,
				attempts: 2,
				retryAfterSeconds: 0,
				upstreamCode: "RESOURCE_EXHAUSTED",
			},
		});
		expect(mock().control.requests).toHaveLength(2);
	});

	it("lists generative models only, without the models/ prefix", async () => {
		const models = await createGeminiLLM(settings()).listModels();
		// mock-gemini-embedding supports embedContent only.
		expect(models).toEqual(["mock-gemini-large", "mock-gemini-small"]);
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "gemini",
			operation: "list-models",
			path: "/v1/models",
			authScheme: "x-goog-api-key",
			authValid: true,
		});
	});
});
