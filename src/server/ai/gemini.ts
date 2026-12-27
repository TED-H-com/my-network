import { ApiError, type Fetch, GoogleGenAI } from "@google/genai";
import {
	PROBE_MAX_OUTPUT_TOKENS,
	PROBE_PROMPT,
	PROBE_SCHEMA,
	parseAnswerText,
	providerSchema,
	toBase64,
	tokenBudget,
	tokenCount,
} from "./answer.ts";
import {
	answerError,
	connectionFault,
	type FailureScope,
	httpFault,
	timeoutFault,
	type UpstreamFault,
} from "./errors.ts";
import { runWithRetries } from "./retry.ts";
import { type AdapterInternals, adapterConfig, withoutVersionPath } from "./settings.ts";
import { asArray, asRecord, asString } from "./shape.ts";
import type {
	LlmImage,
	LlmSettings,
	StructuredLLM,
	StructuredRequest,
	StructuredResponse,
	UsageListener,
} from "./types.ts";

/**
 * Gemini adapter: `models.generateContent` (`POST /v1/models/{model}:generateContent`) with
 * schema-constrained output through `responseMimeType: "application/json"` and
 * `responseJsonSchema`.
 *
 * Verified on 2026-12-26 against the installed @google/genai 3.12.0 (types, and the requests it
 * puts on the wire) and these pages, where ai.google.dev/gemini-api/docs now redirects. The two
 * guides describe the Interactions API unless the address ends in `?generate-content=true`:
 * - https://aistudio.google.com/docs/structured-output.md?generate-content=true
 * - https://aistudio.google.com/docs/image-understanding.md?generate-content=true
 * - https://aistudio.google.com/api-reference/generate-content
 * - https://aistudio.google.com/api-reference/models
 * - https://aistudio.google.com/api-reference/api-versions
 * - https://aistudio.google.com/docs/troubleshooting
 *
 * The documentation treats generateContent as a legacy API that remains fully supported, and
 * recommends the Interactions API for new work
 * (https://aistudio.google.com/docs/migrate-to-interactions.md). This adapter stays on
 * generateContent: one stateless call does the job, and it is the endpoint the mock upstream
 * emulates.
 *
 * Not shown in the current documentation, and written from the long-standing Google API error
 * format instead: the JSON shape of error bodies, and that a wrong key is answered with HTTP 400
 * and the reason `API_KEY_INVALID` rather than with 401.
 */

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
/** The SDK appends the version itself, so one pasted into the base URL is dropped. */
const API_VERSIONS = ["v1", "v1beta", "v1alpha"];
/**
 * The stable version and this SDK's own default. The REST examples in the documentation still say
 * `v1beta`; the API versions page lists structured output and system instructions for both.
 */
const API_VERSION = "v1";
const MODELS_PAGE_SIZE = 1000;

/** Finish reasons that mean the provider withheld the answer on policy grounds. */
const WITHHELD: ReadonlySet<string> = new Set([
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
]);

/** Finish reasons that mean the answer stops before its end. */
const CUT_SHORT: ReadonlySet<string> = new Set(["MAX_TOKENS", "CONTINUATION"]);

/** The parts of a generateContent response this adapter reads. */
export interface GeminiResponse {
	candidates?: readonly {
		content?: { parts?: readonly { text?: string; thought?: boolean }[] };
		finishReason?: string;
	}[];
	promptFeedback?: { blockReason?: string };
	usageMetadata?: {
		promptTokenCount?: number;
		candidatesTokenCount?: number;
		thoughtsTokenCount?: number;
	};
	modelVersion?: string;
}

function reportedUsage(scope: FailureScope, response: GeminiResponse) {
	const usage = response.usageMetadata;
	const reportedModel = response.modelVersion;
	return {
		model: reportedModel === undefined || reportedModel === "" ? scope.model : reportedModel,
		usage: {
			inputTokens: tokenCount(usage?.promptTokenCount),
			// The API counts thinking apart from the candidates; both are output.
			outputTokens: tokenCount(usage?.candidatesTokenCount) + tokenCount(usage?.thoughtsTokenCount),
		},
	};
}

