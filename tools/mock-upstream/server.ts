import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AppError } from "../../src/shared/errors.ts";
import {
	type Answer,
	type AuthScheme,
	anthropicDialect,
	betaValues,
	type Dialect,
	geminiDialect,
	header,
	MOCK_API_KEY,
	type MockProvider,
	type MockReply,
	mockRequestId,
	openAiChatDialect,
	openAiResponsesDialect,
	type ParsedCall,
	type ParseResult,
} from "./dialects.ts";
import { GoogleMock } from "./google.ts";
import { LineMock, wireContent } from "./line.ts";
import { type ReleaseReply, sendRelease } from "./releases.ts";
import { MOCK_BODIES, type MockStep } from "./steps.ts";
import { asRecord, minimalValue } from "./values.ts";

/**
 * A local stand-in for the language-model providers, so that adapters and everything built on
 * them can be tested without network access or API keys.
 *
 * It speaks each provider's wire format (see `dialects.ts`), checks what it receives the way the
 * real service would, and answers from a script. With an empty script every model call succeeds
 * with the smallest value that fits the schema the request asked for.
 */

export type { AuthScheme, MockProvider } from "./dialects.ts";
export { MOCK_API_KEY } from "./dialects.ts";
export { MOCK_BODIES, type MockBody, type MockStep } from "./steps.ts";

/** What the mock saw of one upstream call. Keys and authorization headers are never recorded. */
export interface RecordedRequest {
	provider: MockProvider | "google" | "line" | "releases";
	releaseHeaders?: {
		names: string[];
		accept: string | undefined;
		version: string | string[] | undefined;
		agent: string | undefined;
		hasQuery: boolean;
	};
	operation: "releases" | "line" | "google" | "generate" | "list-models" | "unknown";
	method: string;
	/** Path without the query string, which can carry a key. */
	path: string;
	/** Present only while waiting for release. */
	hold?: string;
	/** The research or held request’s JSON body, or null for an empty body. OAuth form values are redacted. */
	body?: unknown;
	model: string | null;
	schemaName: string | null;
	structuredOutput: ParsedCall["structuredOutput"] | null;
	imageCount: number;
	/** Decoded size of each image, in request order. */
	imageBytes: number[];
	imageMediaTypes: string[];
	/** False when text was sent ahead of an image. */
	imagesBeforeText: boolean;
	/** Characters of user text. */
	promptLength: number;
	/** Characters of system instruction. */
	systemLength: number;
	maxOutputTokens: number | null;
	authScheme: AuthScheme | null;
	authValid: boolean;
	/** `anthropic-beta` values the call carried, whether or not the mock accepted it. */
	betas: string[];
	/** Token counts the mock reported in its answer; null when it sent an error. */
	usage: { inputTokens: number; outputTokens: number } | null;
	/** Null until the answer is on the wire, and for good if the caller hung up first. */
	responseStatus: number | null;
	/** True once the connection has ended without an answer having been sent on it. */
	abandoned: boolean;
}

export interface MockControl {
	readonly google: GoogleMock;
	readonly line: LineMock;
	releases: ReleaseReply;
	/** Appends steps to the script. */
	enqueue(...steps: MockStep[]): void;
	/** Release the oldest request held under this name, or remember a release for its next use. */
	release(name: string): void;
	/**
	 * Drops held connections and early releases, empties the script and the recorded requests,
	 * unsets `defaultValue`, and starts the request ids over at `req_mock_1`.
	 */
	reset(): void;
	/** Every upstream call so far, oldest first. The array is live. */
	readonly requests: readonly RecordedRequest[];
	/** Answer for model calls without a scripted value; `undefined` means "fit the schema". */
	defaultValue: unknown;
}

export interface MockUpstream {
	/** Origin to use as an adapter's base URL, such as `http://127.0.0.1:4010`. */
	readonly url: string;
	readonly control: MockControl;
	close(): Promise<void>;
}

