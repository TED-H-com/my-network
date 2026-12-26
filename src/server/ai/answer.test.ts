import { describe, expect, it } from "vitest";
import {
	rejection,
	SAMPLE_SCHEMA,
	SAMPLE_VALUE,
	testImage,
} from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import {
	DEFAULT_MAX_OUTPUT_TOKENS,
	imageDataUrl,
	PROBE_MAX_OUTPUT_TOKENS,
	PROBE_PROMPT,
	PROBE_SCHEMA,
	PROBE_SCHEMA_NAME,
	parseAnswerText,
	providerSchema,
	safeSchemaName,
	schemaInstruction,
	toBase64,
	tokenBudget,
	tokenCount,
} from "./answer.ts";
import type { FailureScope } from "./errors.ts";

const SCOPE: FailureScope = { provider: "gemini", model: "gemini-test", secrets: [] };

describe("tokenBudget", () => {
	it("defaults to 4096 answer tokens, with room for thinking on top", () => {
		expect(DEFAULT_MAX_OUTPUT_TOKENS).toBe(4096);
		expect(tokenBudget(undefined)).toEqual({ answer: 4096, withThinking: 16_096 });
	});

	it("adds the same headroom to a requested limit", () => {
		expect(tokenBudget(100)).toEqual({ answer: 100, withThinking: 12_100 });
		expect(tokenBudget(1)).toEqual({ answer: 1, withThinking: 12_001 });
	});

	it("never lifts a request above 32 000 through headroom alone", () => {
		expect(tokenBudget(25_000)).toEqual({ answer: 25_000, withThinking: 32_000 });
		expect(tokenBudget(31_999)).toEqual({ answer: 31_999, withThinking: 32_000 });
	});

	it("passes a limit of 32 000 or more through unchanged", () => {
		expect(tokenBudget(32_000)).toEqual({ answer: 32_000, withThinking: 32_000 });
		expect(tokenBudget(64_000)).toEqual({ answer: 64_000, withThinking: 64_000 });
	});

	it("floors fractions and falls back to the default for unusable limits", () => {
		expect(tokenBudget(512.9).answer).toBe(512);
		for (const unusable of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(tokenBudget(unusable).answer).toBe(4096);
		}
	});
});

describe("providerSchema", () => {
	it("drops the root $schema and keeps everything else", () => {
		const { $schema: _dialect, ...rest } = SAMPLE_SCHEMA;
		const sent = providerSchema(SAMPLE_SCHEMA);
		expect(sent).toEqual(rest);
		expect(sent).not.toHaveProperty("$schema");
	});

	it("returns a deep copy and leaves the caller's schema as it was", () => {
		const before = structuredClone(SAMPLE_SCHEMA);
		const sent = providerSchema(SAMPLE_SCHEMA);
		(sent.properties as Record<string, unknown>).added = { type: "string" };
		(sent.required as string[]).push("added");
		expect(SAMPLE_SCHEMA).toEqual(before);
		expect(SAMPLE_SCHEMA).toHaveProperty("$schema");
	});

	it("only touches the root: a property that happens to be called $schema stays", () => {
		const schema = {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			properties: { $schema: { type: "string" } },
			required: ["$schema"],
			additionalProperties: false,
		};
		expect(providerSchema(schema)).toEqual({
			type: "object",
			properties: { $schema: { type: "string" } },
			required: ["$schema"],
			additionalProperties: false,
		});
	});

	it("copies a schema without $schema unchanged", () => {
		expect(providerSchema({ type: "string" })).toEqual({ type: "string" });
	});
});

describe("safeSchemaName", () => {
	it("keeps letters, digits, underscores and dashes", () => {
		expect(safeSchemaName("card_extraction-v2")).toBe("card_extraction-v2");
	});

	it("replaces every other character with an underscore", () => {
		expect(safeSchemaName("card extraction.v2/名片")).toBe("card_extraction_v2___");
	});

	it("cuts the name at 64 characters", () => {
		expect(safeSchemaName("n".repeat(80))).toBe("n".repeat(64));
	});

	it("falls back to a fixed name when nothing is left", () => {
		expect(safeSchemaName("")).toBe("answer");
	});
});

describe("toBase64 and imageDataUrl", () => {
	it("encodes real image bytes so that they decode to the same bytes", async () => {
		const image = await testImage("image/jpeg");
		const encoded = toBase64(image.bytes);
		expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
		expect(Buffer.from(encoded, "base64").equals(Buffer.from(image.bytes))).toBe(true);
	});

	it("encodes only the bytes of a view, not the whole buffer underneath", () => {
		const whole = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
		const view = whole.subarray(2, 5);
		expect(toBase64(view)).toBe(Buffer.from([2, 3, 4]).toString("base64"));
	});

	it("encodes an empty array as an empty string", () => {
		expect(toBase64(new Uint8Array())).toBe("");
	});

	it("builds a data URL from media type and bytes", async () => {
		const image = await testImage("image/webp");
		expect(imageDataUrl(image)).toBe(`data:image/webp;base64,${toBase64(image.bytes)}`);
	});
});

describe("schemaInstruction", () => {
	it("names JSON and carries the schema itself", () => {
		const schema = providerSchema(SAMPLE_SCHEMA);
		const lines = schemaInstruction(schema).split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatch(/JSON/);
		expect(JSON.parse(lines[2] ?? "")).toEqual(schema);
	});
});

