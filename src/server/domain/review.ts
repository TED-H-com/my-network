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
import { currentMerge } from "./changelog.ts";
import type { PersonMergeRecord } from "./merge-record.ts";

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
	options: { reopen?: boolean; activePair?: boolean } = {},
): Promise<{ id: string | null; asked: boolean }> {
	const parsed = reviewPayloadSchemas[item.kind].parse(item.payload);
	let payload = JSON.stringify(parsed);
	const existing = await db
		.selectFrom("review_item")
		.select(["id", "status", "resolution_json", "payload_json"])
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
	const pair =
		item.kind === "duplicate_person" && "scope" in item.payload && item.payload.scope === "pair";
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
		const { deferred } = reviewObject(existing.payload_json);
		if (typeof deferred === "boolean") payload = JSON.stringify({ ...item.payload, deferred });
	}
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
			if (prior.scope === "pair") {
				const [a, b] = prior.personIds;
				if (person(a) === person(b)) return null;
				subject_key = reviewSubject.duplicatePair(person(a), person(b));
				payload = { ...prior, personIds: [person(a), person(b)] };
			} else payload = { ...prior, candidates: mapCandidates(prior.candidates, person) };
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
	after: ReturnType<typeof mappedReview>;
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
	answered?: ReviewItemTable,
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
	// Before reference remapping was introduced a pair could still name
	// two earlier contacts and be missed by the query above.
	if (answered && !rows.some((row) => row.id === answered.id)) rows.push(answered);
	for (const before of rows) {
		const after = before.id === answered?.id ? null : mappedReview(before, mapping);
		if (!after) {
			await closeReviewItems(db, at, { ids: [before.id] }, "resolved", {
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
					if (before.kind === "duplicate_person" || before.kind === "duplicate_role") {
						await closeReviewItems(db, at, { ids: [before.id] }, "dismissed", {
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
			await db.updateTable("review_item").set(after).where("id", "=", before.id).execute();
		}
		changes.push({ before, after });
	}
	return changes;
}

type PersonUndo = {
	keptId: string;
	mergedId: string;
	endpoint: (id: string) => Promise<{ id: string; mergeId: string | undefined }>;
};

function otherEndpoint(before: ReviewItemTable, undo: PersonUndo) {
	const original = reviewPayload(before, "duplicate_person");
	if (original.scope !== "pair") return;
	return original.personIds.find((id) => id !== undo.mergedId);
}

function replaceEndpoint(row: ReviewItemTable, from: string, to: string) {
	return mappedReview(row, {
		people: { mergedId: from, keptId: to },
		roles: new Map(),
		titles: new Map(),
	});
}

/** Closed pairs retain their pre-collapse endpoints. If the other merge
 * closed this question, apply it to the original pair instead. Once reopened,
 * the live endpoints reflect any splits since the later snapshot was taken. */
async function undoPairEndpoint(
	db: Queryable,
	row: ReviewItemTable,
	{ before, after }: ReviewChange,
	undo: PersonUndo,
	mergeId: string,
) {
	const resolution = reviewObject(row.resolution_json ?? "{}");
	if (after && row.status !== "open" && resolution.mergeId !== mergeId) {
		if (
			typeof resolution.mergeId !== "string" ||
			(resolution.answer !== "merged" && !resolution.replacementId)
		)
			return;
		const other = otherEndpoint(before, undo);
		if (!other) return;
		const later = await undo.endpoint(other);
		if (later.mergeId !== resolution.mergeId) {
			// A further merge moved the replacement. Save the split until
			// restoreSplitPairs sees the original keeper return.
			if (later.mergeId && resolution.replacementId) {
				const split = replaceEndpoint(row, undo.keptId, undo.mergedId);
				if (split)
					await db
						.updateTable("review_item")
						.set({ ...split, subject_key: `replaced:${row.id}` })
						.where("id", "=", row.id)
						.execute();
			}
			return;
		}
		if (resolution.replacementId) await rememberPairMoves(db, before, other, later.id);
		return replaceEndpoint(before, other, later.id);
	}
	if (row.subject_key === (after ?? before).subject_key) return before;
	const current = reviewPayload(row, "duplicate_person");
	if (current.scope !== "pair" || !current.personIds.includes(undo.keptId)) {
		// A split recorded while this pair stayed closed already names the person
		// being restored. Resolve the other end in case it has since moved.
		if (
			current.scope === "pair" &&
			resolution.replacementId &&
			current.personIds.includes(undo.mergedId)
		) {
			const other = otherEndpoint(row, undo);
			if (other) return replaceEndpoint(row, other, (await undo.endpoint(other)).id);
		}
		return;
	}
	return replaceEndpoint(row, undo.keptId, undo.mergedId);
}

async function restoreQuestion(
	db: Queryable,
	at: string,
	row: ReviewItemTable,
	before: ReviewItemTable,
	target: NonNullable<ReviewChange["after"]>,
	mergeId: string,
	undo?: PersonUndo,
) {
	const existing = await otherQuestion(db, row, target.subject_key);
	let replacedByMerge = mergeId;
	if (existing && undo && row.kind === "duplicate_person") {
		const other = otherEndpoint(before, undo);
		if (other) replacedByMerge = (await undo.endpoint(other)).mergeId ?? mergeId;
	}
	// Keep the corrected endpoints even when another question owns their
	// subject. The remaining merge can then reverse its endpoint as usual.
	await db
		.updateTable("review_item")
		.set({
			person_id: target.person_id,
			payload_json: target.payload_json,
			subject_key: existing ? `replaced:${row.id}` : target.subject_key,
			status: existing ? "dismissed" : before.status,
			resolved_at: existing ? at : before.resolved_at,
			resolution_json: existing
				? JSON.stringify({ replacementId: existing.id, mergeId: replacedByMerge })
				: before.resolution_json,
		})
		.where("id", "=", row.id)
		.execute();
}

/** While a pair was dismissed, later merges had no open question to move.
 * Give each outstanding step its own reversible move. Keep the other side
 * at its split ID so erasing a former keeper cannot erase this instruction. */
async function rememberPairMoves(
	db: Queryable,
	original: ReviewItemTable,
	source: string,
	target: string,
) {
	let before = original;
	const seen = new Set<string>();
	while (source !== target && !seen.has(source)) {
		seen.add(source);
		const merge = await currentMerge(db, source, "merge");
		if (!merge?.after_json) return;
		const record = JSON.parse(merge.after_json) as PersonMergeRecord;
		if (!record.reviewChanges) return;
		const after = replaceEndpoint(before, source, record.keptId);
		if (!after) return;
		const changes = record.reviewChanges.filter((change) => change.before.id !== original.id);
		changes.push({ before, after });
		await db
			.updateTable("change_log")
			.set({ after_json: JSON.stringify({ ...record, reviewChanges: changes }) })
			.where("id", "=", merge.id)
			.execute();
		source = record.keptId;
		before = { ...before, ...after };
	}
}

/** A split recorded during a collision still names the absorbed person.
 * Revisit it when their keeper returns, or when undoing the closing merge
 * itself on older data. The closing merge ID survives replacement erasure. */
async function restoreSplitPairs(db: Queryable, at: string, undo: PersonUndo) {
	const restored = new Set<string>();
	const rows = await db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "duplicate_person")
		.where("status", "=", "dismissed")
		.where("subject_key", "like", "replaced:%")
		.orderBy("id")
		.execute();
	if (!rows.length) return restored;
	const children = await db
		.selectFrom("person")
		.select("id")
		.where("merged_into", "=", undo.mergedId)
		.execute();
	const returning = new Set(children.map(({ id }) => id));
	for (const row of rows) {
		const resolution = reviewObject(row.resolution_json ?? "{}");
		if (typeof resolution.mergeId !== "string" || resolution.answer !== undefined) continue;
		const { data: payload } = reviewPayloadSchemas.duplicate_person.safeParse(
			reviewObject(row.payload_json),
		);
		if (payload?.scope !== "pair") continue;
		const source = payload.personIds.find((id) => returning.has(id) || id === undo.mergedId);
		if (!source) continue;
		const closing = await currentMerge(db, source, "merge");
		if (closing?.group_id !== resolution.mergeId) continue;
		const [a, b] = payload.personIds;
		const other = source === a ? b : a;
		const endpoint = await undo.endpoint(other);
		const before = {
			...row,
			status: "open" as const,
			subject_key: reviewSubject.duplicatePair(a, b),
			resolution_json: null,
			resolved_at: null,
		};
		const moved = replaceEndpoint(before, source, undo.mergedId);
		if (!moved) continue;
		const target = replaceEndpoint({ ...before, ...moved }, other, endpoint.id);
		if (!target) continue;
		await rememberPairMoves(db, before, source, undo.mergedId);
		await rememberPairMoves(db, before, other, endpoint.id);
		await restoreQuestion(db, at, row, before, target, endpoint.mergeId ?? resolution.mergeId);
		restored.add(row.id);
	}
	return restored;
}

export async function restoreReviews(
	db: Queryable,
	at: string,
	changes: ReviewChange[],
	mergeId: string,
	skipped: string[] = [],
	undo?: PersonUndo,
) {
	const restored = undo && (await restoreSplitPairs(db, at, undo));
	for (const change of changes) {
		if (restored?.has(change.before.id)) continue;
		const { before, after } = change;
		if (before.card_id && skipped.includes(before.card_id)) continue;
		const row = await db
			.selectFrom("review_item")
			.selectAll()
			.where("id", "=", before.id)
			.executeTakeFirst();
		if (!row) continue;
		const pair = before.subject_key.startsWith("duplicate_person:pair:");
		if (!after && row.status !== "open") {
			// Only undo this operation's resolution. A subsequent owner answer wins.
			const resolution = reviewObject(row.resolution_json ?? "{}");
			if (resolution.mergeId !== mergeId || resolution.answer === "different") continue;
		}
		if (pair && undo) {
			const target = await undoPairEndpoint(db, row, change, undo, mergeId);
			if (target) await restoreQuestion(db, at, row, before, target, mergeId, undo);
			continue;
		}
		if (after) {
			// A new face shortlist or other refreshed suggestion supersedes the old one.
			if (
				row.status !== "open" ||
				row.subject_key !== after.subject_key ||
				row.payload_json !== after.payload_json
			)
				continue;
		} else if (row.status === "open") continue;
		await restoreQuestion(db, at, row, before, before, mergeId);
	}
}
