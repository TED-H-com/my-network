import type { Db } from "../../src/server/db/schema.ts";
import { tagRow } from "../../src/server/domain/tags.ts";

/** Older installations could store more links than today's add operations allow. */
export async function insertLegacyTag(db: Db, personId: string, name = "Group 201") {
	const at = new Date().toISOString();
	const tag = tagRow(at, { name, category: "custom" });
	await db.insertInto("tag").values(tag).execute();
	await db
		.insertInto("person_tag")
		.values({
			person_id: personId,
			tag_id: tag.id,
			source: "user",
			created_at: at,
		})
		.execute();
}
