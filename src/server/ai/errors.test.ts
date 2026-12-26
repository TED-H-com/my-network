import { describe, expect, it } from "vitest";
import { AppError } from "../../shared/errors.ts";
import { AI_PROVIDERS } from "../../shared/vocab.ts";
import {
	answerError,
	connectionFault,
	type FailureScope,
	failedAnswerError,
	faultError,
	httpFault,
	notConfiguredError,
	retryAfterMs,
	safeToken,
	timeoutError,
	timeoutFault,
	type UpstreamFault,
	unexpectedError,
} from "./errors.ts";

const SECRET = "sk-live-0123456789abcdef";
const SCOPE: FailureScope = { provider: "anthropic", model: "claude-test", secrets: [SECRET] };
const CONTEXT = { attempts: 2, timeoutMs: 30_000 };

function http(status: number, extra: Partial<UpstreamFault> = {}): UpstreamFault {
	return {
		kind: "http",
		status,
		retryAfterMs: null,
		retryAllowed: null,
		credentialProblem: false,
		upstreamCode: null,
		requestId: null,
		...extra,
	};
}

describe("safeToken", () => {
	it("passes identifier-like strings", () => {
		for (const token of [
			"rate_limit_error",
			"API_KEY_INVALID",
			"req_011CSHoEeqs5C35K2UUqR7Fy",
			"a",
			"type.googleapis.com/google.rpc.ErrorInfo",
			"user@host:443",
			"x".repeat(120),
		]) {
			expect(safeToken(token)).toBe(token);
		}
	});

	it("drops free text, long strings and other values", () => {
		for (const value of [
			"Incorrect API key provided: sk-123.",
			"two words",
			"",
			"x".repeat(121),
			"line\nbreak",
			'quote"',
			42,
			null,
			undefined,
			{ code: "x" },
		]) {
			expect(safeToken(value)).toBeNull();
		}
	});
});

describe("retryAfterMs", () => {
	const at = (headers: Record<string, string>, now?: () => number) =>
		retryAfterMs(new Headers(headers), now);

	it("returns null without headers or without a retry header", () => {
		expect(retryAfterMs(null)).toBeNull();
		expect(retryAfterMs(undefined)).toBeNull();
		expect(at({ "content-type": "application/json" })).toBeNull();
		expect(at({ "retry-after": "" })).toBeNull();
	});

	it("reads retry-after as seconds, fractions and zero included", () => {
		expect(at({ "retry-after": "3" })).toBe(3000);
		expect(at({ "retry-after": "0.25" })).toBe(250);
		expect(at({ "retry-after": "0" })).toBe(0);
	});

	it("reads retry-after as an HTTP date relative to now", () => {
		const now = () => Date.parse("2026-12-26T10:00:00Z");
		expect(at({ "retry-after": "Sat, 26 Dec 2026 10:00:07 GMT" }, now)).toBe(7000);
		// A date that has passed means "now", not a negative wait.
		expect(at({ "retry-after": "Sat, 26 Dec 2026 09:59:00 GMT" }, now)).toBe(0);
	});

	it("prefers retry-after-ms, and falls back when that one is unusable", () => {
		expect(at({ "retry-after-ms": "1500", "retry-after": "9" })).toBe(1500);
		expect(at({ "retry-after-ms": "0", "retry-after": "9" })).toBe(0);
		expect(at({ "retry-after-ms": "soon", "retry-after": "9" })).toBe(9000);
		expect(at({ "retry-after-ms": "-5", "retry-after": "2" })).toBe(2000);
		expect(at({ "retry-after-ms": "-5" })).toBeNull();
	});

	it("ignores values it cannot read", () => {
		expect(at({ "retry-after": "-1" })).toBeNull();
		expect(at({ "retry-after": "in a while" })).toBeNull();
	});
});

