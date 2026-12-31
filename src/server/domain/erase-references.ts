import {
	deletedImportPerson,
	type ImportReport,
	type StoredGoogleApply,
} from "../../shared/api.ts";
import type { Queryable } from "../db/schema.ts";
import { containsPattern, likeEscaped } from "../db/util.ts";

// Only structured references are erased. A note, label or other owner-supplied
// value that happens to contain an ID must survive unchanged.
function history(json: string | null, personId: string) {
	if (!json) return json;
	const change = JSON.parse(json);
	for (const key of ["personId", "introducerPersonId", "keptId", "mergedId"]) {
		if (change[key] === personId) change[key] = null;
	}
	if (change.personIds) change.personIds = change.personIds.filter((id: string) => id !== personId);
	for (const key of ["restoredFields", "primaryRoles"]) {
		if (change[key])
			change[key] = change[key].filter((row: { personId: string }) => row.personId !== personId);
	}
	// Retain the role IDs so undo still detects missing or reassigned roles.
	if (change.assignments)
		change.assignments = change.assignments.filter(
			(row: { person_id: string }) => row.person_id !== personId,
		);
	return JSON.stringify(change);
}

function redact(entry: { personId: string | null }, personId: string) {
	if (entry.personId === personId) Object.assign(entry, deletedImportPerson);
}

async function erasePreview(db: Queryable, personId: string, pattern: string) {
	const rows = await db
		.selectFrom("google_import")
		.select(["position", "summary_json", "saved_json"])
		.where((eb) =>
			eb.or([likeEscaped("summary_json", pattern), likeEscaped("saved_json", pattern)]),
		)
		.execute();
	for (const row of rows) {
		const summary = JSON.parse(row.summary_json);
		summary.candidates = summary.candidates.filter(
			(candidate: { personId: string }) => candidate.personId !== personId,
		);
		const saved = row.saved_json && JSON.parse(row.saved_json);
		if (saved) redact(saved, personId);
		await db
			.updateTable("google_import")
			.set({ summary_json: JSON.stringify(summary), saved_json: saved && JSON.stringify(saved) })
			.where("position", "=", row.position)
			.execute();
	}
}

async function eraseJobs(db: Queryable, personId: string, pattern: string) {
	const jobs = await db
		.selectFrom("job")
		.select(["id", "kind", "payload_json", "result_json"])
		.where("kind", "in", ["google_import", "tags.suggest"])
		.where((eb) =>
			eb.or([likeEscaped("payload_json", pattern), likeEscaped("result_json", pattern)]),
		)
		.execute();
	for (const job of jobs) {
		const payload = JSON.parse(job.payload_json);
		const result = job.result_json && JSON.parse(job.result_json);
		if (job.kind === "tags.suggest") {
			// Single-person jobs also carry the ID in their deduplication key.
			if (payload.personId === personId || result?.personId === personId)
				await db.deleteFrom("job").where("id", "=", job.id).execute();
			continue;
		}
		// A preview has null payload and a cancelled job has the string "cancel".
		const decisions: StoredGoogleApply["decisions"] = payload?.decisions ?? [];
		for (const decision of decisions) if (decision.action === "merge") redact(decision, personId);
		const report: ImportReport | undefined = result?.report;
		if (report) for (const entry of [...report.created, ...report.merged]) redact(entry, personId);
		// Cancellation can replace the payload independently of the writer lock.
		await db
			.updateTable("job")
			.set({
				payload_json: (eb) =>
					eb
						.case()
						.when("payload_json", "=", job.payload_json)
						.then(JSON.stringify(payload))
						.else(eb.ref("payload_json"))
						.end(),
				result_json: result && JSON.stringify(result),
			})
			.where("id", "=", job.id)
			.execute();
	}
}

/** Called inside the purge transaction, after merge provenance has been used. */
export async function erasePersonReferences(db: Queryable, personId: string) {
	const pattern = containsPattern(personId);
	await erasePreview(db, personId, pattern);
	await eraseJobs(db, personId, pattern);
	const changes = await db
		.selectFrom("change_log")
		.select(["id", "before_json", "after_json"])
		.where((eb) => eb.or([likeEscaped("before_json", pattern), likeEscaped("after_json", pattern)]))
		.execute();
	for (const row of changes) {
		const before_json = history(row.before_json, personId);
		const after_json = history(row.after_json, personId);
		if (before_json !== row.before_json || after_json !== row.after_json)
			await db
				.updateTable("change_log")
				.set({ before_json, after_json })
				.where("id", "=", row.id)
				.execute();
	}
}
