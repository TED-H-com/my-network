import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { rejection, useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import {
	callOpenAi,
	classifyOpenAiError,
	createOpenAiClient,
	httpStatusOf,
	listOpenAiModels,
} from "./openai-shared.ts";
import { adapterConfig } from "./settings.ts";

function apiError(
	status: number,
	error: Record<string, unknown>,
	headers: Record<string, string> = {},
): APIError {
	return APIError.generate(status, { error }, undefined, new Headers(headers));
}

describe("classifyOpenAiError", () => {
	it("reduces an HTTP error to status, wait, code and request id", () => {
		const error = apiError(
			429,
			{ message: "Slow down.", type: "rate_limit_error", param: null, code: "rate_limit_exceeded" },
			{ "retry-after": "2", "x-request-id": "req_abc" },
		);
		expect(classifyOpenAiError(error)).toEqual({
			kind: "http",
			status: 429,
			retryAfterMs: 2000,
			retryAllowed: null,
			credentialProblem: false,
			upstreamCode: "rate_limit_exceeded",
			requestId: "req_abc",
		});
	});

	it("reads the wait in milliseconds where the API gives it that way", () => {
		const error = apiError(429, { type: "rate_limit_error" }, { "retry-after-ms": "250" });
		expect(classifyOpenAiError(error)).toMatchObject({ retryAfterMs: 250 });
	});

	it("falls back to the error type when there is no code", () => {
		const error = apiError(500, { message: "Oops.", type: "server_error", code: null });
		expect(classifyOpenAiError(error)).toMatchObject({ status: 500, upstreamCode: "server_error" });
	});

	it.each([
		"insufficient_quota",
		"credit_balance_exhausted",
		"organization_spend_limit_exceeded",
		"project_spend_limit_exceeded",
		"api_key_spend_limit_exceeded",
		"organization_usage_limit_exceeded",
	])("marks a 429 for %s as not worth retrying, as code or as type", (reason) => {
		const asCode = apiError(429, { message: "No.", type: "rate_limit_error", code: reason });
		expect(classifyOpenAiError(asCode)).toMatchObject({ status: 429, retryAllowed: false });
		const asType = apiError(429, { message: "No.", type: reason, code: null });
		expect(classifyOpenAiError(asType)).toMatchObject({ status: 429, retryAllowed: false });
	});

	it("leaves an ordinary 429, and a quota word under another status, retryable as usual", () => {
		const paced = apiError(429, { type: "rate_limit_error", code: "rate_limit_exceeded" });
		expect(classifyOpenAiError(paced)).toMatchObject({ retryAllowed: null });
		const odd = apiError(503, { type: "server_error", code: "insufficient_quota" });
		expect(classifyOpenAiError(odd)).toMatchObject({ status: 503, retryAllowed: null });
	});

	it("carries the server's own retry verdict", () => {
		const error = apiError(500, { type: "server_error" }, { "x-should-retry": "false" });
		expect(classifyOpenAiError(error)).toMatchObject({ retryAllowed: false });
	});

	it("handles error bodies that are not what the API documents", () => {
		const bare = APIError.generate(502, undefined, "<html>Bad gateway</html>", new Headers());
		expect(classifyOpenAiError(bare)).toMatchObject({ status: 502, upstreamCode: null });
		const numeric = apiError(400, { message: "Bad.", code: 1234, type: { nested: true } });
		expect(classifyOpenAiError(numeric)).toMatchObject({ status: 400, upstreamCode: null });
	});

	it("tells a timeout from other connection failures", () => {
		expect(classifyOpenAiError(new APIConnectionTimeoutError())).toMatchObject({ kind: "timeout" });
		const refused = new APIConnectionError({ cause: new Error("connect ECONNREFUSED") });
		expect(classifyOpenAiError(refused)).toMatchObject({ kind: "connection", status: null });
	});

	it("returns null for what is not an upstream failure", () => {
		expect(classifyOpenAiError(new APIUserAbortError())).toBeNull();
		expect(classifyOpenAiError(new SyntaxError("Unexpected end of JSON input"))).toBeNull();
		expect(classifyOpenAiError({ status: 500 })).toBeNull();
		expect(classifyOpenAiError(undefined)).toBeNull();
	});
});

describe("httpStatusOf", () => {
	it("returns the status of an HTTP error the SDK threw", () => {
		expect(httpStatusOf(apiError(422, { message: "Unknown field." }))).toBe(422);
		expect(httpStatusOf(apiError(400, { message: "Bad." }))).toBe(400);
	});

	it("returns null for errors without a status and for other values", () => {
		expect(httpStatusOf(new APIConnectionError({}))).toBeNull();
		expect(httpStatusOf(new APIUserAbortError())).toBeNull();
		expect(httpStatusOf(new Error("plain"))).toBeNull();
		expect(httpStatusOf({ status: 400 })).toBeNull();
	});
});

describe("against the mock", () => {
	const mock = useMockUpstream();

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function config(apiKey: string) {
		return adapterConfig(
			"openai-compatible",
			{ provider: "openai-compatible", model: "mock-gpt-small", apiKey, baseUrl: mock().url },
			{ retryBaseDelayMs: 1 },
			{ apiKey: false, defaultBaseUrl: null },
		);
	}

	const signal = () => new AbortController().signal;

	it("lists every model id the server reports, whatever the model is for", async () => {
		const client = createOpenAiClient(config(MOCK_API_KEY), `${mock().url}/v1`);
		expect(await listOpenAiModels(client, signal())).toEqual([
			"mock-gpt-large",
			"mock-gpt-small",
			"mock-embedding",
		]);
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			operation: "list-models",
			path: "/v1/models",
			authScheme: "bearer",
			authValid: true,
		});
	});

	it("sends no Authorization header at all when there is no key", async () => {
		const client = createOpenAiClient(config(""), `${mock().url}/v1`);
		const error = await rejection(listOpenAiModels(client, signal()));
		expect(httpStatusOf(error)).toBe(401);
		expect(mock().control.requests[0]).toMatchObject({ authScheme: null, authValid: false });
	});

	it("takes nothing from OPENAI_* variables in the environment", async () => {
		vi.stubEnv("OPENAI_API_KEY", MOCK_API_KEY);
		vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:9/v1");
		vi.stubEnv("OPENAI_ORG_ID", "org-from-environment");
		vi.stubEnv("OPENAI_PROJECT_ID", "proj-from-environment");
		// The key in the environment must not reach a server the owner set up without one.
		const keyless = createOpenAiClient(config(""), `${mock().url}/v1`);
		expect(httpStatusOf(await rejection(listOpenAiModels(keyless, signal())))).toBe(401);
		expect(mock().control.requests[0]).toMatchObject({ authScheme: null, authValid: false });
		expect(keyless.organization).toBeNull();
		expect(keyless.project).toBeNull();
		expect(keyless.baseURL).toBe(`${mock().url}/v1`);
	});

	it("switches the SDK's own retries off and hands it the time limit", () => {
		const client = createOpenAiClient(config(MOCK_API_KEY), `${mock().url}/v1`);
		expect(client.maxRetries).toBe(0);
		expect(client.timeout).toBe(60_000);
	});

	it("callOpenAi retries what is retryable and maps the final failure", async () => {
		const { scope, policy } = config(MOCK_API_KEY);
		let calls = 0;
		const answer = await callOpenAi(scope, policy, undefined, async () => {
			calls += 1;
			if (calls === 1) throw apiError(503, { type: "server_error", code: "server_is_overloaded" });
			return "answer";
		});
		expect(answer).toBe("answer");
		expect(calls).toBe(2);

		calls = 0;
		const error = await rejection(
			callOpenAi(scope, policy, undefined, async () => {
				calls += 1;
				throw apiError(
					429,
					{ message: "You exceeded your current quota.", type: "insufficient_quota", code: null },
					{ "x-request-id": "req_quota" },
				);
			}),
		);
		// Waiting does not refill a quota, so this 429 is final after one call.
		expect(calls).toBe(1);
		expect(error).toMatchObject({
			code: "rate_limited",
			details: {
				provider: "openai-compatible",
				status: 429,
				attempts: 1,
				upstreamCode: "insufficient_quota",
				requestId: "req_quota",
			},
		});
	});

	it("callOpenAi hands the attempt a signal that follows the caller's", async () => {
		const { scope, policy } = config(MOCK_API_KEY);
		const controller = new AbortController();
		const seen: AbortSignal[] = [];
		const pending = rejection(
			callOpenAi(scope, policy, controller.signal, (attemptSignal) => {
				seen.push(attemptSignal);
				return new Promise((_resolve, reject) => {
					attemptSignal.addEventListener("abort", () => reject(new APIUserAbortError()));
				});
			}),
		);
		controller.abort();
		expect(await pending).toBe(controller.signal.reason);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.aborted).toBe(true);
	});
});