describe("httpFault", () => {
	it("keeps status, safe code and request id", () => {
		expect(
			httpFault({
				status: 503,
				headers: new Headers(),
				code: "overloaded_error",
				requestId: "req_123",
			}),
		).toEqual({
			kind: "http",
			status: 503,
			retryAfterMs: null,
			retryAllowed: null,
			credentialProblem: false,
			upstreamCode: "overloaded_error",
			requestId: "req_123",
		});
	});

	it("drops a code or request id that is free text", () => {
		const fault = httpFault({
			status: 400,
			headers: null,
			code: "The request is not valid.",
			requestId: { id: 1 },
		});
		expect(fault.upstreamCode).toBeNull();
		expect(fault.requestId).toBeNull();
	});

	it("takes the wait from the headers before the body, and from the body otherwise", () => {
		const withHeader = httpFault({
			status: 429,
			headers: new Headers({ "retry-after": "2" }),
			code: null,
			requestId: null,
			bodyRetryAfterMs: 9000,
		});
		expect(withHeader.retryAfterMs).toBe(2000);
		const zeroHeader = httpFault({
			status: 429,
			headers: new Headers({ "retry-after": "0" }),
			code: null,
			requestId: null,
			bodyRetryAfterMs: 9000,
		});
		expect(zeroHeader.retryAfterMs).toBe(0);
		const bodyOnly = httpFault({
			status: 429,
			headers: new Headers(),
			code: null,
			requestId: null,
			bodyRetryAfterMs: 9000,
		});
		expect(bodyOnly.retryAfterMs).toBe(9000);
	});

	it("reads the provider's x-should-retry verdict", () => {
		const verdict = (value: string) =>
			httpFault({
				status: 500,
				headers: new Headers({ "x-should-retry": value }),
				code: null,
				requestId: null,
			}).retryAllowed;
		expect(verdict("true")).toBe(true);
		expect(verdict("false")).toBe(false);
		expect(verdict("maybe")).toBeNull();
	});

	it("forbids retrying a permanent error whatever the headers say", () => {
		const fault = httpFault({
			status: 429,
			headers: new Headers({ "x-should-retry": "true" }),
			code: "insufficient_quota",
			requestId: null,
			permanent: true,
		});
		expect(fault.retryAllowed).toBe(false);
	});

	it("carries the credential flag", () => {
		const flagged = httpFault({
			status: 400,
			headers: null,
			code: "API_KEY_INVALID",
			requestId: null,
			credentialProblem: true,
		});
		expect(flagged.credentialProblem).toBe(true);
	});
});

describe("transport faults", () => {
	it("have no status and no provider facts", () => {
		const bare = {
			status: null,
			retryAfterMs: null,
			retryAllowed: null,
			credentialProblem: false,
			upstreamCode: null,
			requestId: null,
		};
		expect(connectionFault()).toEqual({ kind: "connection", ...bare });
		expect(timeoutFault()).toEqual({ kind: "timeout", ...bare });
	});
});

describe("timeoutError", () => {
	it("is upstream_timeout with the limit and the attempts made", () => {
		const error = timeoutError(SCOPE, 45_000, 2);
		expect(error).toBeInstanceOf(AppError);
		expect(error.code).toBe("upstream_timeout");
		expect(error.message).toBe("Anthropic did not answer within the time limit.");
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			timeoutMs: 45_000,
			attempts: 2,
		});
		expect(error.status).toBe(504);
	});
});

