import { newId } from "../../shared/ids.ts";
import type { ChangeLogTable, Queryable } from "../db/schema.ts";
import { groupBy } from "../db/util.ts";

export interface ChangeEntry {
	/** Rows written by one user action share a group id, so the action can be shown as one step. */
	groupId: string;
	entityType: "person" | "organization" | "card" | "face" | "tag" | "merge" | "settings";
	entityId: string;
	action: string;
	before?: unknown;
	after?: unknown;
	/** Who did it: `owner` for the web UI, `job` for the background pipeline, `token:<id>` for API tokens. */
	actor: string;
}

/**
 * Appends to the change log. The log is what makes "never silently overwrite or delete" checkable:
 * every write to a person records the state before and after, except that permanent deletion removes private data.
 */
export async function recordChange(db: Queryable, at: string, entry: ChangeEntry): Promise<string> {
	const row = changeRow(at, entry);
	await db.insertInto("change_log").values(row).execute();
	return row.id;
}

export function changeRow(at: string, entry: ChangeEntry) {
	return {
		id: newId(),
		group_id: entry.groupId,
		entity_type: entry.entityType,
		entity_id: entry.entityId,
		action: entry.action,
		before_json: entry.before === undefined ? null : JSON.stringify(entry.before),
		after_json: entry.after === undefined ? null : JSON.stringify(entry.after),
		actor: entry.actor,
		created_at: at,
	};
}

type MergeRow = Pick<ChangeLogTable, "id" | "group_id" | "entity_id" | "action" | "after_json">;

/** A named undo can sort on either side of its merge. Exclude those pairs
 * first, then pair each legacy undo with the closest earlier unmatched merge. */
export function mergeHistory<T extends MergeRow>(history: T[]) {
	const reverted = new Map<string, T>();
	const legacy = new Set<string>();
	for (const row of history) {
		if (!row.action.startsWith("unmerge")) continue;
		const undo = row.after_json ? (JSON.parse(row.after_json) as { mergeId?: string }) : null;
		if (undo?.mergeId) reverted.set(undo.mergeId, row);
		else legacy.add(row.id);
	}
	const pending: T[] = [];
	for (const row of history) {
		if (legacy.has(row.id)) {
			const merge = pending.pop();
			if (merge) reverted.set(merge.group_id, row);
		} else if (row.action.startsWith("merge") && !reverted.has(row.group_id)) pending.push(row);
	}
	return { current: pending.at(-1), reverted };
}

function outstandingMerge<T extends MergeRow>(history: T[]) {
	return mergeHistory(history).current;
}

/** Role markers index the absorbed role. The snapshots and undo links live
 * on the person's entries, which permanent deletion erases. */
export async function currentRoleMerges(db: Queryable, personId: string, mergedId?: string) {
	let query = db
		.selectFrom("change_log as marker")
		.innerJoin("change_log as change", "change.group_id", "marker.group_id")
		.select([
			"marker.entity_id",
			"change.id",
			"change.created_at",
			"change.group_id",
			"change.action",
			"change.after_json",
		])
		.where("marker.entity_type", "=", "merge")
		.where("change.entity_type", "=", "person")
		.where("change.entity_id", "=", personId)
		.where("change.action", "in", ["merge_identity", "unmerge_identity"])
		.orderBy("change.id");
	if (mergedId !== undefined) query = query.where("marker.entity_id", "=", mergedId);
	const rows = await query.execute();
	const histories = groupBy(rows, (row) => row.entity_id);
	const current = new Set([...histories.values()].map(outstandingMerge));
	// Preserve the order of dependent folds across different roles.
	return rows.filter((row) => current.has(row));
}

/** Redirected detail pages and undo must agree on which operation the absorbed id refers to. */
export async function currentMerge(
	db: Queryable,
	entityId: string,
	action: "merge" | "merge_organization" | { personId: string },
) {
	if (typeof action === "object")
		return (await currentRoleMerges(db, action.personId, entityId))[0];
	const rows = await db
		.selectFrom("change_log")
		.select(["id", "group_id", "entity_id", "action", "after_json", "created_at"])
		.where("entity_type", "=", "merge")
		.where("entity_id", "=", entityId)
		.where("action", "in", [action, `un${action}`])
		.orderBy("id")
		.execute();
	return outstandingMerge(rows);
}
