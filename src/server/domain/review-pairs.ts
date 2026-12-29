import { AppError } from "../../shared/errors.ts";
import {
	type DuplicatePersonPayload,
	reviewPayloadSchemas,
	reviewSubject,
} from "../../shared/review.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";
import { currentMerge } from "./changelog.ts";
import type { PersonMergeRecord } from "./merge-record.ts";
import { type ReviewChange, reviewObject } from "./review.ts";

type Pair = Extract<DuplicatePersonPayload, { scope: "pair" }>;
type Ids = Pair["personIds"];
type Question = { row: ReviewItemTable; payload: Pair };
type Target = Question & {
	ids: Ids;
	subject: string;
	original: boolean;
	/** The last merged record on each side's way to its current contact. */
	sources: string[];
};
type Operation = {
	keptId: string;
	mergedId: string;
	mergeId: string;
	questionId?: string | undefined;
	undo?: boolean;
};

function pairPayload(row: ReviewItemTable) {
	const { data } = reviewPayloadSchemas.duplicate_person.safeParse(reviewObject(row.payload_json));
	return data?.scope === "pair" ? data : undefined;
}

function movable(row: ReviewItemTable) {
	if (row.status === "open") return true;
	const resolution = reviewObject(row.resolution_json ?? "{}");
	if (row.status === "resolved")
		return (
			resolution.answer === "merged" ||
			(resolution.answer === undefined && typeof resolution.keptId === "string")
		);
	// Erasure can remove just the pointer to a former replacement.
	return (
		resolution.answer === undefined &&
		(typeof resolution.replacementId === "string" || typeof resolution.mergeId === "string")
	);
}

// Only pre-upgrade questions need the log. The earliest surviving before-image
// precedes even an undone move. v0.1.0 moved only person_id, leaving the pair intact.
async function recoverOrigins(db: Queryable, questions: Question[]) {
	const missing = new Map(
		questions.filter((q) => !q.payload.originalPersonIds).map((q) => [q.row.id, q]),
	);
	if (!missing.size) return;
	const history = await db
		.selectFrom("change_log")
		.select("after_json")
		.where("entity_type", "=", "merge")
		.where("action", "=", "merge")
		.where("after_json", "like", '%"reviewChanges"%')
		.orderBy("id")
		.execute();
	for (const entry of history) {
		if (!entry.after_json) continue;
		const record = JSON.parse(entry.after_json) as PersonMergeRecord;
		for (const { before } of record.reviewChanges ?? []) {
			const question = missing.get(before.id);
			if (!question) continue;
			const prior = pairPayload(before);
			if (!prior) continue;
			question.payload.originalPersonIds = prior.originalPersonIds ?? prior.personIds;
			missing.delete(before.id);
		}
		if (!missing.size) break;
	}
	for (const { payload } of missing.values()) payload.originalPersonIds = payload.personIds;
}

function winners(targets: Target[], fixed: Map<string, string>) {
	const owners = new Map(fixed);
	// Targets are in UUIDv7 order within each priority. Reserve all subjects
	// before writing so even a winner that is itself moving can release its old one.
	for (const original of [true, false]) {
		for (const { row, ids, subject, original: home } of targets) {
			if (home === original && ids[0] !== ids[1] && !owners.has(subject))
				owners.set(subject, row.id);
		}
	}
	return owners;
}

type Update = Pick<
	ReviewItemTable,
	"person_id" | "payload_json" | "subject_key" | "status" | "resolution_json" | "resolved_at"
>;

// Name the merge that keeps the row where it is, not an unrelated merge that
// only reconciled it. Erasing that merge's contacts removes the row too.
async function cause(
	db: Queryable,
	{ sources, ids, row }: Target,
	{ mergedId, mergeId, undo }: Operation,
) {
	// The merge being made now is not logged yet.
	if (!undo && sources.includes(mergedId)) return mergeId;
	for (const source of sources) {
		const entry = await currentMerge(db, source, "merge");
		if (entry) return entry.group_id;
	}
	// A restored redirect can outlive its log. No undo is known in that case.
	if (sources.length) return;
	// A collision back on the original pair belongs to the undo that returned
	// an endpoint. A later full reconciliation must preserve that attribution.
	if (undo && ids.includes(mergedId)) return mergeId;
	const previous = reviewObject(row.resolution_json ?? "{}").mergeId;
	return typeof previous === "string" ? previous : undefined;
}

async function project(
	db: Queryable,
	at: string,
	target: Target,
	owner: string | undefined,
	operation: Operation,
): Promise<Update> {
	const { row, payload, ids, subject } = target;
	const raw = reviewObject(row.payload_json);
	const origin = payload.originalPersonIds;
	if (ids[0] === ids[1]) {
		// Keep the two distinct contacts shown in the merge preview and its undo ID.
		return {
			person_id: row.person_id,
			payload_json: JSON.stringify({ ...raw, originalPersonIds: origin }),
			subject_key: row.subject_key,
			status: "resolved",
			resolved_at: row.resolved_at ?? at,
			resolution_json:
				row.status === "resolved"
					? row.resolution_json
					: JSON.stringify({
							answer: "merged",
							keptId: ids[0],
							mergeId: await cause(db, target, operation),
						}),
		};
	}
	const moved = {
		person_id: row.person_id === null ? null : ids[0],
		payload_json: JSON.stringify({ ...raw, personIds: ids, originalPersonIds: origin }),
	};
	if (owner === row.id)
		return {
			...moved,
			subject_key: subject,
			status: "open",
			resolved_at: null,
			resolution_json: null,
		};
	// A row displaced as before is not rewritten, so it keeps its time.
	return {
		...moved,
		subject_key: `replaced:${row.id}`,
		status: "dismissed",
		resolved_at: at,
		resolution_json: JSON.stringify({
			replacementId: owner,
			mergeId: await cause(db, target, operation),
		}),
	};
}

