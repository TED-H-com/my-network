import { isDeepStrictEqual } from "node:util";
import { AppError } from "../../shared/errors.ts";
import {
	type DuplicatePersonPayload,
	reviewPayloadSchemas,
	reviewSubject,
} from "../../shared/review.ts";
import type { Db, Queryable, ReviewItemTable } from "../db/schema.ts";
import { inChunks, readTransaction, writeTransaction } from "../db/util.ts";
import type { Logger } from "../log.ts";
import { currentMerge } from "./changelog.ts";
import type { PersonMergeRecord } from "./merge-record.ts";
import { contactsChanged, type ReviewChange, reviewObject, updateReviewRow } from "./review.ts";

type Pair = Extract<DuplicatePersonPayload, { scope: "pair" }>;
type Ids = Pair["personIds"];
type Question = { row: ReviewItemTable; payload: Pair };
type Target = Question & {
	ids: Ids;
	subject: string;
	original: boolean;
	/** The last source on each path before the paths meet or reach separate keepers. */
	sources: string[];
};
type Operation = {
	keptId: string;
	mergedId: string;
	mergeId: string;
	questionId?: string | undefined;
	undo?: boolean;
};

function pairPayload(row: Pick<ReviewItemTable, "payload_json">) {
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
	operation: Operation | undefined,
) {
	// The merge being made now is not logged yet.
	if (operation && !operation.undo && sources.includes(operation.mergedId))
		return operation.mergeId;
	// Each branch enters the common contact once. The later of those two
	// outstanding merges joined the pair. A missing branch leaves the order unknown.
	if (ids[0] === ids[1]) {
		let joining: Awaited<ReturnType<typeof currentMerge>>;
		for (const source of sources) {
			const entry = await currentMerge(db, source, "merge");
			if (!entry?.after_json) return;
			if (!joining || entry.id > joining.id) joining = entry;
		}
		return joining?.group_id;
	}
	for (const source of sources) {
		const entry = await currentMerge(db, source, "merge");
		if (entry) return entry.group_id;
	}
	// A restored redirect can outlive its log. No undo is known in that case.
	if (sources.length) return;
	// A collision back on the original pair belongs to the undo that returned
	// an endpoint. A later full reconciliation must preserve that attribution.
	if (operation?.undo && ids.includes(operation.mergedId)) return operation.mergeId;
	const previous = reviewObject(row.resolution_json ?? "{}").mergeId;
	return typeof previous === "string" ? previous : undefined;
}

async function project(
	db: Queryable,
	at: string,
	target: Target,
	owner: string | undefined,
	operation: Operation | undefined,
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
async function affectedPairs(db: Queryable, operation: Operation | undefined) {
	const pairs = db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "duplicate_person")
		.where("subject_key", "not like", "duplicate_person:card:%")
		.orderBy("id");
	if (!operation) return pairs.execute();
	const { keptId, mergedId, questionId } = operation;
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
		const path: string[] = [];
		for (let next = parents.get(id); next; next = parents.get(id)) {
			if (path.length >= parents.size) throw new AppError("bad_request", "Person merge cycle");
			path.push(id);
			id = next;
		}
		return { id, path };
	};
	return questions.map(({ row, payload }): Target => {
		const [a, b] = payload.originalPersonIds ?? payload.personIds;
		const left = resolve(a),
			right = resolve(b);
		const ids: Ids = [left.id, right.id];
		// Redirects shared by both paths happened after the pair had already collapsed.
		while (left.path.length && left.path.at(-1) === right.path.at(-1)) {
			left.path.pop();
			right.path.pop();
		}
		return {
			row,
			payload,
			ids,
			subject: reviewSubject.duplicatePair(...ids),
			original: a === left.id && b === right.id,
			sources: [left.path.at(-1), right.path.at(-1)].filter((id) => id !== undefined),
		};
	});
}

async function updatePair(
	db: Queryable,
	row: ReviewItemTable,
	expectedKey: string,
	update: Update | Pick<Update, "subject_key">,
) {
	await updateReviewRow(
		db,
		{ ...row, subject_key: expectedKey },
		update,
		new AppError("conflict", "A duplicate question changed. Reload before trying again."),
	);
}

