import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import {
	rejection,
	SAMPLE_MINIMAL,
	SAMPLE_SCHEMA,
	SAMPLE_VALUE,
	testImage,
	useMockUpstream,
	waitFor,
} from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import type { AiProvider } from "../../shared/vocab.ts";
import { PROBE_PROMPT } from "./answer.ts";
import { createStructuredLLM } from "./factory.ts";
import type { AdapterInternals } from "./settings.ts";
import type { LlmSettings, StructuredLLM, StructuredRequest } from "./types.ts";

/**
 * One set of cases, run against each of the four adapters through the mock upstream. Whatever
 * differs between the providers is in `SUBJECTS`; everything else has to hold for all alike.
 */

interface Subject {
	provider: AiProvider;
	/** How error messages name the provider. */
	label: string;
	model: string;
	generatePath: string;
	/** The status the provider gives a key it does not know. */
	wrongKeyStatus: number;
	listedModels: string[];
}

const SUBJECTS: readonly Subject[] = [
	{
		provider: "anthropic",
		label: "Anthropic",
		model: "mock-claude-large",
		generatePath: "/v1/messages",
		wrongKeyStatus: 401,
		listedModels: ["mock-claude-large", "mock-claude-small", "mock-claude-deprecated"],
	},
	{
		provider: "gemini",
		label: "Gemini",
		model: "mock-gemini-large",
		generatePath: "/v1/models/mock-gemini-large:generateContent",
		// Gemini answers such a key with 400 and the reason API_KEY_INVALID, not with 401.
		wrongKeyStatus: 400,
		listedModels: ["mock-gemini-large", "mock-gemini-small"],
	},
	{
		provider: "openai",
		label: "OpenAI",
		model: "mock-gpt-large",
		generatePath: "/v1/responses",
		wrongKeyStatus: 401,
		listedModels: ["mock-gpt-large", "mock-gpt-small", "mock-embedding"],
	},
	{
		provider: "openai-compatible",
		label: "The OpenAI-compatible server",
		model: "mock-gpt-small",
		generatePath: "/v1/chat/completions",
		wrongKeyStatus: 401,
		listedModels: ["mock-gpt-large", "mock-gpt-small", "mock-embedding"],
	},
];

const SYSTEM = "You transcribe business cards.";
const PROMPT = "Read the card in the pictures.";
const WRONG_KEY = "wrong-key-4f9d2c7a81e6";

/** Backoff short enough that retries cost no test time. */
const FAST: AdapterInternals = { retryBaseDelayMs: 1 };
/**
 * Backoff longer than the time limit of these tests. A retry that waited for it would fail the
 * request, so a retry that succeeds can only have followed the provider's Retry-After.
 */
const SLOW: AdapterInternals = { retryBaseDelayMs: 60_000 };
/** Longer than any test waits; an answer delayed by this much never arrives. */
const NEVER_MS = 60_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Everything a log line, an error page or a debugger would show of a thrown value. */
function rendering(thrown: unknown): string {
	const parts = [inspect(thrown, { depth: 12, showHidden: true })];
	if (thrown instanceof Error) {
		parts.push(thrown.message, thrown.stack ?? "", JSON.stringify(thrown));
	}
	if (thrown instanceof AppError) parts.push(JSON.stringify(thrown.details ?? null));
	return parts.join("\n");
}

function expectNoKey(thrown: unknown): void {
	const shown = rendering(thrown);
	expect(shown).not.toContain(MOCK_API_KEY);
	expect(shown).not.toContain(WRONG_KEY);
}

interface DroppingServer {
	url: string;
	/** Requests that reached the port before their connection was dropped. */
	readonly received: number;
	close(): Promise<void>;
}

