import type { AiProvider } from "../../shared/vocab.ts";

export interface LlmImage {
	mime: "image/jpeg" | "image/png" | "image/webp";
	bytes: Uint8Array;
}

/** One request for a JSON value that conforms to a schema, optionally about some images. */
export interface StructuredRequest {
	system: string;
	prompt: string;
	images: LlmImage[];
	/**
	 * JSON Schema of the answer. Callers stay inside the subset every provider accepts: objects
	 * with every property required and `additionalProperties: false`, arrays, strings, booleans
	 * and string enums. No unions, nulls, numbers, formats, references or recursion.
	 */
	schema: Record<string, unknown>;
	/** Short identifier for the schema; some providers require one. Letters, digits, `_`. */
	schemaName: string;
	/** Upper bound on the answer length. Default 4096. */
	maxOutputTokens?: number;
	signal?: AbortSignal;
}

/** Report billable metadata even when a probe discards the answer or parsing fails. */
export type UsageListener = (result: Pick<StructuredResponse, "model" | "usage">) => void;

export interface StructuredResponse {
	/** The parsed JSON answer. Callers validate it against their own schema. */
	value: unknown;
	/** Model id the provider reports having used. */
	model: string;
	usage: { inputTokens: number; outputTokens: number };
}

export interface Finding {
	text: string;
	sources: { url: string; title: string }[];
}

export interface ResearchRequest {
	prompt: string;
	signal?: AbortSignal;
}

export interface ResearchResponse {
	findings: Finding[];
	model: string;
}

/**
 * Schema-constrained JSON, plus optional web research with provider citations.
 * Each provider has an adapter; nothing outside `src/server/ai` knows which provider is in use.
 *
 * Failures are `AppError`s:
 * - `not_configured`: no key or model.
 * - `upstream_failed` with `details.reason`: "auth" | "server" | "malformed" | "refused" | "truncated" | "incomplete".
 * - `rate_limited`: the provider keeps answering 429 after the retries.
 * - `upstream_timeout`: no answer within the time limit.
 */
export interface StructuredLLM {
	readonly provider: AiProvider;
	readonly model: string;
	research?(request: ResearchRequest, onUsage?: UsageListener): Promise<ResearchResponse>;
	generate(request: StructuredRequest, onUsage?: UsageListener): Promise<StructuredResponse>;
	/** The cheapest call that proves the key and the model both work. Throws like `generate`. */
	probe(signal?: AbortSignal, onUsage?: UsageListener): Promise<void>;
	/** Model ids this key can use, for the settings screen. */
	listModels(signal?: AbortSignal): Promise<string[]>;
}

export interface LlmSettings {
	provider: AiProvider;
	model: string;
	apiKey: string;
	/** Override of the provider's API origin. Required for `openai-compatible`; used by tests. */
	baseUrl: string | null;
	/** Whole-request time limit in milliseconds. Default 60 000. */
	timeoutMs?: number;
	/** Retries on 429 and 5xx, with exponential backoff. Default 2. */
	maxRetries?: number;
}
