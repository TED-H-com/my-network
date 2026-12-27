import { networkInterfaces } from "node:os";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "../../src/shared/errors.ts";
import {
	MAX_BODY_BYTES,
	MOCK_API_KEY,
	MOCK_BODIES,
	type MockProvider,
	type MockUpstream,
	startMockUpstream,
	stepProblem,
} from "./server.ts";
import {
	dig,
	held,
	rejection,
	SAMPLE_MINIMAL,
	SAMPLE_SCHEMA,
	SAMPLE_VALUE,
	type TestImage,
	testImage,
	waitFor,
} from "./testkit.ts";

const WRONG_KEY = "wrong-key-7c1e55d0";
const PROMPT = "Read the card and answer as JSON.";
const SYSTEM = "You transcribe business cards.";
/** The sample schema the way an adapter has to send it: without the root `$schema`. */
const { $schema: _dialect, ...SCHEMA } = SAMPLE_SCHEMA;
const PROMPT_TOKENS = Math.ceil((PROMPT.length + SYSTEM.length) / 4);

let mock: MockUpstream;
let jpeg: TestImage;
let png: TestImage;
let webp: TestImage;

beforeAll(async () => {
	mock = await startMockUpstream();
	[jpeg, png, webp] = await Promise.all([
		testImage("image/jpeg"),
		testImage("image/png"),
		testImage("image/webp"),
	]);
});

afterAll(async () => {
	await mock.close();
});

beforeEach(() => {
	mock.control.reset();
});

interface Reply {
	status: number;
	headers: Headers;
	body: unknown;
}

interface SendOptions {
	method?: string;
	headers?: Record<string, string>;
	json?: unknown;
	raw?: string | Buffer;
	signal?: AbortSignal;
	/** Another mock than the shared one. */
	origin?: string;
}

async function send(path: string, options: SendOptions = {}): Promise<Reply> {
	const payload =
		options.raw ?? (options.json === undefined ? undefined : JSON.stringify(options.json));
	const init: RequestInit = {
		method: options.method ?? (payload === undefined ? "GET" : "POST"),
		headers: {
			...(payload === undefined ? {} : { "content-type": "application/json" }),
			...options.headers,
		},
	};
	if (payload !== undefined) init.body = payload;
	if (options.signal !== undefined) init.signal = options.signal;
	const response = await fetch(`${options.origin ?? mock.url}${path}`, init);
	const text = await response.text();
	return {
		status: response.status,
		headers: response.headers,
		body: text === "" ? null : JSON.parse(text),
	};
}

/** What a model call contains; every endpoint below builds its own wire format from it. */
interface CallShape {
	prompt?: string;
	system?: string;
	images?: TestImage[];
	schema?: Record<string, unknown>;
	textFirst?: boolean;
	maxTokens?: number;
	/** Sent in place of each image's real base64 payload. */
	imageData?: string;
	/** Sent in place of each image's real media type. */
	imageMime?: string;
}

interface Endpoint {
	name: string;
	provider: MockProvider;
	path: string;
	model: string;
	schemaName: string | null;
	/** Request headers carrying `key`, or no key at all for null. */
	headers(key?: string | null): Record<string, string>;
	body(shape?: CallShape): Record<string, unknown>;
	/** The same call with its schema taken out. */
	withoutSchema(body: Record<string, unknown>): Record<string, unknown>;
	/** Where a success body holds the answer text. */
	text(body: unknown): unknown;
	usage(body: unknown): { inputTokens: unknown; outputTokens: unknown };
	errorKind(body: unknown): unknown;
	kinds: { badRequest: string; notFound: string; rateLimited: string; server: string };
	wrongKey: { status: number; kind: string };
	noKey: { status: number; kind: string };
	truncated(body: unknown): boolean;
	refused(body: unknown): boolean;
	empty(body: unknown): boolean;
}

function base64(image: TestImage, shape: CallShape): string {
	return shape.imageData ?? Buffer.from(image.bytes).toString("base64");
}

function dataUrl(image: TestImage, shape: CallShape): string {
	return `data:${shape.imageMime ?? image.mime};base64,${base64(image, shape)}`;
}

function ordered(images: unknown[], text: unknown, textFirst: boolean | undefined): unknown[] {
	return textFirst === true ? [text, ...images] : [...images, text];
}

const ANTHROPIC: Endpoint = {
	name: "Anthropic Messages",
	provider: "anthropic",
	path: "/v1/messages",
	model: "mock-claude-large",
	schemaName: null,
	headers: (key = MOCK_API_KEY) => ({
		"anthropic-version": "2026-10-21",
		...(key === null ? {} : { "x-api-key": key }),
	}),
	body: (shape = {}) => ({
		model: "mock-claude-large",
		max_tokens: shape.maxTokens ?? 256,
		system: shape.system ?? SYSTEM,
		messages: [
			{
				role: "user",
				content: ordered(
					(shape.images ?? []).map((image) => ({
						type: "image",
						source: {
							type: "base64",
							media_type: shape.imageMime ?? image.mime,
							data: base64(image, shape),
						},
					})),
					{ type: "text", text: shape.prompt ?? PROMPT },
					shape.textFirst,
				),
			},
		],
		output_config: { format: { type: "json_schema", schema: shape.schema ?? SCHEMA } },
	}),
	withoutSchema: ({ output_config: _removed, ...rest }) => rest,
	text: (body) => dig(body, "content", 0, "text"),
	usage: (body) => ({
		inputTokens: dig(body, "usage", "input_tokens"),
		outputTokens: dig(body, "usage", "output_tokens"),
	}),
	errorKind: (body) => dig(body, "error", "type"),
	kinds: {
		badRequest: "invalid_request_error",
		notFound: "not_found_error",
		rateLimited: "rate_limit_error",
		server: "api_error",
	},
	wrongKey: { status: 401, kind: "authentication_error" },
	noKey: { status: 401, kind: "authentication_error" },
	truncated: (body) => dig(body, "stop_reason") === "max_tokens",
	refused: (body) => dig(body, "stop_reason") === "refusal" && dig(body, "content", "length") === 0,
	empty: (body) => dig(body, "stop_reason") === "end_turn" && dig(body, "content", "length") === 0,
};

const GEMINI: Endpoint = {
	name: "Gemini generateContent",
	provider: "gemini",
	path: "/v1/models/mock-gemini-large:generateContent",
	model: "mock-gemini-large",
	schemaName: null,
	headers: (key = MOCK_API_KEY) => (key === null ? {} : { "x-goog-api-key": key }),
	body: (shape = {}) => ({
		contents: [
			{
				role: "user",
				parts: ordered(
					(shape.images ?? []).map((image) => ({
						inlineData: { mimeType: shape.imageMime ?? image.mime, data: base64(image, shape) },
					})),
					{ text: shape.prompt ?? PROMPT },
					shape.textFirst,
				),
			},
		],
		systemInstruction: { role: "user", parts: [{ text: shape.system ?? SYSTEM }] },
		generationConfig: {
			maxOutputTokens: shape.maxTokens ?? 256,
			responseMimeType: "application/json",
			responseJsonSchema: shape.schema ?? SCHEMA,
		},
	}),
	withoutSchema: (body) => ({
		...body,
		generationConfig: { responseMimeType: "application/json" },
	}),
	text: (body) => dig(body, "candidates", 0, "content", "parts", 0, "text"),
	usage: (body) => ({
		inputTokens: dig(body, "usageMetadata", "promptTokenCount"),
		outputTokens: dig(body, "usageMetadata", "candidatesTokenCount"),
	}),
	errorKind: (body) => dig(body, "error", "status"),
	kinds: {
		badRequest: "INVALID_ARGUMENT",
		notFound: "NOT_FOUND",
		rateLimited: "RESOURCE_EXHAUSTED",
		server: "INTERNAL",
	},
	wrongKey: { status: 400, kind: "INVALID_ARGUMENT" },
	noKey: { status: 403, kind: "PERMISSION_DENIED" },
	truncated: (body) => dig(body, "candidates", 0, "finishReason") === "MAX_TOKENS",
	refused: (body) =>
		dig(body, "promptFeedback", "blockReason") === "SAFETY" &&
		dig(body, "candidates") === undefined,
	empty: (body) => dig(body, "candidates", "length") === 0,
};

const OPENAI_KINDS = {
	badRequest: "invalid_request_error",
	notFound: "invalid_request_error",
	rateLimited: "rate_limit_error",
	server: "server_error",
};

const RESPONSES: Endpoint = {
	name: "OpenAI Responses",
	provider: "openai",
	path: "/v1/responses",
	model: "mock-gpt-large",
	schemaName: "sample",
	headers: (key = MOCK_API_KEY) => (key === null ? {} : { authorization: `Bearer ${key}` }),
	body: (shape = {}) => ({
		model: "mock-gpt-large",
		instructions: shape.system ?? SYSTEM,
		input: [
			{
				role: "user",
				content: ordered(
					(shape.images ?? []).map((image) => ({
						type: "input_image",
						image_url: dataUrl(image, shape),
						detail: "high",
					})),
					{ type: "input_text", text: shape.prompt ?? PROMPT },
					shape.textFirst,
				),
			},
		],
		text: {
			format: { type: "json_schema", name: "sample", schema: shape.schema ?? SCHEMA, strict: true },
		},
		max_output_tokens: shape.maxTokens ?? 256,
		store: false,
	}),
	withoutSchema: ({ text: _removed, ...rest }) => rest,
	// The message follows a reasoning item.
	text: (body) => dig(body, "output", 1, "content", 0, "text"),
	usage: (body) => ({
		inputTokens: dig(body, "usage", "input_tokens"),
		outputTokens: dig(body, "usage", "output_tokens"),
	}),
	errorKind: (body) => dig(body, "error", "type"),
	kinds: OPENAI_KINDS,
	wrongKey: { status: 401, kind: "invalid_request_error" },
	noKey: { status: 401, kind: "invalid_request_error" },
	truncated: (body) =>
		dig(body, "status") === "incomplete" &&
		dig(body, "incomplete_details", "reason") === "max_output_tokens",
	refused: (body) => dig(body, "output", 1, "content", 0, "type") === "refusal",
	empty: (body) => dig(body, "status") === "completed" && dig(body, "output", "length") === 0,
};