const STEP_FIELDS = [
	"status",
	"retryAfterSeconds",
	"delayMs",
	"hold",
	"body",
	"value",
	"rejectJsonSchema",
	"research",
];
const MAX_DELAY_MS = 600_000;
/** The smallest request limit among the emulated providers (Anthropic: 32 MB). */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MALFORMED_TEXT = "This answer is plain prose where a JSON value was asked for.";

function numberBetween(value: unknown, low: number, high: number): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= low && value <= high;
}

function validHoldName(name: unknown): name is string {
	return typeof name === "string" && name.trim() !== "";
}

/** Says what is wrong with a step, or null when it can be queued. */
export function stepProblem(candidate: unknown): string | null {
	const step = asRecord(candidate);
	if (step === null) return "a step must be an object";
	const unknown = Object.keys(step).find((key) => !STEP_FIELDS.includes(key));
	if (unknown !== undefined) return `unknown field "${unknown}"`;
	const { status, retryAfterSeconds, delayMs, hold, body, rejectJsonSchema } = step;
	if (step.research !== undefined) {
		const script = asRecord(step.research);
		if (
			!script ||
			(script.pauseTurn !== undefined && typeof script.pauseTurn !== "boolean") ||
			(script.content !== undefined && !Array.isArray(script.content)) ||
			(script.output !== undefined && !Array.isArray(script.output))
		)
			return "invalid research step";
	}
	const failure = numberBetween(status, 400, 599) && Number.isInteger(status);
	if (status !== undefined && status !== 200 && !failure) {
		return "status must be 200 or an integer from 400 to 599";
	}
	if (retryAfterSeconds !== undefined && !numberBetween(retryAfterSeconds, 0, 86_400)) {
		return "retryAfterSeconds must be a number from 0 to 86400";
	}
	if (delayMs !== undefined && !numberBetween(delayMs, 0, MAX_DELAY_MS)) {
		return `delayMs must be a number from 0 to ${MAX_DELAY_MS}`;
	}
	if (hold !== undefined && !validHoldName(hold)) return "hold must be a non-empty string";
	if (body !== undefined && !MOCK_BODIES.some((kind) => kind === body)) {
		return `body must be one of ${MOCK_BODIES.join(", ")}`;
	}
	if (rejectJsonSchema !== undefined && typeof rejectJsonSchema !== "boolean") {
		return "rejectJsonSchema must be true or false";
	}
	return null;
}

type Route =
	| { kind: "generate"; dialect: Dialect; pathModel: string | null }
	| { kind: "list-models"; dialect: Dialect }
	| { kind: "unknown"; dialect: Dialect };

const GEMINI_GENERATE = /^\/(?:v1|v1beta|v1alpha)\/models\/([^/:]+):generateContent$/;
const GEMINI_MODELS = /^\/(?:v1|v1beta|v1alpha)\/models$/;

/** Three providers share `GET /v1/models`; their own headers tell the callers apart. */
function dialectOfCaller(request: IncomingMessage, query: URLSearchParams): Dialect {
	const { headers } = request;
	if (header(headers, "x-goog-api-key") !== null || query.has("key")) return geminiDialect;
	if (header(headers, "anthropic-version") !== null || header(headers, "x-api-key") !== null) {
		return anthropicDialect;
	}
	return openAiResponsesDialect;
}

function decodeSegment(segment: string): string | null {
	try {
		return decodeURIComponent(segment);
	} catch {
		return null;
	}
}

