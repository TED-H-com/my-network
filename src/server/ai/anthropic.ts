import Anthropic, {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
} from "@anthropic-ai/sdk";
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
import { claudeFindings } from "./research.ts";
import { runWithRetries } from "./retry.ts";
import {
	type AdapterConfig,
	type AdapterInternals,
	adapterConfig,
	withoutVersionPath,
} from "./settings.ts";
import type {
	LlmImage,
	LlmSettings,
	StructuredLLM,
	StructuredRequest,
	StructuredResponse,
	UsageListener,
} from "./types.ts";

/**
 * Anthropic adapter: the Messages API (`POST /v1/messages`) with schema-constrained output through
 * `output_config.format` of type `json_schema`.
 *
 * Verified on 2026-12-26 against the installed @anthropic-ai/sdk 1.25.0 (types, and the requests
 * it puts on the wire) and these pages:
 * - https://platform.claude.com/docs/en/build-with-claude/structured-outputs
 * - https://platform.claude.com/docs/en/build-with-claude/vision
 * - https://platform.claude.com/docs/en/api/errors
 * - https://platform.claude.com/docs/en/api/models/list
 * - https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback
 *
 * No thinking, effort or sampling parameters are sent: current models think adaptively by
 * default, and the API version this SDK speaks (2026-10-21) rejects sampling parameters.
 */

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const MODELS_PAGE_SIZE = 1000;

/**
 * Server-side refusal fallback (beta). The newest models run safety classifiers that now and then
 * decline harmless requests; with `fallbacks: "default"` the API re-runs a declined request on
 * the model Anthropic recommends for that case, inside the same call. The fallback run is billed
 * at that model's rates and the response names the model that answered.
 */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** The models the fallback page lists as accepting `fallbacks`; others answer it with a 400. */
const FALLBACK_MODELS: ReadonlySet<string> = new Set([
	"claude-fable-5-2",
	"claude-fable-5-1",
	"claude-fable-5",
	"claude-mythos-5-2",
	"claude-mythos-5-1",
	"claude-opus-5-6",
	"claude-opus-5-5",
	"claude-opus-5",
	"claude-sonnet-5-6",
	"claude-sonnet-5-5",
]);

type ImageBlock = {
	type: "image";
	source: { type: "base64"; media_type: LlmImage["mime"]; data: string };
};

/** The request body, in a shape both the stable and the beta endpoint types accept. */
interface MessageBody {
	model: string;
	max_tokens: number;
	system?: string;
	messages: { role: "user"; content: (ImageBlock | { type: "text"; text: string })[] }[];
	output_config: { format: { type: "json_schema"; schema: Record<string, unknown> } };
}

interface MessageInput {
	system: string;
	prompt: string;
	images: readonly LlmImage[];
	schema: Record<string, unknown>;
	maxTokens: number;
}

function messageBody(model: string, input: MessageInput): MessageBody {
	const images = input.images.map(
		(image): ImageBlock => ({
			type: "image",
			source: { type: "base64", media_type: image.mime, data: toBase64(image.bytes) },
		}),
	);
	return {
		model,
		max_tokens: input.maxTokens,
		...(input.system.trim() === "" ? {} : { system: input.system }),
		// Images come before the question, the order the vision guide recommends.
		messages: [{ role: "user", content: [...images, { type: "text", text: input.prompt }] }],
		output_config: { format: { type: "json_schema", schema: providerSchema(input.schema) } },
	};
}

/** The parts of a Messages response this adapter reads. */
export interface AnthropicMessage {
	content: readonly { type: string; text?: unknown }[];
	stop_reason: string | null;
	model: string;
	usage: {
		input_tokens?: number | null;
		output_tokens?: number | null;
		cache_creation_input_tokens?: number | null;
		cache_read_input_tokens?: number | null;
	};
}

function reportedUsage(scope: FailureScope, message: AnthropicMessage) {
	const usage = message.usage ?? {};
	return {
		model: message.model === "" ? scope.model : message.model,
		usage: {
			// Cached input is reported apart from the rest; the caller wants the whole prompt.
			inputTokens:
				tokenCount(usage.input_tokens) +
				tokenCount(usage.cache_creation_input_tokens) +
				tokenCount(usage.cache_read_input_tokens),
			outputTokens: tokenCount(usage.output_tokens),
		},
	};
}

/**
 * Turns a Messages response into the caller's answer.
 *
 * Only `end_turn` is a finished answer. Any other stop reason leaves the JSON incomplete or
 * absent, so it is never parsed, however plausible the text looks.
 */
export function interpretAnthropicMessage(
	scope: FailureScope,
	message: AnthropicMessage,
	onUsage?: UsageListener,
): StructuredResponse {
	const metadata = reportedUsage(scope, message);
	onUsage?.(metadata);
	const stop = message.stop_reason;
	if (stop === "refusal") throw answerError(scope, "refused", stop);
	if (stop === "max_tokens" || stop === "model_context_window_exceeded") {
		throw answerError(scope, "truncated", stop);
	}
	if (stop !== "end_turn") throw answerError(scope, "malformed", stop);

	// The answer is the last text block: thinking blocks, and after a fallback the blocks that
	// mark the switch, come before it.
	let text: string | null = null;
	for (const block of message.content) {
		if (block.type === "text" && typeof block.text === "string") text = block.text;
	}
	if (text === null) throw answerError(scope, "malformed", stop);

	return { value: parseAnswerText(scope, text, stop), ...metadata };
}

