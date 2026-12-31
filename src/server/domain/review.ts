import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ReviewQuery as ReviewFilters } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { ReviewItem } from "../../shared/model.ts";
import {
	personCandidateSchema,
	type ReviewPayloads,
	reviewPayloadSchemas,
	reviewSubject,
	type TitleHistoryPayload,
} from "../../shared/review.ts";
import {
	GOOGLE_REVIEW_KINDS,
	REVIEW_KINDS,
	type ReviewKind,
	type ReviewStatus,
} from "../../shared/vocab.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";
import { titleComparison } from "./title-history.ts";

/**
 * Storage of the questions the system asks the owner. What answering a question does lives with
 * the feature that asked it; this module only opens, lists and closes them.
 */

export function contactsChanged(): never {
	throw new AppError("conflict", "These contacts changed. Reload before answering.");
}

// Cover the same columns as updateReviewRow. Object key order and the internal
// title/Google refresh marker can change without changing the question.
function reviewRevision(
	row: ReviewItemTable,
	comparison?: TitleHistoryPayload,
	stored = reviewObject(row.payload_json),
) {
	const question = {
		...row,
		payload_json: { ...stored, revision: undefined, contributors: undefined },
		comparison: comparison && { ...comparison, revision: undefined },
	};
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

export function reviewChanged(): never {
	throw new AppError("conflict", "This question changed. Reload before answering.", {
		details: { reason: "review_changed" },
	});
}

export function checkReviewRevision(
	row: ReviewItemTable | undefined,
	revision: string,
	comparison?: TitleHistoryPayload,
) {
	if (!row || reviewRevision(row, comparison) !== revision) reviewChanged();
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
	if (row?.status !== "open" || !sameQuestion(row, initial)) {
		if (stale) throw stale;
		contactsChanged();
	}
	return row;
}

// Optimistic question checks and undo fingerprints bind the agreement,
// not additions to its private history. Preserve legacy text otherwise.
export function withoutContributors(json: string) {
	if (!/"(contributors|agreements|localJob|destinationRoleId|erased)"/.test(json)) return json;
	const saved = reviewObject(json);
	delete saved.contributors;
	delete saved.contributorsIncomplete;
	delete saved.erased;
	return JSON.stringify(saved);
}

function sameQuestion(row: ReviewItemTable, initial: ReviewItemTable) {
	return isDeepStrictEqual(
		{ ...row, payload_json: withoutContributors(row.payload_json) },
		{ ...initial, payload_json: withoutContributors(initial.payload_json) },
	);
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

// Card paths only serve undo. Face sources also identify evidence for erasure.
function closedPayload(row: ReviewItemTable) {
	if (row.kind !== "duplicate_person") return row.payload_json;
	const payload = reviewObject(row.payload_json);
	delete payload.candidateSources;
	return JSON.stringify(payload);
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
		{
			status,
			resolved_at: at,
			resolution_json: JSON.stringify(resolution),
			payload_json: closedPayload(row),
		},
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
	faceSources?: FaceSource[];
}

export function reviewObject(json: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(json);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			const payload = parsed as Record<string, unknown>;
			// Old Google questions included internal field provenance. It no longer
			// participates in display, revision checks or comparisons.
			delete payload.agreements;
			delete payload.localJob;
			delete payload.destinationRoleId;
			return payload;
		}
	} catch {
		return {};
	}
	return {};
}

export function toReviewItem(row: ReviewItemTable, comparison?: TitleHistoryPayload): ReviewItem {
	const stored = reviewObject(row.payload_json);
	const revision = reviewRevision(row, comparison, stored);
	const payload: Record<string, unknown> = comparison ? { ...comparison } : stored;
	if (row.kind === "title_history") {
		delete payload.blockIdentityId;
		delete payload.otherCardId;
		delete payload.revision;
		payload.notOnCard = (payload.notOnCard as TitleHistoryPayload["notOnCard"]).map(
			({ id, title }) => ({ id, title }),
		);
	}
	delete payload.contributors;
	if (row.kind === "duplicate_person") delete payload.originalPersonIds;
	if (row.kind === "face_match" || row.kind === "duplicate_person") delete payload.candidateSources;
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
	let payload = JSON.stringify({
		...parsed,
		...(pair && { originalPersonIds: pair.personIds }),
		candidateSources: item.faceSources,
	});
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
	const withdrawn = item.kind === "face_match" && resolution.reason === "no_candidates";
	if (existing.status !== "open" && !options.reopen && !reversed && !retiredRole && !withdrawn)
		return { id: null, asked: false };
	if (
		item.kind === "google_conflict" ||
		item.kind === "google_update" ||
		item.kind === "title_history"
	)
		payload = JSON.stringify({ ...parsed, revision: newId() });
	if ("scope" in parsed && parsed.scope === "card" && existing.status === "open") {
		const sources = sourcesFor(existing, parsed);
		payload = JSON.stringify(shortlist(parsed, sources));
	}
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
	const rows = await query.returningAll().execute();
	for (const row of rows) {
		const payload_json = closedPayload(row);
		if (payload_json !== row.payload_json) await updateReviewRow(db, row, { payload_json });
	}
	return rows.length;
}