async function presentPeople(db: Queryable, ids: string[]) {
	const people = await inChunks(ids, (part) =>
		db
			.selectFrom("person")
			.select("id")
			.where("id", "in", part)
			.where("status", "!=", "merged")
			.execute(),
	);
	return new Set(people.map((person) => person.id));
}

// Check the whole open set, even for a filtered page. A later page can
// lose a collision with this one, and all pages report the same counts.
export async function needsPairRepair(db: Queryable) {
	const rows = await db
		.selectFrom("review_item")
		.select("payload_json")
		.where("kind", "=", "duplicate_person")
		.where("status", "=", "open")
		.where("subject_key", "not like", "duplicate_person:card:%")
		.execute();
	const endpoints = new Set<string>();
	for (const row of rows) {
		const pair = pairPayload(row);
		if (!pair) continue;
		if (!pair.originalPersonIds) return true;
		for (const id of pair.personIds) endpoints.add(id);
	}
	return (await presentPeople(db, [...endpoints])).size !== endpoints.size;
}

export type PairUpdates = Map<ReviewItemTable, Update>;

// Old detaches only removed questions owned by the deleted person.
// Check both projected endpoints before assigning subjects to survivors.
async function retireMissingPairs(
	db: Queryable,
	at: string,
	targets: Target[],
	fixed: Map<string, string>,
	updates: PairUpdates,
) {
	const present = await presentPeople(
		db,
		targets.flatMap((target) => target.ids),
	);
	const survivors: Target[] = [];
	for (const target of targets) {
		if (target.ids.every((id) => present.has(id))) {
			survivors.push(target);
			continue;
		}
		const { row } = target;
		if (row.status === "open")
			updates.set(row, {
				person_id: row.person_id,
				subject_key: row.subject_key,
				payload_json: row.payload_json,
				status: "dismissed",
				resolved_at: at,
				resolution_json: JSON.stringify({ reason: "person_gone" }),
			});
		fixed.set(row.subject_key, row.id);
	}
	return survivors;
}

/** Plan against a single snapshot. Only reconcilePairs may apply the plan. */
export async function planPairUpdates(
	db: Queryable,
	at: string,
	operation?: Operation,
	expected?: ReviewItemTable,
) {
	const rows = await affectedPairs(db, operation);
	// A standalone Postgres update can bypass the advisory lock. Only
	// project the row the answer checked. updatePair guards the write itself.
	if (expected) {
		const stored = rows.find((row) => row.id === expected.id);
		if (!isDeepStrictEqual(stored, expected)) contactsChanged();
	}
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
	const updates: PairUpdates = new Map();
	if (!questions.length) return updates;
	let targets = await targetsFor(db, questions);
	if (!operation) targets = await retireMissingPairs(db, at, targets, fixed, updates);
	const owners = winners(targets, fixed);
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
	return updates;
}

/** Called after the person redirect changes, inside the same transaction.
 * Without a new operation, recover legacy pairs against the existing redirects.
 * Only open moves during a merge go in the audit record. */
export async function reconcilePairs(
	db: Queryable,
	at: string,
	operation?: Operation,
	expected?: ReviewItemTable,
) {
	const updates = await planPairUpdates(db, at, operation, expected);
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
		if (before.status === "open" && operation && !operation.undo) {
			const { person_id, subject_key, payload_json } = next;
			changes.push({
				before,
				after: next.status === "open" ? { person_id, subject_key, payload_json } : null,
			});
		}
	}
	return changes;
}

/**
 * The repair a reader shows without storing it, for a count beside another list. Pairs that
 * cannot be planned count as they are stored. The duplicate list is where that fault is reported.
 */
export async function pairUpdatesForCounts(db: Queryable, now: () => Date) {
	if (!(await needsPairRepair(db))) return;
	return planPairUpdates(db, now().toISOString()).catch(() => undefined);
}

/**
 * Startup and restore repair the stored pairs so that nobody has to open Review first. Neither
 * may fail or wait long over it: the next Review list that is allowed to write tries again and
 * reports what is wrong.
 */
export async function repairStoredPairs(db: Db, now: () => Date, log: Logger) {
	try {
		if (await readTransaction(db, needsPairRepair))
			await writeTransaction(db, (tx) => reconcilePairs(tx, now().toISOString()));
	} catch (error) {
		log.warn("could not repair duplicate questions", { error });
	}
}
