import { newId } from "../../shared/ids.ts";
import type { Queryable } from "../db/schema.ts";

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
 * every write to a person records the state before and after, and nothing ever edits the log.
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

/** Redirected detail pages and undo must agree on which operation the absorbed id refers to. */
export function latestMerge(
	db: Queryable,
	entityId: string,
	action: "merge" | "merge_organization",
) {
	return db
		.selectFrom("change_log")
		.select("group_id")
		.where("entity_type", "=", "merge")
		.where("entity_id", "=", entityId)
		.where("action", "=", action)
		.orderBy("id", "desc")
		.limit(1);
}
