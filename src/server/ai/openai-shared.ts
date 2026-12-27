import OpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError } from "openai";
import {
	connectionFault,
	type FailureScope,
	httpFault,
	timeoutFault,
	type UpstreamFault,
} from "./errors.ts";
import { type RetryPolicy, runWithRetries } from "./retry.ts";
import type { AdapterConfig } from "./settings.ts";

/** What the OpenAI adapter and the OpenAI-compatible adapter have in common: the SDK client. */

/** The SDK refuses to construct without a key; a server that wants none never sees this one. */
const PLACEHOLDER_KEY = "unused";

/** `baseUrl` is the complete API root, version path included. */
export function createOpenAiClient(config: AdapterConfig, baseUrl: string): OpenAI {
	return new OpenAI({
		apiKey: config.apiKey === "" ? PLACEHOLDER_KEY : config.apiKey,
		baseURL: baseUrl,
		timeout: config.policy.timeoutMs,
		fetchOptions: { redirect: "error" },
		// Retrying is done in one place, `runWithRetries`.
		maxRetries: 0,
		logLevel: "off",
		// Null rather than absent, so that OPENAI_* variables in the environment are not picked up.
		organization: null,
		project: null,
		adminAPIKey: null,
		webhookSecret: null,
		...(config.apiKey === "" ? { defaultHeaders: { Authorization: null } } : {}),
	});
}

/**
 * 429s that are about money or quota rather than pace. The error-codes guide is explicit that
 * retrying them cannot help.
 */
const EXHAUSTED: ReadonlySet<string> = new Set([
	"insufficient_quota",
	"credit_balance_exhausted",
	"organization_spend_limit_exceeded",
	"project_spend_limit_exceeded",
	"api_key_spend_limit_exceeded",
	"organization_usage_limit_exceeded",
]);

export function classifyOpenAiError(error: unknown): UpstreamFault | null {
	if (error instanceof APIConnectionTimeoutError) return timeoutFault();
	if (error instanceof APIConnectionError) return connectionFault();
	if (error instanceof APIError && typeof error.status === "number") {
		const code = typeof error.code === "string" ? error.code : null;
		const type = typeof error.type === "string" ? error.type : null;
		return httpFault({
			status: error.status,
			headers: error.headers,
			code: code ?? type,
			requestId: error.requestID,
			permanent:
				error.status === 429 &&
				((code !== null && EXHAUSTED.has(code)) || (type !== null && EXHAUSTED.has(type))),
		});
	}
	return null;
}

/** The HTTP status of an error the SDK threw, or null when it is not an HTTP error. */
export function httpStatusOf(error: unknown): number | null {
	return error instanceof APIError && typeof error.status === "number" ? error.status : null;
}

/** Runs one logical request against an OpenAI-style API under the retry layer. */
export function callOpenAi<T>(
	scope: FailureScope,
	policy: RetryPolicy,
	signal: AbortSignal | undefined,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	return runWithRetries({
		scope,
		policy,
		callerSignal: signal,
		classify: classifyOpenAiError,
		run: (attempt) => run(attempt.signal),
	});
}

/**
 * Every model id the key can see. The models endpoint says nothing about what a model can do,
 * so embedding, audio and image models are in the list as well.
 */
export async function listOpenAiModels(client: OpenAI, signal: AbortSignal): Promise<string[]> {
	const ids: string[] = [];
	for await (const model of client.models.list({ signal })) {
		if (typeof model.id === "string" && model.id !== "") ids.push(model.id);
	}
	return ids;
}
