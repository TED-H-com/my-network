import { AppError, type ErrorCode } from "../../shared/errors.ts";
import { AI_PROVIDERS, type AiProvider } from "../../shared/vocab.ts";

/**
 * The one place where a provider failure becomes an `AppError`, as the `StructuredLLM` contract
 * describes them.
 *
 * Adapters reduce whatever their SDK threw to an `UpstreamFault`, or name what is wrong with an
 * answer. Nothing here copies upstream message text, request bodies or the SDK's own error into
 * what callers see: any of those can carry the API key or the card being read.
 */

export type UpstreamFailureReason =
	"auth" | "server" | "malformed" | "refused" | "truncated" | "incomplete";

/** Who is being called, and what must never leak into an error about it. */
export interface FailureScope {
	provider: AiProvider | "google" | "line";
	model: string;
	/** Values that are removed from every message and detail, whatever the upstream echoes. */
	secrets: readonly string[];
}

/** A failed exchange with a provider, reduced to the facts that are safe to keep. */
export interface UpstreamFault {
	kind: "http" | "connection" | "timeout";
	/** HTTP status when the provider answered, otherwise null. */
	status: number | null;
	/** How long the provider asked us to wait before the next try, in milliseconds. */
	retryAfterMs: number | null;
	/** The provider's own verdict on retrying, when it gave one. */
	retryAllowed: boolean | null;
	/** The provider reports a credential problem with a status other than 401 or 403. */
	credentialProblem: boolean;
	/** The provider's error code or type, kept only when it is a plain token. */
	upstreamCode: string | null;
	requestId: string | null;
}

const PROVIDER_LABELS: Readonly<Record<AiProvider, string>> = {
	anthropic: "Anthropic",
	gemini: "Gemini",
	openai: "OpenAI",
	"openai-compatible": "The OpenAI-compatible server",
};

function providerLabel(provider: FailureScope["provider"]): string {
	if (provider === "line") return "LINE";
	if (provider === "google") return "Google Contacts";
	return PROVIDER_LABELS[provider] ?? "The AI provider";
}

const SAFE_TOKEN = /^[\w.:/@+-]{1,120}$/;

/** Returns the value when it is a short identifier-like string, so free text never gets through. */
export function safeToken(value: unknown): string | null {
	return typeof value === "string" && SAFE_TOKEN.test(value) ? value : null;
}

/** Shorter strings are placeholders such as "ollama", not secrets, and occur in ordinary text. */
const MIN_SECRET_LENGTH = 8;

function scrub(text: string, secrets: readonly string[]): string {
	let cleaned = text;
	for (const secret of secrets) {
		if (secret.length >= MIN_SECRET_LENGTH) cleaned = cleaned.replaceAll(secret, "[redacted]");
	}
	return cleaned;
}

function seal(
	scope: FailureScope,
	code: ErrorCode,
	message: string,
	details: Record<string, unknown>,
): AppError {
	const safe: Record<string, unknown> = {};
	const merged = { provider: scope.provider, model: scope.model, ...details };
	for (const [key, value] of Object.entries(merged)) {
		if (value === undefined || value === null || value === "") continue;
		safe[key] = typeof value === "string" ? scrub(value, scope.secrets) : value;
	}
	return new AppError(code, scrub(message, scope.secrets), { details: safe });
}

/**
 * Reads the wait a provider asks for: `retry-after-ms`, or `retry-after` as seconds or an HTTP
 * date. Zero is a real answer ("retry now"), so it is kept apart from "no header".
 */
export function retryAfterMs(
	headers: Headers | null | undefined,
	now: () => number = Date.now,
): number | null {
	if (headers === null || headers === undefined) return null;
	const milliseconds = headers.get("retry-after-ms");
	if (milliseconds !== null && milliseconds.trim() !== "") {
		const value = Number(milliseconds);
		if (Number.isFinite(value) && value >= 0) return value;
	}
	const raw = headers.get("retry-after");
	if (raw === null || raw.trim() === "") return null;
	const seconds = Number(raw);
	if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
	const date = Date.parse(raw);
	return Number.isNaN(date) ? null : Math.max(0, date - now());
}

function retryVerdict(headers: Headers | null | undefined): boolean | null {
	const verdict = headers?.get("x-should-retry");
	if (verdict === "true") return true;
	if (verdict === "false") return false;
	return null;
}

export interface HttpFaultInput {
	status: number;
	headers: Headers | null | undefined;
	/** Provider error code or type; anything that is not a plain token is dropped. */
	code: unknown;
	requestId: unknown;
	/** Wait taken from the error body, for providers that put it there. Headers win. */
	bodyRetryAfterMs?: number | null;
	credentialProblem?: boolean;
	/** The error is one that waiting cannot fix, such as an exhausted quota. */
	permanent?: boolean;
}

export function httpFault(input: HttpFaultInput): UpstreamFault {
	return {
		kind: "http",
		status: input.status,
		retryAfterMs: retryAfterMs(input.headers) ?? input.bodyRetryAfterMs ?? null,
		retryAllowed: input.permanent === true ? false : retryVerdict(input.headers),
		credentialProblem: input.credentialProblem === true,
		upstreamCode: safeToken(input.code),
		requestId: safeToken(input.requestId),
	};
}

