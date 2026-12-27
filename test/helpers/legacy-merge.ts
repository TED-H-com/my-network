import type { Db } from "../../src/server/db/schema.ts";
import { currentMerge } from "../../src/server/domain/changelog.ts";
import type { PersonMergeRecord } from "../../src/server/domain/merge-record.ts";

/** Reproduce the merge history that accompanied unmarked rows before 0008. */
export async function legacyMergeRecord(db: Db, source: string) {
	await legacyPersonMerge(db, source, "before markers");
}

type SnapshotEra = "before mapping" | "before snapshots";

/** Before a39334d, merges moved only person_id on open questions: v0.1.0 and
 * the unreleased builds after it. v0.1.0 also kept no child lists for whole
 * roles and no snapshots of individual moves. */
export async function legacyPersonMerge(
	db: Db,
	source: string,
	era: SnapshotEra | "before markers",
) {
	const row = await currentMerge(db, source, "merge");
	if (!row?.after_json) throw new Error("Missing merge history");
	const record = JSON.parse(row.after_json) as PersonMergeRecord;
	delete record.copyMarkers;
	if (era !== "before markers") await removeSnapshots(db, record, era);
	await db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("id", "=", row.id)
		.execute();
}

async function removeSnapshots(db: Db, record: PersonMergeRecord, era: SnapshotEra) {
	for (const { before } of record.reviewChanges ?? []) {
		if (before.kind !== "title_history" || before.person_id !== record.mergedId) continue;
		await db
			.updateTable("review_item")
			.set({ subject_key: before.subject_key, payload_json: before.payload_json })
			.where("id", "=", before.id)
			.execute();
	}
	delete record.reviewChanges;
	delete record.roleReviewIds;
	delete record.clearedIntroductions;
	delete record.noteSequence;
	for (const change of record.identityFields) delete change.sourceId;
	if (era === "before snapshots") {
		delete record.originals;
		for (const role of record.identities) delete role.children;
	} else if (record.originals) delete record.originals.roles;
}

/** A history row whose snapshot is already gone. No release writes this:
 * only an unreleased development build (6c0d6b8) erased whole snapshots on a
 * matching string, or just the combined note of a later contribution. The
 * column is nullable, so deletion must still cope with the missing parts. */
export async function legacyRedaction(
	db: Db,
	groupId: string,
	part: "person" | "merge" | "combined note",
	match: string,
) {
	const row = await db
		.selectFrom("change_log")
		.select(["id", "after_json"])
		.where("group_id", "=", groupId)
		.where("entity_type", "=", part === "person" ? "person" : "merge")
		.executeTakeFirstOrThrow();
	if (!row.after_json?.includes(match)) throw new Error("Expected a matching merge snapshot");
	let after_json: string | null = null;
	if (part === "combined note") {
		const record = JSON.parse(row.after_json) as PersonMergeRecord;
		if (!record.fields.after.note?.includes(match) || record.fields.before.note?.includes(match))
			throw new Error("Expected a match only in the added note");
		delete record.fields.after.note;
		after_json = JSON.stringify(record);
	}
	await db.updateTable("change_log").set({ after_json }).where("id", "=", row.id).execute();
}

/** In b335d32 only the keeper's half of undo carried an after-image. */
export async function legacyPersonUndo(db: Db, source: string) {
	const undo = await db
		.selectFrom("change_log")
		.select(["id", "group_id"])
		.where("entity_type", "=", "merge")
		.where("entity_id", "=", source)
		.where("action", "=", "unmerge")
		.orderBy("id", "desc")
		.executeTakeFirstOrThrow();
	await db.updateTable("change_log").set({ after_json: null }).where("id", "=", undo.id).execute();
	await db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify({ mergedId: source }) })
		.where("group_id", "=", undo.group_id)
		.where("entity_type", "=", "person")
		.execute();
}
