import type { IncomingHttpHeaders } from "node:http";
import type { MockStep } from "./steps.ts";
import {
	asArray,
	asRecord,
	asString,
	type InlineImage,
	readInlineImage,
	splitDataUrl,
} from "./values.ts";

/**
 * The wire formats the mock speaks, one dialect per provider family: how a caller authenticates,
 * what a request must contain, and what answers and errors look like.
 *
 * Request shapes were checked on 2026-12-26 against what @anthropic-ai/sdk 1.25.0,
 * @google/genai 3.12.0 and openai 7.82.1 actually send, and answer shapes against the provider
 * documentation named at the top of each adapter in `src/server/ai`. Gemini's error bodies are
 * the exception: the current documentation does not show them, so they follow the long-standing
 * Google API error format (`error.code`, `error.status`, `google.rpc.ErrorInfo` and `RetryInfo`
 * details).
 */

export const MOCK_API_KEY = "mock-key";

export type MockProvider = "anthropic" | "gemini" | "openai" | "openai-compatible";

export type AuthScheme = "bearer" | "x-api-key" | "x-goog-api-key" | "query-key";

export interface PresentedKey {
	scheme: AuthScheme;
	key: string;
}

/** What a model call asks for, in the terms all dialects share. */
export interface ParsedCall {
	model: string;
	/** The JSON Schema the answer must follow; null in JSON-object mode. */
	schema: Record<string, unknown> | null;
	schemaName: string | null;
	structuredOutput: "json_schema" | "json_object" | "research";
	images: InlineImage[];
	/** False when a text part comes before an image part. */
	imagesBeforeText: boolean;
	promptLength: number;
	systemLength: number;
	maxOutputTokens: number | null;
}

export type ParseResult =
	{ ok: true; call: ParsedCall } | { ok: false; message: string; param: string | null };

export interface Answer {
	research?: MockStep["research"];
	kind: "ok" | "malformed" | "truncated" | "refusal" | "empty";
	/** The answer text for "ok", "malformed" and "truncated"; empty otherwise. */
	text: string;
	inputTokens: number;
	outputTokens: number;
}

export interface MockReply {
	status: number;
	headers: Record<string, string>;
	body: unknown;
}

export interface ErrorExtras {
	param?: string | null;
	retryAfterSeconds?: number | undefined;
}

export interface Dialect {
	readonly provider: MockProvider;
	/** The response header this provider puts its request id in, if it has one. */
	readonly requestIdHeader: string | null;
	/** The key the caller presented, by this dialect's header conventions; null if none. */
	presentedKey(headers: IncomingHttpHeaders, query: URLSearchParams): PresentedKey | null;
	/** The provider's answer to a missing (null) or wrong key. */
	authFailure(presented: PresentedKey | null, serial: number): MockReply;
	parseCall(body: unknown, headers: IncomingHttpHeaders, pathModel: string | null): ParseResult;
	success(call: ParsedCall, answer: Answer, serial: number): unknown;
	error(status: number, message: string, serial: number, extras?: ErrorExtras): MockReply;
	models(): unknown;
}

const REFUSAL_TEXT = "The model declined to answer this request.";

export function mockRequestId(serial: number): string {
	return `req_mock_${serial}`;
}

export function header(headers: IncomingHttpHeaders, name: string): string | null {
	const value = headers[name];
	if (Array.isArray(value)) return value[0] ?? null;
	return value ?? null;
}

/** The `anthropic-beta` values of a request. Callers of the other providers never send any. */
export function betaValues(headers: IncomingHttpHeaders): string[] {
	return (header(headers, "anthropic-beta") ?? "")
		.split(",")
		.map((beta) => beta.trim())
		.filter((beta) => beta !== "");
}

function bearerKey(headers: IncomingHttpHeaders): PresentedKey | null {
	const authorization = header(headers, "authorization");
	if (authorization === null) return null;
	const match = /^Bearer\s+(.*)$/i.exec(authorization);
	return { scheme: "bearer", key: match?.[1]?.trim() ?? "" };
}

function fail(message: string, param: string | null = null): ParseResult {
	return { ok: false, message, param };
}

