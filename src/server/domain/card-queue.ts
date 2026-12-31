import { z } from "zod";
import { readDestinationSchema } from "../../shared/api.ts";
import type { CardTable, Queryable } from "../db/schema.ts";
import { isPostgres } from "../db/util.ts";
import { enqueueJob, enqueueNewJobs } from "../jobs/queue.ts";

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
	candidates: "card.candidates",
	/** Looks at photos and card pictures no face model has seen yet. */
	faces: "faces.backfill",
	duplicates: "people.duplicates",
} as const;

export const cardJobPayloadSchema = z.object({ cardId: z.string(), rev: z.number().int() });
export type CardJobPayload = z.infer<typeof cardJobPayloadSchema>;
export const prepareJobPayloadSchema = cardJobPayloadSchema.extend({
	prepared: z.array(z.string()).default([]),
});
export type PrepareJobPayload = z.infer<typeof prepareJobPayloadSchema>;
export const readJobPayloadSchema = cardJobPayloadSchema.extend({
	superseded: z.boolean().optional(),
	destination: readDestinationSchema.optional(),
	replaceVersion: z.string().optional(),
});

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

/** A failed duplicate check belongs to one preparation or reading, including a Read again. */
export function enqueueCandidateRefresh(
	db: Queryable,
	at: string,
	card: CardJobPayload,
	jobId: string,
) {
	return enqueueJob(db, at, {
		kind: CARD_JOBS.candidates,
		payload: card,
		dedupeKey: `${CARD_JOBS.candidates}:${jobId}`,
	});
}

export type ReadJobPayload = z.infer<typeof readJobPayloadSchema>;

/** Also used after preparation, bulk retries and reconciliation after a restore. */
async function readPayload(db: Queryable, cardId: string, rev: number): Promise<ReadJobPayload> {
	const card = await db
		.selectFrom("card")
		.select(["import_destination_json", "replace_draft_hash"])
		.where("id", "=", cardId)
		.executeTakeFirstOrThrow();
	return payloadForRead(cardId, rev, card);
}

type ReadPermission = Pick<CardTable, "import_destination_json" | "replace_draft_hash">;

function payloadForRead(cardId: string, rev: number, card: ReadPermission): ReadJobPayload {
	return {
		cardId,
		rev,
		...(card.import_destination_json && {
			destination: readDestinationSchema.parse(JSON.parse(card.import_destination_json)),
		}),
		...(card.replace_draft_hash && { replaceVersion: card.replace_draft_hash }),
	};
}

function readJob(payload: ReadJobPayload) {
	return {
		kind: CARD_JOBS.read,
		payload,
		dedupeKey: cardJobKey("read", payload.cardId, payload.rev),
		// The provider call has its own retries inside one attempt; these are for outages.
		maxAttempts: 4,
	};
}

/** Use the locked rows' permissions and preserve card order regardless of RETURNING order. */
export async function enqueueReadBatch(
	db: Queryable,
	at: string,
	cards: (ReadPermission & Pick<CardTable, "id" | "image_rev">)[],
) {
	if (!cards.length) return [];
	const jobs = cards.map((card) => readJob(payloadForRead(card.id, card.image_rev, card)));
	const created = await enqueueNewJobs(db, at, jobs);
	return jobs.filter((job) => created.has(job.dedupeKey)).map((job) => job.payload.cardId);
}

/** Queues the reading of a card. */
export async function enqueueRead(
	db: Queryable,
	at: string,
	cardId: string,
	rev: number,
	afterJobId?: string,
) {
	return enqueueJob(db, at, {
		...readJob(await readPayload(db, cardId, rev)),
		...(afterJobId === undefined ? {} : { afterJobId }),
	});
}

/** In the card write transaction, take turns with both claim and completion. */
export async function requestRead(tx: Queryable, at: string, cardId: string, rev: number) {
	const key = cardJobKey("read", cardId, rev);
	let query = tx
		.selectFrom("job")
		.select(["id", "status"])
		.where("dedupe_key", "=", key)
		.where("status", "in", ["queued", "running"]);
	if (isPostgres(tx)) query = query.forUpdate();
	const active = await query.executeTakeFirst();
	if (active?.status === "queued") {
		// A second confirmation before claim supersedes the queued permission.
		await tx
			.updateTable("job")
			.set({ payload_json: JSON.stringify(await readPayload(tx, cardId, rev)) })
			.where("id", "=", active.id)
			.execute();
		return;
	}
	if (active !== undefined) {
		// The worker already holds its copy of the payload. Let that attempt finish, but
		// after a shutdown or retry only the new job should spend another provider call.
		await tx
			.updateTable("job")
			.set({ dedupe_key: null, payload_json: JSON.stringify({ cardId, rev, superseded: true }) })
			.where("id", "=", active.id)
			.execute();
	}
	await enqueueRead(tx, at, cardId, rev, active?.id);
}

export function enqueueFaceBackfill(db: Queryable, at: string) {
	return enqueueJob(db, at, { kind: CARD_JOBS.faces, payload: null, dedupeKey: CARD_JOBS.faces });
}