/** Turns a generateContent response into the caller's answer. */
export function interpretGeminiResponse(
	scope: FailureScope,
	response: GeminiResponse,
	onUsage?: UsageListener,
): StructuredResponse {
	const metadata = reportedUsage(scope, response);
	onUsage?.(metadata);
	// A blocked prompt comes back without candidates, so this is checked before their absence.
	const blocked = response.promptFeedback?.blockReason;
	if (blocked !== undefined) throw answerError(scope, "refused", blocked);
	const candidate = response.candidates?.[0];
	if (candidate === undefined) throw answerError(scope, "malformed");

	const finish = candidate.finishReason;
	if (finish !== undefined && WITHHELD.has(finish)) throw answerError(scope, "refused", finish);
	if (finish !== undefined && CUT_SHORT.has(finish)) throw answerError(scope, "truncated", finish);
	// Whatever else is not a plain stop (a tool call that was never asked for, an internal
	// error) has no finished answer in it.
	if (finish !== undefined && finish !== "STOP") throw answerError(scope, "malformed", finish);

	let text = "";
	for (const part of candidate.content?.parts ?? []) {
		// Thought summaries are parts too; they are not the answer.
		if (part.thought !== true && typeof part.text === "string") text += part.text;
	}
	if (text.trim() === "") throw answerError(scope, "malformed", finish);

	return { value: parseAnswerText(scope, text, finish), ...metadata };
}

interface GoogleErrorFacts {
	/** Canonical status name, such as `RESOURCE_EXHAUSTED`. */
	status: string | null;
	/** `google.rpc.ErrorInfo` reason, such as `API_KEY_INVALID`. */
	reason: string | null;
	/** `google.rpc.RetryInfo` delay. */
	retryDelayMs: number | null;
	mentionsApiKey: boolean;
}

const RETRY_DELAY = /^(\d+(?:\.\d+)?)s$/;

/**
 * The SDK puts the whole error body, as JSON, into the error's message. It is read here for
 * what decides the outcome and never passed on, since it can echo the key.
 */
function googleErrorFacts(message: string): GoogleErrorFacts {
	const facts: GoogleErrorFacts = {
		status: null,
		reason: null,
		retryDelayMs: null,
		mentionsApiKey: false,
	};
	let parsed: unknown;
	try {
		parsed = JSON.parse(message);
	} catch {
		return facts;
	}
	const error = asRecord(asRecord(parsed)?.error);
	if (error === null) return facts;
	facts.status = asString(error.status);
	facts.mentionsApiKey = /api[ _-]?key/i.test(asString(error.message) ?? "");
	for (const entry of asArray(error.details)) {
		const detail = asRecord(entry);
		const type = asString(detail?.["@type"]) ?? "";
		if (type.endsWith("google.rpc.ErrorInfo")) {
			facts.reason = asString(detail?.reason);
		} else if (type.endsWith("google.rpc.RetryInfo")) {
			const seconds = RETRY_DELAY.exec(asString(detail?.retryDelay) ?? "")?.[1];
			if (seconds !== undefined) facts.retryDelayMs = Number(seconds) * 1000;
		}
	}
	return facts;
}

/**
 * Reduces what the SDK threw to a fault. `headers` are those of the failed response, which the
 * SDK's own error does not carry.
 */
export function classifyGeminiError(error: unknown, headers: Headers | null): UpstreamFault | null {
	if (error instanceof ApiError) {
		const facts = googleErrorFacts(error.message);
		return httpFault({
			status: error.status,
			headers,
			code: facts.reason ?? facts.status,
			requestId: null,
			bodyRetryAfterMs: facts.retryDelayMs,
			// A wrong key is a 400 on this API, told apart from a bad request by its reason or,
			// failing that, by what the message is about.
			credentialProblem:
				facts.reason?.startsWith("API_KEY_") === true ||
				(error.status === 400 && facts.mentionsApiKey),
		});
	}
	if (!(error instanceof Error)) return null;
	// The SDK's own time limit ends the request by aborting it.
	if (error.name === "AbortError" || error.name === "TimeoutError") return timeoutFault();
	// `fetch` reports every transport failure as a TypeError that carries the cause.
	if (error instanceof TypeError && error.cause !== undefined) return connectionFault();
	return null;
}

