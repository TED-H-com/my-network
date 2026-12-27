import type OpenAI from "openai";
import {
	imageDataUrl,
	PROBE_MAX_OUTPUT_TOKENS,
	PROBE_PROMPT,
	PROBE_SCHEMA,
	PROBE_SCHEMA_NAME,
	parseAnswerText,
	providerSchema,
	safeSchemaName,
	schemaInstruction,
	tokenBudget,
	tokenCount,
} from "./answer.ts";
import { answerError, type FailureScope, failedAnswerError } from "./errors.ts";
import { callOpenAi, createOpenAiClient, httpStatusOf, listOpenAiModels } from "./openai-shared.ts";
import { type AdapterInternals, adapterConfig, withVersionPath } from "./settings.ts";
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
 * Adapter for servers that speak OpenAI's Chat Completions dialect, such as Ollama, LM Studio,
 * vLLM or OpenRouter: `POST {baseUrl}/chat/completions` with `response_format` of type
 * `json_schema`. A server that turns that down gets `json_object` with the schema spelled out in
 * the prompt instead.
 *
 * Verified on 2026-12-26 against the installed openai 7.82.1 (types, and the requests it puts on
 * the wire) and these pages:
 * - https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
 * - https://docs.ollama.com/api/openai-compatibility
 * - https://lmstudio.ai/docs/developer/openai-compat/structured-output
 * - https://openrouter.ai/docs/features/structured-outputs
 *
 * What these servers do beyond their documentation cannot be verified from here, so answers are
 * read without trusting the SDK's types, and only the most widely implemented request fields
 * are used: `max_tokens` (OpenAI itself now prefers `max_completion_tokens`), a `system`
 * message, and images as `data:` URLs.
 */

/** Statuses with which servers reject a request field they do not know. */
const UNSUPPORTED_FIELD_STATUSES = [400, 422];

type ChatParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
type SchemaMode = "json_schema" | "json_object";

interface ChatInput {
	system: string;
	prompt: string;
	images: readonly LlmImage[];
	schema: Record<string, unknown>;
	schemaName: string;
	maxOutputTokens: number;
}

function chatParams(model: string, input: ChatInput, mode: SchemaMode): ChatParams {
	const schema = providerSchema(input.schema);
	const images = input.images.map((image) => ({
		type: "image_url" as const,
		image_url: { url: imageDataUrl(image) },
	}));
	const prompt =
		mode === "json_schema" ? input.prompt : `${input.prompt}\n\n${schemaInstruction(schema)}`;
	return {
		model,
		messages: [
			...(input.system.trim() === "" ? [] : [{ role: "system" as const, content: input.system }]),
			{ role: "user", content: [...images, { type: "text", text: prompt }] },
		],
		response_format:
			mode === "json_schema"
				? {
						type: "json_schema",
						json_schema: { name: safeSchemaName(input.schemaName), schema, strict: true },
					}
				: { type: "json_object" },
		max_tokens: input.maxOutputTokens,
	};
}

/** Message content is a string on most servers and a list of text parts on some. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	let text = "";
	for (const piece of asArray(content)) {
		const part = asRecord(piece);
		if (part?.type === "text") text += asString(part.text) ?? "";
	}
	return text;
}

function reportedUsage(scope: FailureScope, completion: unknown) {
	const root = asRecord(completion);
	const usage = asRecord(root?.usage);
	const reportedModel = asString(root?.model) ?? "";
	return {
		model: reportedModel === "" ? scope.model : reportedModel,
		usage: {
			inputTokens: tokenCount(usage?.prompt_tokens),
			outputTokens: tokenCount(usage?.completion_tokens),
		},
	};
}

/** Turns a chat completion, as whatever server sent it, into the caller's answer. */
export function interpretChatCompletion(
	scope: FailureScope,
	completion: unknown,
	onUsage?: UsageListener,
): StructuredResponse {
	const metadata = reportedUsage(scope, completion);
	onUsage?.(metadata);
	const root = asRecord(completion);
	const choice = asRecord(asArray(root?.choices)[0]);
	if (choice === null) {
		// Some gateways report an upstream failure inside an HTTP 200 body.
		const failure = asRecord(root?.error);
		if (failure !== null) throw failedAnswerError(scope, failure.code);
		throw answerError(scope, "malformed");
	}
	const finish = asString(choice.finish_reason);
	const message = asRecord(choice.message);
	const refusal = asString(message?.refusal) ?? "";
	if (finish === "content_filter" || refusal.trim() !== "") {
		throw answerError(scope, "refused", finish ?? "refusal");
	}
	if (finish === "length") throw answerError(scope, "truncated", finish);
	const text = contentText(message?.content);
	if (text.trim() === "") throw answerError(scope, "malformed", finish);

	return { value: parseAnswerText(scope, text, finish), ...metadata };
}

export function createOpenAiCompatibleLLM(
	settings: LlmSettings,
	internals: AdapterInternals = {},
): StructuredLLM {
	const config = adapterConfig("openai-compatible", settings, internals, {
		// A local server may run without any key at all.
		apiKey: false,
		defaultBaseUrl: null,
	});
	const { scope, policy } = config;
	const client = createOpenAiClient(config, withVersionPath(config.baseUrl));
	let mode: SchemaMode = "json_schema";

	async function send(input: ChatInput, signal: AbortSignal): Promise<unknown> {
		if (mode === "json_object") {
			return client.chat.completions.create(chatParams(config.model, input, mode), { signal });
		}
		try {
			return await client.chat.completions.create(chatParams(config.model, input, mode), {
				signal,
			});
		} catch (error) {
			const status = httpStatusOf(error);
			if (status === null || !UNSUPPORTED_FIELD_STATUSES.includes(status)) throw error;
			// The server may not know `json_schema`. The same request goes out once more in JSON
			// mode; if that one is accepted, the server stays in JSON mode from here on. If not,
			// the request itself is at fault and nothing changes.
			const completion = await client.chat.completions.create(
				chatParams(config.model, input, "json_object"),
				{ signal },
			);
			mode = "json_object";
			return completion;
		}
	}

	return {
		provider: "openai-compatible",
		model: config.model,
		generate(request: StructuredRequest, onUsage?: UsageListener): Promise<StructuredResponse> {
			const input: ChatInput = {
				system: request.system,
				prompt: request.prompt,
				images: request.images,
				schema: request.schema,
				schemaName: request.schemaName,
				// No headroom for thinking here: local models have small context windows, and some
				// servers reject a limit that does not fit into what is left of the window.
				maxOutputTokens: tokenBudget(request.maxOutputTokens).answer,
			};
			return callOpenAi(scope, policy, request.signal, async (signal) =>
				interpretChatCompletion(scope, await send(input, signal), onUsage),
			);
		},
		async probe(signal?: AbortSignal, onUsage?: UsageListener): Promise<void> {
			const input: ChatInput = {
				system: "",
				prompt: PROBE_PROMPT,
				images: [],
				schema: PROBE_SCHEMA,
				schemaName: PROBE_SCHEMA_NAME,
				maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS,
			};
			// Any HTTP 200 proves the server, the key and the model; with a limit this small the
			// answer itself may well be cut off.
			const result = await callOpenAi(scope, policy, signal, (attemptSignal) =>
				send(input, attemptSignal),
			);
			onUsage?.(reportedUsage(scope, result));
		},
		listModels(signal?: AbortSignal): Promise<string[]> {
			return callOpenAi(scope, policy, signal, (attemptSignal) =>
				listOpenAiModels(client, attemptSignal),
			);
		},
	};
}