/** Collects the user-visible parts of a request in the order they were sent. */
class ContentTally {
	readonly images: InlineImage[] = [];
	promptLength = 0;
	imagesBeforeText = true;
	private sawText = false;

	addText(text: string): void {
		this.promptLength += text.length;
		if (text.length > 0) this.sawText = true;
	}

	addImage(image: InlineImage): void {
		if (this.sawText) this.imagesBeforeText = false;
		this.images.push(image);
	}
}

function positiveInteger(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

function retryHeaders(extras: ErrorExtras): Record<string, string> {
	return extras.retryAfterSeconds === undefined
		? {}
		: { "retry-after": String(extras.retryAfterSeconds) };
}

/**
 * A rule of this mock, not a documented rule of any provider: no provider lists `$schema` among
 * the keywords its schema mode understands, so adapters are expected to strip it, and the mock
 * holds them to that.
 */
function schemaProblem(schema: Record<string, unknown>): string | null {
	return "$schema" in schema ? "the schema must not carry a '$schema' keyword" : null;
}

// ---------------------------------------------------------------------------------------------
// Anthropic: POST /v1/messages, GET /v1/models
// ---------------------------------------------------------------------------------------------

const ANTHROPIC_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const ANTHROPIC_FALLBACK_BETAS = [
	"server-side-fallback-2026-07-01",
	"server-side-fallback-2026-06-01",
];
/** From this API version on, every model rejects the sampling parameters. */
const ANTHROPIC_NO_SAMPLING_SINCE = "2026-10-21";
const ANTHROPIC_SAMPLING_FIELDS = ["temperature", "top_p", "top_k"];

const ANTHROPIC_ERROR_TYPES: Readonly<Record<number, string>> = {
	400: "invalid_request_error",
	401: "authentication_error",
	402: "billing_error",
	403: "permission_error",
	404: "not_found_error",
	409: "conflict_error",
	413: "request_too_large",
	429: "rate_limit_error",
	500: "api_error",
	504: "timeout_error",
	529: "overloaded_error",
};

function anthropicError(
	status: number,
	message: string,
	serial: number,
	extras: ErrorExtras = {},
): MockReply {
	const type =
		ANTHROPIC_ERROR_TYPES[status] ?? (status >= 500 ? "api_error" : "invalid_request_error");
	return {
		status,
		headers: retryHeaders(extras),
		body: { type: "error", error: { type, message }, request_id: mockRequestId(serial) },
	};
}

function anthropicSystemLength(system: unknown): number {
	if (typeof system === "string") return system.length;
	let length = 0;
	for (const block of asArray(system)) length += asString(asRecord(block)?.text)?.length ?? 0;
	return length;
}

function parseAnthropicCall(body: unknown, headers: IncomingHttpHeaders): ParseResult {
	const root = asRecord(body);
	if (root === null) return fail("The request body is not a JSON object.");
	const version = header(headers, "anthropic-version");
	if (version === null) return fail("anthropic-version: header is required");
	const model = asString(root.model);
	if (model === null || model === "") return fail("model: Field required", "model");
	const maxTokens = positiveInteger(root.max_tokens);
	if (maxTokens === null) return fail("max_tokens: Field required", "max_tokens");
	// Version strings are ISO dates, so they order as text.
	if (version >= ANTHROPIC_NO_SAMPLING_SINCE) {
		for (const field of ANTHROPIC_SAMPLING_FIELDS) {
			if (field in root) return fail(`${field}: not supported on this API version`, field);
		}
	}

	const messages = asArray(root.messages);
	if (messages.length === 0) return fail("messages: at least one message is required", "messages");
	const tally = new ContentTally();
	for (const message of messages) {
		const content = asRecord(message)?.content;
		const blocks =
			typeof content === "string" ? [{ type: "text", text: content }] : asArray(content);
		if (blocks.length === 0) return fail("messages: content must not be empty", "messages");
		for (const block of blocks) {
			const part = asRecord(block);
			if (part?.type === "text") {
				const text = asString(part.text) ?? "";
				if (text === "") return fail("messages: text content blocks must be non-empty", "messages");
				tally.addText(text);
			} else if (part?.type === "image") {
				const source = asRecord(part.source);
				if (source?.type !== "base64") {
					return fail("messages: this mock accepts base64 image sources only", "messages");
				}
				const image = readInlineImage(source.media_type, source.data, ANTHROPIC_IMAGE_TYPES);
				if (typeof image === "string") return fail(`messages: ${image}`, "messages");
				tally.addImage(image);
			} else {
				return fail("messages: unsupported content block type", "messages");
			}
		}
	}

	const tool = asRecord(asArray(root.tools)[0]);
	if (
		tool?.type === "web_search_20250305" &&
		tool.name === "web_search" &&
		tool.max_uses === 5 &&
		root.output_config === undefined
	) {
		return {
			ok: true,
			call: {
				model,
				schema: null,
				schemaName: null,
				structuredOutput: "research",
				images: tally.images,
				imagesBeforeText: tally.imagesBeforeText,
				promptLength: tally.promptLength,
				systemLength: anthropicSystemLength(root.system),
				maxOutputTokens: maxTokens,
			},
		};
	}
	const format = asRecord(asRecord(root.output_config)?.format);
	const schema = asRecord(format?.schema);
	if (format?.type !== "json_schema" || schema === null) {
		return fail(
			"output_config.format: a json_schema format with a schema is required",
			"output_config",
		);
	}
	const problem = schemaProblem(schema);
	if (problem !== null) return fail(`output_config.format.schema: ${problem}`, "output_config");

	const fallbackBetas = betaValues(headers).filter((beta) =>
		beta.startsWith("server-side-fallback-"),
	);
	if (fallbackBetas.some((beta) => !ANTHROPIC_FALLBACK_BETAS.includes(beta))) {
		return fail("anthropic-beta: unknown server-side-fallback version");
	}
	if ("fallbacks" in root && fallbackBetas.length === 0) {
		return fail("fallbacks: Extra inputs are not permitted", "fallbacks");
	}

	return {
		ok: true,
		call: {
			model,
			schema,
			schemaName: null,
			structuredOutput: "json_schema",
			images: tally.images,
			imagesBeforeText: tally.imagesBeforeText,
			promptLength: tally.promptLength,
			systemLength: anthropicSystemLength(root.system),
			maxOutputTokens: maxTokens,
		},
	};
}

const resultUrl = "https://example.org/journal";
const outsideUrl = "https://example.org/unlisted";
const facts = [
	"Edits the journal.",
	"An uncited paragraph.",
	"Unlisted source.",
	"Founded the journal.",
];
const links = [resultUrl, null, outsideUrl, resultUrl];
function searchBlocks() {
	return [
		{ type: "server_tool_use", id: "srv_mock", name: "web_search", input: { query: "journal" } },
		{
			type: "web_search_tool_result",
			tool_use_id: "srv_mock",
			content: [
				{
					type: "web_search_result",
					url: resultUrl,
					title: "Journal",
					encrypted_content: "mock",
					page_age: null,
				},
			],
		},
		...facts.map((text, i) => ({
			type: "text",
			text,
			citations: links[i]
				? [
						{
							type: "web_search_result_location",
							url: links[i],
							title: "Journal",
							cited_text: text,
							encrypted_index: "mock",
						},
					]
				: [],
		})),
	];
}
function searchOutput() {
	let text = "";
	const annotations = [];
	for (const [i, fact] of facts.entries()) {
		text += (i ? "\n\n" : "") + fact;
		const url = links[i];
		if (!url) continue;
		const start_index = text.length;
		text += " [Journal]";
		annotations.push({
			type: "url_citation",
			title: "Journal",
			url,
			start_index,
			end_index: text.length,
		});
	}
	return [
		{
			type: "web_search_call",
			id: "ws_mock",
			status: "completed",
			action: { type: "search", sources: [{ type: "url", url: resultUrl }] },
		},
		{
			type: "message",
			id: "msg_mock",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations }],
		},
	];
}