interface ContentInput {
	system: string;
	prompt: string;
	images: readonly LlmImage[];
	schema: Record<string, unknown>;
	maxOutputTokens: number;
}

export function createGeminiLLM(
	settings: LlmSettings,
	internals: AdapterInternals = {},
): StructuredLLM {
	const config = adapterConfig("gemini", settings, internals, {
		apiKey: true,
		defaultBaseUrl: DEFAULT_BASE_URL,
	});
	const { scope, policy } = config;
	const client = new GoogleGenAI({
		apiKey: config.apiKey,
		// Stated outright so that GOOGLE_GENAI_* variables in the environment cannot redirect it.
		vertexai: false,
		apiVersion: API_VERSION,
		httpOptions: {
			baseUrl: withoutVersionPath(config.baseUrl, API_VERSIONS),
			timeout: policy.timeoutMs,
		},
	});

	/**
	 * Runs one logical request under the retry layer. The SDK is given a `fetch` that remembers
	 * the headers of the latest response, which is where `Retry-After` is.
	 */
	function call<T>(
		signal: AbortSignal | undefined,
		run: (signal: AbortSignal, fetchFn: Fetch) => Promise<T>,
	): Promise<T> {
		let lastHeaders: Headers | null = null;
		const remembering: Fetch = async (input, init) => {
			lastHeaders = null;
			const response = await fetch(input, { ...init, redirect: "error" });
			lastHeaders = response.headers;
			return response;
		};
		return runWithRetries({
			scope,
			policy,
			callerSignal: signal,
			classify: (error) => classifyGeminiError(error, lastHeaders),
			run: (attempt) => run(attempt.signal, remembering),
		});
	}

	function send(input: ContentInput, signal: AbortSignal, fetchFn: Fetch) {
		const images = input.images.map((image) => ({
			inlineData: { mimeType: image.mime, data: toBase64(image.bytes) },
		}));
		return client.models.generateContent({
			model: config.model,
			// Images come before the question, the order the image guide recommends for `contents`.
			contents: [{ role: "user", parts: [...images, { text: input.prompt }] }],
			config: {
				...(input.system.trim() === "" ? {} : { systemInstruction: input.system }),
				responseMimeType: "application/json",
				responseJsonSchema: providerSchema(input.schema),
				maxOutputTokens: input.maxOutputTokens,
				// Otherwise the SDK quietly issues follow-up calls of its own for long answers.
				automaticContinuation: false,
				abortSignal: signal,
				httpOptions: { fetch: fetchFn },
			},
		});
	}

	return {
		provider: "gemini",
		model: config.model,
		generate(request: StructuredRequest, onUsage?: UsageListener): Promise<StructuredResponse> {
			const input: ContentInput = {
				system: request.system,
				prompt: request.prompt,
				images: request.images,
				schema: request.schema,
				maxOutputTokens: tokenBudget(request.maxOutputTokens).withThinking,
			};
			return call(request.signal, async (signal, fetchFn) =>
				interpretGeminiResponse(scope, await send(input, signal, fetchFn), onUsage),
			);
		},
		async probe(signal?: AbortSignal, onUsage?: UsageListener): Promise<void> {
			const input: ContentInput = {
				system: "",
				prompt: PROBE_PROMPT,
				images: [],
				schema: PROBE_SCHEMA,
				maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS,
			};
			// Any HTTP 200 proves the key, the model and its schema mode; with a limit this small
			// the answer itself may well be cut off.
			const result = await call(signal, (attemptSignal, fetchFn) =>
				send(input, attemptSignal, fetchFn),
			);
			onUsage?.(reportedUsage(scope, result));
		},
		listModels(signal?: AbortSignal): Promise<string[]> {
			return call(signal, async (attemptSignal, fetchFn) => {
				const ids: string[] = [];
				const pager = await client.models.list({
					config: {
						pageSize: MODELS_PAGE_SIZE,
						abortSignal: attemptSignal,
						httpOptions: { fetch: fetchFn },
					},
				});
				for await (const model of pager) {
					const actions = model.supportedActions;
					// Embedding and other non-generative models are listed too.
					if (actions !== undefined && !actions.includes("generateContent")) continue;
					if (model.name !== undefined) ids.push(model.name.replace(/^models\//, ""));
				}
				return ids;
			});
		},
	};
}
