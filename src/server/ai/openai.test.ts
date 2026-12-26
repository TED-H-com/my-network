import { describe, expect, it } from "vitest";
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
import { createOpenAiLLM, interpretOpenAiResponse, type OpenAiResponse } from "./openai.ts";
import type { LlmSettings, StructuredRequest } from "./types.ts";

const SCOPE: FailureScope = { provider: "openai", model: "gpt-configured", secrets: [] };

function answerItem(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
		...extra,
	};
}

function response(overrides: Partial<OpenAiResponse> = {}): OpenAiResponse {
	return {
		status: "completed",
		error: null,
		incomplete_details: null,
		model: "gpt-reported",
		output: [
			{ type: "reasoning", id: "rs_1", summary: [] },
			answerItem(JSON.stringify(SAMPLE_VALUE)),
		],
		usage: { input_tokens: 210, output_tokens: 33 },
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

describe("interpretOpenAiResponse", () => {
	it("returns the parsed answer, the reported model and the token counts", () => {
		expect(interpretOpenAiResponse(SCOPE, response())).toEqual({
			value: SAMPLE_VALUE,
			model: "gpt-reported",
			usage: { inputTokens: 210, outputTokens: 33 },
		});
	});

	it("joins the text of the answer and skips reasoning, commentary and unknown items", () => {
		const whole = JSON.stringify(SAMPLE_VALUE);
		const result = interpretOpenAiResponse(
			SCOPE,
			response({
				output: [
					{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "{}" }] },
					answerItem("I will read the card now.", { phase: "commentary" }),
					{ type: "web_search_call", id: "ws_1" },
					"not an item",
					{
						type: "message",
						phase: "final_answer",
						content: [
							{ type: "output_text", text: whole.slice(0, 12) },
							{ type: "something_new" },
							{ type: "output_text", text: whole.slice(12) },
						],
					},
				],
			}),
		);
		expect(result.value).toEqual(SAMPLE_VALUE);
	});

	it("accepts a body without a status, as some gateways send it", () => {
		const { status: _status, ...bare } = response();
		expect(interpretOpenAiResponse(SCOPE, bare).value).toEqual(SAMPLE_VALUE);
	});

	it("reports 0 tokens where the provider left the counts out", () => {
		for (const usage of [null, {}]) {
			expect(interpretOpenAiResponse(SCOPE, response({ usage })).usage).toEqual({
				inputTokens: 0,
				outputTokens: 0,
			});
		}
		const { usage: _usage, ...bare } = response();
		expect(interpretOpenAiResponse(SCOPE, bare).usage).toEqual({ inputTokens: 0, outputTokens: 0 });
	});

	it("falls back to the configured model when the response names none", () => {
		expect(interpretOpenAiResponse(SCOPE, response({ model: "" })).model).toBe("gpt-configured");
		const { model: _model, ...unnamed } = response();
		expect(interpretOpenAiResponse(SCOPE, unnamed).model).toBe("gpt-configured");
	});

	it("reports a refusal part as refused, even in a completed response with text", () => {
		const error = failure(() =>
			interpretOpenAiResponse(
				SCOPE,
				response({
					output: [
						{
							type: "message",
							content: [
								{ type: "output_text", text: "{}" },
								{ type: "refusal", refusal: "I cannot help with that." },
							],
						},
					],
				}),
			),
		);
		expect(error.code).toBe("upstream_failed");
		expect(error.details).toMatchObject({ reason: "refused", stop: "refusal", status: 200 });
		expect(error.message).not.toContain("cannot help");
	});

	it("reports an answer cut off by the output limit as truncated, even when the text parses", () => {
		const error = failure(() =>
			interpretOpenAiResponse(
				SCOPE,
				response({
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					output: [answerItem("{}", { status: "incomplete" })],
				}),
			),
		);
		expect(error.details).toMatchObject({ reason: "truncated", stop: "max_output_tokens" });
	});

	it("reports an incomplete response without a stated reason as truncated", () => {
		const error = failure(() =>
			interpretOpenAiResponse(SCOPE, response({ status: "incomplete", output: [] })),
		);
		expect(error.details).toMatchObject({ reason: "truncated", stop: "incomplete" });
	});

	it("reports an answer stopped by the content filter as refused", () => {
		const error = failure(() =>
			interpretOpenAiResponse(
				SCOPE,
				response({ status: "incomplete", incomplete_details: { reason: "content_filter" } }),
			),
		);
		expect(error.details).toMatchObject({ reason: "refused", stop: "content_filter" });
	});

	it.each(["bio_policy", "misalignment_policy_violation", "image_content_policy_violation"])(
		"reports a failure with the policy code %s as refused",
		(code) => {
			const error = failure(() =>
				interpretOpenAiResponse(SCOPE, response({ status: "failed", error: { code }, output: [] })),
			);
			expect(error.details).toMatchObject({ reason: "refused", stop: code });
		},
	);

	it.each(["server_error", "rate_limit_exceeded", "invalid_prompt", "invalid_image"])(
		"reports a failure with the code %s as a server failure",
		(code) => {
			const error = failure(() =>
				interpretOpenAiResponse(SCOPE, response({ status: "failed", error: { code }, output: [] })),
			);
			expect(error.code).toBe("upstream_failed");
			expect(error.message).toBe("OpenAI reported a failure while producing the answer.");
			expect(error.details).toEqual({
				provider: "openai",
				model: "gpt-configured",
				reason: "server",
				status: 200,
				upstreamCode: code,
			});
		},
	);

	it("treats an error object as a failure whatever the status says, and a failed status alone too", () => {
		const withError = failure(() =>
			interpretOpenAiResponse(SCOPE, response({ error: { code: "server_error" } })),
		);
		expect(withError.details).toMatchObject({ reason: "server", upstreamCode: "server_error" });
		const statusOnly = failure(() =>
			interpretOpenAiResponse(SCOPE, response({ status: "failed" })),
		);
		expect(statusOnly.details).toMatchObject({ reason: "server" });
		expect(statusOnly.details).not.toHaveProperty("upstreamCode");
		const codeless = failure(() => interpretOpenAiResponse(SCOPE, response({ error: {} })));
		expect(codeless.details).toMatchObject({ reason: "server" });
	});

	it.each(["queued", "in_progress", "cancelled"])(
		"reports a response that is %s as malformed: there is no finished answer in it",
		(status) => {
			const error = failure(() => interpretOpenAiResponse(SCOPE, response({ status })));
			expect(error.details).toMatchObject({ reason: "malformed", stop: status });
		},
	);

	it("reports a completed response without answer text as malformed", () => {
		const outputs: unknown[][] = [
			[],
			[{ type: "reasoning", id: "rs_1", summary: [] }],
			[answerItem("   ")],
			[answerItem('{"only":"commentary"}', { phase: "commentary" })],
			[{ type: "message", content: "a string where parts belong" }],
		];
		for (const output of outputs) {
			const error = failure(() => interpretOpenAiResponse(SCOPE, response({ output })));
			expect(error.details).toMatchObject({ reason: "malformed", stop: "completed" });
		}
		const { output: _output, ...bare } = response();
		expect(failure(() => interpretOpenAiResponse(SCOPE, bare)).details).toMatchObject({
			reason: "malformed",
		});
	});

	it("reports text that is not JSON as malformed, without repeating it", () => {
		const error = failure(() =>
			interpretOpenAiResponse(
				SCOPE,
				response({ output: [answerItem("The card is private, sorry.")] }),
			),
		);
		expect(error.details).toMatchObject({ reason: "malformed" });
		expect(error.message).not.toContain("private");
	});
});

