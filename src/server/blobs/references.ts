import type { ExpressionBuilder } from "kysely";
import { suppliedUndoBlobs } from "../db/picture-history.ts";
import type { Database, Queryable } from "../db/schema.ts";

/**
 * True for a blob that some record still shows: a card image, a portrait photo or a face crop.
 * Every column that can point at image bytes is listed here and nowhere else, so the sweep that
 * frees unused bytes and the backup that carries the used ones always agree.
 */
export function blobIsReferenced(db: Queryable, eb: ExpressionBuilder<Database, "blob">) {
	const { exists, selectFrom, or } = eb;
	return or([
		eb("blob.sha256", "in", suppliedUndoBlobs(db)),
		exists(selectFrom("card_image").select("id").whereRef("original_sha", "=", "blob.sha256")),
		exists(selectFrom("card_image").select("id").whereRef("cropped_sha", "=", "blob.sha256")),
		exists(selectFrom("card_image").select("id").whereRef("thumb_sha", "=", "blob.sha256")),
		exists(selectFrom("person_photo").select("id").whereRef("original_sha", "=", "blob.sha256")),
		exists(selectFrom("person_photo").select("id").whereRef("thumb_sha", "=", "blob.sha256")),
		exists(selectFrom("face").select("id").whereRef("crop_sha", "=", "blob.sha256")),
	]);
}