/** A port that takes the first bytes of each request and then drops the connection, unanswered. */
async function startDroppingServer(): Promise<DroppingServer> {
	let received = 0;
	const server = createServer((socket) => {
		socket.on("error", () => {
			// The caller may notice the drop first; the connection is gone either way.
		});
		socket.once("data", () => {
			received += 1;
			socket.destroy();
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("The dropping server has no TCP address.");
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		get received() {
			return received;
		},
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
			}),
	};
}

describe.each(SUBJECTS)("$provider adapter", (subject) => {
	const mock = useMockUpstream();
	const identity = { provider: subject.provider, model: subject.model };

	function llm(
		overrides: Partial<LlmSettings> = {},
		internals: AdapterInternals = FAST,
	): StructuredLLM {
		return createStructuredLLM(
			{
				provider: subject.provider,
				model: subject.model,
				apiKey: MOCK_API_KEY,
				baseUrl: mock().url,
				timeoutMs: 5000,
				...overrides,
			},
			internals,
		);
	}

	function request(overrides: Partial<StructuredRequest> = {}): StructuredRequest {
		return {
			system: SYSTEM,
			prompt: PROMPT,
			images: [],
			schema: SAMPLE_SCHEMA,
			schemaName: "sample",
			...overrides,
		};
	}

	/** What a call fails with. Every such value is searched for the keys in use. */
	async function failed(call: Promise<unknown>): Promise<unknown> {
		const thrown = await rejection(call);
		expectNoKey(thrown);
		return thrown;
	}

	/** The status each upstream call was answered with, in order; null for a call left unanswered. */
	const statuses = () => mock().control.requests.map((record) => record.responseStatus);

	const failures = (status: number, count = 6) => Array.from({ length: count }, () => ({ status }));

	it("refuses redirects for model listings and generation before contacting the second origin", async () => {
		const methods: string[] = [];
		await using server = createHttpServer((req, res) => {
			methods.push(req.method ?? "");
			res.writeHead(307, { Location: mock().url + req.url });
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing HTTP port");
		const client = llm({ baseUrl: `http://127.0.0.1:${address.port}`, maxRetries: 0 });
		await failed(client.listModels());
		await failed(client.generate(request()));
		expect(methods).toEqual(["GET", "POST"]);
		expect(mock().control.requests).toHaveLength(0);
	});

	describe("answers", () => {
		it("returns the scripted value for one JPEG, which the mock received whole", async () => {
			mock().control.enqueue({ value: SAMPLE_VALUE });
			const image = await testImage("image/jpeg");
			const result = await llm().generate(request({ images: [image] }));

			expect(mock().control.requests).toHaveLength(1);
			const [record] = mock().control.requests;
			expect(record).toMatchObject({
				provider: subject.provider,
				operation: "generate",
				method: "POST",
				path: subject.generatePath,
				model: subject.model,
				structuredOutput: "json_schema",
				imageCount: 1,
				imageBytes: [image.bytes.byteLength],
				imageMediaTypes: ["image/jpeg"],
				imagesBeforeText: true,
				promptLength: PROMPT.length,
				systemLength: SYSTEM.length,
				authValid: true,
				responseStatus: 200,
			});
			expect(result).toEqual({
				value: SAMPLE_VALUE,
				model: subject.model,
				// The counts the mock put into its answer, in the provider's own field names.
				usage: {
					inputTokens: Math.ceil((PROMPT.length + SYSTEM.length) / 4) + 85,
					outputTokens: Math.ceil(JSON.stringify(SAMPLE_VALUE).length / 4),
				},
			});
			expect(result.usage).toEqual(record?.usage);
		});

		it.each(["image/png", "image/webp"] as const)(
			"sends a %s image under its own media type",
			async (mime) => {
				const image = await testImage(mime);
				await llm().generate(request({ images: [image] }));
				expect(mock().control.requests[0]).toMatchObject({
					imageBytes: [image.bytes.byteLength],
					imageMediaTypes: [mime],
					imagesBeforeText: true,
					responseStatus: 200,
				});
			},
		);

		it("sends two images in the order given, ahead of the prompt", async () => {
			mock().control.enqueue({ value: SAMPLE_VALUE });
			const front = await testImage("image/jpeg", "FRONT");
			const back = await testImage("image/png", "BACK");
			const result = await llm().generate(request({ images: [front, back] }));
			expect(result.value).toEqual(SAMPLE_VALUE);
			expect(mock().control.requests).toHaveLength(1);
			expect(mock().control.requests[0]).toMatchObject({
				imageCount: 2,
				imageBytes: [front.bytes.byteLength, back.bytes.byteLength],
				imageMediaTypes: ["image/jpeg", "image/png"],
				imagesBeforeText: true,
				promptLength: PROMPT.length,
				responseStatus: 200,
			});
		});

		it("works without any image", async () => {
			const result = await llm().generate(request());
			// Nothing is scripted, so the mock answers with the smallest value that fits the schema.
			expect(result.value).toEqual(SAMPLE_MINIMAL);
			expect(mock().control.requests).toHaveLength(1);
			expect(mock().control.requests[0]).toMatchObject({
				imageCount: 0,
				imageBytes: [],
				promptLength: PROMPT.length,
				responseStatus: 200,
			});
		});

		it("adapts a copy of the schema and leaves the caller's as it was", async () => {
			const schema = JSON.parse(JSON.stringify(SAMPLE_SCHEMA)) as Record<string, unknown>;
			await llm().generate(request({ schema }));
			expect(schema).toEqual(SAMPLE_SCHEMA);
			expect(schema).toHaveProperty("$schema");
			// The mock turns away a schema that still carries `$schema`.
			expect(statuses()).toEqual([200]);
		});

		it("keeps two requests that run at once apart", async () => {
			const first = { ...SAMPLE_VALUE, title: "first" };
			const second = { ...SAMPLE_VALUE, title: "second" };
			// Whichever request meets the 429 has to be the one that reads its Retry-After.
			mock().control.enqueue(
				{ status: 429, retryAfterSeconds: 0 },
				{ value: first },
				{ value: second },
			);
			const adapter = llm({}, SLOW);
			const results = await Promise.all([adapter.generate(request()), adapter.generate(request())]);
			const titles = results.map((result) => (result.value as typeof SAMPLE_VALUE).title);
			expect(titles.sort()).toEqual(["first", "second"]);
			expect(statuses().sort()).toEqual([200, 200, 429]);
		});
	});

	describe("retries", () => {
		it("retries a 429 at once when Retry-After is 0, and succeeds on the second call", async () => {
			mock().control.enqueue({ status: 429, retryAfterSeconds: 0 }, { value: SAMPLE_VALUE });
			const result = await llm({}, SLOW).generate(request());
			expect(result.value).toEqual(SAMPLE_VALUE);
			expect(statuses()).toEqual([429, 200]);
		});

		it("waits as long as Retry-After asks before it calls again", async () => {
			mock().control.enqueue({ status: 503, retryAfterSeconds: 0.3 }, { value: SAMPLE_VALUE });
			const startedAt = performance.now();
			const result = await llm().generate(request());
			// The backoff of these tests is 1 ms, so the wait can only come from the header.
			expect(performance.now() - startedAt).toBeGreaterThanOrEqual(280);
			expect(result.value).toEqual(SAMPLE_VALUE);
			expect(statuses()).toEqual([503, 200]);
		});

		it.each([500, 502, 503, 529])("retries HTTP %i", async (status) => {
			mock().control.enqueue({ status }, { value: SAMPLE_VALUE });
			expect((await llm().generate(request())).value).toEqual(SAMPLE_VALUE);
			expect(statuses()).toEqual([status, 200]);
		});

		it.each([
			[0, 1],
			[2, 3],
			[3, 4],
		])(
			"with maxRetries %i, gives up on a failing server after %i calls",
			async (maxRetries, calls) => {
				mock().control.enqueue(...failures(500));
				const error = await failed(llm({ maxRetries }).generate(request()));
				expect(error).toBeInstanceOf(AppError);
				expect(error).toMatchObject({
					code: "upstream_failed",
					status: 502,
					message: `${subject.label} had a server error (HTTP 500).`,
					details: { ...identity, reason: "server", status: 500, attempts: calls },
				});
				expect(statuses()).toEqual(failures(500, calls).map((step) => step.status));
			},
		);

		it("retries twice when the settings do not say how often", async () => {
			mock().control.enqueue(...failures(500));
			const error = await failed(llm().generate(request()));
			expect(error).toMatchObject({ code: "upstream_failed", details: { attempts: 3 } });
			expect(statuses()).toEqual([500, 500, 500]);
		});

		it("reports a provider that keeps answering 429 as rate limited", async () => {
			mock().control.enqueue(...failures(429));
			const error = await failed(llm().generate(request()));
			expect(error).toBeInstanceOf(AppError);
			expect(error).toMatchObject({
				code: "rate_limited",
				status: 429,
				message: `${subject.label} is rate limiting this key (HTTP 429).`,
				details: { ...identity, status: 429, attempts: 3 },
			});
			expect(statuses()).toEqual([429, 429, 429]);
		});

		it("retries a dropped connection, then reports the provider as unreachable", async () => {
			const dropping = await startDroppingServer();
			try {
				const adapter = llm({ baseUrl: dropping.url, maxRetries: 2 });
				const error = await failed(adapter.generate(request()));
				expect(error).toBeInstanceOf(AppError);
				expect(error).toMatchObject({
					code: "upstream_failed",
					message: `${subject.label} could not be reached.`,
					details: { ...identity, reason: "server", attempts: 3 },
				});
				expect(error).not.toHaveProperty("details.status");
				expect(dropping.received).toBe(3);
			} finally {
				await dropping.close();
			}
		});

		it.each([401, 403, 404])("does not retry HTTP %i", async (status) => {
			mock().control.enqueue({ status }, { value: SAMPLE_VALUE });
			const error = await failed(llm().generate(request()));
			expect(error).toMatchObject({
				code: "upstream_failed",
				details: { ...identity, status, attempts: 1 },
			});
			expect(statuses()).toEqual([status]);
		});

		it("does not retry HTTP 400", async () => {
			// Two steps: an OpenAI-compatible server is asked once more in JSON mode before a 400
			// counts, and that second request belongs to the same attempt.
			mock().control.enqueue({ status: 400 }, { status: 400 }, { value: SAMPLE_VALUE });
			const error = await failed(llm().generate(request()));
			expect(error).toMatchObject({
				code: "upstream_failed",
				details: { ...identity, reason: "server", status: 400, attempts: 1 },
			});
			expect(statuses()).toEqual(subject.provider === "openai-compatible" ? [400, 400] : [400]);
		});
	});

	describe("credentials", () => {
		it("reports HTTP 401 as an auth failure after exactly one call", async () => {
			mock().control.enqueue({ status: 401 }, { value: SAMPLE_VALUE });
			const error = await failed(llm().generate(request()));
			expect(error).toBeInstanceOf(AppError);
			expect(error).toMatchObject({
				code: "upstream_failed",
				status: 502,
				message: `${subject.label} rejected the API key (HTTP 401).`,
				details: { ...identity, reason: "auth", status: 401, attempts: 1 },
			});
			expect(statuses()).toEqual([401]);
		});

		it("reports HTTP 403 as an auth failure after exactly one call", async () => {
			mock().control.enqueue({ status: 403 }, { value: SAMPLE_VALUE });
			const error = await failed(llm().generate(request()));
			expect(error).toMatchObject({
				code: "upstream_failed",
				message: `${subject.label} refused access with these credentials (HTTP 403).`,
				details: { ...identity, reason: "auth", status: 403, attempts: 1 },
			});
			expect(statuses()).toEqual([403]);
		});

		it("reports a key the provider does not know as an auth failure after one call", async () => {
			const error = await failed(llm({ apiKey: WRONG_KEY }).generate(request()));
			expect(error).toMatchObject({
				code: "upstream_failed",
				message: `${subject.label} rejected the API key (HTTP ${subject.wrongKeyStatus}).`,
				details: { ...identity, reason: "auth", status: subject.wrongKeyStatus, attempts: 1 },
			});
			expect(mock().control.requests).toHaveLength(1);
			expect(mock().control.requests[0]).toMatchObject({
				operation: "generate",
				authValid: false,
				responseStatus: subject.wrongKeyStatus,
			});
		});
	});

	describe("answers that cannot be used", () => {
		it.each([
			["malformed", "malformed", "answered, but not with the JSON that was asked for."],
			["truncated", "truncated", "ran out of output tokens before the answer was complete."],
			["refusal", "refused", "declined to answer this request."],
			["empty", "malformed", "answered, but not with the JSON that was asked for."],
		] as const)("reports a %s answer as %s, and does not ask again", async (body, reason, text) => {
			mock().control.enqueue({ body }, { value: SAMPLE_VALUE });
			const error = await failed(llm().generate(request()));
			expect(error).toBeInstanceOf(AppError);
			expect(error).toMatchObject({
				code: "upstream_failed",
				status: 502,
				message: `${subject.label} ${text}`,
				details: { ...identity, reason, status: 200 },
			});
			expect(statuses()).toEqual([200]);
		});
	});

	describe("time limit", () => {
		it("gives up when the answer takes longer than timeoutMs, and hangs up", async () => {
			mock().control.enqueue({ delayMs: NEVER_MS }, { value: SAMPLE_VALUE });
			const startedAt = performance.now();
			const error = await failed(llm({ timeoutMs: 150 }).generate(request()));
			const elapsed = performance.now() - startedAt;
			expect(error).toBeInstanceOf(AppError);
			expect(error).toMatchObject({
				code: "upstream_timeout",
				status: 504,
				message: `${subject.label} did not answer within the time limit.`,
				details: { ...identity, timeoutMs: 150, attempts: 1 },
			});
			expect(elapsed).toBeGreaterThanOrEqual(140);
			expect(elapsed).toBeLessThan(3000);
			// The request is cancelled upstream as well, not merely given up on locally.
			await waitFor(() => mock().control.requests[0]?.abandoned === true);
			expect(statuses()).toEqual([null]);
		});
	});

	describe("cancellation by the caller", () => {
		it("rejects at once with the caller's abort reason, hangs up, and calls nothing more", async () => {
			mock().control.enqueue({ delayMs: NEVER_MS }, { value: SAMPLE_VALUE });
			const controller = new AbortController();
			const pending = rejection(llm().generate(request({ signal: controller.signal })));
			await waitFor(() => mock().control.requests.length === 1);

			const abortedAt = performance.now();
			controller.abort();
			const thrown = await pending;
			expect(performance.now() - abortedAt).toBeLessThan(1000);
			// Not an AppError: the caller asked for this and knows why.
			expect(thrown).toBe(controller.signal.reason);
			expect(thrown).toMatchObject({ name: "AbortError" });
			expect(thrown).not.toBeInstanceOf(AppError);
			expectNoKey(thrown);

			await waitFor(() => mock().control.requests[0]?.abandoned === true);
			await pause(50);
			expect(statuses()).toEqual([null]);
		});

		it("does not retry once the caller has aborted during the wait between calls", async () => {
			mock().control.enqueue({ status: 500 }, { value: SAMPLE_VALUE });
			const controller = new AbortController();
			const adapter = llm({ timeoutMs: 30_000 }, { retryBaseDelayMs: 120 });
			const pending = rejection(adapter.generate(request({ signal: controller.signal })));
			await waitFor(() => mock().control.requests[0]?.responseStatus === 500);
			controller.abort();
			expect(await pending).toBe(controller.signal.reason);
			// The retry would have come within 120 ms.
			await pause(300);
			expect(statuses()).toEqual([500]);
		});

		it("calls nothing when the signal is already aborted", async () => {
			const signal = AbortSignal.abort();
			const adapter = llm();
			for (const call of [
				adapter.generate(request({ signal })),
				adapter.probe(signal),
				adapter.listModels(signal),
			]) {
				const thrown = await rejection(call);
				expect(thrown).toBe(signal.reason);
				expect(thrown).not.toBeInstanceOf(AppError);
			}
			expect(mock().control.requests).toHaveLength(0);
		});
	});

	describe("probe", () => {
		it("succeeds with a valid key, at the price of one small request", async () => {
			await expect(llm().probe()).resolves.toBeUndefined();
			expect(mock().control.requests).toHaveLength(1);
			expect(mock().control.requests[0]).toMatchObject({
				operation: "generate",
				path: subject.generatePath,
				model: subject.model,
				structuredOutput: "json_schema",
				imageCount: 0,
				promptLength: PROBE_PROMPT.length,
				systemLength: 0,
				maxOutputTokens: 16,
				authValid: true,
				responseStatus: 200,
			});
		});

		it("fails with an auth error on a key the provider does not know", async () => {
			const error = await failed(llm({ apiKey: WRONG_KEY }).probe());
			expect(error).toBeInstanceOf(AppError);
			expect(error).toMatchObject({
				code: "upstream_failed",
				details: { ...identity, reason: "auth", status: subject.wrongKeyStatus, attempts: 1 },
			});
			expect(mock().control.requests).toHaveLength(1);
		});

		it("fails when the provider does not know the model", async () => {
			mock().control.enqueue({ status: 404 });
			const error = await failed(llm().probe());
			expect(error).toMatchObject({
				code: "upstream_failed",
				message: `${subject.label} did not find the model or endpoint (HTTP 404).`,
				details: { ...identity, reason: "server", status: 404, attempts: 1 },
			});
			expect(statuses()).toEqual([404]);
		});

		it("passes on any answer, since so few tokens seldom hold a complete one", async () => {
			mock().control.enqueue({ body: "truncated" });
			await expect(llm().probe()).resolves.toBeUndefined();
			expect(statuses()).toEqual([200]);
		});

		it("retries like any other request", async () => {
			mock().control.enqueue({ status: 503 });
			await expect(llm().probe()).resolves.toBeUndefined();
			expect(statuses()).toEqual([503, 200]);
		});
	});

	describe("listModels", () => {
		it("returns the ids of the models the key can use", async () => {
			expect(await llm().listModels()).toEqual(subject.listedModels);
			expect(mock().control.requests).toHaveLength(1);
			expect(mock().control.requests[0]).toMatchObject({
				operation: "list-models",
				method: "GET",
				authValid: true,
				responseStatus: 200,
			});
		});

		it("fails with an auth error on a key the provider does not know", async () => {
			const error = await failed(llm({ apiKey: WRONG_KEY }).listModels());
			expect(error).toBeInstanceOf(AppError);
			expect(error).toMatchObject({
				code: "upstream_failed",
				details: { ...identity, reason: "auth", status: subject.wrongKeyStatus, attempts: 1 },
			});
			expect(mock().control.requests).toHaveLength(1);
			expect(mock().control.requests[0]).toMatchObject({
				operation: "list-models",
				authValid: false,
			});
		});
	});

	describe("schema mode", () => {
		if (subject.provider === "openai-compatible") {
			it("falls back to JSON mode on a server without schema mode, and succeeds", async () => {
				mock().control.enqueue({ rejectJsonSchema: true }, { value: SAMPLE_VALUE });
				const result = await llm().generate(request());
				expect(result.value).toEqual(SAMPLE_VALUE);
				expect(
					mock().control.requests.map((record) => [record.structuredOutput, record.responseStatus]),
				).toEqual([
					["json_schema", 400],
					["json_object", 200],
				]);
			});
		} else {
			it("has no weaker mode to fall back to when schema mode is turned down", async () => {
				mock().control.enqueue({ rejectJsonSchema: true }, { value: SAMPLE_VALUE });
				const error = await failed(llm().generate(request()));
				expect(error).toMatchObject({
					code: "upstream_failed",
					details: { ...identity, reason: "server", status: 400, attempts: 1 },
				});
				expect(statuses()).toEqual([400]);
			});
		}
	});

	describe("configuration", () => {
		it("is not built without a model", () => {
			expect(() => llm({ model: "" })).toThrow(
				expect.objectContaining({
					code: "not_configured",
					details: { provider: subject.provider, missing: "model" },
				}),
			);
			expect(mock().control.requests).toHaveLength(0);
		});

		if (subject.provider === "openai-compatible") {
			it("is built without a key, for servers that ask for none", () => {
				expect(llm({ apiKey: "" }).provider).toBe("openai-compatible");
			});
		} else {
			it("is not built without a key", () => {
				expect(() => llm({ apiKey: "" })).toThrow(
					expect.objectContaining({
						code: "not_configured",
						details: { provider: subject.provider, missing: "apiKey" },
					}),
				);
			});
		}
	});

	describe("secrets", () => {
		it("keeps the key out of every error, also when the provider repeats it", async () => {
			const seen: unknown[] = [];
			// The mock quotes a rejected key in its error message, which real providers have done
			// in part; that text must not travel any further.
			const wrong = llm({ apiKey: WRONG_KEY, maxRetries: 0 });
			seen.push(await rejection(wrong.generate(request())));
			seen.push(await rejection(wrong.probe()));
			seen.push(await rejection(wrong.listModels()));

			const valid = llm({ maxRetries: 0 });
			for (const status of [400, 401, 403, 404, 429, 500]) {
				mock().control.reset();
				mock().control.enqueue({ status }, { status });
				seen.push(await rejection(valid.generate(request())));
			}
			for (const body of ["malformed", "truncated", "refusal", "empty"] as const) {
				mock().control.reset();
				mock().control.enqueue({ body });
				seen.push(await rejection(valid.generate(request())));
			}
			mock().control.reset();
			mock().control.enqueue({ delayMs: NEVER_MS });
			seen.push(await rejection(llm({ timeoutMs: 50 }).generate(request())));
			const dropping = await startDroppingServer();
			try {
				const unreachable = llm({ baseUrl: dropping.url, maxRetries: 0 });
				seen.push(await rejection(unreachable.generate(request())));
			} finally {
				await dropping.close();
			}

			expect(seen).toHaveLength(15);
			for (const thrown of seen) {
				expect(thrown).toBeInstanceOf(AppError);
				expect(thrown).not.toHaveProperty("cause");
				const shown = rendering(thrown);
				expect(shown).not.toContain(MOCK_API_KEY);
				expect(shown).not.toContain(WRONG_KEY);
			}
		});
	});
});
