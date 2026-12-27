import type { ReviewQuery as ReviewFilters } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { ReviewItem } from "../../shared/model.ts";
import { type ReviewPayloads, reviewPayloadSchemas } from "../../shared/review.ts";
import {
	GOOGLE_REVIEW_KINDS,
	REVIEW_KINDS,
	type ReviewKind,
	type ReviewStatus,
} from "../../shared/vocab.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";

/**
 * Storage of the questions the system asks the owner. What answering a question does lives with
 * the feature that asked it; this module only opens, lists and closes them.
 */

export interface NewReviewItem<K extends ReviewKind> {
	kind: K;
	/** One question per subject: see `reviewSubject`. */
	subjectKey: string;
	cardId?: string | null;
	personId?: string | null;
	payload: ReviewPayloads[K];
}

function reviewObject(json: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(json);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		return {};
	}
	return {};
}

export function toReviewItem(row: ReviewItemTable): ReviewItem {
	const payload = reviewObject(row.payload_json);
	// Carry the operation that closed the question even if the pair is later merged again.
	const mergeId =
		row.kind === "duplicate_person" && row.resolution_json
			? reviewObject(row.resolution_json).mergeId
			: undefined;
	return {
		...(typeof mergeId === "string" && { mergeId }),
		id: row.id,
		kind: row.kind,
		status: row.status,
		cardId: row.card_id,
		personId: row.person_id,
		payload,
		createdAt: row.created_at,
		resolvedAt: row.resolved_at,
	};
}

/**
 * Opens a question, or refreshes it when the same subject is already open.
 *
 * A question the owner has already answered or dismissed is not asked again unless `reopen` is
 * set, which is for the case where the facts changed (the card was read again, for example).
 * Returns the id of the open question, or null when it stays closed.
 */
export async function openReviewItem<K extends ReviewKind>(
	db: Queryable,
	at: string,
	item: NewReviewItem<K>,
	options: { reopen?: boolean } = {},
): Promise<string | null> {
	return (await askReviewItem(db, at, item, options)).id;
}

/** As `openReviewItem`, also telling whether the question is newly asked or was open already. */
export async function askReviewItem<K extends ReviewKind>(
	db: Queryable,
	at: string,
	item: NewReviewItem<K>,
	options: { reopen?: boolean } = {},
): Promise<{ id: string | null; asked: boolean }> {
	const payload = JSON.stringify(reviewPayloadSchemas[item.kind].parse(item.payload));
	const existing = await db
		.selectFrom("review_item")
		.select(["id", "status"])
		.where("subject_key", "=", item.subjectKey)
		.executeTakeFirst();
	if (existing === undefined) {
		const id = newId();
		await db
			.insertInto("review_item")
			.values({
				id,
				kind: item.kind,
				status: "open",
				card_id: item.cardId ?? null,
				person_id: item.personId ?? null,
				subject_key: item.subjectKey,
				payload_json: payload,
				resolution_json: null,
				created_at: at,
				resolved_at: null,
			})
			.execute();
		return { id, asked: true };
	}
	if (existing.status !== "open" && options.reopen !== true) return { id: null, asked: false };
	await db
		.updateTable("review_item")
		.set({
			status: "open",
			card_id: item.cardId ?? null,
			person_id: item.personId ?? null,
			payload_json: payload,
			resolution_json: null,
			resolved_at: null,
			...(existing.status === "open" ? {} : { created_at: at }),
		})
		.where("id", "=", existing.id)
		.execute();
	return { id: existing.id, asked: existing.status !== "open" };
}

export interface ReviewFilter {
	ids?: readonly string[];
	kind?: ReviewKind | readonly ReviewKind[];
	cardId?: string;
	personId?: string | readonly string[];
	subjectKey?: string | readonly string[];
}