const CHAT: Endpoint = {
	name: "OpenAI-compatible Chat Completions",
	provider: "openai-compatible",
	path: "/v1/chat/completions",
	model: "mock-gpt-small",
	schemaName: "sample",
	headers: (key = MOCK_API_KEY) => (key === null ? {} : { authorization: `Bearer ${key}` }),
	body: (shape = {}) => ({
		model: "mock-gpt-small",
		messages: [
			{ role: "system", content: shape.system ?? SYSTEM },
			{
				role: "user",
				content: ordered(
					(shape.images ?? []).map((image) => ({
						type: "image_url",
						image_url: { url: dataUrl(image, shape) },
					})),
					{ type: "text", text: shape.prompt ?? PROMPT },
					shape.textFirst,
				),
			},
		],
		response_format: {
			type: "json_schema",
			json_schema: { name: "sample", schema: shape.schema ?? SCHEMA, strict: true },
		},
		max_tokens: shape.maxTokens ?? 256,
	}),
	withoutSchema: ({ response_format: _removed, ...rest }) => rest,
	text: (body) => dig(body, "choices", 0, "message", "content"),
	usage: (body) => ({
		inputTokens: dig(body, "usage", "prompt_tokens"),
		outputTokens: dig(body, "usage", "completion_tokens"),
	}),
	errorKind: (body) => dig(body, "error", "type"),
	kinds: OPENAI_KINDS,
	wrongKey: { status: 401, kind: "invalid_request_error" },
	noKey: { status: 401, kind: "invalid_request_error" },
	truncated: (body) => dig(body, "choices", 0, "finish_reason") === "length",
	refused: (body) =>
		typeof dig(body, "choices", 0, "message", "refusal") === "string" &&
		dig(body, "choices", 0, "message", "content") === null,
	empty: (body) => dig(body, "choices", "length") === 0,
};

const ENDPOINTS = [ANTHROPIC, GEMINI, RESPONSES, CHAT];

function call(endpoint: Endpoint, shape: CallShape = {}, key: string | null = MOCK_API_KEY) {
	return send(endpoint.path, { headers: endpoint.headers(key), json: endpoint.body(shape) });
}

/** The answer text of a success body. */
function textOf(endpoint: Endpoint, reply: Reply): string {
	const text = endpoint.text(reply.body);
	if (typeof text !== "string") {
		throw new Error(`No answer text in HTTP ${reply.status}: ${JSON.stringify(reply.body)}`);
	}
	return text;
}

function messageOf(reply: Reply): unknown {
	return dig(reply.body, "error", "message");
}

describe.each(ENDPOINTS)("$name", (endpoint) => {
	it("answers with the smallest value that fits the requested schema", async () => {
		const reply = await call(endpoint);
		expect(reply.status).toBe(200);
		expect(reply.headers.get("content-type")).toBe("application/json");
		expect(JSON.parse(textOf(endpoint, reply))).toEqual(SAMPLE_MINIMAL);
	});

	it("records what the call asked for, and never the key", async () => {
		const reply = await call(endpoint, { maxTokens: 321 });
		expect(mock.control.requests).toHaveLength(1);
		const [record] = mock.control.requests;
		expect(record).toMatchObject({
			provider: endpoint.provider,
			operation: "generate",
			method: "POST",
			path: endpoint.path,
			model: endpoint.model,
			schemaName: endpoint.schemaName,
			structuredOutput: "json_schema",
			imageCount: 0,
			imageBytes: [],
			imageMediaTypes: [],
			imagesBeforeText: true,
			promptLength: PROMPT.length,
			systemLength: SYSTEM.length,
			maxOutputTokens: 321,
			authValid: true,
			responseStatus: 200,
			abandoned: false,
		});
		expect(record?.usage).toEqual({
			inputTokens: PROMPT_TOKENS,
			outputTokens: Math.ceil(JSON.stringify(SAMPLE_MINIMAL).length / 4),
		});
		expect(endpoint.usage(reply.body)).toEqual(record?.usage);
		expect(JSON.stringify(mock.control.requests)).not.toContain(MOCK_API_KEY);
	});

	it("counts and measures inline images", async () => {
		const images = [jpeg, png, webp];
		const reply = await call(endpoint, { images });
		expect(reply.status).toBe(200);
		const [record] = mock.control.requests;
		expect(record).toMatchObject({
			imageCount: 3,
			imageBytes: images.map((image) => image.bytes.byteLength),
			imageMediaTypes: ["image/jpeg", "image/png", "image/webp"],
			imagesBeforeText: true,
		});
		expect(record?.usage?.inputTokens).toBe(PROMPT_TOKENS + 3 * 85);
	});

	it("notices text sent ahead of an image", async () => {
		const reply = await call(endpoint, { images: [jpeg], textFirst: true });
		expect(reply.status).toBe(200);
		expect(mock.control.requests[0]).toMatchObject({ imageCount: 1, imagesBeforeText: false });
	});

	it("answers with a scripted value, then goes back to the default", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		expect(JSON.parse(textOf(endpoint, await call(endpoint)))).toEqual(SAMPLE_VALUE);
		expect(JSON.parse(textOf(endpoint, await call(endpoint)))).toEqual(SAMPLE_MINIMAL);
	});

	it("answers with defaultValue when one is set, and a scripted value wins over it", async () => {
		mock.control.defaultValue = { preset: true };
		mock.control.enqueue({ value: SAMPLE_VALUE });
		expect(JSON.parse(textOf(endpoint, await call(endpoint)))).toEqual(SAMPLE_VALUE);
		expect(JSON.parse(textOf(endpoint, await call(endpoint)))).toEqual({ preset: true });
		mock.control.reset();
		expect(mock.control.defaultValue).toBeUndefined();
		expect(JSON.parse(textOf(endpoint, await call(endpoint)))).toEqual(SAMPLE_MINIMAL);
	});

	it.each([
		[429, "rateLimited"],
		[500, "server"],
		[404, "notFound"],
		[400, "badRequest"],
	] as const)(
		"fails with a scripted HTTP %i in the provider's error format",
		async (status, kind) => {
			mock.control.enqueue({ status });
			const reply = await call(endpoint);
			expect(reply.status).toBe(status);
			expect(endpoint.errorKind(reply.body)).toBe(endpoint.kinds[kind]);
			expect(messageOf(reply)).toBe(`Scripted failure with HTTP ${status}.`);
			expect(reply.headers.get("retry-after")).toBeNull();
			expect(mock.control.requests[0]).toMatchObject({ responseStatus: status, usage: null });
		},
	);

	it("sends Retry-After with a scripted failure, zero included", async () => {
		mock.control.enqueue(
			{ status: 429, retryAfterSeconds: 7 },
			{ status: 503, retryAfterSeconds: 0 },
		);
		expect((await call(endpoint)).headers.get("retry-after")).toBe("7");
		const second = await call(endpoint);
		expect(second.status).toBe(503);
		expect(second.headers.get("retry-after")).toBe("0");
	});

	it("answers in prose for a malformed body", async () => {
		mock.control.enqueue({ body: "malformed" });
		const reply = await call(endpoint);
		expect(reply.status).toBe(200);
		const text = textOf(endpoint, reply);
		expect(text.length).toBeGreaterThan(0);
		expect(() => JSON.parse(text)).toThrow(SyntaxError);
	});

	it("cuts the answer short for a truncated body and marks it the provider's way", async () => {
		mock.control.enqueue({ body: "truncated", value: SAMPLE_VALUE });
		const reply = await call(endpoint);
		expect(reply.status).toBe(200);
		expect(endpoint.truncated(reply.body)).toBe(true);
		const text = textOf(endpoint, reply);
		const whole = JSON.stringify(SAMPLE_VALUE);
		expect(whole.startsWith(text)).toBe(true);
		expect(text.length).toBeLessThan(whole.length);
		expect(() => JSON.parse(text)).toThrow(SyntaxError);
	});

	it("declines the provider's way for a refusal body", async () => {
		mock.control.enqueue({ body: "refusal" });
		const reply = await call(endpoint);
		expect(reply.status).toBe(200);
		expect(endpoint.refused(reply.body)).toBe(true);
		expect(endpoint.truncated(reply.body)).toBe(false);
	});

	it("answers without any content for an empty body", async () => {
		mock.control.enqueue({ body: "empty" });
		const reply = await call(endpoint);
		expect(reply.status).toBe(200);
		expect(endpoint.empty(reply.body)).toBe(true);
		expect(endpoint.refused(reply.body)).toBe(false);
	});

	it("marks an ordinary answer as neither truncated, refused nor empty", async () => {
		const reply = await call(endpoint);
		expect(endpoint.truncated(reply.body)).toBe(false);
		expect(endpoint.refused(reply.body)).toBe(false);
		expect(endpoint.empty(reply.body)).toBe(false);
	});

	it("turns schema-constrained calls away for rejectJsonSchema", async () => {
		mock.control.enqueue({ rejectJsonSchema: true });
		const reply = await call(endpoint);
		expect(reply.status).toBe(400);
		expect(endpoint.errorKind(reply.body)).toBe(endpoint.kinds.badRequest);
		expect(messageOf(reply)).toContain("json_schema");
		// The step is spent; the next call is answered as usual.
		expect((await call(endpoint)).status).toBe(200);
	});

	it("answers a wrong key the way the provider does and keeps it out of the record", async () => {
		const reply = await call(endpoint, {}, WRONG_KEY);
		expect(reply.status).toBe(endpoint.wrongKey.status);
		expect(endpoint.errorKind(reply.body)).toBe(endpoint.wrongKey.kind);
		// The rejected key is echoed on purpose, so that adapters are tested against a leak.
		expect(messageOf(reply)).toContain(WRONG_KEY);
		expect(mock.control.requests[0]).toMatchObject({
			operation: "generate",
			authValid: false,
			usage: null,
			responseStatus: endpoint.wrongKey.status,
		});
		expect(mock.control.requests[0]?.authScheme).not.toBeNull();
		expect(JSON.stringify(mock.control.requests)).not.toContain(WRONG_KEY);
	});

	it("answers a missing key the way the provider does", async () => {
		const reply = await call(endpoint, {}, null);
		expect(reply.status).toBe(endpoint.noKey.status);
		expect(endpoint.errorKind(reply.body)).toBe(endpoint.noKey.kind);
		expect(mock.control.requests[0]).toMatchObject({ authScheme: null, authValid: false });
	});

	it("checks the key before it looks at the request", async () => {
		const reply = await send(endpoint.path, { headers: endpoint.headers(WRONG_KEY), json: {} });
		expect(reply.status).toBe(endpoint.wrongKey.status);
		expect(endpoint.errorKind(reply.body)).toBe(endpoint.wrongKey.kind);
	});

	it("turns away a call without a schema", async () => {
		const reply = await send(endpoint.path, {
			headers: endpoint.headers(),
			json: endpoint.withoutSchema(endpoint.body()),
		});
		expect(reply.status).toBe(400);
		expect(endpoint.errorKind(reply.body)).toBe(endpoint.kinds.badRequest);
		expect(mock.control.requests[0]).toMatchObject({ responseStatus: 400, usage: null });
	});

	it("turns away a schema that still carries $schema", async () => {
		const reply = await call(endpoint, { schema: SAMPLE_SCHEMA });
		expect(reply.status).toBe(400);
		expect(messageOf(reply)).toContain("'$schema'");
	});

	it("turns away an image that is not base64", async () => {
		const reply = await call(endpoint, { images: [jpeg], imageData: "@@not-base64@@" });
		expect(reply.status).toBe(400);
		expect(endpoint.errorKind(reply.body)).toBe(endpoint.kinds.badRequest);
		expect(messageOf(reply)).toContain("image data is not valid base64");
	});

	it("turns away an image whose media type is wrong", async () => {
		const mislabelled = await call(endpoint, { images: [png], imageMime: "image/jpeg" });
		expect(mislabelled.status).toBe(400);
		expect(messageOf(mislabelled)).toContain(
			"image data is image/png but the media type says image/jpeg",
		);
		const unsupported = await call(endpoint, { images: [png], imageMime: "image/bmp" });
		expect(unsupported.status).toBe(400);
		expect(messageOf(unsupported)).toContain("unsupported image media type");
	});

	it("turns away a body that is not JSON, or not a JSON object", async () => {
		const broken = await send(endpoint.path, { headers: endpoint.headers(), raw: "{not json" });
		expect(broken.status).toBe(400);
		expect(endpoint.errorKind(broken.body)).toBe(endpoint.kinds.badRequest);
		const list = await send(endpoint.path, { headers: endpoint.headers(), json: [1, 2] });
		expect(list.status).toBe(400);
		expect(mock.control.requests.map((record) => record.model)).toEqual([null, null]);
	});

	it("leaves the script alone when it turns a call away itself", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		expect((await call(endpoint, {}, WRONG_KEY)).status).toBe(endpoint.wrongKey.status);
		expect((await call(endpoint, { schema: SAMPLE_SCHEMA })).status).toBe(400);
		expect(JSON.parse(textOf(endpoint, await call(endpoint)))).toEqual(SAMPLE_VALUE);
	});
});

