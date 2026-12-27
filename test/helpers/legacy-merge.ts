import type { Db } from "../../src/server/db/schema.ts";
import { currentMerge } from "../../src/server/domain/changelog.ts";
import type { PersonMergeRecord } from "../../src/server/domain/merge.ts";

/** Reproduce the merge history that accompanied unmarked rows before 0008. */
export async function legacyMergeRecord(db: Db, source: string) {
	const row = await currentMerge(db, source, "merge");
	if (!row?.after_json) throw new Error("Missing merge history");
	const record = JSON.parse(row.after_json) as PersonMergeRecord;
	delete record.copyMarkers;
	await db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("id", "=", row.id)
		.execute();
}
