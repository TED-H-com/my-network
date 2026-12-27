import { z } from "zod";
import type { Queryable } from "../db/schema.ts";
import { enqueueJob } from "../jobs/queue.ts";

/**
 * The background work of a card, as jobs.
 *
 * `card.prepare` flattens the pictures and looks for codes and faces; `card.read` has the card
 * read and builds the draft. Both are queued for one revision of the card's pictures: when the
 * pictures change, a new revision is queued and whatever was under way for the old one finds
 * that out and drops its result.
 */
export const CARD_JOBS = {
	prepare: "card.prepare",
	read: "card.read",
	/** Looks at photos and card pictures no face model has seen yet. */
	faces: "faces.backfill",
	duplicates: "people.duplicates",
} as const;

export const cardJobPayloadSchema = z.object({ cardId: z.string(), rev: z.number().int() });
export type CardJobPayload = z.infer<typeof cardJobPayloadSchema>;

export const cardJobKey = (kind: "prepare" | "read", cardId: string, rev: number): string =>
	`${CARD_JOBS[kind]}:${cardId}:${rev}`;

/** Queues the work on a card's pictures. Queued once per revision however often it is asked. */
export function enqueuePrepare(db: Queryable, at: string, cardId: string, rev: number) {
	return enqueueJob(db, at, {
		kind: CARD_JOBS.prepare,
		payload: { cardId, rev } satisfies CardJobPayload,
		dedupeKey: cardJobKey("prepare", cardId, rev),
	});
}

/** Queues the reading of a card. */
export function enqueueRead(db: Queryable, at: string, cardId: string, rev: number) {
	return enqueueJob(db, at, {
		kind: CARD_JOBS.read,
		payload: { cardId, rev } satisfies CardJobPayload,
		dedupeKey: cardJobKey("read", cardId, rev),
		// The provider call has its own retries inside one attempt; these are for outages.
		maxAttempts: 4,
	});
}

export function enqueueFaceBackfill(db: Queryable, at: string) {
	return enqueueJob(db, at, { kind: CARD_JOBS.faces, payload: null, dedupeKey: CARD_JOBS.faces });
}