describe("Anthropic dialect", () => {
	it("accepts the key as x-api-key or as a bearer token", async () => {
		await call(ANTHROPIC);
		const bearer = await send(ANTHROPIC.path, {
			headers: { "anthropic-version": "2026-10-21", authorization: `Bearer ${MOCK_API_KEY}` },
			json: ANTHROPIC.body(),
		});
		expect(bearer.status).toBe(200);
		expect(mock.control.requests.map((record) => record.authScheme)).toEqual([
			"x-api-key",
			"bearer",
		]);
	});

	it("requires the anthropic-version header", async () => {
		const reply = await send(ANTHROPIC.path, {
			headers: { "x-api-key": MOCK_API_KEY },
			json: ANTHROPIC.body(),
		});
		expect(reply.status).toBe(400);
		expect(messageOf(reply)).toBe("anthropic-version: header is required");
	});

	it("requires a model and a positive max_tokens", async () => {
		const { model: _model, ...noModel } = ANTHROPIC.body();
		const first = await send(ANTHROPIC.path, { headers: ANTHROPIC.headers(), json: noModel });
		expect(first.status).toBe(400);
		expect(messageOf(first)).toBe("model: Field required");
		for (const maxTokens of [0, 1.5, "256"]) {
			const reply = await send(ANTHROPIC.path, {
				headers: ANTHROPIC.headers(),
				json: { ...ANTHROPIC.body(), max_tokens: maxTokens },
			});
			expect(reply.status).toBe(400);
			expect(messageOf(reply)).toBe("max_tokens: Field required");
		}
	});

	it("rejects sampling parameters from API version 2026-10-21 on, and not before", async () => {
		for (const field of ["temperature", "top_p", "top_k"]) {
			const reply = await send(ANTHROPIC.path, {
				headers: ANTHROPIC.headers(),
				json: { ...ANTHROPIC.body(), [field]: 1 },
			});
			expect(reply.status).toBe(400);
			expect(messageOf(reply)).toBe(`${field}: not supported on this API version`);
		}
		const older = await send(ANTHROPIC.path, {
			headers: { ...ANTHROPIC.headers(), "anthropic-version": "2023-06-01" },
			json: { ...ANTHROPIC.body(), temperature: 0 },
		});
		expect(older.status).toBe(200);
	});

	it("takes fallbacks only together with a known version of its beta", async () => {
		const body = { ...ANTHROPIC.body(), fallbacks: "default" };
		const bare = await send(ANTHROPIC.path, { headers: ANTHROPIC.headers(), json: body });
		expect(bare.status).toBe(400);
		expect(messageOf(bare)).toBe("fallbacks: Extra inputs are not permitted");

		const unknown = await send(ANTHROPIC.path, {
			headers: { ...ANTHROPIC.headers(), "anthropic-beta": "server-side-fallback-2025-01-01" },
			json: body,
		});
		expect(unknown.status).toBe(400);
		expect(messageOf(unknown)).toBe("anthropic-beta: unknown server-side-fallback version");

		const accepted = await send(ANTHROPIC.path, {
			headers: {
				...ANTHROPIC.headers(),
				"anthropic-beta": "server-side-fallback-2026-07-01, another-beta-2026-01-01",
			},
			json: body,
		});
		expect(accepted.status).toBe(200);
		expect(mock.control.requests.map((record) => record.betas)).toEqual([
			[],
			["server-side-fallback-2025-01-01"],
			["server-side-fallback-2026-07-01", "another-beta-2026-01-01"],
		]);
	});

	it("accepts string content and a system prompt given as blocks", async () => {
		const reply = await send(ANTHROPIC.path, {
			headers: ANTHROPIC.headers(),
			json: {
				...ANTHROPIC.body(),
				system: [
					{ type: "text", text: "First rule." },
					{ type: "text", text: "Second rule." },
				],
				messages: [{ role: "user", content: "Plain question." }],
			},
		});
		expect(reply.status).toBe(200);
		expect(mock.control.requests[0]).toMatchObject({
			promptLength: "Plain question.".length,
			systemLength: "First rule.".length + "Second rule.".length,
		});
	});

	it("counts no system text when the call has none", async () => {
		const { system: _system, ...body } = ANTHROPIC.body();
		expect((await send(ANTHROPIC.path, { headers: ANTHROPIC.headers(), json: body })).status).toBe(
			200,
		);
		expect(mock.control.requests[0]?.systemLength).toBe(0);
	});

	it("rejects empty messages, empty text, URL images and unknown blocks", async () => {
		const cases: [unknown, string][] = [
			[[], "messages: at least one message is required"],
			[[{ role: "user", content: [] }], "messages: content must not be empty"],
			[
				[{ role: "user", content: [{ type: "text", text: "" }] }],
				"messages: text content blocks must be non-empty",
			],
			[
				[
					{
						role: "user",
						content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }],
					},
				],
				"messages: this mock accepts base64 image sources only",
			],
			[
				[{ role: "user", content: [{ type: "document", source: {} }] }],
				"messages: unsupported content block type",
			],
		];
		for (const [messages, expected] of cases) {
			const reply = await send(ANTHROPIC.path, {
				headers: ANTHROPIC.headers(),
				json: { ...ANTHROPIC.body(), messages },
			});
			expect(reply.status).toBe(400);
			expect(messageOf(reply)).toBe(expected);
		}
	});

	it("puts the request id in a header, and in error bodies as well", async () => {
		mock.control.enqueue({}, { status: 500 });
		const ok = await call(ANTHROPIC);
		expect(ok.headers.get("request-id")).toBe("req_mock_1");
		expect(dig(ok.body, "id")).toBe("msg_mock_1");
		const failed = await call(ANTHROPIC);
		expect(failed.headers.get("request-id")).toBe("req_mock_2");
		expect(failed.body).toEqual({
			type: "error",
			error: { type: "api_error", message: "Scripted failure with HTTP 500." },
			request_id: "req_mock_2",
		});
	});

	it("names the error type for each status the API documents", async () => {
		const expected: [number, string][] = [
			[402, "billing_error"],
			[403, "permission_error"],
			[409, "conflict_error"],
			[413, "request_too_large"],
			[504, "timeout_error"],
			[529, "overloaded_error"],
			[418, "invalid_request_error"],
			[502, "api_error"],
		];
		for (const [status, type] of expected) {
			mock.control.enqueue({ status });
			const reply = await call(ANTHROPIC);
			expect(reply.status).toBe(status);
			expect(ANTHROPIC.errorKind(reply.body)).toBe(type);
		}
	});

	it("answers in the shape of a message", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		const reply = await call(ANTHROPIC, { images: [jpeg] });
		expect(reply.body).toEqual({
			id: "msg_mock_1",
			type: "message",
			role: "assistant",
			model: "mock-claude-large",
			content: [{ type: "text", text: JSON.stringify(SAMPLE_VALUE) }],
			stop_reason: "end_turn",
			stop_sequence: null,
			stop_details: null,
			usage: {
				input_tokens: PROMPT_TOKENS + 85,
				output_tokens: Math.ceil(JSON.stringify(SAMPLE_VALUE).length / 4),
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: 0,
			},
		});
	});
});