export async function getReviewRow(
	db: Queryable,
	id: string,
	guarded = false,
): Promise<ReviewItemTable> {
	const row = await db
		.selectFrom("review_item")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirst();
	if (row === undefined) {
		if (guarded) reviewChanged();
		throw new AppError("not_found", "Review item not found");
	}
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

/** How a stored duplicate pair reads once its repair is saved. A list or a count can show it first. */
export type PairUpdate = Pick<
	ReviewItemTable,
	"person_id" | "payload_json" | "subject_key" | "status" | "resolution_json" | "resolved_at"
>;
export type PairUpdates = Map<ReviewItemTable, PairUpdate>;

/** Visibility is set by the server, outside the public filter schema. */
export type ReviewQuery = ReviewFilters & { excludeGoogle?: boolean };

/** Newest first. Ids are time-ordered, so the id is the cursor. */
export async function listReviewItems(
	db: Queryable,
	query: ReviewQuery,
	updates?: PairUpdates,
): Promise<{ items: ReviewItem[]; nextCursor: string | null }> {
	// Overfetch one row per possible removal so filtering never shortens a
	// page or hides its cursor. Reopened pairs can enter from another status.
	const pairs = query.kind === undefined || query.kind === "duplicate_person" ? updates : undefined;
	let select = db
		.selectFrom("review_item")
		.selectAll()
		.where("status", "=", query.status)
		.orderBy("id", "desc")
		.limit(query.limit + 1 + (pairs?.size ?? 0));
	if (query.excludeGoogle) select = select.where("kind", "not in", GOOGLE_REVIEW_KINDS);
	if (query.kind === "google") select = select.where("kind", "in", GOOGLE_REVIEW_KINDS);
	else if (query.kind !== undefined) select = select.where("kind", "=", query.kind);
	if (query.cursor !== undefined) select = select.where("id", "<", query.cursor);
	let rows = await select.execute();
	if (pairs?.size) {
		const changed = new Set<string>();
		const projected: ReviewItemTable[] = [];
		for (const [row, next] of pairs) {
			changed.add(row.id);
			if (next.status === query.status && (query.cursor === undefined || row.id < query.cursor))
				projected.push({ ...row, ...next });
		}
		rows = rows
			.filter((row) => !changed.has(row.id))
			.concat(projected)
			.sort((a, b) => (a.id < b.id ? 1 : -1));
	}
	const page = rows.slice(0, query.limit);
	return {
		items: await Promise.all(
			page.map(async (row) => {
				if (row.kind !== "title_history" || row.status !== "open") return toReviewItem(row);
				const result = await titleComparison(
					db,
					row.person_id,
					row.card_id,
					reviewPayload(row, "title_history"),
				);
				return toReviewItem(row, typeof result === "string" ? undefined : result.comparison);
			}),
		),
		nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
	};
}

export async function countOpenReviewItems(
	db: Queryable,
	updates?: PairUpdates,
): Promise<Record<ReviewKind, number>> {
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
	if (updates) {
		for (const [row, next] of updates)
			counts.duplicate_person += Number(next.status === "open") - Number(row.status === "open");
	}
	return counts;
}

export interface ReviewMapping {
	people?: { keptId: string; mergedId: string };
	roles: Map<string, string>;
	titles: Map<string, string>;
}

type Shortlist = Extract<ReviewPayloads["duplicate_person"], { candidates: unknown }>;
const cardSources = personCandidateSchema.extend({ moves: z.array(z.string()) }).array();
type Source = z.infer<typeof cardSources>[number];

type FaceMatch = ReviewPayloads["face_match"]["candidates"][number];
export type FaceSource = FaceMatch & { evidenceFaceId: string };

// The matcher and stored copies use the same order, including partial undos.
export function compareFaceMatches(a: FaceMatch, b: FaceMatch) {
	return (
		b.similarity - a.similarity || (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : 0)
	);
}

// Keep every ranked contribution, even when several people now share a single
// visible match. The last merge in each path is the only one that can move it back.
function shortlist(payload: Shortlist, sources: Source[]) {
	return { ...payload, ...shortlistEntries(sources) };
}

// Older face sources have only moves. Never project either private field.
type StoredSource = (FaceMatch | Shortlist["candidates"][number]) & {
	moves?: string[];
	evidenceFaceId?: string;
};

export function shortlistEntries(sources: StoredSource[]) {
	const seen = new Set<string>();
	const candidates = sources.flatMap(({ moves, evidenceFaceId, ...candidate }) => {
		if (seen.has(candidate.personId)) return [];
		seen.add(candidate.personId);
		return [candidate];
	});
	return {
		candidates,
		...(sources.some((s) => s.evidenceFaceId || s.moves?.length) && {
			candidateSources: sources,
		}),
	};
}

// A refresh may change one score, remove a match or add a new one. Carry
// provenance only for entries still offered with the very same evidence.
function sourcesFor(row: ReviewItemTable, payload: Shortlist): Source[] {
	const raw = reviewObject(row.payload_json);
	const sources = Array.isArray(raw.candidateSources)
		? cardSources.safeParse(raw.candidateSources).data
		: undefined;
	if (sources) {
		if (isDeepStrictEqual(shortlist(payload, sources).candidates, payload.candidates))
			return sources;
		return payload.candidates.flatMap((candidate): Source[] => {
			const matches = sources.filter((s) => s.personId === candidate.personId);
			const first = matches[0];
			if (first && isDeepStrictEqual(first, { ...candidate, moves: first.moves })) return matches;
			return [{ ...candidate, moves: [] }];
		});
	}
	return payload.candidates.map((candidate) => ({ ...candidate, moves: [] }));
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

function mappedReview(row: ReviewItemTable, mapping: ReviewMapping, candidateMove?: string) {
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
			if (!("candidates" in prior)) return;
			const sources = sourcesFor(row, prior).map((source) =>
				candidateMove && source.personId === people?.mergedId
					? { ...source, personId: people.keptId, moves: [...source.moves, candidateMove] }
					: source,
			);
			payload = shortlist(prior, sources);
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
	/** Private to this question. A later snapshot must not link to an erased merge. */
	candidateMove?: string;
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
							eb("kind", "=", "duplicate_person"),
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
		const candidateMove = before.kind === "duplicate_person" ? newId() : undefined;
		const after = mappedReview(before, mapping, candidateMove);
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
		changes.push({ before, after, ...(candidateMove && { candidateMove }) });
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

// Older snapshots have no paths. Only infer a move when the source was
// the sole contributor to this keeper and its evidence still matches.
function legacySource(before: ReviewItemTable, people: NonNullable<ReviewMapping["people"]>) {
	const original = reviewPayload(before, before.kind);
	if (!("candidates" in original) || original.candidates.some((p) => p.personId === people.keptId))
		return;
	const prior = original.candidates.find((p) => p.personId === people.mergedId);
	return prior && { ...prior, personId: people.keptId, moves: [] };
}

async function restoreShortlist(
	db: Queryable,
	row: ReviewItemTable,
	before: ReviewItemTable,
	after: NonNullable<ReviewChange["after"]>,
	people: NonNullable<ReviewMapping["people"]>,
	candidateMove: string | undefined,
) {
	if (row.kind !== before.kind || row.card_id !== before.card_id) return;
	const payload = reviewPayload(row, "duplicate_person");
	if (!("candidates" in payload)) return;
	const person_id = row.person_id === after.person_id ? before.person_id : row.person_id;
	const legacy = !candidateMove;
	if (legacy && row.payload_json === after.payload_json && row.person_id === after.person_id) {
		// A legacy snapshot is the only record of two candidates folded into one.
		await updateReviewRow(db, row, {
			person_id,
			payload_json: before.payload_json,
		});
		return;
	}
	const unmarked = legacy ? legacySource(before, people) : undefined;
	const sources = sourcesFor(row, payload).map((source) => {
		if (source.personId !== people.keptId) return source;
		if (
			candidateMove ? source.moves.at(-1) !== candidateMove : !isDeepStrictEqual(source, unmarked)
		)
			return source;
		return { ...source, personId: people.mergedId, moves: source.moves.slice(0, -1) };
	});
	const payload_json = JSON.stringify(shortlist(payload, sources));
	if (person_id !== row.person_id || payload_json !== row.payload_json)
		await updateReviewRow(db, row, { person_id, payload_json });
}

export async function restoreReviews(
	db: Queryable,
	at: string,
	changes: ReviewChange[],
	mergeId: string,
	skipped: string[] = [],
	people?: ReviewMapping["people"],
) {
	for (const { before, after, candidateMove } of changes) {
		// Older merge snapshots also contain pair moves. Only their origins are needed now.
		// Even old face moves are snapshots only. Refresh after returning the media.
		if (before.subject_key.startsWith("duplicate_person:pair:") || before.kind === "face_match")
			continue;
		if (before.card_id !== null && skipped.includes(before.card_id)) continue;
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
			if (row.status !== "open" || row.subject_key !== after.subject_key) continue;
			if (people && row.kind === "duplicate_person") {
				await restoreShortlist(db, row, before, after, people, candidateMove);
				continue;
			}
			if (row.person_id !== after.person_id || row.payload_json !== after.payload_json) continue;
		} else if (row.status === "open") continue;
		await restoreQuestion(db, at, row, before, mergeId);
	}
}
