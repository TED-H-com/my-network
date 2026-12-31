import { sql } from "kysely";
import type { CardSide } from "../../shared/vocab.ts";
import type { Queryable } from "./schema.ts";
import { isPostgres } from "./util.ts";

// Both engines support ->>. Postgres needs an explicit cast for our JSON text columns.
function pictureSide(db: Queryable) {
	const state = sql`coalesce(after_json, before_json)`;
	return sql<CardSide>`${isPostgres(db) ? sql`cast(${state} as json)` : state} ->> 'side'`;
}

/** UUIDv7 breaks ties even when two changes share a timestamp. Include retakes and
 * removals in the grouping before filtering for an adjustment that can be undone. */
function latestPictures(db: Queryable, cardId?: string) {
	let ids = db
		.selectFrom("change_log")
		.select((eb) => eb.fn.max("id").as("id"))
		.where("entity_type", "=", "card")
		.where("action", "in", [
			"adjust_picture",
			"undo_adjust_picture",
			"add_side",
			"replace_side",
			"remove_side",
		])
		.groupBy(["entity_id", pictureSide(db)]);
	if (cardId !== undefined) ids = ids.where("entity_id", "=", cardId);
	return db.selectFrom("change_log").where("id", "in", ids);
}

function beforeState(db: Queryable) {
	return isPostgres(db) ? sql`cast(before_json as json)` : sql`before_json`;
}

export function adjustments(db: Queryable, cardId: string) {
	const before = beforeState(db);
	return latestPictures(db, cardId)
		.where("action", "=", "adjust_picture")
		.where(
			sql<boolean>`((${before} ->> 'method') <> 'supplied' or (${before} ->> 'suppliedSha') is not null)`,
		)
		.select(["id", pictureSide(db).as("side")]);
}

export function latestPicture(db: Queryable, cardId: string, side: CardSide) {
	return latestPictures(db, cardId).where(pictureSide(db), "=", side);
}

/** Only a supplied picture is impossible to reconstruct from the original. */
export function suppliedUndoBlobs(db: Queryable) {
	const before = beforeState(db);
	const supplied = latestPictures(db)
		.where("action", "=", "adjust_picture")
		.where(sql<boolean>`(${before} ->> 'suppliedSha') is not null`);
	return supplied
		.select(sql<string>`${before} ->> 'suppliedSha'`.as("sha"))
		.unionAll(supplied.select(sql<string>`coalesce(${before} ->> 'thumbSha', '')`.as("sha")));
}
