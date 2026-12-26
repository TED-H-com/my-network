import type { AiProvider } from "../../shared/vocab.ts";
import { type FailureScope, notConfiguredError } from "./errors.ts";
import {
	DEFAULT_MAX_RETRIES,
	DEFAULT_RETRY_BASE_DELAY_MS,
	DEFAULT_RETRY_MAX_DELAY_MS,
	DEFAULT_TIMEOUT_MS,
	type RetryPolicy,
} from "./retry.ts";
import type { LlmSettings } from "./types.ts";

/** Knobs for tests. Product code passes settings alone and gets the defaults. */
export interface AdapterInternals {
	/** First backoff step in milliseconds. */
	retryBaseDelayMs?: number;
	/** Jitter source in [0, 1). */
	random?: () => number;
}

/** What an adapter needs beyond the settings themselves. */
export interface AdapterNeeds {
	/** False for servers that may run without any key. */
	apiKey: boolean;
	/** The provider's own API origin, or null when only the owner can know it. */
	defaultBaseUrl: string | null;
}

/** Settings after validation and defaulting, as every adapter uses them. */
export interface AdapterConfig {
	model: string;
	/** Empty only where `AdapterNeeds.apiKey` is false. */
	apiKey: string;
	/** The owner's override, or the provider's default, without trailing slashes. */
	baseUrl: string;
	policy: RetryPolicy;
	scope: FailureScope;
}

/** Settings come from a stored row or the environment, so a missing field is treated as empty. */
function trimmed(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function wholeNumber(value: number | undefined, minimum: number, fallback: number): number {
	if (value === undefined || !Number.isFinite(value) || value < minimum) return fallback;
	return Math.floor(value);
}

function isHttpUrl(value: string): boolean {
	if (!URL.canParse(value)) return false;
	const { protocol } = new URL(value);
	return protocol === "http:" || protocol === "https:";
}

/**
 * Validates the settings an adapter cannot work without and fills in the documented defaults.
 * Throws `not_configured` so that a half-filled settings screen never reaches a provider.
 */
export function adapterConfig(
	provider: AiProvider,
	settings: LlmSettings,
	internals: AdapterInternals,
	needs: AdapterNeeds,
): AdapterConfig {
	const model = trimmed(settings.model);
	const apiKey = trimmed(settings.apiKey);
	const override = trimmed(settings.baseUrl).replace(/\/+$/, "");
	if (needs.apiKey && apiKey === "") {
		throw notConfiguredError(provider, "apiKey", "No API key is set for the AI provider.");
	}
	if (model === "") {
		throw notConfiguredError(provider, "model", "No model is set for the AI provider.");
	}
	const baseUrl = override === "" ? needs.defaultBaseUrl : override;
	if (baseUrl === null) {
		throw notConfiguredError(
			provider,
			"baseUrl",
			"An OpenAI-compatible server needs its base URL to be set.",
		);
	}
	if (!isHttpUrl(baseUrl)) {
		throw notConfiguredError(provider, "baseUrl", "The AI base URL is not a valid http(s) URL.");
	}
	return {
		model,
		apiKey,
		baseUrl,
		policy: {
			maxRetries: wholeNumber(settings.maxRetries, 0, DEFAULT_MAX_RETRIES),
			timeoutMs: wholeNumber(settings.timeoutMs, 1, DEFAULT_TIMEOUT_MS),
			baseDelayMs: wholeNumber(internals.retryBaseDelayMs, 0, DEFAULT_RETRY_BASE_DELAY_MS),
			maxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS,
			random: internals.random ?? Math.random,
		},
		scope: { provider, model, secrets: apiKey === "" ? [] : [apiKey] },
	};
}

function splitUrl(baseUrl: string): { origin: string; path: string } {
	const url = new URL(baseUrl);
	return { origin: url.origin, path: url.pathname.replace(/\/+$/, "") };
}

/**
 * For SDKs whose base URL already ends in the API version (OpenAI style): a bare origin gets
 * `/v1`, while a URL with a path of its own (`https://host/api/v1`) is taken as given.
 */
export function withVersionPath(baseUrl: string): string {
	const { origin, path } = splitUrl(baseUrl);
	return path === "" ? `${origin}/v1` : `${origin}${path}`;
}

/**
 * For SDKs that add the API version themselves (Anthropic, Gemini): drops a trailing version
 * segment so that a pasted `https://host/v1` does not become `https://host/v1/v1/...`.
 */
export function withoutVersionPath(baseUrl: string, versions: readonly string[]): string {
	const { origin, path } = splitUrl(baseUrl);
	const last = path.slice(path.lastIndexOf("/") + 1);
	const kept = versions.includes(last) ? path.slice(0, path.lastIndexOf("/")) : path;
	return `${origin}${kept}`;
}
