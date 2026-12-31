import type { Queryable } from "../db/schema.ts";
import { containsPattern, inChunks, likeEscaped } from "../db/util.ts";
import type { PersonMergeRecord } from "../domain/merge-record.ts";
import { readBaseline } from "./mapping.ts";

export function resetBaseline(json: string) {
	const { linkId, sharedReservation } = readBaseline(json);
	return JSON.stringify({
		linkId,
		reset: true,
		contributors: [],
		sharedReservation,
	});
}

export function isReset(json: string) {
	return readBaseline(json).reset === true;
}

export function affected(json: string, erased: Set<string>, requireList = true) {
	const { contributors } = readBaseline(json);
	return Array.isArray(contributors) ? contributors.some((id) => erased.has(id)) : requireList;
}

// SQL only narrows the search. A name or a note can contain the same ID.
export async function resetLinks(tx: Queryable, erased: Set<string>) {
	const ids = [...erased];
	const links = await inChunks(ids, (part) =>
		tx
			.selectFrom("google_link")
			.select(["person_id", "baseline_json"])
			.where((eb) =>
				eb.or([
					eb("baseline_json", "not like", '%"contributors":[%'),
					...part.map((id) => likeEscaped("baseline_json", containsPattern(id))),
				]),
			)
			.execute(),
	);
	const reset = new Set<string>();
	for (const { person_id, baseline_json } of links) {
		// The purge runs later, so skip links and questions it would immediately delete.
		if (erased.has(person_id) || isReset(baseline_json) || !affected(baseline_json, erased))
			continue;
		await tx
			.updateTable("google_link")
			.set({ baseline_json: resetBaseline(baseline_json), deleted_in_google: 1, last_error: "" })
			.where("person_id", "=", person_id)
			.execute();
		reset.add(person_id);
	}
	const copies = await tx
		.selectFrom("change_log")
		.select(["id", "after_json"])
		.where("after_json", "like", '%"googleLinkBeforeMerge"%')
		.execute();
	for (const row of copies) {
		if (!row.after_json) continue;
		const record = JSON.parse(row.after_json) as PersonMergeRecord;
		const copy = record.googleLinkBeforeMerge;
		if (!copy || isReset(copy.baseline_json) || !affected(copy.baseline_json, erased)) continue;
		copy.baseline_json = resetBaseline(copy.baseline_json);
		copy.deleted_in_google = 1;
		copy.last_error = "";
		await tx
			.updateTable("change_log")
			.set({ after_json: JSON.stringify(record) })
			.where("id", "=", row.id)
			.execute();
	}
	return [...reset];
}