/** Closes every open question that matches all the given conditions. Returns how many. */
export async function closeReviewItems(
	db: Queryable,
	at: string,
	filter: ReviewFilter,
	status: Exclude<ReviewStatus, "open">,
	resolution: unknown,
): Promise<number> {
	if (
		filter.ids === undefined &&
		filter.cardId === undefined &&
		filter.personId === undefined &&
		filter.subjectKey === undefined
	) {
		throw new AppError("internal", "Refusing to close review items without a subject");
	}
	if (filter.ids !== undefined && filter.ids.length === 0) return 0;
	let query = db
		.updateTable("review_item")
		.set({ status, resolution_json: JSON.stringify(resolution ?? {}), resolved_at: at })
		.where("status", "=", "open");
	if (filter.ids !== undefined) query = query.where("id", "in", [...filter.ids]);
	if (filter.kind !== undefined)
		query = query.where(
			"kind",
			"in",
			typeof filter.kind === "string" ? [filter.kind] : filter.kind,
		);
	if (filter.cardId !== undefined) query = query.where("card_id", "=", filter.cardId);
	if (filter.personId !== undefined) {
		if (typeof filter.personId === "string") query = query.where("person_id", "=", filter.personId);
		else if (filter.personId.length) query = query.where("person_id", "in", filter.personId);
		else return 0;
	}
	if (filter.subjectKey !== undefined) {
		if (typeof filter.subjectKey === "string")
			query = query.where("subject_key", "=", filter.subjectKey);
		else if (filter.subjectKey.length) query = query.where("subject_key", "in", filter.subjectKey);
		else return 0;
	}
	const result = await query.executeTakeFirst();
	return Number(result.numUpdatedRows);
}

export async function getReviewRow(db: Queryable, id: string): Promise<ReviewItemTable> {
	const row = await db
		.selectFrom("review_item")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirst();
	if (row === undefined) throw new AppError("not_found", "Review item not found");
	return row;
}

/** The typed payload of a question. A payload that no longer validates is an internal error. */
export function reviewPayload<K extends ReviewKind>(
	row: Pick<ReviewItemTable, "kind" | "payload_json">,
	kind: K,
): ReviewPayloads[K] {
	if (row.kind !== kind) {
		throw new AppError("bad_request", `This review item is not of kind ${kind}`);
	}
	const parsed = reviewPayloadSchemas[kind].safeParse(JSON.parse(row.payload_json));
	if (!parsed.success) {
		throw new AppError("internal", "A stored review item has an unreadable payload", {
			cause: parsed.error,
		});
	}
	return parsed.data as ReviewPayloads[K];
}

export { reviewQuerySchema } from "../../shared/api.ts";

/** Visibility is set by the server, outside the public filter schema. */
export type ReviewQuery = ReviewFilters & { excludeGoogle?: boolean };

/** Newest first. Ids are time-ordered, so the id is the cursor. */
export async function listReviewItems(
	db: Queryable,
	query: ReviewQuery,
): Promise<{ items: ReviewItem[]; nextCursor: string | null }> {
	let select = db
		.selectFrom("review_item")
		.selectAll()
		.where("status", "=", query.status)
		.orderBy("id", "desc")
		.limit(query.limit + 1);
	if (query.excludeGoogle) select = select.where("kind", "not in", GOOGLE_REVIEW_KINDS);
	if (query.kind === "google") select = select.where("kind", "in", GOOGLE_REVIEW_KINDS);
	else if (query.kind !== undefined) select = select.where("kind", "=", query.kind);
	if (query.cursor !== undefined) select = select.where("id", "<", query.cursor);
	const rows = await select.execute();
	const page = rows.slice(0, query.limit);
	return {
		items: page.map(toReviewItem),
		nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
	};
}

export async function countOpenReviewItems(db: Queryable): Promise<Record<ReviewKind, number>> {
	const rows = await db
		.selectFrom("review_item")
		.select(["kind", (eb) => eb.fn.countAll<number>().as("count")])
		.where("status", "=", "open")
		.groupBy("kind")
		.execute();
	const counts = Object.fromEntries(REVIEW_KINDS.map((kind) => [kind, 0])) as Record<
		ReviewKind,
		number
	>;
	for (const row of rows) counts[row.kind] = Number(row.count);
	return counts;
}