export function classifyAnthropicError(error: unknown): UpstreamFault | null {
	if (error instanceof APIConnectionTimeoutError) return timeoutFault();
	if (error instanceof APIConnectionError) return connectionFault();
	if (error instanceof APIError && typeof error.status === "number") {
		return httpFault({
			status: error.status,
			headers: error.headers,
			code: error.errorCode ?? error.type,
			requestId: error.requestID,
		});
	}
	return null;
}

interface ModelEntry {
	id: string;
	capabilities: {
		image_input?: { supported?: boolean };
		structured_outputs?: { supported?: boolean };
	} | null;
}

/** A model is left out only when the API says outright that it lacks something we need. */
function canReadCards(model: ModelEntry): boolean {
	const capabilities = model.capabilities;
	return (
		capabilities?.image_input?.supported !== false &&
		capabilities?.structured_outputs?.supported !== false
	);
}

/** The SDK client as this adapter uses it: the SDK itself retries, logs and traces nothing. */
export function createAnthropicClient(config: AdapterConfig): Anthropic {
	return new Anthropic({
		apiKey: config.apiKey,
		// The SDK appends `/v1/...` itself, so a version pasted into the base URL is dropped.
		baseURL: withoutVersionPath(config.baseUrl, ["v1"]),
		timeout: config.policy.timeoutMs,
		fetchOptions: { redirect: "error" },
		// Retrying is done in one place, `runWithRetries`.
		maxRetries: 0,
		// At debug level the SDK logs request bodies, and ANTHROPIC_LOG could ask for that.
		logLevel: "off",
		// The SDK emits OpenTelemetry spans by default, and a variable in the environment makes
		// them carry prompts and answers. Cards are personal data, so there are no spans at all.
		openTelemetry: false,
	});
}

export function createAnthropicLLM(
	settings: LlmSettings,
	internals: AdapterInternals = {},
): StructuredLLM {
	const config = adapterConfig("anthropic", settings, internals, {
		apiKey: true,
		defaultBaseUrl: DEFAULT_BASE_URL,
	});
	const { scope, policy } = config;
	const client = createAnthropicClient(config);
	let useFallbacks = FALLBACK_MODELS.has(config.model);

	async function send(body: MessageBody, signal: AbortSignal): Promise<AnthropicMessage> {
		if (!useFallbacks) return client.messages.create(body, { signal });
		try {
			return await client.beta.messages.create(
				{ ...body, betas: [FALLBACK_BETA], fallbacks: "default" },
				{ signal },
			);
		} catch (error) {
			if (!(error instanceof APIError) || error.status !== 400) throw error;
			// A 400 can mean this key, model or gateway does not take the beta. The same request goes
			// out once more without it; if that one is accepted, the beta was the obstacle and is
			// left out from here on. If not, the request itself is at fault and nothing changes.
			const message = await client.messages.create(body, { signal });
			useFallbacks = false;
			return message;
		}
	}

	function call<T>(
		signal: AbortSignal | undefined,
		run: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		return runWithRetries({
			scope,
			policy,
			callerSignal: signal,
			classify: classifyAnthropicError,
			run: (attempt) => run(attempt.signal),
		});
	}

	return {
		provider: "anthropic",
		model: config.model,
		research(request, onUsage) {
			return call(request.signal, async (signal) => {
				const result = await client.messages.create(
					{
						model: config.model,
						max_tokens: tokenBudget(undefined).withThinking,
						tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
						messages: [{ role: "user", content: request.prompt }],
					},
					{ signal },
				);
				const metadata = reportedUsage(scope, result);
				onUsage?.(metadata);
				return { model: metadata.model, findings: claudeFindings(scope, result) };
			});
		},
		generate(request: StructuredRequest, onUsage?: UsageListener): Promise<StructuredResponse> {
			const body = messageBody(config.model, {
				system: request.system,
				prompt: request.prompt,
				images: request.images,
				schema: request.schema,
				maxTokens: tokenBudget(request.maxOutputTokens).withThinking,
			});
			return call(request.signal, async (signal) =>
				interpretAnthropicMessage(scope, await send(body, signal), onUsage),
			);
		},
		async probe(signal?: AbortSignal, onUsage?: UsageListener): Promise<void> {
			const body = messageBody(config.model, {
				system: "",
				prompt: PROBE_PROMPT,
				images: [],
				schema: PROBE_SCHEMA,
				maxTokens: PROBE_MAX_OUTPUT_TOKENS,
			});
			// Any HTTP 200 proves the key, the model and its schema mode; with a limit this small
			// the answer itself may well be cut off.
			const result = await call(signal, (attemptSignal) => send(body, attemptSignal));
			onUsage?.(reportedUsage(scope, result));
		},
		listModels(signal?: AbortSignal): Promise<string[]> {
			return call(signal, async (attemptSignal) => {
				const ids: string[] = [];
				const pages = client.models.list({ limit: MODELS_PAGE_SIZE }, { signal: attemptSignal });
				for await (const model of pages) {
					if (canReadCards(model)) ids.push(model.id);
				}
				return ids;
			});
		},
	};
}
