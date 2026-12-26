import { z } from "zod";
import { quadSchema } from "./geometry.ts";
import { CARD_SIDES, CARD_STATUSES, EXTRACTION_STATUSES } from "./vocab.ts";

/**
 * Wire shapes of the HTTP API. The server builds its responses with these schemas and the web
 * client parses with the same ones, so the two cannot drift apart silently.
 */

export const healthSchema = z.object({
	status: z.literal("ok"),
	version: z.string(),
	backend: z.enum(["local", "supabase"]),
});
export type Health = z.infer<typeof healthSchema>;

export const cardImageSchema = z.object({
	id: z.string(),
	side: z.enum(CARD_SIDES),
	/** Blob keys. The client fetches bytes from `/api/blobs/<key>`. */
	originalSha: z.string(),
	croppedSha: z.string().nullable(),
	thumbSha: z.string().nullable(),
	width: z.number().int(),
	height: z.number().int(),
	quad: quadSchema.nullable(),
	cropMethod: z.string(),
	rotation: z.number().int(),
});
export type CardImage = z.infer<typeof cardImageSchema>;

export const cardSummarySchema = z.object({
	id: z.string(),
	status: z.enum(CARD_STATUSES),
	extractionStatus: z.enum(EXTRACTION_STATUSES),
	personId: z.string().nullable(),
	receivedDate: z.string().nullable(),
	createdAt: z.string(),
	images: z.array(cardImageSchema),
});
export type CardSummary = z.infer<typeof cardSummarySchema>;

export const cardListSchema = z.object({
	items: z.array(cardSummarySchema),
	/** Pass as `cursor` to get the next page. Null on the last page. */
	nextCursor: z.string().nullable(),
});
export type CardList = z.infer<typeof cardListSchema>;

export const pageQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(200).default(50),
	cursor: z.string().min(1).optional(),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

export function blobUrl(sha256: string): string {
	return `/api/blobs/${sha256}`;
}
