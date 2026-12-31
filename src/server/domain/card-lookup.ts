import { z } from "zod";
import { cardListSchema, cardsQuerySchema } from "../../shared/api.ts";
import type { Queryable } from "../db/schema.ts";
import { listCards } from "./cards.ts";

// MCP and the CLI use descriptive filter names and the wall's card ID cursor.
const { q, status, personId, limit, cursor } = cardsQuerySchema.shape;
export const cardLookupSchema = z.object({ query: q, status, contact: personId, limit, cursor });

export async function lookupCards(
	db: Queryable,
	{ query, contact, ...page }: z.infer<typeof cardLookupSchema>,
) {
	return cardListSchema.parse(await listCards(db, { ...page, q: query, personId: contact }));
}