describe("Gemini dialect", () => {
	it("accepts the key as a header or in the query, and records the path without it", async () => {
		await call(GEMINI);
		const viaQuery = await send(`${GEMINI.path}?key=${MOCK_API_KEY}`, { json: GEMINI.body() });
		expect(viaQuery.status).toBe(200);
		const wrong = await send(`${GEMINI.path}?key=${WRONG_KEY}`, { json: GEMINI.body() });
		expect(wrong.status).toBe(400);
		expect(mock.control.requests.map((record) => record.authScheme)).toEqual([
			"x-goog-api-key",
			"query-key",
			"query-key",
		]);
		expect(mock.control.requests.map((record) => record.path)).toEqual([
			GEMINI.path,
			GEMINI.path,
			GEMINI.path,
		]);
		const records = JSON.stringify(mock.control.requests);
		expect(records).not.toContain(WRONG_KEY);
		expect(records).not.toContain(MOCK_API_KEY);
	});

	it("explains a wrong key with ErrorInfo and a missing one as an unregistered caller", async () => {
		const wrong = await call(GEMINI, {}, WRONG_KEY);
		expect(wrong.body).toEqual({
			error: {
				code: 400,
				message: `API key not valid: ${WRONG_KEY}. Please pass a valid API key.`,
				status: "INVALID_ARGUMENT",
				details: [
					{
						"@type": "type.googleapis.com/google.rpc.ErrorInfo",
						reason: "API_KEY_INVALID",
						domain: "googleapis.com",
						metadata: { service: "generativelanguage.googleapis.com" },
					},
				],
			},
		});
		const missing = await call(GEMINI, {}, null);
		expect(dig(missing.body, "error", "code")).toBe(403);
		expect(dig(missing.body, "error", "details")).toBeUndefined();
	});

	it.each(["v1", "v1beta", "v1alpha"])("answers on the %s path", async (version) => {
		const path = `/${version}/models/mock-gemini-small:generateContent`;
		const reply = await send(path, { headers: GEMINI.headers(), json: GEMINI.body() });
		expect(reply.status).toBe(200);
		expect(mock.control.requests[0]).toMatchObject({
			provider: "gemini",
			path,
			model: "mock-gemini-small",
		});
		expect(dig(reply.body, "modelVersion")).toBe("mock-gemini-small");
	});

	it("decodes the model id in the path", async () => {
		const reply = await send("/v1/models/tuned%2Dcard%20reader:generateContent", {
			headers: GEMINI.headers(),
			json: GEMINI.body(),
		});
		expect(reply.status).toBe(200);
		expect(mock.control.requests[0]?.model).toBe("tuned-card reader");
	});

	it("accepts the snake_case field names of the REST reference", async () => {
		const reply = await send(GEMINI.path, {
			headers: GEMINI.headers(),
			json: {
				contents: [
					{
						parts: [
							{
								inline_data: {
									mime_type: "image/png",
									data: Buffer.from(png.bytes).toString("base64"),
								},
							},
							{ text: PROMPT },
						],
					},
				],
				system_instruction: { parts: [{ text: SYSTEM }] },
				generation_config: {
					max_output_tokens: 99,
					response_mime_type: "application/json",
					response_json_schema: SCHEMA,
				},
			},
		});
		expect(reply.status).toBe(200);
		expect(JSON.parse(textOf(GEMINI, reply))).toEqual(SAMPLE_MINIMAL);
		expect(mock.control.requests[0]).toMatchObject({
			imageCount: 1,
			imageMediaTypes: ["image/png"],
			promptLength: PROMPT.length,
			systemLength: SYSTEM.length,
			maxOutputTokens: 99,
		});
	});

	it("accepts responseSchema in place of responseJsonSchema", async () => {
		const reply = await send(GEMINI.path, {
			headers: GEMINI.headers(),
			json: {
				...GEMINI.body(),
				generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA },
			},
		});
		expect(reply.status).toBe(200);
		expect(JSON.parse(textOf(GEMINI, reply))).toEqual(SAMPLE_MINIMAL);
		expect(mock.control.requests[0]?.maxOutputTokens).toBeNull();
	});

	it("requires the JSON response type, contents, and parts it understands", async () => {
		const cases: [Record<string, unknown>, string][] = [
			[
				{ generationConfig: { responseJsonSchema: SCHEMA } },
				"generationConfig.responseMimeType must be application/json",
			],
			[{ contents: [] }, "contents is not specified"],
			[
				{ contents: [{ parts: [{ fileData: { fileUri: "gs://bucket/card.png" } }] }] },
				"contents: unsupported part",
			],
		];
		for (const [override, expected] of cases) {
			const reply = await send(GEMINI.path, {
				headers: GEMINI.headers(),
				json: { ...GEMINI.body(), ...override },
			});
			expect(reply.status).toBe(400);
			expect(messageOf(reply)).toBe(expected);
			expect(dig(reply.body, "error", "code")).toBe(400);
		}
	});

	it("puts the retry delay into the error body as RetryInfo", async () => {
		mock.control.enqueue({ status: 429, retryAfterSeconds: 3 });
		const reply = await call(GEMINI);
		expect(reply.headers.get("retry-after")).toBe("3");
		expect(reply.body).toEqual({
			error: {
				code: 429,
				message: "Scripted failure with HTTP 429.",
				status: "RESOURCE_EXHAUSTED",
				details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3s" }],
			},
		});
	});

	it("names the canonical status for each HTTP status", async () => {
		const expected: [number, string][] = [
			[401, "UNAUTHENTICATED"],
			[403, "PERMISSION_DENIED"],
			[409, "ABORTED"],
			[501, "UNIMPLEMENTED"],
			[503, "UNAVAILABLE"],
			[504, "DEADLINE_EXCEEDED"],
			[418, "INVALID_ARGUMENT"],
			[502, "INTERNAL"],
		];
		for (const [status, name] of expected) {
			mock.control.enqueue({ status });
			const reply = await call(GEMINI);
			expect(reply.status).toBe(status);
			expect(GEMINI.errorKind(reply.body)).toBe(name);
		}
	});

	it("answers in the shape of a generateContent response, without a request id header", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		const reply = await call(GEMINI);
		const outputTokens = Math.ceil(JSON.stringify(SAMPLE_VALUE).length / 4);
		expect(reply.body).toEqual({
			candidates: [
				{
					content: { role: "model", parts: [{ text: JSON.stringify(SAMPLE_VALUE) }] },
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: PROMPT_TOKENS,
				candidatesTokenCount: outputTokens,
				totalTokenCount: PROMPT_TOKENS + outputTokens,
			},
			modelVersion: "mock-gemini-large",
			responseId: "mock-response-1",
		});
		expect(reply.headers.get("request-id")).toBeNull();
		expect(reply.headers.get("x-request-id")).toBeNull();
	});
});