function resolveRoute(method: string, url: URL, request: IncomingMessage): Route {
	const path = url.pathname;
	if (method === "POST") {
		if (path === "/v1/messages") {
			return { kind: "generate", dialect: anthropicDialect, pathModel: null };
		}
		if (path === "/v1/responses") {
			return { kind: "generate", dialect: openAiResponsesDialect, pathModel: null };
		}
		if (path === "/v1/chat/completions") {
			return { kind: "generate", dialect: openAiChatDialect, pathModel: null };
		}
		const model = GEMINI_GENERATE.exec(path)?.[1];
		if (model !== undefined) {
			return { kind: "generate", dialect: geminiDialect, pathModel: decodeSegment(model) };
		}
	}
	if (method === "GET" && GEMINI_MODELS.test(path)) {
		const dialect =
			path === "/v1/models" ? dialectOfCaller(request, url.searchParams) : geminiDialect;
		return { kind: "list-models", dialect };
	}
	return { kind: "unknown", dialect: dialectOfCaller(request, url.searchParams) };
}

/**
 * Reads the request body, or returns null when it is over the size limit. An oversized body is
 * still read to its end, unkept, so that the caller receives the refusal instead of a reset.
 */
async function readBody(request: IncomingMessage): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.byteLength;
		if (size > MAX_BODY_BYTES) chunks.length = 0;
		else chunks.push(chunk);
	}
	return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks);
}

function parseJson(raw: Buffer): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(raw.toString("utf8")) };
	} catch {
		return { ok: false };
	}
}

function googleRequestBody(path: string, raw: Buffer): unknown {
	if (raw.length === 0) return null;
	if (path === "/token" || path === "/revoke") {
		const form = new URLSearchParams(raw.toString());
		return Object.fromEntries(Array.from(form.keys(), (key) => [key, "[redacted]"]));
	}
	const json = parseJson(raw);
	return json.ok ? json.value : null;
}

/** Puts a reply on the wire. False when the caller is no longer there to receive it. */
function send(response: ServerResponse, reply: MockReply): boolean {
	if (response.destroyed || response.writableEnded) return false;
	const payload = Buffer.from(JSON.stringify(reply.body) ?? "");
	response.writeHead(reply.status, {
		"content-type": "application/json",
		"content-length": payload.byteLength,
		...reply.headers,
	});
	response.end(payload);
	return true;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	send(response, { status, headers: {}, body });
}

function describeCall(record: RecordedRequest, call: ParsedCall): void {
	record.model = call.model;
	record.schemaName = call.schemaName;
	record.structuredOutput = call.structuredOutput;
	record.imageCount = call.images.length;
	record.imageBytes = call.images.map((image) => image.bytes);
	record.imageMediaTypes = call.images.map((image) => image.mediaType);
	record.imagesBeforeText = call.imagesBeforeText;
	record.promptLength = call.promptLength;
	record.systemLength = call.systemLength;
	record.maxOutputTokens = call.maxOutputTokens;
}

