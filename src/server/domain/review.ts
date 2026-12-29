import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ReviewQuery as ReviewFilters } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { ReviewItem } from "../../shared/model.ts";
import { type ReviewPayloads, reviewPayloadSchemas, reviewSubject } from "../../shared/review.ts";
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

export function contactsChanged(): never {
	throw new AppError("conflict", "These contacts changed. Reload before answering.");
}

// Cover the same columns as updateReviewRow. Object key order and the internal
// title/Google refresh marker can change without changing the question.
function reviewRevision(row: ReviewItemTable, payload = reviewObject(row.payload_json)) {
	const question = { ...row, payload_json: { ...payload, revision: undefined } };
	const json = JSON.stringify(question, (_, value: unknown) => {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
		const fields = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(fields)
				.sort()
				.map((key) => [key, fields[key]]),
		);
	});
	return createHash("sha256").update(json).digest("base64url");
}

export function checkReviewRevision(row: ReviewItemTable | undefined, revision: string) {
	if (!row || reviewRevision(row) !== revision)
		throw new AppError("conflict", "This question changed. Reload before answering.", {
			details: { reason: "review_changed" },
		});
}

// Compare the request's first read with the question under the writer lock.
// A refresh or undo can reuse the id while changing what the answer means.
export async function currentReview(
	db: Queryable,
	initial: ReviewItemTable,
	stale?: AppError,
	revision?: string,
) {
	const row = await db
		.selectFrom("review_item")
		.selectAll()
		.where("id", "=", initial.id)
		.executeTakeFirst();
	if (revision !== undefined) checkReviewRevision(row, revision);
	if (row && row.status !== "open" && !stale)
		throw new AppError("conflict", "This question is already answered");
	if (row?.status !== "open" || !isDeepStrictEqual(row, initial)) {
		if (stale) throw stale;
		contactsChanged();
	}
	return row;
}

// A standalone statement can bypass Postgres's advisory writer lock. Match the
// entire row, including nullable owners and the resolution being undone.
export async function updateReviewRow(
	db: Queryable,
	row: ReviewItemTable,
	changes: Partial<ReviewItemTable>,
	stale?: AppError,
) {
	const result = await db
		.updateTable("review_item")
		.set(changes)
		.where("id", "=", row.id)
		.where("kind", "=", row.kind)
		.where("status", "=", row.status)
		.where("subject_key", "=", row.subject_key)
		.where("person_id", row.person_id === null ? "is" : "=", row.person_id)
		.where("card_id", row.card_id === null ? "is" : "=", row.card_id)
		.where("payload_json", "=", row.payload_json)
		.where("resolution_json", row.resolution_json === null ? "is" : "=", row.resolution_json)
		.where("created_at", "=", row.created_at)
		.where("resolved_at", row.resolved_at === null ? "is" : "=", row.resolved_at)
		.executeTakeFirst();
	if (!result.numUpdatedRows) {
		if (stale) throw stale;
		contactsChanged();
	}
}

export function closeReviewRow(
	db: Queryable,
	at: string,
	row: ReviewItemTable,
	status: Exclude<ReviewStatus, "open">,
	resolution: unknown,
	stale?: AppError,
) {
	if (row.status !== "open") contactsChanged();
	return updateReviewRow(
		db,
		row,
		{ status, resolved_at: at, resolution_json: JSON.stringify(resolution) },
		stale,
	);
}

export interface NewReviewItem<K extends ReviewKind> {
	kind: K;
	/** One question per subject: see `reviewSubject`. */
	subjectKey: string;
	cardId?: string | null;
	personId?: string | null;
	payload: ReviewPayloads[K];
}

