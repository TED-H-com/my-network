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
import { providerSchema, schemaInstruction } from "./answer.ts";
import type { FailureScope } from "./errors.ts";
import { createOpenAiCompatibleLLM, interpretChatCompletion } from "./openai-compatible.ts";
import type { LlmSettings, StructuredRequest } from "./types.ts";

const SCOPE: FailureScope = {
	provider: "openai-compatible",
	model: "local-configured",
	secrets: [],
};

function completion(
	message: Record<string, unknown>,
	finishReason: string | null = "stop",
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		id: "chatcmpl-1",
		object: "chat.completion",
		model: "local-reported",
		choices: [
			{ index: 0, message: { role: "assistant", ...message }, finish_reason: finishReason },
		],
		usage: { prompt_tokens: 90, completion_tokens: 12, total_tokens: 102 },
		...extra,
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

describe("interpretChatCompletion", () => {
	const json = JSON.stringify(SAMPLE_VALUE);

	it("returns the parsed answer, the reported model and the token counts", () => {
		expect(interpretChatCompletion(SCOPE, completion({ content: json }))).toEqual({
			value: SAMPLE_VALUE,
			model: "local-reported",
			usage: { inputTokens: 90, outputTokens: 12 },
		});
	});

	it("reads content given as a list of text parts", () => {
		const content = [
			{ type: "text", text: json.slice(0, 9) },
			{ type: "image_url", image_url: { url: "data:," } },
			{ type: "text", text: json.slice(9) },
		];
		expect(interpretChatCompletion(SCOPE, completion({ content })).value).toEqual(SAMPLE_VALUE);
	});

	it("accepts the answer inside one Markdown fence, as prompt-following servers send it", () => {
		const content = `\`\`\`json\n${json}\n\`\`\``;
		expect(interpretChatCompletion(SCOPE, completion({ content })).value).toEqual(SAMPLE_VALUE);
	});

	it("accepts a choice without a finish reason", () => {
		expect(interpretChatCompletion(SCOPE, completion({ content: json }, null)).value).toEqual(
			SAMPLE_VALUE,
		);
		const body = { choices: [{ message: { content: json } }] };
		expect(interpretChatCompletion(SCOPE, body)).toEqual({
			value: SAMPLE_VALUE,
			model: "local-configured",
			usage: { inputTokens: 0, outputTokens: 0 },
		});
	});

	it("reports 0 tokens and the configured model where the server left them out", () => {
		const body = completion({ content: json }, "stop", { usage: null, model: "" });
		expect(interpretChatCompletion(SCOPE, body)).toMatchObject({
			model: "local-configured",
			usage: { inputTokens: 0, outputTokens: 0 },
		});
	});

	it("reports a content-filter stop as refused", () => {
		const error = failure(() =>
			interpretChatCompletion(SCOPE, completion({ content: null }, "content_filter")),
		);
		expect(error.code).toBe("upstream_failed");
		expect(error.details).toMatchObject({
			provider: "openai-compatible",
			reason: "refused",
			stop: "content_filter",
			status: 200,
		});
	});

	it("reports a refusal message as refused, whatever the finish reason", () => {
		const refusal = "I cannot help with that.";
		const stopped = failure(() =>
			interpretChatCompletion(SCOPE, completion({ content: null, refusal })),
		);
		expect(stopped.details).toMatchObject({ reason: "refused", stop: "stop" });
		expect(stopped.message).not.toContain("cannot help");
		const unfinished = failure(() =>
			interpretChatCompletion(SCOPE, completion({ content: json, refusal }, null)),
		);
		expect(unfinished.details).toMatchObject({ reason: "refused", stop: "refusal" });
	});

	it("does not take an empty refusal field for a refusal", () => {
		for (const refusal of [null, "", "  "]) {
			const body = completion({ content: json, refusal });
			expect(interpretChatCompletion(SCOPE, body).value).toEqual(SAMPLE_VALUE);
		}
	});

	it("reports a length stop as truncated, even when the text parses", () => {
		const error = failure(() =>
			interpretChatCompletion(SCOPE, completion({ content: "{}" }, "length")),
		);
		expect(error.details).toMatchObject({ reason: "truncated", stop: "length" });
	});

	it("reports a failure that a gateway put into a 200 body as a server failure", () => {
		const body = { error: { message: "Upstream provider timed out.", code: "upstream_timeout" } };
		const error = failure(() => interpretChatCompletion(SCOPE, body));
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe(
			"The OpenAI-compatible server reported a failure while producing the answer.",
		);
		expect(error.details).toEqual({
			provider: "openai-compatible",
			model: "local-configured",
			reason: "server",
			status: 200,
			upstreamCode: "upstream_timeout",
		});
		const numeric = failure(() => interpretChatCompletion(SCOPE, { error: { code: 502 } }));
		expect(numeric.details).toMatchObject({ reason: "server" });
		expect(numeric.details).not.toHaveProperty("upstreamCode");
	});

	it("reports a body without choices as malformed", () => {
		for (const body of [{}, { choices: [] }, { choices: "none" }, null, "OK", [1, 2], 7]) {
			const error = failure(() => interpretChatCompletion(SCOPE, body));
			expect(error.details).toMatchObject({ reason: "malformed" });
		}
	});

	it("reports a choice without answer text as malformed", () => {
		const bodies = [
			completion({ content: null }),
			completion({ content: "" }),
			completion({ content: " \n" }),
			completion({ content: [] }),
			completion({ content: [{ type: "refusal", refusal: "" }] }),
			completion({}),
			{ choices: [{ finish_reason: "stop" }] },
			{ choices: ["not a choice"] },
		];
		for (const body of bodies) {
			const error = failure(() => interpretChatCompletion(SCOPE, body));
			expect(error.details).toMatchObject({ reason: "malformed" });
		}
	});

	it("reports text that holds no JSON as malformed", () => {
		for (const content of [
			"The card is private, sorry.",
			"<think>The card is private, and nothing follows this thought.</think>",
		]) {
			const error = failure(() => interpretChatCompletion(SCOPE, completion({ content })));
			expect(error.details).toMatchObject({ reason: "malformed", stop: "stop" });
			expect(error.message).not.toContain("private");
		}
	});

	it("reads the answer a local reasoning model gives after its thinking", () => {
		// Some compatible servers leave the model's thinking in the content instead of a field of
		// its own; the answer is what follows it.
		const content = `<think>\nThe card shows a name.\n</think>\n\n${json}`;
		expect(interpretChatCompletion(SCOPE, completion({ content })).value).toEqual(SAMPLE_VALUE);
	});
});

describe("createOpenAiCompatibleLLM against the mock", () => {
	const mock = useMockUpstream();
	const FAST = { retryBaseDelayMs: 1 };
	const SYSTEM = "You transcribe business cards.";
	const PROMPT = "Read the card.";

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function settings(overrides: Partial<LlmSettings> = {}): LlmSettings {
		return {
			provider: "openai-compatible",
			model: "mock-gpt-small",
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
			timeoutMs: 5000,
			...overrides,
		};
	}

	function request(overrides: Partial<StructuredRequest> = {}): StructuredRequest {
		return {
			system: SYSTEM,
			prompt: PROMPT,
			images: [],
			schema: SAMPLE_SCHEMA,
			schemaName: "sample",
			...overrides,
		};
	}

	/** What each upstream call was: its schema mode and the status it got. */
	const calls = () =>
		mock().control.requests.map((record) => [record.structuredOutput, record.responseStatus]);

	it("exposes provider and model, and calls nothing while it is being built", () => {
		const llm = createOpenAiCompatibleLLM(settings());
		expect(llm.provider).toBe("openai-compatible");
		expect(llm.model).toBe("mock-gpt-small");
		expect(mock().control.requests).toHaveLength(0);
	});

	it("refuses to be built without a base URL or a model, and accepts a missing key", () => {
		for (const [overrides, missing] of [
			[{ baseUrl: null }, "baseUrl"],
			[{ baseUrl: "  " }, "baseUrl"],
			[{ baseUrl: "localhost:11434" }, "baseUrl"],
			[{ model: "" }, "model"],
		] as const) {
			const error = failure(() => createOpenAiCompatibleLLM(settings(overrides)));
			expect(error.code).toBe("not_configured");
			expect(error.details).toEqual({ provider: "openai-compatible", missing });
		}
		expect(createOpenAiCompatibleLLM(settings({ apiKey: "" })).model).toBe("mock-gpt-small");
	});

	it("sends Chat Completions requests servers accept: bearer key, images first, schema", async () => {
		mock().control.enqueue({ value: SAMPLE_VALUE });
		const image = await testImage("image/png");
		const result = await createOpenAiCompatibleLLM(settings()).generate(
			request({ images: [image] }),
		);
		expect(result).toEqual({
			value: SAMPLE_VALUE,
			model: "mock-gpt-small",
			usage: mock().control.requests[0]?.usage,
		});
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "openai-compatible",
			operation: "generate",
			path: "/v1/chat/completions",
			model: "mock-gpt-small",
			schemaName: "sample",
			structuredOutput: "json_schema",
			imageCount: 1,
			imageBytes: [image.bytes.byteLength],
			imageMediaTypes: ["image/png"],
			imagesBeforeText: true,
			promptLength: PROMPT.length,
			systemLength: SYSTEM.length,
			authScheme: "bearer",
			authValid: true,
			responseStatus: 200,
		});
	});

	it("sends the caller's output limit as it is, without headroom", async () => {
		const llm = createOpenAiCompatibleLLM(settings());
		await llm.generate(request());
		await llm.generate(request({ maxOutputTokens: 100 }));
		await llm.probe();
		expect(mock().control.requests.map((record) => record.maxOutputTokens)).toEqual([
			4096, 100, 16,
		]);
	});

	it("leaves a blank system prompt out of the request", async () => {
		await createOpenAiCompatibleLLM(settings()).generate(request({ system: "" }));
		expect(mock().control.requests[0]).toMatchObject({ systemLength: 0, responseStatus: 200 });
	});

	it.each(["", "/", "/v1", "/v1/"])("accepts the base URL with the suffix %j", async (suffix) => {
		const llm = createOpenAiCompatibleLLM(settings({ baseUrl: `${mock().url}${suffix}` }));
		await llm.generate(request());
		expect(mock().control.requests[0]).toMatchObject({
			path: "/v1/chat/completions",
			responseStatus: 200,
		});
	});

	it("keeps a path the owner gave, such as a gateway's /api/v1", async () => {
		const llm = createOpenAiCompatibleLLM(settings({ baseUrl: `${mock().url}/api/v1` }), FAST);
		const error = await rejection(llm.generate(request()));
		// The mock has no such route, which shows where the request went.
		expect(mock().control.requests[0]).toMatchObject({
			operation: "unknown",
			path: "/api/v1/chat/completions",
		});
		expect(error).toMatchObject({ code: "upstream_failed", details: { status: 404 } });
	});

	it("sends no Authorization header when no key is set, even with one in the environment", async () => {
		vi.stubEnv("OPENAI_API_KEY", MOCK_API_KEY);
		const llm = createOpenAiCompatibleLLM(settings({ apiKey: "" }), FAST);
		const error = await rejection(llm.generate(request()));
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({ authScheme: null, authValid: false });
		expect(error).toMatchObject({
			code: "upstream_failed",
			message: "The OpenAI-compatible server rejected the API key (HTTP 401).",
			details: { reason: "auth", status: 401, attempts: 1 },
		});
	});

	it("falls back to JSON mode when the server turns json_schema down, and stays there", async () => {
		mock().control.enqueue({ rejectJsonSchema: true }, { value: SAMPLE_VALUE });
		const llm = createOpenAiCompatibleLLM(settings(), FAST);
		const result = await llm.generate(request());
		expect(result.value).toEqual(SAMPLE_VALUE);
		expect(calls()).toEqual([
			["json_schema", 400],
			["json_object", 200],
		]);
		// In JSON mode the schema travels in the prompt.
		const instruction = schemaInstruction(providerSchema(SAMPLE_SCHEMA));
		expect(mock().control.requests[1]).toMatchObject({
			promptLength: PROMPT.length + 2 + instruction.length,
			schemaName: null,
		});

		mock().control.enqueue({ value: { second: true } });
		expect((await llm.generate(request())).value).toEqual({ second: true });
		await llm.probe();
		expect(calls().slice(2)).toEqual([
			["json_object", 200],
			["json_object", 200],
		]);
	});

	it("falls back on 422 as well, the status some servers use for an unknown field", async () => {
		mock().control.enqueue({ status: 422 }, { value: SAMPLE_VALUE });
		const llm = createOpenAiCompatibleLLM(settings(), FAST);
		expect((await llm.generate(request())).value).toEqual(SAMPLE_VALUE);
		expect(calls()).toEqual([
			["json_schema", 422],
			["json_object", 200],
		]);
	});

	it("lets the probe find out that only JSON mode works", async () => {
		mock().control.enqueue({ rejectJsonSchema: true });
		const llm = createOpenAiCompatibleLLM(settings(), FAST);
		await llm.probe();
		await llm.generate(request());
		expect(calls()).toEqual([
			["json_schema", 400],
			["json_object", 200],
			["json_object", 200],
		]);
	});

	it("keeps asking for json_schema when the request fails in JSON mode too", async () => {
		mock().control.enqueue({ rejectJsonSchema: true }, { status: 400 });
		const llm = createOpenAiCompatibleLLM(settings(), FAST);
		const error = await rejection(llm.generate(request()));
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: "upstream_failed",
			details: { reason: "server", status: 400, attempts: 1 },
		});
		await llm.generate(request());
		expect(calls()).toEqual([
			["json_schema", 400],
			["json_object", 400],
			["json_schema", 200],
		]);
	});

	it.each([401, 403, 404])("does not try JSON mode after HTTP %i", async (status) => {
		mock().control.enqueue({ status });
		const error = await rejection(createOpenAiCompatibleLLM(settings(), FAST).generate(request()));
		expect(error).toMatchObject({ code: "upstream_failed", details: { status, attempts: 1 } });
		expect(calls()).toEqual([["json_schema", status]]);
	});

	it("retries a server error in the same mode", async () => {
		mock().control.enqueue({ status: 503 }, { value: SAMPLE_VALUE });
		const llm = createOpenAiCompatibleLLM(settings(), FAST);
		expect((await llm.generate(request())).value).toEqual(SAMPLE_VALUE);
		expect(calls()).toEqual([
			["json_schema", 503],
			["json_schema", 200],
		]);
	});

	it("lists every model id the server reports", async () => {
		expect(await createOpenAiCompatibleLLM(settings()).listModels()).toEqual([
			"mock-gpt-large",
			"mock-gpt-small",
			"mock-embedding",
		]);
		expect(mock().control.requests[0]).toMatchObject({
			operation: "list-models",
			path: "/v1/models",
			authValid: true,
		});
	});
});