export async function startMockUpstream(
	options: { port?: number; host?: string } = {},
): Promise<MockUpstream> {
	const host = options.host ?? "127.0.0.1";
	const port = options.port ?? 0;
	const script: MockStep[] = [];
	const requests: RecordedRequest[] = [];
	const earlyReleases: string[] = [];
	const pending = new Set<{
		step: MockStep;
		record: RecordedRequest;
		release(): void;
		drop(): void;
	}>();
	let defaultValue: unknown;
	let serial = 0;

	const google = new GoogleMock();
	const line = new LineMock();
	const control: MockControl = {
		releases: {},
		line,
		google,
		enqueue(...steps) {
			steps.forEach((step, index) => {
				const problem = stepProblem(step);
				if (problem !== null) {
					throw new AppError("bad_request", `Mock step ${index} is not valid: ${problem}.`);
				}
			});
			script.push(...steps.map((step) => ({ ...step })));
		},
		release(name) {
			if (!validHoldName(name))
				throw new AppError("bad_request", "name must be a non-empty string.");
			for (const wait of pending) {
				if (wait.record.hold === name) {
					wait.release();
					return;
				}
			}
			earlyReleases.push(name);
		},
		reset() {
			for (const wait of pending) {
				if (wait.step.hold !== undefined) wait.drop();
			}
			earlyReleases.length = 0;
			google.reset();
			line.reset();
			control.releases = {};
			script.length = 0;
			requests.length = 0;
			defaultValue = undefined;
			serial = 0;
		},
		get requests() {
			return requests;
		},
		get defaultValue() {
			return defaultValue;
		},
		set defaultValue(value: unknown) {
			defaultValue = value;
		},
	};

	/** Both a delay and a hold must finish before the provider can act on this request. */
	async function nextStep(
		response: ServerResponse,
		record: RecordedRequest,
		body: () => unknown,
	): Promise<MockStep | null> {
		const step = script.shift() ?? {};
		if (response.destroyed) return null;
		if (step.hold !== undefined) {
			const index = earlyReleases.indexOf(step.hold);
			if (index !== -1) earlyReleases.splice(index, 1);
			else {
				record.body = body();
				record.hold = step.hold;
			}
		}
		if (!step.delayMs && !record.hold) return step;
		return new Promise((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			const clearHold = () => {
				delete record.hold;
				if (record.structuredOutput !== "research") delete record.body;
			};
			const settle = (result: MockStep | null) => {
				clearTimeout(timer);
				response.off("close", abandon);
				pending.delete(wait);
				resolve(result);
			};
			const abandon = () => {
				clearHold();
				settle(null);
			};
			const wait = {
				step,
				record,
				release() {
					clearHold();
					if (!timer) settle(step);
				},
				drop() {
					abandon();
					response.destroy();
				},
			};
			if (step.delayMs) {
				timer = setTimeout(() => {
					timer = undefined;
					if (!record.hold) settle(step);
				}, step.delayMs);
			}
			response.once("close", abandon);
			pending.add(wait);
		});
	}

	function composeAnswer(call: ParsedCall, step: MockStep): Answer {
		const kind = step.body ?? "ok";
		let text = "";
		if (kind === "malformed") {
			text = MALFORMED_TEXT;
		} else if (kind === "ok" || kind === "truncated") {
			const fitted = call.schema === null ? {} : minimalValue(call.schema);
			const value = step.value !== undefined ? step.value : (defaultValue ?? fitted);
			const json = JSON.stringify(value) ?? "null";
			// Cut mid-value, the way an answer that ran into the token limit ends.
			text = kind === "truncated" ? json.slice(0, Math.max(1, Math.floor(json.length / 2))) : json;
		}
		return {
			kind,
			research: step.research,
			text,
			inputTokens: Math.ceil((call.promptLength + call.systemLength) / 4) + 85 * call.images.length,
			outputTokens: Math.ceil(text.length / 4),
		};
	}

	function react(
		dialect: Dialect,
		call: ParsedCall,
		step: MockStep,
		id: number,
		record: RecordedRequest,
	): MockReply {
		const extras = { retryAfterSeconds: step.retryAfterSeconds };
		if (step.rejectJsonSchema === true && call.structuredOutput === "json_schema") {
			const message = "This server does not support schema-constrained output (json_schema).";
			return dialect.error(400, message, id, extras);
		}
		const status = step.status ?? 200;
		if (status >= 400) {
			return dialect.error(status, `Scripted failure with HTTP ${status}.`, id, extras);
		}
		const answer = composeAnswer(call, step);
		record.usage = { inputTokens: answer.inputTokens, outputTokens: answer.outputTokens };
		const headers: Record<string, string> =
			step.retryAfterSeconds === undefined ? {} : { "retry-after": String(step.retryAfterSeconds) };
		return { status, headers, body: dialect.success(call, answer, id) };
	}

	async function handleProvider(
		method: string,
		url: URL,
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> {
		const route = resolveRoute(method, url, request);
		const { dialect } = route;
		serial += 1;
		const id = serial;
		const presented = dialect.presentedKey(request.headers, url.searchParams);
		const record: RecordedRequest = {
			provider: dialect.provider,
			operation: route.kind,
			method,
			path: url.pathname,
			model: null,
			schemaName: null,
			structuredOutput: null,
			imageCount: 0,
			imageBytes: [],
			imageMediaTypes: [],
			imagesBeforeText: true,
			promptLength: 0,
			systemLength: 0,
			maxOutputTokens: null,
			authScheme: presented?.scheme ?? null,
			authValid: presented?.key === MOCK_API_KEY,
			betas: betaValues(request.headers),
			usage: null,
			responseStatus: null,
			abandoned: false,
		};
		// Lets a test tell a caller that cancelled its request from one that is still waiting.
		response.once("close", () => {
			if (record.responseStatus === null) record.abandoned = true;
		});
		const answer = (reply: MockReply): void => {
			const headers =
				dialect.requestIdHeader === null
					? reply.headers
					: { [dialect.requestIdHeader]: mockRequestId(id), ...reply.headers };
			if (send(response, { ...reply, headers })) record.responseStatus = reply.status;
		};

		if (url.pathname === "/repos/TED-H-com/my-network/releases/latest") {
			record.provider = record.operation = "releases";
			const headers = request.headers;
			record.releaseHeaders = {
				names: Object.keys(headers),
				accept: headers.accept,
				version: headers["x-github-api-version"],
				agent: headers["user-agent"],
				hasQuery: !!url.search,
			};
			requests.push(record);
			sendRelease(response, control.releases, (status) => {
				record.responseStatus = status;
			});
			return;
		}
		if (/^\/(v2\/bot|oauth2|liff)\//.test(url.pathname)) {
			record.provider = "line";
			record.operation = "line";
			const raw = await readBody(request);
			requests.push(record);
			if (!raw) return answer({ status: 413, headers: {}, body: {} });
			const step = await nextStep(response, record, () => null);
			if (!step) return;
			const { status, body, binary } = await line.respond(
				url.pathname,
				method,
				request.headers.authorization,
				request.headers["content-type"] ?? "",
				raw,
				step,
			);
			record.authValid = status !== 401 && !(status === 400 && url.pathname.startsWith("/oauth2/"));
			if (!binary) return answer({ status, headers: {}, body });
			const bytes = wireContent(binary);
			response.writeHead(status, {
				"content-type": binary.contentType,
				"content-length": bytes.length,
				...(binary.gzip && { "content-encoding": "gzip" }),
			});
			const finish = () => {
				record.responseStatus = status;
				response.end(bytes);
			};
			if (binary.bodyDelayMs) {
				response.flushHeaders();
				const timer = setTimeout(finish, binary.bodyDelayMs);
				response.once("close", () => clearTimeout(timer));
			} else finish();
			return;
		}
		if (
			[
				"/o/oauth2/v2/auth",
				"/token",
				"/revoke",
				"/v1/contactGroups",
				"/v1/people/me/connections",
				"/v1/people:batchGet",
				"/v1/people:batchCreateContacts",
				"/v1/people:batchUpdateContacts",
			].includes(url.pathname) ||
			url.pathname.startsWith("/v1/contactGroups/") ||
			/^\/v1\/people\/[^/]+:deleteContact$/.test(url.pathname)
		) {
			record.provider = "google";
			record.operation = "google";
			const raw = await readBody(request);
			requests.push(record);
			if (!raw) return answer({ status: 413, headers: {}, body: {} });
			const step = await nextStep(response, record, () => googleRequestBody(url.pathname, raw));
			if (!step) return;
			const reply = google.respond(
				url,
				method,
				request.headers.authorization,
				raw.toString(),
				step,
			);
			if (reply.drop) {
				response.destroy();
				return;
			}
			record.authValid = reply.status !== 401;
			answer(reply);
			return;
		}
		if (route.kind === "unknown") {
			request.resume();
			requests.push(record);
			answer(dialect.error(404, `Unknown request: ${method} ${url.pathname}`, id));
			return;
		}
		if (route.kind === "list-models") {
			requests.push(record);
			answer(
				record.authValid
					? { status: 200, headers: {}, body: dialect.models() }
					: dialect.authFailure(presented, id),
			);
			return;
		}

		const raw = await readBody(request);
		if (raw === null) {
			requests.push(record);
			answer(dialect.error(413, "The request body is too large.", id));
			return;
		}
		const json = parseJson(raw);
		const parsed: ParseResult = json.ok
			? dialect.parseCall(json.value, request.headers, route.pathModel)
			: { ok: false, message: "The request body is not valid JSON.", param: null };
		if (parsed.ok) {
			describeCall(record, parsed.call);
			if (parsed.call.structuredOutput === "research" && json.ok) record.body = json.value;
		}
		// Recorded before any delay or hold, so a test can see a call still waiting for its answer.
		requests.push(record);

		if (!record.authValid) {
			answer(dialect.authFailure(presented, id));
			return;
		}
		if (!parsed.ok) {
			answer(dialect.error(400, parsed.message, id, { param: parsed.param }));
			return;
		}
		const step = await nextStep(response, record, () => (json.ok ? json.value : null));
		if (!step) return;
		answer(react(dialect, parsed.call, step, id, record));
	}

	async function handleControl(
		method: string,
		path: string,
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> {
		if (method === "GET" && path === "/__mock/requests") {
			sendJson(response, 200, requests);
			return;
		}
		if (method === "POST" && path === "/__mock/reset") {
			request.resume();
			control.reset();
			sendJson(response, 200, { reset: true });
			return;
		}
		if (method === "POST" && path === "/__mock/release") {
			const raw = await readBody(request);
			const json = raw === null ? { ok: false as const } : parseJson(raw);
			const name = json.ok ? asRecord(json.value)?.name : undefined;
			if (!validHoldName(name)) {
				sendJson(response, 400, { error: "name must be a non-empty string." });
				return;
			}
			control.release(name);
			sendJson(response, 200, { released: name });
			return;
		}
		if (method === "POST" && path === "/__mock/script") {
			const raw = await readBody(request);
			const json = raw === null ? { ok: false as const } : parseJson(raw);
			if (!json.ok || !Array.isArray(json.value)) {
				sendJson(response, 400, { error: "The script must be a JSON array of steps." });
				return;
			}
			const steps: unknown[] = json.value;
			for (const [index, step] of steps.entries()) {
				const problem = stepProblem(step);
				if (problem !== null) {
					sendJson(response, 400, { error: `Step ${index} is not valid: ${problem}.` });
					return;
				}
			}
			script.push(...(steps as MockStep[]));
			sendJson(response, 200, { queued: script.length });
			return;
		}
		request.resume();
		sendJson(response, 404, { error: `Unknown control endpoint: ${method} ${path}` });
	}

	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://mock.invalid");
		const method = request.method ?? "GET";
		const handled = url.pathname.startsWith("/__mock/")
			? handleControl(method, url.pathname, request, response)
			: handleProvider(method, url, request, response);
		handled.catch(() => {
			// Reading a request can fail when the caller hangs up midway; there is nobody to answer.
			response.destroy();
		});
	});

	await new Promise<void>((resolve, reject) => {
		const refuse = (cause: Error) => {
			reject(
				new AppError("internal", `The mock upstream could not listen on ${host}:${port}.`, {
					cause,
					details: { host, port },
				}),
			);
		};
		server.once("error", refuse);
		server.listen(port, host, () => {
			server.off("error", refuse);
			resolve();
		});
	});

	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new AppError("internal", "The mock upstream has no TCP address to report.");
	}
	const authority = address.family === "IPv6" ? `[${address.address}]` : address.address;

	return {
		url: `http://${authority}:${address.port}`,
		control,
		async close() {
			for (const wait of pending) wait.drop();
			earlyReleases.length = 0;
			server.closeAllConnections();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}
