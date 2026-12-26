import { answerError, type FailureScope } from "./errors.ts";
import type { LlmImage } from "./types.ts";

/** Request and answer handling that is the same for every provider. */

export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/**
 * The hosted providers count the model's thinking against the same output limit as the answer,
 * and their current models think by default, so the caller's bound on the answer is sent with
 * room on top. Without it a card with a lot of text comes back cut off although the answer
 * itself would fit.
 */
const THINKING_HEADROOM_TOKENS = 12_000;

/** The headroom never lifts a request above this; every current model accepts at least this much. */
const HEADROOM_CEILING_TOKENS = 32_000;

export interface TokenBudget {
	/** The caller's bound on the answer itself. */
	answer: number;
	/** What is sent as the output limit where thinking shares it. */
	withThinking: number;
}

export function tokenBudget(requested: number | undefined): TokenBudget {
	const answer =
		requested !== undefined && Number.isFinite(requested) && requested >= 1
			? Math.floor(requested)
			: DEFAULT_MAX_OUTPUT_TOKENS;
	const withThinking =
		answer >= HEADROOM_CEILING_TOKENS
			? answer
			: Math.min(answer + THINKING_HEADROOM_TOKENS, HEADROOM_CEILING_TOKENS);
	return { answer, withThinking };
}

/**
 * The caller's schema as it is sent to providers: a copy without the root `$schema`, which
 * `z.toJSONSchema` adds and which no provider lists among the keywords its schema mode takes.
 */
export function providerSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const { $schema: _dialect, ...rest } = structuredClone(schema);
	return rest;
}

/** Providers that name the schema accept letters, digits, `_` and `-`, up to 64 characters. */
export function safeSchemaName(name: string): string {
	const cleaned = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
	return cleaned === "" ? "answer" : cleaned;
}

export function toBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function imageDataUrl(image: LlmImage): string {
	return `data:${image.mime};base64,${toBase64(image.bytes)}`;
}

/**
 * The schema as an instruction, for servers that can only promise "some JSON object". It names
 * JSON explicitly because JSON mode rejects prompts that never mention it.
 */
export function schemaInstruction(schema: Record<string, unknown>): string {
	return [
		"Answer with one JSON object and nothing else: no explanation and no Markdown fence.",
		"The object must conform to this JSON Schema:",
		JSON.stringify(schema),
	].join("\n");
}

const FENCED = /```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```/;

/** Thinking that a reasoning model behind a compatible server writes ahead of its answer. */
const THINKING = /^\s*<(think|thinking|reasoning)>[\s\S]*?<\/\1>/i;

/**
 * The forms in which the JSON may be sitting in an answer, most literal first. Schema-constrained
 * modes return bare JSON. A server that only follows the prompt may put its thinking in front,
 * wrap the JSON in a Markdown fence or add a sentence around it; the JSON is taken out of those
 * too, and whether it is the answer that was asked for is the caller's schema check to decide.
 */
function answerForms(text: string): string[] {
	const whole = text.trim();
	const answer = whole.replace(THINKING, "").trim();
	const forms = [whole, answer, FENCED.exec(answer)?.[1]?.trim() ?? ""];
	const open = answer.indexOf("{");
	const close = answer.lastIndexOf("}");
	if (open !== -1 && close > open) forms.push(answer.slice(open, close + 1));
	return forms.filter((form, index) => form !== "" && forms.indexOf(form) === index);
}

/** Parses the model's answer into a JSON value; an answer that holds none is `malformed`. */
export function parseAnswerText(scope: FailureScope, text: string, stop: unknown = null): unknown {
	for (const form of answerForms(text)) {
		try {
			return JSON.parse(form);
		} catch {
			// Not JSON in this form; the next form, if any, gets its turn.
		}
	}
	throw answerError(scope, "malformed", stop);
}

/** A token count as reported, or 0 when the provider left it out. */
export function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * The probe is a real structured request, only tiny: it proves the key, the model and the
 * model's schema-constrained mode in one call, which is everything `generate` depends on apart
 * from the image itself.
 */
export const PROBE_PROMPT = 'Reply with the JSON object {"ok": true}.';
export const PROBE_SCHEMA_NAME = "probe";
export const PROBE_SCHEMA: Readonly<Record<string, unknown>> = {
	type: "object",
	properties: { ok: { type: "boolean" } },
	required: ["ok"],
	additionalProperties: false,
};
/**
 * Small enough to cost next to nothing. Not smaller, because the reference of OpenAI's Responses
 * API states a minimum of 16 for `max_output_tokens`.
 */
export const PROBE_MAX_OUTPUT_TOKENS = 16;