describe("createOpenAiLLM against the mock", () => {
	const mock = useMockUpstream();
	const FAST = { retryBaseDelayMs: 1 };

	function settings(overrides: Partial<LlmSettings> = {}): LlmSettings {
		return {
			provider: "openai",
			model: "mock-gpt-large",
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
		const llm = createOpenAiLLM(settings());
		expect(llm.provider).toBe("openai");
		expect(llm.model).toBe("mock-gpt-large");
		expect(mock().control.requests).toHaveLength(0);
	});

	it("refuses to be built without a key or a model", () => {
		for (const overrides of [{ apiKey: "" }, { model: " " }]) {
			const error = failure(() => createOpenAiLLM(settings(overrides)));
			expect(error.code).toBe("not_configured");
			expect(error.details).toMatchObject({ provider: "openai" });
		}
	});

	it("sends Responses requests the API accepts: bearer key, images first, strict schema", async () => {
		mock().control.enqueue({ value: SAMPLE_VALUE });
		const image = await testImage("image/jpeg");
		const result = await createOpenAiLLM(settings()).generate(request({ images: [image] }));
		expect(result).toEqual({
			value: SAMPLE_VALUE,
			model: "mock-gpt-large",
			usage: mock().control.requests[0]?.usage,
		});
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "openai",
			operation: "generate",
			path: "/v1/responses",
			model: "mock-gpt-large",
			schemaName: "sample",
			structuredOutput: "json_schema",
			imageCount: 1,
			imageBytes: [image.bytes.byteLength],
			imageMediaTypes: ["image/jpeg"],
			imagesBeforeText: true,
			promptLength: "Read the card.".length,
			systemLength: "You transcribe business cards.".length,
			authScheme: "bearer",
			authValid: true,
			responseStatus: 200,
		});
	});

	it("makes the schema name one the API accepts", async () => {
		const llm = createOpenAiLLM(settings());
		await llm.generate(request({ schemaName: "card extraction.v1" }));
		await llm.generate(request({ schemaName: "" }));
		await llm.probe();
		expect(mock().control.requests.map((record) => record.schemaName)).toEqual([
			"card_extraction_v1",
			"answer",
			"probe",
		]);
		expect(mock().control.requests.every((record) => record.responseStatus === 200)).toBe(true);
	});

	it("leaves a blank system prompt out of the request", async () => {
		await createOpenAiLLM(settings()).generate(request({ system: " " }));
		expect(mock().control.requests[0]).toMatchObject({ systemLength: 0, responseStatus: 200 });
	});

	it("sends the output limit with room for reasoning, and the probe's as it is", async () => {
		const llm = createOpenAiLLM(settings());
		await llm.generate(request());
		await llm.generate(request({ maxOutputTokens: 100 }));
		await llm.probe();
		expect(mock().control.requests.map((record) => record.maxOutputTokens)).toEqual([
			16_096, 12_100, 16,
		]);
	});

	it.each(["/v1", "/v1/"])("accepts a base URL that already ends in %s", async (suffix) => {
		const llm = createOpenAiLLM(settings({ baseUrl: `${mock().url}${suffix}` }));
		await llm.generate(request());
		expect(mock().control.requests[0]).toMatchObject({
			path: "/v1/responses",
			responseStatus: 200,
		});
	});

	it("lists every model id the key can see", async () => {
		expect(await createOpenAiLLM(settings()).listModels()).toEqual([
			"mock-gpt-large",
			"mock-gpt-small",
			"mock-embedding",
		]);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "openai",
			operation: "list-models",
			path: "/v1/models",
		});
	});

	it("reports code and request id of a failed call, and nothing of what the API said", async () => {
		mock().control.enqueue({ status: 404 });
		const error = await rejection(createOpenAiLLM(settings(), FAST).generate(request()));
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: "upstream_failed",
			message: "OpenAI did not find the model or endpoint (HTTP 404).",
			details: {
				provider: "openai",
				model: "mock-gpt-large",
				reason: "server",
				status: 404,
				attempts: 1,
				upstreamCode: "model_not_found",
				requestId: "req_mock_1",
			},
		});
		expect((error as AppError).cause).toBeUndefined();
	});

	it("reports the wait the API asked for when it keeps answering 429", async () => {
		mock().control.enqueue(
			{ status: 429, retryAfterSeconds: 0 },
			{ status: 429, retryAfterSeconds: 0 },
		);
		const llm = createOpenAiLLM(settings({ maxRetries: 1 }), FAST);
		expect(await rejection(llm.generate(request()))).toMatchObject({
			code: "rate_limited",
			details: {
				status: 429,
				attempts: 2,
				retryAfterSeconds: 0,
				upstreamCode: "rate_limit_exceeded",
				requestId: "req_mock_2",
			},
		});
		expect(mock().control.requests).toHaveLength(2);
	});
});