describe("OpenAI Responses dialect", () => {
	const post = (json: unknown) => send(RESPONSES.path, { headers: RESPONSES.headers(), json });

	it("requires a model and some input", async () => {
		const { model: _model, ...noModel } = RESPONSES.body();
		const first = await post(noModel);
		expect(first.status).toBe(400);
		expect(dig(first.body, "error", "param")).toBe("model");
		const second = await post({ ...RESPONSES.body(), input: [] });
		expect(second.status).toBe(400);
		expect(dig(second.body, "error", "param")).toBe("input");
	});

	it("requires text.format of type json_schema", async () => {
		const reply = await post({ ...RESPONSES.body(), text: { format: { type: "json_object" } } });
		expect(reply.status).toBe(400);
		expect(reply.body).toEqual({
			error: {
				message: "Missing required parameter: 'text.format' of type 'json_schema'.",
				type: "invalid_request_error",
				param: "text.format",
				code: null,
			},
		});
	});

	it("requires a schema name of letters, digits, underscores and dashes", async () => {
		for (const name of ["has space", "", "x".repeat(65), undefined]) {
			const reply = await post({
				...RESPONSES.body(),
				text: { format: { type: "json_schema", name, schema: SCHEMA, strict: true } },
			});
			expect(reply.status).toBe(400);
			expect(messageOf(reply)).toContain("text.format.name must be 1 to 64");
		}
	});

	it("requires a schema, and in strict mode a closed object at its root", async () => {
		const missing = await post({
			...RESPONSES.body(),
			text: { format: { type: "json_schema", name: "sample", strict: true } },
		});
		expect(messageOf(missing)).toBe("Invalid schema: text.format.schema is required.");

		const open = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
		const strict = await post({
			...RESPONSES.body(),
			text: { format: { type: "json_schema", name: "sample", schema: open, strict: true } },
		});
		expect(strict.status).toBe(400);
		expect(messageOf(strict)).toContain("strict mode needs an object");

		const lenient = await post({
			...RESPONSES.body(),
			text: { format: { type: "json_schema", name: "sample", schema: open, strict: false } },
		});
		expect(lenient.status).toBe(200);
		expect(JSON.parse(textOf(RESPONSES, lenient))).toEqual({ a: "" });
	});

	it("accepts images as data URLs only", async () => {
		const reply = await post({
			...RESPONSES.body(),
			input: [
				{
					role: "user",
					content: [{ type: "input_image", image_url: "https://example.com/card.png" }],
				},
			],
		});
		expect(reply.status).toBe(400);
		expect(messageOf(reply)).toBe(
			"Invalid 'input': this mock accepts images as base64 data URLs only.",
		);
	});

	it("rejects content parts it does not know", async () => {
		const reply = await post({
			...RESPONSES.body(),
			input: [{ role: "user", content: [{ type: "input_audio", data: "AAAA" }] }],
		});
		expect(reply.status).toBe(400);
		expect(messageOf(reply)).toBe("Invalid 'input': unsupported content part type.");
	});

	it("holds max_output_tokens to the minimum of 16 that the reference states", async () => {
		for (const limit of [0, 1, 15, 16.5, "256"]) {
			const reply = await post({ ...RESPONSES.body(), max_output_tokens: limit });
			expect(reply.status).toBe(400);
			expect(reply.body).toEqual({
				error: {
					message: "Invalid 'max_output_tokens': expected an integer of at least 16.",
					type: "invalid_request_error",
					param: "max_output_tokens",
					code: null,
				},
			});
		}
		const atMinimum = await post({ ...RESPONSES.body(), max_output_tokens: 16 });
		expect(atMinimum.status).toBe(200);
		expect(mock.control.requests.at(-1)).toMatchObject({ maxOutputTokens: 16 });
	});

	it("takes a request without max_output_tokens, or with null for it", async () => {
		const { max_output_tokens: _limit, ...unlimited } = RESPONSES.body();
		for (const body of [unlimited, { ...unlimited, max_output_tokens: null }]) {
			const reply = await post(body);
			expect(reply.status).toBe(200);
			expect(mock.control.requests.at(-1)).toMatchObject({ maxOutputTokens: null });
		}
	});

	it("accepts a plain string as input", async () => {
		const reply = await post({ ...RESPONSES.body(), input: "Just text." });
		expect(reply.status).toBe(200);
		expect(mock.control.requests[0]).toMatchObject({ promptLength: "Just text.".length });
	});

	it("counts instructions and developer or system messages as system text", async () => {
		const reply = await post({
			...RESPONSES.body(),
			instructions: "abc",
			input: [
				{ role: "developer", content: "defg" },
				{ role: "system", content: [{ type: "input_text", text: "hi" }] },
				{ role: "user", content: "question" },
			],
		});
		expect(reply.status).toBe(200);
		expect(mock.control.requests[0]).toMatchObject({ systemLength: 9, promptLength: 8 });
	});

	it("answers in the shape of a response, with a reasoning item ahead of the message", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		const reply = await call(RESPONSES);
		const outputTokens = Math.ceil(JSON.stringify(SAMPLE_VALUE).length / 4);
		expect(reply.headers.get("x-request-id")).toBe("req_mock_1");
		expect(reply.body).toEqual({
			id: "resp_mock_1",
			object: "response",
			created_at: expect.any(Number),
			status: "completed",
			error: null,
			incomplete_details: null,
			model: "mock-gpt-large",
			output: [
				{ type: "reasoning", id: "rs_mock_1", summary: [] },
				{
					type: "message",
					id: "msg_mock_1",
					status: "completed",
					role: "assistant",
					content: [{ type: "output_text", text: JSON.stringify(SAMPLE_VALUE), annotations: [] }],
				},
			],
			usage: {
				input_tokens: PROMPT_TOKENS,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens: outputTokens,
				output_tokens_details: { reasoning_tokens: 0 },
				total_tokens: PROMPT_TOKENS + outputTokens,
			},
		});
	});

	it("explains a wrong and a missing key the way the API does", async () => {
		const wrong = await call(RESPONSES, {}, WRONG_KEY);
		expect(wrong.body).toEqual({
			error: {
				message: `Incorrect API key provided: ${WRONG_KEY}.`,
				type: "invalid_request_error",
				param: null,
				code: "invalid_api_key",
			},
		});
		const missing = await call(RESPONSES, {}, null);
		expect(dig(missing.body, "error", "code")).toBeNull();
		expect(messageOf(missing)).toContain("You didn't provide an API key.");
	});

	it("names type and code for the statuses the API documents", async () => {
		const expected: [number, string, string | null][] = [
			[404, "invalid_request_error", "model_not_found"],
			[429, "rate_limit_error", "rate_limit_exceeded"],
			[500, "server_error", "server_error"],
			[503, "service_unavailable_error", "server_is_overloaded"],
			[422, "invalid_request_error", null],
			[502, "server_error", null],
		];
		for (const [status, type, code] of expected) {
			mock.control.enqueue({ status });
			const reply = await call(RESPONSES);
			expect(reply.status).toBe(status);
			expect(dig(reply.body, "error", "type")).toBe(type);
			expect(dig(reply.body, "error", "code")).toBe(code);
		}
	});
});

describe("OpenAI-compatible Chat Completions dialect", () => {
	const post = (json: unknown) => send(CHAT.path, { headers: CHAT.headers(), json });

	it("requires a model and messages", async () => {
		const { model: _model, ...noModel } = CHAT.body();
		expect(messageOf(await post(noModel))).toBe("you must provide a model parameter");
		const reply = await post({ ...CHAT.body(), messages: [] });
		expect(reply.status).toBe(400);
		expect(dig(reply.body, "error", "param")).toBe("messages");
	});

	it("requires a response_format of type json_schema or json_object", async () => {
		const reply = await post({ ...CHAT.body(), response_format: { type: "text" } });
		expect(reply.status).toBe(400);
		expect(dig(reply.body, "error", "param")).toBe("response_format");
	});

	it("validates the named schema like the Responses endpoint does", async () => {
		const reply = await post({
			...CHAT.body(),
			response_format: { type: "json_schema", json_schema: { name: "bad name", schema: SCHEMA } },
		});
		expect(reply.status).toBe(400);
		expect(messageOf(reply)).toContain("response_format.json_schema.name must be 1 to 64");
	});

	it("takes JSON mode only when the messages mention JSON", async () => {
		const silent = await post({
			...CHAT.body({ prompt: "Read the card.", system: "Be exact." }),
			response_format: { type: "json_object" },
		});
		expect(silent.status).toBe(400);
		expect(messageOf(silent)).toContain("must contain the word 'json'");

		const spoken = await post({
			...CHAT.body({ prompt: "Read the card.", system: "Answer in JSON." }),
			response_format: { type: "json_object" },
		});
		expect(spoken.status).toBe(200);
		expect(mock.control.requests[1]).toMatchObject({
			structuredOutput: "json_object",
			schemaName: null,
		});
	});

	it("answers {} in JSON mode unless a value is scripted or preset", async () => {
		const jsonMode = { ...CHAT.body(), response_format: { type: "json_object" } };
		expect(JSON.parse(textOf(CHAT, await post(jsonMode)))).toEqual({});
		mock.control.enqueue({ value: SAMPLE_VALUE });
		expect(JSON.parse(textOf(CHAT, await post(jsonMode)))).toEqual(SAMPLE_VALUE);
		mock.control.defaultValue = { preset: 1 };
		expect(JSON.parse(textOf(CHAT, await post(jsonMode)))).toEqual({ preset: 1 });
	});

	it("lets a JSON-mode call through a rejectJsonSchema step", async () => {
		mock.control.enqueue({ rejectJsonSchema: true, value: SAMPLE_VALUE });
		const reply = await post({ ...CHAT.body(), response_format: { type: "json_object" } });
		expect(reply.status).toBe(200);
		expect(JSON.parse(textOf(CHAT, reply))).toEqual(SAMPLE_VALUE);
	});

	it("reads the output limit from max_completion_tokens first, then max_tokens", async () => {
		await post({ ...CHAT.body({ maxTokens: 100 }), max_completion_tokens: 200 });
		await post(CHAT.body({ maxTokens: 100 }));
		const { max_tokens: _limit, ...unlimited } = CHAT.body();
		await post(unlimited);
		expect(mock.control.requests.map((record) => record.maxOutputTokens)).toEqual([200, 100, null]);
	});

	it("accepts string content and counts system and developer messages apart", async () => {
		const reply = await post({
			...CHAT.body(),
			messages: [
				{ role: "developer", content: "abc" },
				{ role: "system", content: [{ type: "text", text: "de" }] },
				{ role: "user", content: "question" },
			],
		});
		expect(reply.status).toBe(200);
		expect(mock.control.requests[0]).toMatchObject({ systemLength: 5, promptLength: 8 });
	});

	it("accepts images as data URLs only, and rejects parts it does not know", async () => {
		const remote = await post({
			...CHAT.body(),
			messages: [
				{
					role: "user",
					content: [{ type: "image_url", image_url: { url: "https://example.com/card.png" } }],
				},
			],
		});
		expect(messageOf(remote)).toBe(
			"Invalid 'messages': this mock accepts images as base64 data URLs only.",
		);
		const audio = await post({
			...CHAT.body(),
			messages: [{ role: "user", content: [{ type: "input_audio", input_audio: {} }] }],
		});
		expect(messageOf(audio)).toBe("Invalid 'messages': unsupported content part type.");
	});

	it("answers in the shape of a chat completion", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		const reply = await call(CHAT);
		const outputTokens = Math.ceil(JSON.stringify(SAMPLE_VALUE).length / 4);
		expect(reply.headers.get("x-request-id")).toBe("req_mock_1");
		expect(reply.body).toEqual({
			id: "chatcmpl-mock-1",
			object: "chat.completion",
			created: expect.any(Number),
			model: "mock-gpt-small",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: JSON.stringify(SAMPLE_VALUE), refusal: null },
					finish_reason: "stop",
				},
			],
			usage: {
				prompt_tokens: PROMPT_TOKENS,
				completion_tokens: outputTokens,
				total_tokens: PROMPT_TOKENS + outputTokens,
			},
		});
	});
});

