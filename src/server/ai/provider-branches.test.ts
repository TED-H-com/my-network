import { inspect } from "node:util";
import { expect, it } from "vitest";
import {
	editUpstreamResponse,
	type ResponseEdit,
} from "../../../test/helpers/upstream-response.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import {
	useMockUpstream as mockUpstream,
	rejection,
	SAMPLE_SCHEMA,
	SAMPLE_VALUE,
} from "../../../tools/mock-upstream/testkit.ts";
import { createLogger } from "../log.ts";
import { createStructuredLLM } from "./factory.ts";
import type { LlmSettings } from "./types.ts";

const upstream = mockUpstream();
const request = {
	system: "Transcribe a card.",
	prompt: "Read the title.",
	images: [],
	schema: SAMPLE_SCHEMA,
	schemaName: "card",
};

async function adapter(provider: LlmSettings["provider"], edit: ResponseEdit) {
	const baseUrl = await editUpstreamResponse(upstream().url, edit);
	return createStructuredLLM({
		provider,
		baseUrl,
		apiKey: MOCK_API_KEY,
		model: "card-reader",
		maxRetries: 0,
	});
}

it("counts no unreported Claude tokens and still returns the answer", async () => {
	const llm = await adapter("anthropic", (body) => {
		delete body.usage;
	});
	upstream().control.enqueue({ value: SAMPLE_VALUE });
	const usage: unknown[] = [];
	const result = await llm.generate(request, (report) => usage.push(report));
	expect(result).toMatchObject({ value: SAMPLE_VALUE, usage: { inputTokens: 0, outputTokens: 0 } });
	expect(usage).toEqual([{ model: result.model, usage: result.usage }]);
});

it.each(["openai", "openai-compatible"] as const)(
	"keeps valid text beside a missing text part from %s",
	async (provider) => {
		const llm = await adapter(provider, (body) => {
			// Split inside a JSON string. A spurious prefix alone can be stripped as prose.
			function split(text: string, type: string) {
				const at = text.indexOf(SAMPLE_VALUE.title) + 1;
				return [{ type, text: text.slice(0, at) }, { type }, { type, text: text.slice(at) }];
			}
			if (provider === "openai") {
				const output = body.output as { type: string; content: { text: string }[] }[];
				const message = output.find((item) => item.type === "message");
				const first = message?.content[0];
				if (!message || !first) throw new Error("Missing Responses content");
				body.output = [{ ...message, content: split(first.text, "output_text") }];
			} else {
				const [choice] = body.choices as [{ message: { content: string } }];
				body.choices = [
					{
						...choice,
						message: { ...choice.message, content: split(choice.message.content, "text") },
					},
				];
			}
		});
		upstream().control.enqueue({ value: SAMPLE_VALUE });
		expect((await llm.generate(request)).value).toEqual(SAMPLE_VALUE);
		expect(upstream().control.requests).toHaveLength(1);
	},
);

it.each(["gemini", "openai"] as const)(
	"omits unidentified %s models while retaining the other models in order",
	async (provider) => {
		const llm = await adapter(provider, (body) => {
			if (provider === "gemini") {
				const [first] = body.models as [Record<string, unknown>];
				delete first.name;
			} else {
				const [first] = body.data as [Record<string, unknown>];
				first.id = "";
			}
		});
		expect(await llm.listModels()).toEqual(
			provider === "gemini" ? ["mock-gemini-small"] : ["mock-gpt-small", "mock-embedding"],
		);
	},
);

it.each([400, 429])(
	"does not infer a bad key or a retry delay from incomplete Gemini HTTP %i errors",
	async (status) => {
		const llm = await adapter("gemini", (body) => {
			const error = body.error as Record<string, unknown>;
			delete error.message;
			error.details = [
				{ "@type": "type.googleapis.com/google.rpc.RetryInfo", metadata: MOCK_API_KEY },
			];
		});
		upstream().control.enqueue({ status });
		const error = await rejection(llm.generate(request));
		expect(error).toMatchObject(
			status === 400
				? {
						code: "upstream_failed",
						message: "Gemini rejected the request (HTTP 400).",
						details: { reason: "server", status, attempts: 1 },
					}
				: {
						code: "rate_limited",
						message: "Gemini is rate limiting this key (HTTP 429).",
						details: { status, attempts: 1 },
					},
		);
		expect(error).not.toHaveProperty("details.retryAfterSeconds");
		const logs: string[] = [];
		createLogger("debug", (line) => logs.push(line)).warn("Card reading failed", { error });
		expect(inspect(error, { depth: null }) + logs.join("")).not.toContain(MOCK_API_KEY);
	},
);