describe("faultError", () => {
	it("maps a timeout fault to upstream_timeout", () => {
		const error = faultError(SCOPE, timeoutFault(), CONTEXT);
		expect(error.code).toBe("upstream_timeout");
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			timeoutMs: 30_000,
			attempts: 2,
		});
	});

	it("maps a connection fault to upstream_failed with reason server", () => {
		const error = faultError(SCOPE, connectionFault(), CONTEXT);
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe("Anthropic could not be reached.");
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			reason: "server",
			attempts: 2,
		});
	});

	it("maps 401 to reason auth and keeps provider, status, code and request id", () => {
		const fault = http(401, { upstreamCode: "authentication_error", requestId: "req_9" });
		const error = faultError(SCOPE, fault, { attempts: 1, timeoutMs: 1000 });
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe("Anthropic rejected the API key (HTTP 401).");
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			reason: "auth",
			status: 401,
			attempts: 1,
			upstreamCode: "authentication_error",
			requestId: "req_9",
		});
	});

	it("maps a credential problem under another status to reason auth", () => {
		const scope: FailureScope = { provider: "gemini", model: "gemini-test", secrets: [] };
		const error = faultError(scope, http(400, { credentialProblem: true }), CONTEXT);
		expect(error.message).toBe("Gemini rejected the API key (HTTP 400).");
		expect(error.details).toMatchObject({ reason: "auth", status: 400 });
	});

	it("maps 403 to reason auth with its own wording", () => {
		const error = faultError(SCOPE, http(403), CONTEXT);
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe("Anthropic refused access with these credentials (HTTP 403).");
		expect(error.details).toMatchObject({ reason: "auth", status: 403 });
	});

	it("maps 429 to rate_limited, with the wait rounded up to whole seconds", () => {
		const error = faultError(SCOPE, http(429, { retryAfterMs: 1200 }), CONTEXT);
		expect(error.code).toBe("rate_limited");
		expect(error.message).toBe("Anthropic is rate limiting this key (HTTP 429).");
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			status: 429,
			attempts: 2,
			retryAfterSeconds: 2,
		});
		expect(error.status).toBe(429);
	});

	it("keeps a zero wait and leaves an unknown one out", () => {
		expect(faultError(SCOPE, http(429, { retryAfterMs: 0 }), CONTEXT).details).toMatchObject({
			retryAfterSeconds: 0,
		});
		expect(faultError(SCOPE, http(429), CONTEXT).details).not.toHaveProperty("retryAfterSeconds");
	});

	it.each([500, 502, 503, 529])("maps %i to reason server", (status) => {
		const error = faultError(SCOPE, http(status), CONTEXT);
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe(`Anthropic had a server error (HTTP ${status}).`);
		expect(error.details).toMatchObject({ reason: "server", status });
	});

	it("maps 404 to reason server and says what was not found", () => {
		const scope: FailureScope = { provider: "openai", model: "gpt-test", secrets: [] };
		const error = faultError(scope, http(404, { upstreamCode: "model_not_found" }), CONTEXT);
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe("OpenAI did not find the model or endpoint (HTTP 404).");
		expect(error.details).toMatchObject({
			reason: "server",
			status: 404,
			upstreamCode: "model_not_found",
		});
	});

	it.each([400, 409, 413, 422])("maps %i to reason server as a rejected request", (status) => {
		const scope: FailureScope = { provider: "openai-compatible", model: "local", secrets: [] };
		const error = faultError(scope, http(status), CONTEXT);
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe(
			`The OpenAI-compatible server rejected the request (HTTP ${status}).`,
		);
		expect(error.details).toMatchObject({ reason: "server", status });
	});

	it("never attaches a cause", () => {
		expect(faultError(SCOPE, http(500), CONTEXT).cause).toBeUndefined();
		expect(faultError(SCOPE, connectionFault(), CONTEXT).cause).toBeUndefined();
	});
});

describe("answerError", () => {
	it.each([
		["malformed", "Anthropic answered, but not with the JSON that was asked for."],
		["refused", "Anthropic declined to answer this request."],
		["truncated", "Anthropic ran out of output tokens before the answer was complete."],
	] as const)("describes a %s answer", (reason, message) => {
		const error = answerError(SCOPE, reason, "some_stop");
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe(message);
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			reason,
			status: 200,
			stop: "some_stop",
		});
	});

	it("keeps the stop value only when it is a plain token", () => {
		expect(answerError(SCOPE, "refused").details).not.toHaveProperty("stop");
		expect(
			answerError(SCOPE, "refused", "I cannot help with that request.").details,
		).not.toHaveProperty("stop");
		expect(answerError(SCOPE, "refused", undefined).details).not.toHaveProperty("stop");
	});
});

