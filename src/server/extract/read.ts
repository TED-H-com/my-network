import { badRequest } from "../../shared/errors.ts";
import {
	type CardDraft,
	draftFromExtraction,
	emptyExtraction,
	type StoredExtraction,
} from "../../shared/extraction.ts";
import type { UiLanguage } from "../../shared/vocab.ts";
import type { LlmImage, StructuredLLM } from "../ai/types.ts";
import { ReadingLimitError } from "./limits.ts";
import { SYSTEM_PROMPT, userPrompt } from "./prompt.ts";
import { type CardCode, checkQrLimits, collectQrFacts, emptyQrFacts, type QrFacts } from "./qr.ts";
import { EXTRACTION_SCHEMA_NAME, extractionJsonSchema } from "./schema.ts";
import { finishExtraction } from "./validate.ts";

export interface ReadCardInput {
	/** The front first, then the back if there is one. */
	images: LlmImage[];
	qr?: QrFacts;
	codes?: readonly CardCode[];
	language?: UiLanguage;
	signal?: AbortSignal;
}

export interface ReadCardResult {
	extraction: StoredExtraction;
	/** Model id the provider reports having used. */
	model: string;
	usage: { inputTokens: number; outputTokens: number };
}

/** A dense two-sided card with several organisations fits well inside this. */
const MAX_OUTPUT_TOKENS = 8192;

/**
 * Reads a card with whichever provider is configured and returns the validated reading. The same
 * function serves the background pipeline and the `eval` command, so what is measured is what runs.
 */
export async function readCard(llm: StructuredLLM, input: ReadCardInput): Promise<ReadCardResult> {
	if (input.images.length === 0) throw badRequest("A card needs at least one image to read");
	let qr = input.codes ? collectQrFacts(input.codes) : emptyQrFacts();
	if (!input.codes && input.qr) {
		try {
			checkQrLimits(input.qr);
			qr = input.qr;
		} catch (error) {
			if (!(error instanceof ReadingLimitError)) throw error;
		}
	}
	const response = await llm.generate({
		system: SYSTEM_PROMPT,
		prompt: userPrompt({
			imageCount: input.images.length,
			// Tax lines are checked locally after reading. Even a tax-only code leaves the prompt alone.
			qr: { ...qr, taxLines: [] },
			language: input.language ?? "zh-TW",
		}),
		images: input.images,
		schema: extractionJsonSchema(),
		schemaName: EXTRACTION_SCHEMA_NAME,
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		...(input.signal === undefined ? {} : { signal: input.signal }),
	});
	return {
		extraction: finishExtraction(response.value, input.codes ? { codes: input.codes } : { qr }),
		model: response.model,
		usage: response.usage,
	};
}

/**
 * The draft for a card nobody has read: empty, or holding exactly what the card's QR code says.
 * Used when no AI provider is configured and when reading failed, so the owner starts from the
 * facts there are instead of from nothing.
 */
export function draftFromQr(qr: QrFacts): CardDraft {
	return draftFromExtraction(finishExtraction(emptyExtraction(), { qr }));
}