function transportFault(kind: "connection" | "timeout"): UpstreamFault {
	return {
		kind,
		status: null,
		retryAfterMs: null,
		retryAllowed: null,
		credentialProblem: false,
		upstreamCode: null,
		requestId: null,
	};
}

/** The provider could not be reached, or the connection broke before an answer arrived. */
export function connectionFault(): UpstreamFault {
	return transportFault("connection");
}

export function timeoutFault(): UpstreamFault {
	return transportFault("timeout");
}

/** No answer within the whole-request time limit. */
export function timeoutError(scope: FailureScope, timeoutMs: number, attempts: number): AppError {
	return seal(
		scope,
		"upstream_timeout",
		`${providerLabel(scope.provider)} did not answer within the time limit.`,
		{ timeoutMs, attempts },
	);
}

/** How far the request got before it failed, for the error's details. */
export interface FailureContext {
	/** Calls made so far, including the failed one. */
	attempts: number;
	timeoutMs: number;
}

/** Maps a failed exchange to the error the contract names for it. */
export function faultError(
	scope: FailureScope,
	fault: UpstreamFault,
	context: FailureContext,
): AppError {
	const { attempts } = context;
	if (fault.kind === "timeout") return timeoutError(scope, context.timeoutMs, attempts);
	const label = providerLabel(scope.provider);
	const common = {
		status: fault.status,
		attempts,
		upstreamCode: fault.upstreamCode,
		requestId: fault.requestId,
	};
	if (fault.kind === "connection" || fault.status === null) {
		return seal(scope, "upstream_failed", `${label} could not be reached.`, {
			reason: "server",
			...common,
		});
	}
	const status = fault.status;
	if (fault.credentialProblem || status === 401) {
		return seal(
			scope,
			"upstream_failed",
			scope.provider === "google" || scope.provider === "line"
				? `${label} rejected authorization (HTTP ${status}).`
				: `${label} rejected the API key (HTTP ${status}).`,
			{
				reason: "auth",
				...common,
			},
		);
	}
	if (status === 403) {
		return seal(
			scope,
			"upstream_failed",
			`${label} refused access with these credentials (HTTP 403).`,
			{ reason: "auth", ...common },
		);
	}
	if (status === 429) {
		return seal(scope, "rate_limited", `${label} is rate limiting this key (HTTP 429).`, {
			...common,
			retryAfterSeconds: fault.retryAfterMs === null ? null : Math.ceil(fault.retryAfterMs / 1000),
		});
	}
	if (status >= 500) {
		return seal(scope, "upstream_failed", `${label} had a server error (HTTP ${status}).`, {
			reason: "server",
			...common,
		});
	}
	// The contract has no reason of its own for a request the provider turns down (unknown model,
	// unsupported parameter, oversized image); "server" plus the status is the closest it offers.
	const message =
		status === 404
			? `${label} did not find the model or endpoint (HTTP 404).`
			: `${label} rejected the request (HTTP ${status}).`;
	return seal(scope, "upstream_failed", message, { reason: "server", ...common });
}

const ANSWER_MESSAGES: Readonly<
	Record<"malformed" | "refused" | "truncated" | "incomplete", string>
> = {
	malformed: "answered, but not with the JSON that was asked for.",
	refused: "declined to answer this request.",
	incomplete: "did not finish the research answer.",
	truncated: "ran out of output tokens before the answer was complete.",
};

/** The provider answered with HTTP 200, but the answer cannot be used. */
export function answerError(
	scope: FailureScope,
	reason: "malformed" | "refused" | "truncated" | "incomplete",
	stop: unknown = null,
): AppError {
	return seal(
		scope,
		"upstream_failed",
		`${providerLabel(scope.provider)} ${ANSWER_MESSAGES[reason]}`,
		{ reason, status: 200, stop: safeToken(stop) },
	);
}

/**
 * The provider took the request and then reports, inside an HTTP 200 answer, that it could not
 * run it.
 */
export function failedAnswerError(scope: FailureScope, code: unknown): AppError {
	return seal(
		scope,
		"upstream_failed",
		`${providerLabel(scope.provider)} reported a failure while producing the answer.`,
		{ reason: "server", status: 200, upstreamCode: safeToken(code) },
	);
}

/**
 * Anything an SDK threw that is neither an HTTP error nor a transport failure. A body that will
 * not parse is a malformed answer; the rest is reported by class name only.
 */
export function unexpectedError(scope: FailureScope, error: unknown, attempts: number): AppError {
	if (error instanceof SyntaxError) return answerError(scope, "malformed");
	return seal(
		scope,
		"upstream_failed",
		`${providerLabel(scope.provider)} could not be called; the request failed before an answer arrived.`,
		{ reason: "server", attempts, error: error instanceof Error ? safeToken(error.name) : null },
	);
}

export type MissingSetting = "provider" | "apiKey" | "model" | "baseUrl";

/**
 * `provider` is named in the details only when it is one of the product's own. A settings row
 * that was saved wrongly can hold anything in that field, a pasted key included.
 */
export function notConfiguredError(
	provider: unknown,
	missing: MissingSetting,
	message: string,
): AppError {
	const known = AI_PROVIDERS.find((candidate) => candidate === provider);
	return new AppError("not_configured", message, {
		details: { provider: known ?? "unknown", missing },
	});
}