describe("failedAnswerError", () => {
	it("is upstream_failed with reason server and the provider's code", () => {
		const error = failedAnswerError(SCOPE, "server_error");
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe("Anthropic reported a failure while producing the answer.");
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			reason: "server",
			status: 200,
			upstreamCode: "server_error",
		});
	});

	it("leaves out a code that is missing or free text", () => {
		expect(failedAnswerError(SCOPE, null).details).not.toHaveProperty("upstreamCode");
		expect(failedAnswerError(SCOPE, "It broke, sorry.").details).not.toHaveProperty("upstreamCode");
	});
});

describe("unexpectedError", () => {
	it("treats a body that would not parse as a malformed answer", () => {
		const error = unexpectedError(SCOPE, new SyntaxError("Unexpected token < in JSON"), 1);
		expect(error.code).toBe("upstream_failed");
		expect(error.details).toMatchObject({ reason: "malformed", status: 200 });
		expect(error.message).not.toContain("Unexpected token");
	});

	it("reports anything else by class name only", () => {
		const thrown = new RangeError(`Something internal mentioning ${SECRET}`);
		const error = unexpectedError(SCOPE, thrown, 3);
		expect(error.code).toBe("upstream_failed");
		expect(error.message).toBe(
			"Anthropic could not be called; the request failed before an answer arrived.",
		);
		expect(error.details).toEqual({
			provider: "anthropic",
			model: "claude-test",
			reason: "server",
			attempts: 3,
			error: "RangeError",
		});
		expect(error.cause).toBeUndefined();
	});

	it("has no class name for a thrown value that is not an Error", () => {
		expect(unexpectedError(SCOPE, "just a string", 1).details).not.toHaveProperty("error");
	});
});

describe("notConfiguredError", () => {
	it("names the provider and the missing setting", () => {
		const error = notConfiguredError("gemini", "apiKey", "No API key is set.");
		expect(error).toBeInstanceOf(AppError);
		expect(error.code).toBe("not_configured");
		expect(error.message).toBe("No API key is set.");
		expect(error.details).toEqual({ provider: "gemini", missing: "apiKey" });
	});

	it.each(AI_PROVIDERS)("names %s, a provider of the product", (provider) => {
		expect(notConfiguredError(provider, "model", "None.").details).toEqual({
			provider,
			missing: "model",
		});
	});

	it.each([
		"",
		"mistral",
		"Gemini",
		"<script>alert(1)</script>",
		SECRET,
		null,
		undefined,
		7,
		["openai"],
	])("does not repeat the provider value %j, which is not one of the product's", (provider) => {
		expect(notConfiguredError(provider, "provider", "None.").details).toEqual({
			provider: "unknown",
			missing: "provider",
		});
	});
});

describe("secrets", () => {
	it("are removed from details, even when the provider echoes the key as a code", () => {
		const fault = http(401, { upstreamCode: SECRET, requestId: `req-${SECRET}` });
		const error = faultError(SCOPE, fault, CONTEXT);
		expect(error.details).toMatchObject({
			upstreamCode: "[redacted]",
			requestId: "req-[redacted]",
		});
		expect(JSON.stringify(error.details)).not.toContain(SECRET);
	});

	it("are removed from the message and from the model name", () => {
		const scope: FailureScope = { provider: "openai", model: `ft:${SECRET}`, secrets: [SECRET] };
		const error = answerError(scope, "malformed", SECRET);
		expect(error.details).toMatchObject({ model: "ft:[redacted]", stop: "[redacted]" });
		expect(`${error.message} ${JSON.stringify(error.details)}`).not.toContain(SECRET);
	});

	it("leave short placeholder keys alone, which occur in ordinary text", () => {
		const scope: FailureScope = { provider: "openai-compatible", model: "local", secrets: ["ser"] };
		const error = faultError(scope, http(500), CONTEXT);
		expect(error.message).toBe("The OpenAI-compatible server had a server error (HTTP 500).");
	});
});