describe("parseAnswerText", () => {
	it("parses bare JSON, surrounding whitespace included", () => {
		expect(parseAnswerText(SCOPE, JSON.stringify(SAMPLE_VALUE))).toEqual(SAMPLE_VALUE);
		expect(parseAnswerText(SCOPE, `\n  ${JSON.stringify(SAMPLE_VALUE)}\n`)).toEqual(SAMPLE_VALUE);
	});

	it("parses any JSON value; validating it is the caller's part", () => {
		expect(parseAnswerText(SCOPE, "[1, 2]")).toEqual([1, 2]);
		expect(parseAnswerText(SCOPE, '"text"')).toBe("text");
		expect(parseAnswerText(SCOPE, "null")).toBeNull();
		expect(parseAnswerText(SCOPE, "false")).toBe(false);
	});

	it("accepts the same JSON inside one Markdown fence", () => {
		const json = JSON.stringify(SAMPLE_VALUE, null, 2);
		expect(parseAnswerText(SCOPE, `\`\`\`json\n${json}\n\`\`\``)).toEqual(SAMPLE_VALUE);
		expect(parseAnswerText(SCOPE, `\`\`\`\n${json}\n\`\`\``)).toEqual(SAMPLE_VALUE);
		expect(parseAnswerText(SCOPE, `\`\`\`JSON \r\n${json}\r\n\`\`\`\n`)).toEqual(SAMPLE_VALUE);
	});

	it("takes the JSON out of an answer that says something around it", () => {
		const json = JSON.stringify(SAMPLE_VALUE);
		expect(parseAnswerText(SCOPE, `Sure! ${json} Hope that helps.`)).toEqual(SAMPLE_VALUE);
		expect(parseAnswerText(SCOPE, `Result:\n\`\`\`json\n${json}\n\`\`\`\nDone.`)).toEqual(
			SAMPLE_VALUE,
		);
	});

	it("skips the thinking a reasoning model wrote ahead of its answer", () => {
		const json = JSON.stringify(SAMPLE_VALUE);
		const thinking = 'The card says {"title": "wrong"} at first sight, but look again.';
		expect(parseAnswerText(SCOPE, `<think>\n${thinking}\n</think>\n\n${json}`)).toEqual(
			SAMPLE_VALUE,
		);
		expect(parseAnswerText(SCOPE, `<THINKING>${thinking}</THINKING>${json}`)).toEqual(SAMPLE_VALUE);
		expect(
			parseAnswerText(SCOPE, `<think>${thinking}</think>\n\`\`\`json\n${json}\n\`\`\``),
		).toEqual(SAMPLE_VALUE);
	});

	it("prefers the whole answer when it is JSON already", () => {
		// A string value may itself contain braces, fences or a tag; none of it is cut apart.
		const tricky = { note: "<think>{not a value}</think> ```json\n{}\n```" };
		expect(parseAnswerText(SCOPE, JSON.stringify(tricky))).toEqual(tricky);
	});

	it.each([
		["prose", "Here is the card you asked about."],
		["prose with braces that hold no JSON", "The card {front side} is blank."],
		["cut-off JSON", '{"title": "sam'],
		["an empty answer", ""],
		["whitespace", " \n "],
		["a fence around prose", "```\nnot json\n```"],
		["an empty fence", "```json\n```"],
		["thinking and nothing after it", '<think>{"a": 1} looks right</think>'],
		["thinking that never ends", '<think>the answer may be {"a": 1'],
	])("rejects %s as malformed", (_label, text) => {
		let thrown: unknown;
		try {
			parseAnswerText(SCOPE, text, "STOP");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(AppError);
		expect(thrown).toMatchObject({
			code: "upstream_failed",
			details: { reason: "malformed", provider: "gemini", status: 200, stop: "STOP" },
		});
	});

	it("does not put the answer text into the error", async () => {
		const text = "The card belongs to a person whose details are private.";
		const error = await rejection(Promise.resolve().then(() => parseAnswerText(SCOPE, text)));
		expect(
			JSON.stringify([(error as AppError).message, (error as AppError).details]),
		).not.toContain("private");
	});
});

describe("tokenCount", () => {
	it("returns whole, positive counts as they are", () => {
		expect(tokenCount(0)).toBe(0);
		expect(tokenCount(1234)).toBe(1234);
		expect(tokenCount(12.7)).toBe(12);
	});

	it("returns 0 for anything a provider left out or garbled", () => {
		for (const value of [undefined, null, "12", -3, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
			expect(tokenCount(value)).toBe(0);
		}
	});
});

describe("the probe request", () => {
	it("mentions JSON, which JSON mode insists on", () => {
		expect(PROBE_PROMPT).toMatch(/json/i);
	});

	it("uses a closed object schema that strict modes accept, without $schema", () => {
		expect(PROBE_SCHEMA).toEqual({
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
			additionalProperties: false,
		});
		expect(providerSchema({ ...PROBE_SCHEMA })).toEqual(PROBE_SCHEMA);
	});

	it("has a schema name every provider accepts and a small output limit", () => {
		expect(safeSchemaName(PROBE_SCHEMA_NAME)).toBe(PROBE_SCHEMA_NAME);
		expect(PROBE_MAX_OUTPUT_TOKENS).toBe(16);
	});
});
