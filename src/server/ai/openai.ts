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
	tokenBudget,
	tokenCount,
} from "./answer.ts";
import { answerError, type FailureScope, failedAnswerError } from "./errors.ts";
import { callOpenAi, createOpenAiClient, listOpenAiModels } from "./openai-shared.ts";
import { openAiFindings } from "./research.ts";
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
 * OpenAI adapter: the Responses API (`POST /v1/responses`) with schema-constrained output through
 * `text.format` of type `json_schema` in strict mode.
 *
 * Verified on 2026-12-26 against the installed openai 7.82.1 (types, and the requests it puts on
 * the wire) and these pages, where platform.openai.com/docs now redirects:
 * - https://developers.openai.com/api/docs/guides/structured-outputs
 * - https://developers.openai.com/api/docs/guides/images-vision
 * - https://developers.openai.com/api/docs/guides/error-codes
 * - https://developers.openai.com/api/reference/resources/responses/methods/create
 * - https://developers.openai.com/api/reference/resources/models/methods/list
 *
 * The image guide's own example puts the text part before the image; this adapter sends images
 * first, like the other adapters. The guide does not call either order required.
 */

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/**
 * `high` is the image guide's setting for standard high-fidelity reading. The default, `auto`,
 * behaves like `original` on the newest model families the guide lists, and that mode is meant
 * for work that needs exact pixel coordinates.
 */
const IMAGE_DETAIL = "high";

type ResponseParams = OpenAI.Responses.ResponseCreateParamsNonStreaming;

interface ResponseInput {
	system: string;
	prompt: string;
	images: readonly LlmImage[];
	schema: Record<string, unknown>;
	schemaName: string;
	maxOutputTokens: number;
}

function responseParams(model: string, input: ResponseInput): ResponseParams {
	const images = input.images.map(
		(image): OpenAI.Responses.ResponseInputImage => ({
			type: "input_image",
			image_url: imageDataUrl(image),
			detail: IMAGE_DETAIL,
		}),
	);
	return {
		model,
		...(input.system.trim() === "" ? {} : { instructions: input.system }),
		input: [{ role: "user", content: [...images, { type: "input_text", text: input.prompt }] }],
		text: {
			format: {
				type: "json_schema",
				name: safeSchemaName(input.schemaName),
				schema: providerSchema(input.schema),
				strict: true,
			},
		},
		max_output_tokens: input.maxOutputTokens,
		// Cards are personal data; nothing about them needs to stay on the provider's side.
		store: false,
	};
}

/** The parts of a Responses API response this adapter reads. */
export interface OpenAiResponse {
	status?: string;
	error?: { code?: string } | null;
	incomplete_details?: { reason?: string } | null;
	model?: string;
	output?: readonly unknown[];
	usage?: { input_tokens?: number; output_tokens?: number } | null;
}

function reportedUsage(scope: FailureScope, response: OpenAiResponse) {
	const reportedModel = response.model;
	return {
		model: reportedModel === undefined || reportedModel === "" ? scope.model : reportedModel,
		usage: {
			inputTokens: tokenCount(response.usage?.input_tokens),
			// Reasoning tokens are already part of `output_tokens`.
			outputTokens: tokenCount(response.usage?.output_tokens),
		},
	};
}

/** Turns a Responses API response into the caller's answer. */
export function interpretOpenAiResponse(
	scope: FailureScope,
	response: OpenAiResponse,
	onUsage?: UsageListener,
): StructuredResponse {
	const metadata = reportedUsage(scope, response);
	onUsage?.(metadata);
	const failure = response.error ?? null;
	if (failure !== null || response.status === "failed") {
		const code = asString(failure?.code);
		// Policy blocks arrive as failures with a code of their own.
		if (code?.includes("policy") === true) throw answerError(scope, "refused", code);
		throw failedAnswerError(scope, code);
	}

	let text = "";
	let refused = false;
	for (const entry of response.output ?? []) {
		const item = asRecord(entry);
		// Reasoning items and commentary messages precede the answer and are not part of it.
		if (item?.type !== "message" || item.phase === "commentary") continue;
		for (const piece of asArray(item.content)) {
			const part = asRecord(piece);
			if (part?.type === "refusal") refused = true;
			else if (part?.type === "output_text") text += asString(part.text) ?? "";
		}
	}
	if (refused) throw answerError(scope, "refused", "refusal");

	const status = response.status;
	if (status === "incomplete") {
		const reason = response.incomplete_details?.reason;
		const kind = reason === "content_filter" ? "refused" : "truncated";
		throw answerError(scope, kind, reason ?? status);
	}
	// Queued, in progress or cancelled: there is no finished answer to read.
	if (status !== undefined && status !== "completed") throw answerError(scope, "malformed", status);
	if (text.trim() === "") throw answerError(scope, "malformed", status);

	return { value: parseAnswerText(scope, text, status), ...metadata };
}

export function createOpenAiLLM(
	settings: LlmSettings,
	internals: AdapterInternals = {},
): StructuredLLM {
	const config = adapterConfig("openai", settings, internals, {
		apiKey: true,
		defaultBaseUrl: DEFAULT_BASE_URL,
	});
	const { scope, policy } = config;
	const client = createOpenAiClient(config, withVersionPath(config.baseUrl));

	return {
		provider: "openai",
		model: config.model,
		research(request, onUsage) {
			return callOpenAi(scope, policy, request.signal, async (signal) => {
				const result = await client.responses.create(
					{
						model: config.model,
						max_output_tokens: tokenBudget(undefined).withThinking,
						store: false,
						tools: [{ type: "web_search" }],
						include: ["web_search_call.action.sources"],
						input: request.prompt,
					},
					{ signal },
				);
				const metadata = reportedUsage(scope, result);
				onUsage?.(metadata);
				return { model: metadata.model, findings: openAiFindings(scope, result) };
			});
		},
		generate(request: StructuredRequest, onUsage?: UsageListener): Promise<StructuredResponse> {
			const params = responseParams(config.model, {
				system: request.system,
				prompt: request.prompt,
				images: request.images,
				schema: request.schema,
				schemaName: request.schemaName,
				maxOutputTokens: tokenBudget(request.maxOutputTokens).withThinking,
			});
			return callOpenAi(scope, policy, request.signal, async (signal) =>
				interpretOpenAiResponse(scope, await client.responses.create(params, { signal }), onUsage),
			);
		},
		async probe(signal?: AbortSignal, onUsage?: UsageListener): Promise<void> {
			const params = responseParams(config.model, {
				system: "",
				prompt: PROBE_PROMPT,
				images: [],
				schema: PROBE_SCHEMA,
				schemaName: PROBE_SCHEMA_NAME,
				maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS,
			});
			// Any HTTP 200 proves the key, the model and its schema mode; with a limit this small
			// the answer itself may well be incomplete.
			const result = await callOpenAi(scope, policy, signal, (attemptSignal) =>
				client.responses.create(params, { signal: attemptSignal }),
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