function anthropicMessage(call: ParsedCall, answer: Answer, serial: number): unknown {
	const refused = answer.kind === "refusal";
	const hasText = answer.kind !== "refusal" && answer.kind !== "empty";
	return {
		id: `msg_mock_${serial}`,
		type: "message",
		role: "assistant",
		model: call.model,
		content:
			call.structuredOutput === "research" && hasText
				? (answer.research?.content ?? searchBlocks())
				: hasText
					? [{ type: "text", text: answer.text }]
					: [],
		stop_reason:
			call.structuredOutput === "research" && answer.research?.pauseTurn
				? "pause_turn"
				: refused
					? "refusal"
					: answer.kind === "truncated"
						? "max_tokens"
						: "end_turn",
		stop_sequence: null,
		stop_details: refused ? { type: "refusal", category: null, explanation: null } : null,
		usage: {
			input_tokens: answer.inputTokens,
			output_tokens: answer.outputTokens,
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 0,
		},
	};
}

function anthropicModels(): unknown {
	const model = (id: string, lifecycle: string, capabilities: unknown) => ({
		type: "model",
		id,
		display_name: id,
		created_at: "2026-01-01T00:00:00Z",
		deprecated_at: lifecycle === "active" ? null : "2026-06-01T00:00:00Z",
		retires_at: null,
		lifecycle,
		line: null,
		max_input_tokens: 1_000_000,
		max_tokens: 128_000,
		capabilities,
	});
	const capable = { image_input: { supported: true }, structured_outputs: { supported: true } };
	const textOnly = { image_input: { supported: false }, structured_outputs: { supported: true } };
	const data = [
		model("mock-claude-large", "active", capable),
		model("mock-claude-small", "active", null),
		model("mock-claude-text-only", "active", textOnly),
		// Deprecated models stay callable; retired ones are not listed unless asked for.
		model("mock-claude-deprecated", "deprecated", capable),
	];
	return {
		data,
		has_more: false,
		first_id: data[0]?.id ?? null,
		last_id: data.at(-1)?.id ?? null,
	};
}

