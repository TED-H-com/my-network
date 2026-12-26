import { z } from "zod";
import { cardExtractionSchema } from "../../shared/extraction.ts";

export const EXTRACTION_SCHEMA_NAME = "business_card";

let cached: Record<string, unknown> | undefined;

/**
 * JSON Schema of a card reading, derived from the one zod schema the rest of the product uses, so
 * what the model is asked for and what is validated afterwards cannot drift apart. It stays inside
 * the subset every provider's structured output accepts: closed objects with every property
 * required, arrays, strings and string enums.
 */
export function extractionJsonSchema(): Record<string, unknown> {
	if (cached === undefined) {
		const { $schema: _dialect, ...schema } = z.toJSONSchema(cardExtractionSchema) as Record<
			string,
			unknown
		>;
		cached = schema;
	}
	return structuredClone(cached);
}