describe("model lists", () => {
	it("serves each provider's list on /v1/models, told apart by the caller's headers", async () => {
		const anthropic = await send("/v1/models?limit=1000", { headers: ANTHROPIC.headers() });
		expect(anthropic.status).toBe(200);
		expect(anthropic.headers.get("request-id")).toBe("req_mock_1");
		expect(dig(anthropic.body, "has_more")).toBe(false);
		expect(dig(anthropic.body, "first_id")).toBe("mock-claude-large");
		expect(dig(anthropic.body, "last_id")).toBe("mock-claude-deprecated");
		const claude = dig(anthropic.body, "data") as Record<string, unknown>[];
		expect(claude.map((model) => [model.id, model.lifecycle])).toEqual([
			["mock-claude-large", "active"],
			["mock-claude-small", "active"],
			["mock-claude-text-only", "active"],
			["mock-claude-deprecated", "deprecated"],
		]);
		expect(dig(claude, 0, "capabilities")).toEqual({
			image_input: { supported: true },
			structured_outputs: { supported: true },
		});
		expect(dig(claude, 1, "capabilities")).toBeNull();
		expect(dig(claude, 2, "capabilities", "image_input", "supported")).toBe(false);

		const gemini = await send("/v1/models?pageSize=1000", { headers: GEMINI.headers() });
		expect(gemini.status).toBe(200);
		const google = dig(gemini.body, "models") as Record<string, unknown>[];
		expect(google.map((model) => [model.name, model.supportedGenerationMethods])).toEqual([
			["models/mock-gemini-large", ["generateContent", "countTokens"]],
			["models/mock-gemini-small", ["generateContent", "countTokens"]],
			["models/mock-gemini-embedding", ["embedContent"]],
		]);

		const openai = await send("/v1/models", { headers: RESPONSES.headers() });
		expect(openai.status).toBe(200);
		expect(openai.headers.get("x-request-id")).toBe("req_mock_3");
		expect(dig(openai.body, "object")).toBe("list");
		const gpt = dig(openai.body, "data") as Record<string, unknown>[];
		expect(gpt.map((model) => [model.id, model.object])).toEqual([
			["mock-gpt-large", "model"],
			["mock-gpt-small", "model"],
			["mock-embedding", "model"],
		]);

		expect(mock.control.requests).toMatchObject([
			{ provider: "anthropic", operation: "list-models", method: "GET", path: "/v1/models" },
			{ provider: "gemini", operation: "list-models", method: "GET", path: "/v1/models" },
			{ provider: "openai", operation: "list-models", method: "GET", path: "/v1/models" },
		]);
		expect(mock.control.requests.every((record) => record.responseStatus === 200)).toBe(true);
	});

	it("serves Gemini's list on the beta paths and with the key in the query", async () => {
		const beta = await send("/v1beta/models", { headers: GEMINI.headers() });
		expect(dig(beta.body, "models", 0, "name")).toBe("models/mock-gemini-large");
		const alpha = await send(`/v1alpha/models?key=${MOCK_API_KEY}`);
		expect(alpha.status).toBe(200);
		const viaQuery = await send(`/v1/models?key=${MOCK_API_KEY}`);
		expect(dig(viaQuery.body, "models", "length")).toBe(3);
		expect(mock.control.requests.map((record) => record.provider)).toEqual([
			"gemini",
			"gemini",
			"gemini",
		]);
	});

	it("answers a wrong or missing key the way each provider does", async () => {
		const anthropic = await send("/v1/models", { headers: ANTHROPIC.headers(WRONG_KEY) });
		expect(anthropic.status).toBe(401);
		expect(dig(anthropic.body, "error", "type")).toBe("authentication_error");
		const gemini = await send("/v1/models", { headers: GEMINI.headers(WRONG_KEY) });
		expect(gemini.status).toBe(400);
		expect(dig(gemini.body, "error", "details", 0, "reason")).toBe("API_KEY_INVALID");
		const openai = await send("/v1/models", { headers: RESPONSES.headers(WRONG_KEY) });
		expect(openai.status).toBe(401);
		expect(dig(openai.body, "error", "code")).toBe("invalid_api_key");
		// A caller without any provider header is taken for an OpenAI client.
		const nobody = await send("/v1/models");
		expect(nobody.status).toBe(401);
		expect(dig(nobody.body, "error", "code")).toBeNull();
		expect(mock.control.requests.map((record) => record.authValid)).toEqual([
			false,
			false,
			false,
			false,
		]);
		expect(JSON.stringify(mock.control.requests)).not.toContain(WRONG_KEY);
	});

	it("does not consume script steps", async () => {
		mock.control.enqueue({ status: 500 });
		expect((await send("/v1/models", { headers: RESPONSES.headers() })).status).toBe(200);
		expect((await send("/v1/models", { headers: ANTHROPIC.headers() })).status).toBe(200);
		expect((await call(CHAT)).status).toBe(500);
	});
});

describe("requests the mock has no route for", () => {
	it("answers an unknown path with the caller's provider-style 404 and records it", async () => {
		const anthropic = await send("/v1/complete", { headers: ANTHROPIC.headers(), json: {} });
		expect(anthropic.status).toBe(404);
		expect(anthropic.body).toEqual({
			type: "error",
			error: { type: "not_found_error", message: "Unknown request: POST /v1/complete" },
			request_id: "req_mock_1",
		});
		const gemini = await send("/v1/models/mock-gemini-large:embedContent", {
			headers: GEMINI.headers(),
			json: {},
		});
		expect(gemini.status).toBe(404);
		expect(dig(gemini.body, "error", "status")).toBe("NOT_FOUND");
		const openai = await send("/v1/embeddings", { headers: RESPONSES.headers(), json: {} });
		expect(openai.status).toBe(404);
		expect(dig(openai.body, "error", "type")).toBe("invalid_request_error");

		expect(mock.control.requests).toMatchObject([
			{ provider: "anthropic", operation: "unknown", path: "/v1/complete", responseStatus: 404 },
			{ provider: "gemini", operation: "unknown", responseStatus: 404 },
			{ provider: "openai", operation: "unknown", path: "/v1/embeddings", responseStatus: 404 },
		]);
	});

	it("treats a known path with the wrong method, or without its version, as unknown", async () => {
		expect((await send("/v1/messages", { headers: ANTHROPIC.headers() })).status).toBe(404);
		expect((await send("/v1/models", { headers: RESPONSES.headers(), json: {} })).status).toBe(404);
		expect((await send("/responses", { headers: RESPONSES.headers(), json: {} })).status).toBe(404);
		expect((await send("/v2/chat/completions", { headers: CHAT.headers(), json: {} })).status).toBe(
			404,
		);
		expect(mock.control.requests.map((record) => record.operation)).toEqual([
			"unknown",
			"unknown",
			"unknown",
			"unknown",
		]);
	});

	it("does not consume script steps for them", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		await send("/v1/embeddings", { headers: CHAT.headers(), json: {} });
		expect(JSON.parse(textOf(CHAT, await call(CHAT)))).toEqual(SAMPLE_VALUE);
	});
});