export const anthropicDialect: Dialect = {
	provider: "anthropic",
	requestIdHeader: "request-id",
	presentedKey(headers) {
		const apiKey = header(headers, "x-api-key");
		if (apiKey !== null) return { scheme: "x-api-key", key: apiKey };
		return bearerKey(headers);
	},
	authFailure(presented, serial) {
		// Echoing the rejected key is worse than the real API behaves, on purpose: a caller that
		// forwards upstream text to its own users is caught by its tests.
		const message =
			presented === null ? "x-api-key header is required" : `invalid x-api-key: ${presented.key}`;
		return anthropicError(401, message, serial);
	},
	parseCall: (body, headers) => parseAnthropicCall(body, headers),
	success: anthropicMessage,
	error: anthropicError,
	models: anthropicModels,
};

// ---------------------------------------------------------------------------------------------
// Gemini: POST /{version}/models/{model}:generateContent, GET /{version}/models
// ---------------------------------------------------------------------------------------------

const GEMINI_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"];

const GOOGLE_STATUS: Readonly<Record<number, string>> = {
	400: "INVALID_ARGUMENT",
	401: "UNAUTHENTICATED",
	403: "PERMISSION_DENIED",
	404: "NOT_FOUND",
	409: "ABORTED",
	429: "RESOURCE_EXHAUSTED",
	500: "INTERNAL",
	501: "UNIMPLEMENTED",
	503: "UNAVAILABLE",
	504: "DEADLINE_EXCEEDED",
};