// A live or replaced row names its current endpoints. A collapsed row retains
// the two endpoints from just before the collapse and its keeper in the resolution.
// Legacy rows may name neither, so reconcile the full set when recovering them.
async function affectedPairs(db: Queryable, { keptId, mergedId, questionId }: Operation) {
	const pairs = db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "duplicate_person")
		.where("subject_key", "not like", "duplicate_person:card:%")
		.orderBy("id");
	const rows = await pairs
		.where((eb) =>
			eb.or([
				eb("payload_json", "like", `%"${keptId}"%`),
				eb("payload_json", "like", `%"${mergedId}"%`),
				eb("resolution_json", "like", `%"${keptId}"%`),
				eb.and([
					eb("payload_json", "not like", '%"originalPersonIds"%'),
					eb.or([
						eb("status", "=", "open"),
						eb("status", "=", "resolved"),
						eb("resolution_json", "like", '%"mergeId"%'),
						eb("resolution_json", "like", '%"replacementId"%'),
					]),
				]),
				...(questionId ? [eb("id", "=", questionId)] : []),
			]),
		)
		.execute();
	if (
		rows.some(
			(row) =>
				!row.payload_json.includes('"originalPersonIds"') && movable(row) && pairPayload(row),
		)
	)
		return pairs.execute();
	return rows;
}

async function targetsFor(db: Queryable, questions: Question[]) {
	await recoverOrigins(db, questions);
	const merged = await db
		.selectFrom("person")
		.select(["id", "merged_into"])
		.where("status", "=", "merged")
		.execute();
	const parents = new Map<string, string>();
	for (const row of merged) if (row.merged_into) parents.set(row.id, row.merged_into);
	const resolve = (id: string) => {
		let source: string | undefined;
		let steps = 0;
		for (let next = parents.get(id); next; next = parents.get(id)) {
			if (++steps > parents.size) throw new AppError("bad_request", "Person merge cycle");
			source = id;
			id = next;
		}
		return { id, source };
	};
	return questions.map(({ row, payload }): Target => {
		const [a, b] = payload.originalPersonIds ?? payload.personIds;
		const left = resolve(a),
			right = resolve(b);
		const ids: Ids = [left.id, right.id];
		return {
			row,
			payload,
			ids,
			subject: reviewSubject.duplicatePair(...ids),
			original: a === left.id && b === right.id,
			sources: [left.source, right.source].filter((id) => id !== undefined),
		};
	});
}

async function updatePair(
	db: Queryable,
	row: ReviewItemTable,
	expectedKey: string,
	update: Update | Pick<Update, "subject_key">,
) {
	const result = await db
		.updateTable("review_item")
		.set(update)
		.where("id", "=", row.id)
		.where("status", "=", row.status)
		.where("subject_key", "=", expectedKey)
		.where("person_id", row.person_id === null ? "is" : "=", row.person_id)
		.where("payload_json", "=", row.payload_json)
		.where("resolution_json", row.resolution_json === null ? "is" : "=", row.resolution_json)
		.executeTakeFirst();
	if (!result.numUpdatedRows)
		throw new AppError("conflict", "A duplicate question changed. Reload before trying again.");
}

/** Called after the person redirect changes, inside the same transaction.
 * Only open moves go in the audit record. Undo computes the projection afresh. */
export async function reconcilePairs(db: Queryable, at: string, operation: Operation) {
	const rows = await affectedPairs(db, operation);
	const fixed = new Map<string, string>();
	const questions: Question[] = [];
	for (const row of rows) {
		if (!movable(row)) {
			fixed.set(row.subject_key, row.id);
			continue;
		}
		const payload = pairPayload(row);
		if (payload) questions.push({ row, payload });
		else fixed.set(row.subject_key, row.id);
	}
	if (!questions.length) return [];
	const targets = await targetsFor(db, questions);
	const owners = winners(targets, fixed);
	const updates = new Map<ReviewItemTable, Update>();
	for (const target of targets) {
		const { row, subject } = target;
		const next = await project(db, at, target, owners.get(subject), operation);
		if (
			next.subject_key !== row.subject_key ||
			next.status !== row.status ||
			next.payload_json !== row.payload_json ||
			next.person_id !== row.person_id ||
			next.resolution_json !== row.resolution_json
		)
			updates.set(row, next);
	}
	// subject_key is unique even for closed rows. Vacate changing keys first.
	const vacated = new Map<string, string>();
	for (const [row, next] of updates) {
		if (
			row.subject_key !== next.subject_key &&
			row.subject_key.startsWith("duplicate_person:pair:")
		) {
			const moving = `moving:${row.id}`;
			await updatePair(db, row, row.subject_key, { subject_key: moving });
			vacated.set(row.id, moving);
		}
	}
	const changes: ReviewChange[] = [];
	for (const [before, next] of updates) {
		await updatePair(db, before, vacated.get(before.id) ?? before.subject_key, next);
		if (before.status === "open" && !operation.undo) {
			const { person_id, subject_key, payload_json } = next;
			changes.push({
				before,
				after: next.status === "open" ? { person_id, subject_key, payload_json } : null,
			});
		}
	}
	return changes;
}