describe("the script", () => {
	it("is consumed one step per model call, in order, across providers", async () => {
		mock.control.enqueue({ value: 1 }, { status: 500 }, { value: [3] });
		expect(textOf(CHAT, await call(CHAT))).toBe("1");
		expect((await call(ANTHROPIC)).status).toBe(500);
		expect(textOf(GEMINI, await call(GEMINI))).toBe("[3]");
		expect(JSON.parse(textOf(RESPONSES, await call(RESPONSES)))).toEqual(SAMPLE_MINIMAL);
	});

	it("answers with any scripted JSON value, null and false included", async () => {
		mock.control.enqueue({ value: null }, { value: false }, { value: "text" });
		expect(textOf(CHAT, await call(CHAT))).toBe("null");
		expect(textOf(CHAT, await call(CHAT))).toBe("false");
		expect(textOf(CHAT, await call(CHAT))).toBe('"text"');
	});

	it("keeps a copy of each step, so later changes to the caller's object do not reach it", async () => {
		const step = { value: SAMPLE_VALUE as unknown, status: 200 };
		mock.control.enqueue(step);
		step.status = 500;
		step.value = "changed";
		const reply = await call(CHAT);
		expect(reply.status).toBe(200);
		expect(JSON.parse(textOf(CHAT, reply))).toEqual(SAMPLE_VALUE);
	});

	it("rejects an invalid step with a bad_request error and queues none of the batch", async () => {
		const attempt = () => mock.control.enqueue({ value: SAMPLE_VALUE }, { status: 302 });
		expect(attempt).toThrow(AppError);
		expect(attempt).toThrow(
			"Mock step 1 is not valid: status must be 200 or an integer from 400 to 599.",
		);
		expect(JSON.parse(textOf(CHAT, await call(CHAT)))).toEqual(SAMPLE_MINIMAL);
	});

	it("waits delayMs before answering, with the call already on record", async () => {
		mock.control.enqueue({ delayMs: 250, value: SAMPLE_VALUE });
		const startedAt = performance.now();
		const pending = call(CHAT);
		await waitFor(() => mock.control.requests.length === 1);
		// Waiting for its answer, which is not the same as given up on.
		expect(mock.control.requests[0]).toMatchObject({
			model: CHAT.model,
			responseStatus: null,
			abandoned: false,
		});
		const reply = await pending;
		expect(performance.now() - startedAt).toBeGreaterThanOrEqual(240);
		expect(JSON.parse(textOf(CHAT, reply))).toEqual(SAMPLE_VALUE);
		expect(mock.control.requests[0]).toMatchObject({ responseStatus: 200, abandoned: false });
	});

	it("delays a scripted failure as well", async () => {
		mock.control.enqueue({ delayMs: 120, status: 503 });
		const startedAt = performance.now();
		const reply = await call(ANTHROPIC);
		expect(performance.now() - startedAt).toBeGreaterThanOrEqual(110);
		expect(reply.status).toBe(503);
	});

	it("moves on when the caller hangs up during a delay", async () => {
		mock.control.enqueue({ delayMs: 60_000 }, { value: SAMPLE_VALUE });
		const controller = new AbortController();
		const pending = send(CHAT.path, {
			headers: CHAT.headers(),
			json: CHAT.body(),
			signal: controller.signal,
		});
		await waitFor(() => mock.control.requests.length === 1);
		controller.abort();
		expect(await rejection(pending)).toMatchObject({ name: "AbortError" });
		await waitFor(() => mock.control.requests[0]?.abandoned === true);

		const startedAt = performance.now();
		const next = await call(CHAT);
		expect(performance.now() - startedAt).toBeLessThan(5000);
		expect(JSON.parse(textOf(CHAT, next))).toEqual(SAMPLE_VALUE);
		expect(mock.control.requests.map((record) => record.responseStatus)).toEqual([null, 200]);
		expect(mock.control.requests.map((record) => record.abandoned)).toEqual([true, false]);
	});
});

describe.each([
	{
		provider: CHAT.provider,
		path: CHAT.path,
		headers: CHAT.headers(),
		json: CHAT.body(),
		status: 200,
		value: SAMPLE_VALUE,
	},
	{
		provider: "google",
		path: "/v1/contactGroups",
		headers: {},
		json: { contactGroup: { name: "Colleagues" } },
		status: 409,
		value: { error: { code: 409, status: "ALREADY_EXISTS" } },
	},
])("held $provider requests", ({ provider, path, headers, json, status, value }) => {
	const request = (options: SendOptions = {}) => send(path, { headers, json, ...options });

	it("records the body before release and answers with the scripted status and value", async () => {
		mock.control.enqueue({ hold: "first", status, value, retryAfterSeconds: 7 });
		const pending = request();
		await held(mock.control, "first");
		const [record] = mock.control.requests;
		expect(record).toMatchObject({
			provider,
			path,
			body: json,
			responseStatus: null,
			abandoned: false,
		});
		mock.control.release("first");
		const reply = await pending;
		expect(reply.status).toBe(status);
		expect(reply.headers.get("retry-after")).toBe("7");
		expect(provider === "google" ? reply.body : JSON.parse(textOf(CHAT, reply))).toEqual(value);
		expect(record).toMatchObject({ responseStatus: status, abandoned: false });
		expect(record).not.toHaveProperty("body");
		expect(record).not.toHaveProperty("hold");
	});

	it("remembers one request per early release", async () => {
		mock.control.release("early");
		await send("/__mock/release", { json: { name: "early" } });
		mock.control.enqueue(
			{ hold: "early", status: 503 },
			{ hold: "early", status: 500 },
			{ hold: "early", status: 429 },
		);
		expect((await request()).status).toBe(503);
		expect((await request()).status).toBe(500);
		const pending = request();
		await held(mock.control, "early");
		mock.control.release("early");
		expect((await pending).status).toBe(429);
	});

	it("drops held requests and forgets early releases on reset", async () => {
		mock.control.enqueue({ hold: "old", status: 500 });
		const pending = rejection(request());
		await held(mock.control, "old");
		const [old] = mock.control.requests;
		mock.control.release("next");
		mock.control.reset();
		expect(await pending).toBeInstanceOf(TypeError);
		expect(mock.control.requests).toHaveLength(0);
		mock.control.enqueue({ hold: "next", status: 429 });
		const next = request();
		await held(mock.control, "next");
		mock.control.release("next");
		expect((await next).status).toBe(429);
		await waitFor(() => old?.abandoned === true);
		expect(old?.responseStatus).toBeNull();
	});

	it("drops a disconnected caller without consuming the next release", async () => {
		mock.control.enqueue({ hold: "batch" }, { hold: "batch", status: 503 });
		const controller = new AbortController();
		const pending = rejection(request({ signal: controller.signal }));
		await held(mock.control, "batch");
		controller.abort();
		expect(await pending).toMatchObject({ name: "AbortError" });
		const [old] = mock.control.requests;
		await waitFor(() => old?.abandoned === true);
		expect(old).not.toHaveProperty("hold");
		expect(old).not.toHaveProperty("body");
		mock.control.release("batch");
		expect((await request()).status).toBe(503);
		expect(old?.responseStatus).toBeNull();
		expect(old?.usage).toBeNull();
	});

	it("releases only the named request through POST /__mock/release", async () => {
		const script = [
			{ hold: "one", status: 429 },
			{ hold: "two", status: 503 },
		];
		expect((await send("/__mock/script", { json: script })).status).toBe(200);
		const one = request();
		await held(mock.control, "one");
		const two = request();
		await held(mock.control, "two");
		const released = await send("/__mock/release", { json: { name: "two" } });
		expect(released).toMatchObject({ status: 200, body: { released: "two" } });
		expect((await two).status).toBe(503);
		const records = await send("/__mock/requests");
		expect(records.body).toMatchObject([
			{ hold: "one", body: json, responseStatus: null },
			{ responseStatus: 503 },
		]);
		await send("/__mock/release", { json: { name: "one" } });
		expect((await one).status).toBe(429);
	});
});

describe("hold controls", () => {
	it("closes a held connection without sending a reply", async () => {
		const other = await startMockUpstream();
		other.control.enqueue({ hold: "closing" });
		const pending = rejection(send("/v1/people/me/connections", { origin: other.url }));
		try {
			await held(other.control, "closing");
			expect(other.control.requests[0]?.body).toBeNull();
		} finally {
			await other.close();
		}
		expect(await pending).toBeInstanceOf(TypeError);
		await waitFor(() => other.control.requests[0]?.abandoned === true);
		expect(other.control.requests[0]?.responseStatus).toBeNull();
	});

	it("rejects missing, blank and non-string release names", async () => {
		expect(() => mock.control.release("")).toThrow(AppError);
		for (const json of [{}, { name: " " }, { name: false }]) {
			expect((await send("/__mock/release", { json })).status).toBe(400);
		}
		expect((await send("/__mock/release", { raw: "{" })).status).toBe(400);
	});

	it("redacts OAuth form values and defers Google changes until release", async () => {
		const { google } = mock.control;
		google.refresh.set("refresh", "client");
		mock.control.enqueue({ hold: "revoke" });
		const pending = send("/revoke", { raw: "token=refresh" });
		await held(mock.control, "revoke");
		expect(mock.control.requests[0]?.body).toEqual({ token: "[redacted]" });
		expect(google.revoked).toEqual([]);
		mock.control.release("revoke");
		expect((await pending).status).toBe(200);
		expect(google.revoked).toEqual(["refresh"]);
	});
});

describe("request bodies over the size limit", () => {
	it("are answered with 413 after being read to the end", async () => {
		mock.control.enqueue({ value: SAMPLE_VALUE });
		const reply = await send(ANTHROPIC.path, {
			headers: ANTHROPIC.headers(),
			raw: Buffer.alloc(MAX_BODY_BYTES + 1, "a"),
		});
		expect(reply.status).toBe(413);
		expect(reply.body).toEqual({
			type: "error",
			error: { type: "request_too_large", message: "The request body is too large." },
			request_id: "req_mock_1",
		});
		expect(mock.control.requests[0]).toMatchObject({
			provider: "anthropic",
			operation: "generate",
			model: null,
			responseStatus: 413,
		});
		// The step is still there for the next call.
		expect(JSON.parse(textOf(ANTHROPIC, await call(ANTHROPIC)))).toEqual(SAMPLE_VALUE);
	});
});