export function reviewObject(json: string): Record<string, unknown> {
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
	const revision = reviewRevision(row, payload);
	if (row.kind === "duplicate_person") delete payload.originalPersonIds;
	// Carry the operation that closed the question even if the pair is later merged again.
	const mergeId =
		row.kind === "duplicate_person" && row.resolution_json
			? reviewObject(row.resolution_json).mergeId
			: undefined;
	return {
		...(typeof mergeId === "string" && { mergeId }),
		id: row.id,
		revision,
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
	options: { reopen?: boolean; activePair?: boolean } = {},
): Promise<{ id: string | null; asked: boolean }> {
	const parsed = reviewPayloadSchemas[item.kind].parse(item.payload);
	const pair = "scope" in parsed && parsed.scope === "pair" ? parsed : undefined;
	let payload = JSON.stringify(pair ? { ...pair, originalPersonIds: pair.personIds } : parsed);
	const existing = await db
		.selectFrom("review_item")
		.selectAll()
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
	// Scans only ask about two active people. An old "merged" resolution for
	// such a pair is from a reversed merge, never a "different people" decision.
	const resolution = reviewObject(existing.resolution_json ?? "{}");
	const reversed =
		options.activePair &&
		pair &&
		existing.status === "resolved" &&
		resolution.answer !== "different" &&
		(resolution.answer === "merged" || typeof resolution.keptId === "string");
	const retiredRole = item.kind === "duplicate_role" && resolution.reason === "person_unmerge";
	if (existing.status !== "open" && !options.reopen && !reversed && !retiredRole)
		return { id: null, asked: false };
	if (
		item.kind === "google_conflict" ||
		item.kind === "google_update" ||
		item.kind === "title_history"
	)
		payload = JSON.stringify({ ...parsed, revision: newId() });
	if (pair) {
		const { deferred, originalPersonIds } = reviewObject(existing.payload_json);
		// Scanning the keeper can refresh evidence but cannot change whose question it is.
		payload = JSON.stringify({
			...pair,
			...(typeof deferred === "boolean" && { deferred }),
			originalPersonIds,
		});
	}
	await updateReviewRow(db, existing, {
		status: "open",
		card_id: item.cardId ?? null,
		person_id: item.personId ?? null,
		payload_json: payload,
		resolution_json: null,
		resolved_at: null,
		...(existing.status === "open" ? {} : { created_at: at }),
	});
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
): Promise<{ items: ReviewItem[]; nextCursor: string | null; hasLegacyPair: boolean }> {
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
		hasLegacyPair: page.some((row) => {
			if (row.status !== "open" || row.kind !== "duplicate_person") return false;
			const { data } = reviewPayloadSchemas.duplicate_person.safeParse(
				reviewObject(row.payload_json),
			);
			return data?.scope === "pair" && !data.originalPersonIds;
		}),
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

export interface ReviewMapping {
	people?: { keptId: string; mergedId: string };
	roles: Map<string, string>;
	titles: Map<string, string>;
}

function mapCandidates<T extends { personId: string }>(
	candidates: T[],
	target: (id: string) => string,
) {
	const seen = new Set<string>();
	return candidates.flatMap((candidate) => {
		const personId = target(candidate.personId);
		if (seen.has(personId)) return [];
		seen.add(personId);
		return [{ ...candidate, personId }];
	});
}

export function mapTitleHistory(payload: ReviewPayloads["title_history"], mapping: ReviewMapping) {
	const titles = (refs: typeof payload.added) =>
		refs.map((ref) => ({ ...ref, id: mapping.titles.get(ref.id) ?? ref.id }));
	return {
		...payload,
		identityId: mapping.roles.get(payload.identityId) ?? payload.identityId,
		added: titles(payload.added),
		notOnCard: titles(payload.notOnCard),
	};
}

function mappedReview(row: ReviewItemTable, mapping: ReviewMapping) {
	const { people, roles } = mapping;
	const person = (id: string) => (people && id === people.mergedId ? people.keptId : id);
	const person_id = row.person_id && person(row.person_id);
	let subject_key = row.subject_key;
	let payload: unknown;
	switch (row.kind) {
		case "tag_suggestion":
			// A fresh suggestion for the combined contact supersedes this one.
			if (person_id && person_id !== row.person_id)
				subject_key = `${reviewSubject.tagSuggestion(person_id)}:${row.id}`;
			break;
		case "duplicate_person": {
			const prior = reviewPayload(row, row.kind);
			if (prior.scope === "pair") return;
			payload = { ...prior, candidates: mapCandidates(prior.candidates, person) };
			break;
		}
		case "face_match": {
			const prior = reviewPayload(row, row.kind);
			payload = { ...prior, candidates: mapCandidates(prior.candidates, person) };
			break;
		}
		case "title_history": {
			const next = mapTitleHistory(reviewPayload(row, row.kind), mapping);
			if (row.card_id) subject_key = reviewSubject.titleHistory(row.card_id, next.identityId);
			payload = next;
			break;
		}
		case "duplicate_role": {
			const [a, b] = reviewPayload(row, row.kind).identityIds;
			const left = roles.get(a) ?? a,
				right = roles.get(b) ?? b;
			if (left === right) return null;
			subject_key = reviewSubject.duplicateRole(left, right);
			payload = { identityIds: [left, right] };
			break;
		}
	}
	return {
		person_id,
		subject_key,
		payload_json: payload ? JSON.stringify(payload) : row.payload_json,
	};
}

export interface ReviewChange {
	before: ReviewItemTable;
	after: Exclude<ReturnType<typeof mappedReview>, undefined>;
}

async function otherQuestion(db: Queryable, row: ReviewItemTable, subject: string) {
	if (row.subject_key === subject) return;
	return db
		.selectFrom("review_item")
		.select("id")
		.where("subject_key", "=", subject)
		.executeTakeFirst();
}

/** The subject may be in the payload alone, e.g. a candidate on somebody else's card. */
export async function moveReviews(
	db: Queryable,
	at: string,
	mergeId: string,
	mapping: ReviewMapping,
	personId: string,
) {
	const pair = mapping.people;
	const rows = await db
		.selectFrom("review_item")
		.selectAll()
		.where("status", "=", "open")
		.where("kind", "not in", GOOGLE_REVIEW_KINDS)
		.where((eb) =>
			pair
				? eb.or([
						eb("person_id", "=", pair.mergedId),
						eb.and([
							eb("kind", "in", ["face_match", "duplicate_person"]),
							eb("payload_json", "like", `%"${pair.mergedId}"%`),
						]),
					])
				: eb.and([
						eb("person_id", "=", personId),
						eb("kind", "in", ["duplicate_role", "title_history"]),
					]),
		)
		.execute();
	const changes: ReviewChange[] = [];
	for (const before of rows) {
		const after = mappedReview(before, mapping);
		if (after === undefined) continue;
		if (!after) {
			await closeReviewRow(db, at, before, "resolved", {
				answer: "merged",
				keptId: personId,
				mergeId,
			});
		} else {
			if (after.subject_key !== before.subject_key) {
				const existing = await otherQuestion(db, before, after.subject_key);
				if (existing) {
					// Only one question per pair. Independent tag and title suggestions
					// must both remain answerable, even when they now share a target.
					if (before.kind === "duplicate_role") {
						await closeReviewRow(db, at, before, "dismissed", {
							replacementId: existing.id,
							mergeId,
						});
						changes.push({ before, after: null });
						continue;
					}
					after.subject_key += `:${before.id}`;
				}
			}
			if (
				after.person_id === before.person_id &&
				after.subject_key === before.subject_key &&
				after.payload_json === before.payload_json
			)
				continue;
			await updateReviewRow(db, before, after);
		}
		changes.push({ before, after });
	}
	return changes;
}

async function restoreQuestion(
	db: Queryable,
	at: string,
	row: ReviewItemTable,
	before: ReviewItemTable,
	mergeId: string,
) {
	const existing = await otherQuestion(db, row, before.subject_key);
	await updateReviewRow(db, row, {
		person_id: before.person_id,
		payload_json: before.payload_json,
		subject_key: existing ? `replaced:${row.id}` : before.subject_key,
		status: existing ? "dismissed" : before.status,
		resolved_at: existing ? at : before.resolved_at,
		resolution_json: existing
			? JSON.stringify({ replacementId: existing.id, mergeId })
			: before.resolution_json,
	});
}

export async function restoreReviews(
	db: Queryable,
	at: string,
	changes: ReviewChange[],
	mergeId: string,
	skipped: string[] = [],
) {
	for (const { before, after } of changes) {
		// Older merge snapshots also contain pair moves. Only their origins are needed now.
		if (before.subject_key.startsWith("duplicate_person:pair:")) continue;
		if (before.card_id && skipped.includes(before.card_id)) continue;
		const row = await db
			.selectFrom("review_item")
			.selectAll()
			.where("id", "=", before.id)
			.executeTakeFirst();
		if (!row) continue;
		if (!after && row.status !== "open") {
			// Only undo this operation's resolution. A subsequent owner answer wins.
			const resolution = reviewObject(row.resolution_json ?? "{}");
			if (resolution.mergeId !== mergeId || resolution.answer === "different") continue;
		}
		if (after) {
			// A new face shortlist or other refreshed suggestion supersedes the old one.
			if (
				row.status !== "open" ||
				row.person_id !== after.person_id ||
				row.subject_key !== after.subject_key ||
				row.payload_json !== after.payload_json
			)
				continue;
		} else if (row.status === "open") continue;
		await restoreQuestion(db, at, row, before, mergeId);
	}
}