function googleError(
	status: number,
	message: string,
	details: unknown[],
	extras: ErrorExtras = {},
): MockReply {
	const all = [...details];
	if (extras.retryAfterSeconds !== undefined) {
		all.push({
			"@type": "type.googleapis.com/google.rpc.RetryInfo",
			retryDelay: `${extras.retryAfterSeconds}s`,
		});
	}
	return {
		status,
		headers: retryHeaders(extras),
		body: {
			error: {
				code: status,
				message,
				status: GOOGLE_STATUS[status] ?? (status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT"),
				...(all.length === 0 ? {} : { details: all }),
			},
		},
	};
}

/** The REST reference writes fields in snake_case and the SDK sends camelCase; both are valid. */
function either(record: Record<string, unknown> | null, camel: string, snake: string): unknown {
	return record?.[camel] ?? record?.[snake];
}

function parseGeminiCall(body: unknown, pathModel: string | null): ParseResult {
	const root = asRecord(body);
	if (root === null) return fail("Invalid JSON payload received.");
	if (pathModel === null || pathModel === "") return fail("model is not specified");
	const contents = asArray(root.contents);
	if (contents.length === 0) return fail("contents is not specified", "contents");

	const tally = new ContentTally();
	for (const content of contents) {
		for (const item of asArray(asRecord(content)?.parts)) {
			const part = asRecord(item);
			const inline = asRecord(either(part, "inlineData", "inline_data"));
			if (inline !== null) {
				const image = readInlineImage(
					either(inline, "mimeType", "mime_type"),
					inline.data,
					GEMINI_IMAGE_TYPES,
				);
				if (typeof image === "string") return fail(`contents: ${image}`, "contents");
				tally.addImage(image);
			} else if (typeof part?.text === "string") {
				tally.addText(part.text);
			} else {
				return fail("contents: unsupported part", "contents");
			}
		}
	}

	const generation = asRecord(either(root, "generationConfig", "generation_config"));
	if (either(generation, "responseMimeType", "response_mime_type") !== "application/json") {
		return fail("generationConfig.responseMimeType must be application/json", "generationConfig");
	}
	const schema =
		asRecord(either(generation, "responseJsonSchema", "response_json_schema")) ??
		asRecord(either(generation, "responseSchema", "response_schema"));
	if (schema === null) {
		return fail("generationConfig.responseJsonSchema is required", "generationConfig");
	}
	const problem = schemaProblem(schema);
	if (problem !== null) {
		return fail(`generationConfig.responseJsonSchema: ${problem}`, "generationConfig");
	}

	let systemLength = 0;
	const system = asRecord(either(root, "systemInstruction", "system_instruction"));
	for (const part of asArray(system?.parts)) {
		systemLength += asString(asRecord(part)?.text)?.length ?? 0;
	}

	return {
		ok: true,
		call: {
			model: pathModel,
			schema,
			schemaName: null,
			structuredOutput: "json_schema",
			images: tally.images,
			imagesBeforeText: tally.imagesBeforeText,
			promptLength: tally.promptLength,
			systemLength,
			maxOutputTokens: positiveInteger(either(generation, "maxOutputTokens", "max_output_tokens")),
		},
	};
}

function geminiResponse(call: ParsedCall, answer: Answer, serial: number): unknown {
	const envelope = {
		usageMetadata: {
			promptTokenCount: answer.inputTokens,
			candidatesTokenCount: answer.outputTokens,
			totalTokenCount: answer.inputTokens + answer.outputTokens,
		},
		modelVersion: call.model,
		responseId: `mock-response-${serial}`,
	};
	// A blocked prompt has feedback and no candidates at all.
	if (answer.kind === "refusal") return { promptFeedback: { blockReason: "SAFETY" }, ...envelope };
	if (answer.kind === "empty") return { candidates: [], ...envelope };
	return {
		candidates: [
			{
				content: { role: "model", parts: [{ text: answer.text }] },
				finishReason: answer.kind === "truncated" ? "MAX_TOKENS" : "STOP",
				index: 0,
			},
		],
		...envelope,
	};
}

function geminiModels(): unknown {
	const model = (id: string, methods: string[]) => ({
		name: `models/${id}`,
		baseModelId: id,
		version: "001",
		displayName: id,
		description: "Model served by the mock upstream.",
		inputTokenLimit: 1_048_576,
		outputTokenLimit: 65_536,
		supportedGenerationMethods: methods,
	});
	return {
		models: [
			model("mock-gemini-large", ["generateContent", "countTokens"]),
			model("mock-gemini-small", ["generateContent", "countTokens"]),
			model("mock-gemini-embedding", ["embedContent"]),
		],
	};
}

export const geminiDialect: Dialect = {
	provider: "gemini",
	requestIdHeader: null,
	presentedKey(headers, query) {
		const apiKey = header(headers, "x-goog-api-key");
		if (apiKey !== null) return { scheme: "x-goog-api-key", key: apiKey };
		const queryKey = query.get("key");
		return queryKey === null ? null : { scheme: "query-key", key: queryKey };
	},
	authFailure(presented) {
		if (presented === null) {
			return googleError(
				403,
				"Method doesn't allow unregistered callers (callers without established identity). " +
					"Please use API Key or other form of API consumer identity to call this API.",
				[],
			);
		}
		// The real API answers a wrong key with 400, not 401. The key is echoed on purpose, see the
		// Anthropic dialect.
		return googleError(400, `API key not valid: ${presented.key}. Please pass a valid API key.`, [
			{
				"@type": "type.googleapis.com/google.rpc.ErrorInfo",
				reason: "API_KEY_INVALID",
				domain: "googleapis.com",
				metadata: { service: "generativelanguage.googleapis.com" },
			},
		]);
	},
	parseCall: (body, _headers, pathModel) => parseGeminiCall(body, pathModel),
	success: geminiResponse,
	error: (status, message, _serial, extras) => googleError(status, message, [], extras),
	models: geminiModels,
};

// ---------------------------------------------------------------------------------------------
// OpenAI: POST /v1/responses, POST /v1/chat/completions, GET /v1/models
// ---------------------------------------------------------------------------------------------

const OPENAI_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const OPENAI_SCHEMA_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** The Responses reference states `minimum: 16` for `max_output_tokens`. */
const RESPONSES_MIN_OUTPUT_TOKENS = 16;

const OPENAI_ERROR_KINDS: Readonly<Record<number, { type: string; code: string | null }>> = {
	401: { type: "invalid_request_error", code: "invalid_api_key" },
	404: { type: "invalid_request_error", code: "model_not_found" },
	429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
	500: { type: "server_error", code: "server_error" },
	503: { type: "service_unavailable_error", code: "server_is_overloaded" },
};

function openAiError(
	status: number,
	message: string,
	extras: ErrorExtras = {},
	code?: string | null,
): MockReply {
	const kind = OPENAI_ERROR_KINDS[status] ?? {
		type: status >= 500 ? "server_error" : "invalid_request_error",
		code: null,
	};
	return {
		status,
		headers: retryHeaders(extras),
		body: {
			error: {
				message,
				type: kind.type,
				param: extras.param ?? null,
				code: code === undefined ? kind.code : code,
			},
		},
	};
}

function openAiImage(url: unknown): InlineImage | string {
	const parts = splitDataUrl(url);
	if (parts === null) return "this mock accepts images as base64 data URLs only";
	return readInlineImage(parts.mediaType, parts.data, OPENAI_IMAGE_TYPES);
}

interface NamedSchema {
	name: string;
	schema: Record<string, unknown>;
}

/** The `{ name, schema, strict }` object both OpenAI endpoints use, nested differently. */
function readNamedSchema(
	holder: Record<string, unknown> | null,
	param: string,
): NamedSchema | string {
	const name = asString(holder?.name);
	if (name === null || !OPENAI_SCHEMA_NAME.test(name)) {
		return `${param}.name must be 1 to 64 letters, digits, underscores or dashes`;
	}
	const schema = asRecord(holder?.schema);
	if (schema === null) return `${param}.schema is required`;
	const problem = schemaProblem(schema);
	if (problem !== null) return `${param}.schema: ${problem}`;
	const strictRoot = schema.type === "object" && schema.additionalProperties === false;
	if (holder?.strict === true && !strictRoot) {
		return `${param}.schema: strict mode needs an object with additionalProperties false at the root`;
	}
	return { name, schema };
}

function parseResponsesCall(body: unknown): ParseResult {
	const root = asRecord(body);
	if (root === null) return fail("The request body is not a JSON object.");
	const model = asString(root.model);
	if (model === null || model === "") return fail("Missing required parameter: 'model'.", "model");

	const tally = new ContentTally();
	let systemLength = asString(root.instructions)?.length ?? 0;
	if (typeof root.input === "string") {
		tally.addText(root.input);
	} else {
		const items = asArray(root.input);
		if (items.length === 0) return fail("Missing required parameter: 'input'.", "input");
		for (const item of items) {
			const message = asRecord(item);
			const instructing = message?.role === "system" || message?.role === "developer";
			const content = message?.content;
			const parts =
				typeof content === "string" ? [{ type: "input_text", text: content }] : asArray(content);
			for (const entry of parts) {
				const part = asRecord(entry);
				if (part?.type === "input_text") {
					const text = asString(part.text) ?? "";
					if (instructing) systemLength += text.length;
					else tally.addText(text);
				} else if (part?.type === "input_image") {
					const image = openAiImage(part.image_url);
					if (typeof image === "string") return fail(`Invalid 'input': ${image}.`, "input");
					tally.addImage(image);
				} else {
					return fail("Invalid 'input': unsupported content part type.", "input");
				}
			}
		}
	}

	if (
		asRecord(asArray(root.tools)[0])?.type === "web_search" &&
		asArray(root.include).includes("web_search_call.action.sources") &&
		root.text === undefined
	) {
		return {
			ok: true,
			call: {
				model,
				schema: null,
				schemaName: null,
				structuredOutput: "research",
				images: tally.images,
				imagesBeforeText: tally.imagesBeforeText,
				promptLength: tally.promptLength,
				systemLength,
				maxOutputTokens: positiveInteger(root.max_output_tokens),
			},
		};
	}
	const format = asRecord(asRecord(root.text)?.format);
	if (format?.type !== "json_schema") {
		return fail("Missing required parameter: 'text.format' of type 'json_schema'.", "text.format");
	}
	const named = readNamedSchema(format, "text.format");
	if (typeof named === "string") return fail(`Invalid schema: ${named}.`, "text.format");

	// The limit is optional, but when it is sent the reference holds it to a minimum.
	const limit = root.max_output_tokens ?? null;
	const maxOutputTokens = positiveInteger(limit);
	if (
		limit !== null &&
		(maxOutputTokens === null || maxOutputTokens < RESPONSES_MIN_OUTPUT_TOKENS)
	) {
		return fail(
			`Invalid 'max_output_tokens': expected an integer of at least ${RESPONSES_MIN_OUTPUT_TOKENS}.`,
			"max_output_tokens",
		);
	}

	return {
		ok: true,
		call: {
			model,
			schema: named.schema,
			schemaName: named.name,
			structuredOutput: "json_schema",
			images: tally.images,
			imagesBeforeText: tally.imagesBeforeText,
			promptLength: tally.promptLength,
			systemLength,
			maxOutputTokens,
		},
	};
}

function parseChatCall(body: unknown): ParseResult {
	const root = asRecord(body);
	if (root === null) return fail("The request body is not a JSON object.");
	const model = asString(root.model);
	if (model === null || model === "") return fail("you must provide a model parameter", "model");
	const messages = asArray(root.messages);
	if (messages.length === 0) return fail("Missing required parameter: 'messages'.", "messages");

	const tally = new ContentTally();
	let systemLength = 0;
	let mentionsJson = false;
	for (const item of messages) {
		const message = asRecord(item);
		const instructing = message?.role === "system" || message?.role === "developer";
		const content = message?.content;
		const parts =
			typeof content === "string" ? [{ type: "text", text: content }] : asArray(content);
		for (const entry of parts) {
			const part = asRecord(entry);
			if (part?.type === "text") {
				const text = asString(part.text) ?? "";
				if (/json/i.test(text)) mentionsJson = true;
				if (instructing) systemLength += text.length;
				else tally.addText(text);
			} else if (part?.type === "image_url") {
				const image = openAiImage(asRecord(part.image_url)?.url);
				if (typeof image === "string") return fail(`Invalid 'messages': ${image}.`, "messages");
				tally.addImage(image);
			} else {
				return fail("Invalid 'messages': unsupported content part type.", "messages");
			}
		}
	}

	const shared = {
		model,
		images: tally.images,
		imagesBeforeText: tally.imagesBeforeText,
		promptLength: tally.promptLength,
		systemLength,
		maxOutputTokens:
			positiveInteger(root.max_completion_tokens) ?? positiveInteger(root.max_tokens),
	};
	const format = asRecord(root.response_format);
	if (format?.type === "json_object") {
		// JSON mode on the real API refuses prompts that never mention JSON.
		if (!mentionsJson) {
			return fail(
				"'messages' must contain the word 'json' in some form, to use 'response_format' of type 'json_object'.",
				"messages",
			);
		}
		return {
			ok: true,
			call: { ...shared, schema: null, schemaName: null, structuredOutput: "json_object" },
		};
	}
	if (format?.type !== "json_schema") {
		return fail(
			"Missing required parameter: 'response_format' of type 'json_schema' or 'json_object'.",
			"response_format",
		);
	}
	const named = readNamedSchema(asRecord(format.json_schema), "response_format.json_schema");
	if (typeof named === "string") return fail(`Invalid schema: ${named}.`, "response_format");
	return {
		ok: true,
		call: {
			...shared,
			schema: named.schema,
			schemaName: named.name,
			structuredOutput: "json_schema",
		},
	};
}

function responsesObject(call: ParsedCall, answer: Answer, serial: number): unknown {
	const truncated = answer.kind === "truncated";
	const content =
		answer.kind === "refusal"
			? [{ type: "refusal", refusal: REFUSAL_TEXT }]
			: [{ type: "output_text", text: answer.text, annotations: [] }];
	const output =
		answer.kind === "empty"
			? []
			: [
					// Reasoning models put a reasoning item ahead of the message; readers must skip it.
					{ type: "reasoning", id: `rs_mock_${serial}`, summary: [] },
					{
						type: "message",
						id: `msg_mock_${serial}`,
						status: truncated ? "incomplete" : "completed",
						role: "assistant",
						content,
					},
				];
	return {
		id: `resp_mock_${serial}`,
		object: "response",
		created_at: Math.floor(Date.now() / 1000),
		status: truncated ? "incomplete" : "completed",
		error: null,
		incomplete_details: truncated ? { reason: "max_output_tokens" } : null,
		model: call.model,
		output:
			call.structuredOutput === "research" && answer.kind !== "empty" && answer.kind !== "refusal"
				? (answer.research?.output ?? searchOutput())
				: output,
		usage: {
			input_tokens: answer.inputTokens,
			input_tokens_details: { cached_tokens: 0 },
			output_tokens: answer.outputTokens,
			output_tokens_details: { reasoning_tokens: 0 },
			total_tokens: answer.inputTokens + answer.outputTokens,
		},
	};
}

function chatCompletion(call: ParsedCall, answer: Answer, serial: number): unknown {
	const refused = answer.kind === "refusal";
	const choices =
		answer.kind === "empty"
			? []
			: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: refused ? null : answer.text,
							refusal: refused ? REFUSAL_TEXT : null,
						},
						finish_reason: answer.kind === "truncated" ? "length" : "stop",
					},
				];
	return {
		id: `chatcmpl-mock-${serial}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: call.model,
		choices,
		usage: {
			prompt_tokens: answer.inputTokens,
			completion_tokens: answer.outputTokens,
			total_tokens: answer.inputTokens + answer.outputTokens,
		},
	};
}

function openAiModels(): unknown {
	const model = (id: string) => ({
		id,
		object: "model",
		created: 1_767_225_600,
		owned_by: "mock-upstream",
	});
	const data = [model("mock-gpt-large"), model("mock-gpt-small"), model("mock-embedding")];
	return {
		object: "list",
		data,
		first_id: data[0]?.id ?? null,
		last_id: data.at(-1)?.id ?? null,
		has_more: false,
	};
}

function openAiDialect(
	provider: "openai" | "openai-compatible",
	parse: (body: unknown) => ParseResult,
	success: Dialect["success"],
): Dialect {
	return {
		provider,
		requestIdHeader: "x-request-id",
		presentedKey: (headers) => bearerKey(headers),
		authFailure(presented) {
			if (presented === null) {
				return openAiError(
					401,
					"You didn't provide an API key. You need to provide your API key in an Authorization header using Bearer auth.",
					{},
					null,
				);
			}
			// The key is echoed on purpose, see the Anthropic dialect.
			return openAiError(401, `Incorrect API key provided: ${presented.key}.`);
		},
		parseCall: (body) => parse(body),
		success,
		error: (status, message, _serial, extras) => openAiError(status, message, extras),
		models: openAiModels,
	};
}

/** The Responses API, which is what the OpenAI adapter calls. */
export const openAiResponsesDialect = openAiDialect("openai", parseResponsesCall, responsesObject);

/** Chat Completions, the endpoint every OpenAI-compatible server offers. */
export const openAiChatDialect = openAiDialect("openai-compatible", parseChatCall, chatCompletion);