describe("stepProblem", () => {
	it.each([
		[{}],
		[{ status: 200 }],
		[{ status: 400 }],
		[{ status: 599 }],
		[{ status: 429, retryAfterSeconds: 0 }],
		[{ retryAfterSeconds: 86_400 }],
		[{ retryAfterSeconds: 0.5 }],
		[{ delayMs: 0 }],
		[{ delayMs: 600_000 }],
		[{ hold: "batch" }],
		[{ value: null }],
		[{ value: { nested: [1, "two"] } }],
		[{ rejectJsonSchema: true }],
		[{ rejectJsonSchema: false, body: "empty", status: 200, delayMs: 5, value: 1 }],
	])("accepts %j", (step) => {
		expect(stepProblem(step)).toBeNull();
	});

	it("accepts every body kind", () => {
		expect(MOCK_BODIES).toEqual(["malformed", "truncated", "refusal", "empty"]);
		for (const body of MOCK_BODIES) expect(stepProblem({ body })).toBeNull();
	});

	it.each([
		[null, "a step must be an object"],
		[[], "a step must be an object"],
		["500", "a step must be an object"],
		[{ statusCode: 500 }, 'unknown field "statusCode"'],
		[{ status: 204 }, "status must be 200 or an integer from 400 to 599"],
		[{ status: 302 }, "status must be 200 or an integer from 400 to 599"],
		[{ status: 399 }, "status must be 200 or an integer from 400 to 599"],
		[{ status: 600 }, "status must be 200 or an integer from 400 to 599"],
		[{ status: 500.5 }, "status must be 200 or an integer from 400 to 599"],
		[{ status: "500" }, "status must be 200 or an integer from 400 to 599"],
		[{ status: null }, "status must be 200 or an integer from 400 to 599"],
		[{ retryAfterSeconds: -1 }, "retryAfterSeconds must be a number from 0 to 86400"],
		[{ retryAfterSeconds: 86_401 }, "retryAfterSeconds must be a number from 0 to 86400"],
		[{ retryAfterSeconds: "1" }, "retryAfterSeconds must be a number from 0 to 86400"],
		[{ delayMs: -1 }, "delayMs must be a number from 0 to 600000"],
		[{ delayMs: 600_001 }, "delayMs must be a number from 0 to 600000"],
		[{ delayMs: Number.NaN }, "delayMs must be a number from 0 to 600000"],
		[{ hold: "" }, "hold must be a non-empty string"],
		[{ hold: "  " }, "hold must be a non-empty string"],
		[{ hold: 1 }, "hold must be a non-empty string"],
		[{ hold: null }, "hold must be a non-empty string"],
		[{ body: "garbage" }, "body must be one of malformed, truncated, refusal, empty"],
		[{ rejectJsonSchema: "yes" }, "rejectJsonSchema must be true or false"],
	])("rejects %j", (step, problem) => {
		expect(stepProblem(step)).toBe(problem);
	});
});

describe("control over HTTP", () => {
	it("queues steps through POST /__mock/script and reports the length of the queue", async () => {
		const first = await send("/__mock/script", {
			json: [{ value: SAMPLE_VALUE }, { status: 429, retryAfterSeconds: 0 }],
		});
		expect(first).toMatchObject({ status: 200, body: { queued: 2 } });
		const second = await send("/__mock/script", { json: [{ body: "refusal" }] });
		expect(second.body).toEqual({ queued: 3 });

		expect(JSON.parse(textOf(CHAT, await call(CHAT)))).toEqual(SAMPLE_VALUE);
		const limited = await call(CHAT);
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("0");
		expect(CHAT.refused((await call(CHAT)).body)).toBe(true);
	});

	it("appends to steps that were queued in-process", async () => {
		mock.control.enqueue({ value: "first" });
		await send("/__mock/script", { json: [{ value: "second" }] });
		expect(textOf(CHAT, await call(CHAT))).toBe('"first"');
		expect(textOf(CHAT, await call(CHAT))).toBe('"second"');
	});

	it("rejects a script that is not an array of valid steps, and queues nothing of it", async () => {
		const notArray = await send("/__mock/script", { json: { value: 1 } });
		expect(notArray).toMatchObject({
			status: 400,
			body: { error: "The script must be a JSON array of steps." },
		});
		const notJson = await send("/__mock/script", { raw: "[{" });
		expect(notJson.status).toBe(400);
		const badStep = await send("/__mock/script", { json: [{ value: SAMPLE_VALUE }, { delay: 5 }] });
		expect(badStep).toMatchObject({
			status: 400,
			body: { error: 'Step 1 is not valid: unknown field "delay".' },
		});
		expect(JSON.parse(textOf(CHAT, await call(CHAT)))).toEqual(SAMPLE_MINIMAL);
	});

	it("lists the recorded calls through GET /__mock/requests, without any key", async () => {
		await call(ANTHROPIC, { images: [jpeg] });
		await call(GEMINI, {}, WRONG_KEY);
		await send(`${GEMINI.path}?key=${WRONG_KEY}`, { json: GEMINI.body() });
		await send("/v1/models", { headers: RESPONSES.headers(WRONG_KEY) });
		const reply = await send("/__mock/requests");
		expect(reply.status).toBe(200);
		expect(reply.body).toEqual(JSON.parse(JSON.stringify(mock.control.requests)));
		expect(dig(reply.body, "length")).toBe(4);
		expect(dig(reply.body, 0)).toMatchObject({
			provider: "anthropic",
			imageBytes: [jpeg.bytes.byteLength],
			authScheme: "x-api-key",
			authValid: true,
		});
		const listing = JSON.stringify(reply.body);
		expect(listing).not.toContain(MOCK_API_KEY);
		expect(listing).not.toContain(WRONG_KEY);
	});

	it("does not record calls to the control endpoints themselves", async () => {
		await send("/__mock/requests");
		await send("/__mock/script", { json: [] });
		expect(mock.control.requests).toHaveLength(0);
	});

	it("empties script, records and defaultValue through POST /__mock/reset", async () => {
		mock.control.enqueue({ status: 500 });
		mock.control.defaultValue = { preset: true };
		await call(GEMINI, {}, WRONG_KEY);
		const requests = mock.control.requests;
		expect(requests).toHaveLength(1);

		const reply = await send("/__mock/reset", { method: "POST" });
		expect(reply).toMatchObject({ status: 200, body: { reset: true } });
		// The array callers hold is the live one, so it empties too.
		expect(requests).toHaveLength(0);
		expect(mock.control.defaultValue).toBeUndefined();
		expect(JSON.parse(textOf(CHAT, await call(CHAT)))).toEqual(SAMPLE_MINIMAL);
	});

	it("answers 404 for other control paths and methods", async () => {
		const unknown = await send("/__mock/nothing");
		expect(unknown).toMatchObject({
			status: 404,
			body: { error: "Unknown control endpoint: GET /__mock/nothing" },
		});
		expect((await send("/__mock/script")).status).toBe(404);
		expect((await send("/__mock/reset")).status).toBe(404);
		expect((await send("/__mock/requests", { json: [] })).status).toBe(404);
	});
});

describe("startMockUpstream", () => {
	const hasIpv6Loopback = Object.values(networkInterfaces())
		.flat()
		.some((entry) => entry?.address === "::1");

	it("listens on 127.0.0.1 and a free port unless told otherwise", () => {
		expect(mock.url).toMatch(/^http:\/\/127\.0\.0\.1:\d{1,5}$/);
	});

	it("listens on the port it is given", async () => {
		const first = await startMockUpstream();
		const port = Number(new URL(first.url).port);
		await first.close();
		const second = await startMockUpstream({ port, host: "127.0.0.1" });
		try {
			expect(second.url).toBe(`http://127.0.0.1:${port}`);
			expect((await send("/__mock/requests", { origin: second.url })).body).toEqual([]);
		} finally {
			await second.close();
		}
	});

	it.skipIf(!hasIpv6Loopback)("brackets an IPv6 host in its URL", async () => {
		const other = await startMockUpstream({ host: "::1" });
		try {
			expect(other.url).toMatch(/^http:\/\/\[::1\]:\d{1,5}$/);
			expect((await send("/__mock/requests", { origin: other.url })).status).toBe(200);
		} finally {
			await other.close();
		}
	});

	it("fails with an internal AppError when the port is taken", async () => {
		const port = Number(new URL(mock.url).port);
		const error = await rejection(startMockUpstream({ port }));
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: "internal",
			message: `The mock upstream could not listen on 127.0.0.1:${port}.`,
			details: { host: "127.0.0.1", port },
			cause: { code: "EADDRINUSE" },
		});
	});

	it("keeps instances apart", async () => {
		const other = await startMockUpstream();
		try {
			other.control.enqueue({ status: 500 });
			other.control.defaultValue = { other: true };
			expect((await call(CHAT)).status).toBe(200);
			expect(mock.control.defaultValue).toBeUndefined();
			expect(other.control.requests).toHaveLength(0);
			const reply = await send(CHAT.path, {
				origin: other.url,
				headers: CHAT.headers(),
				json: CHAT.body(),
			});
			expect(reply.status).toBe(500);
			expect(other.control.requests).toHaveLength(1);
			expect(mock.control.requests).toHaveLength(1);
		} finally {
			await other.close();
		}
	});

	it("stops answering after close, and close can be called again", async () => {
		const other = await startMockUpstream();
		expect((await send("/__mock/requests", { origin: other.url })).status).toBe(200);
		await other.close();
		expect(await rejection(send("/__mock/requests", { origin: other.url }))).toBeInstanceOf(
			TypeError,
		);
		await other.close();
	});

	it("closes while a delayed answer is still pending", async () => {
		const other = await startMockUpstream();
		other.control.enqueue({ delayMs: 60_000 });
		const pending = rejection(
			send(CHAT.path, { origin: other.url, headers: CHAT.headers(), json: CHAT.body() }),
		);
		await waitFor(() => other.control.requests.length === 1);
		const startedAt = performance.now();
		await other.close();
		expect(performance.now() - startedAt).toBeLessThan(5000);
		expect(await pending).toBeInstanceOf(TypeError);
		// The mock ended the connection itself here; the call counts as abandoned all the same.
		await waitFor(() => other.control.requests[0]?.abandoned === true);
		expect(other.control.requests[0]?.responseStatus).toBeNull();
	});
});
