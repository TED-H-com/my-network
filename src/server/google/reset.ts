import { reviewSubject } from "../../shared/review.ts";
import type { GoogleLinkTable, Queryable } from "../db/schema.ts";
import { chunk, containsPattern, inChunks, likeEscaped } from "../db/util.ts";
import type { PersonMergeRecord } from "../domain/merge-record.ts";
import {
	closeReviewItems,
	closeReviewRow,
	openReviewItem,
	reviewPayload,
} from "../domain/review.ts";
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

export function paused(link: Pick<GoogleLinkTable, "baseline_json" | "deleted_in_google">) {
	return !!link.deleted_in_google || isReset(link.baseline_json);
}

// Reconcile in both directions, including questions whose link disappeared.
// Only an explicit owner answer resolves a question.
export async function deriveReplacements(
	tx: Queryable,
	at: string,
	ids?: string[],
	decision?: "stop" | "replace",
) {
	let changed = false;
	for (const part of ids ? chunk([...new Set(ids)]) : [undefined]) {
		let query = tx
			.selectFrom("google_link")
			.innerJoin("person", "person.id", "person_id")
			.select(["person_id", "baseline_json", "resource_name"])
			.where("person.status", "=", "active")
			.where("deleted_in_google", "=", 0)
			.where("baseline_json", "like", '%"reset"%')
			.where((eb) =>
				eb.not(
					eb.exists(
						eb
							.selectFrom("review_item")
							.select("id")
							.whereRef("review_item.person_id", "=", "google_link.person_id")
							.where("kind", "=", "google_deleted")
							.where("review_item.status", "=", "open"),
					),
				),
			);
		let questions = tx
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "google_replace")
			.where("status", "=", "open");
		if (part) {
			query = query.where("person_id", "in", part);
			questions = questions.where("person_id", "in", part);
		}
		const eligible = new Map(
			(await query.execute())
				.filter((row) => isReset(row.baseline_json))
				.map((row) => [row.person_id, row.resource_name]),
		);
		for (const row of await questions.execute()) {
			const name = row.person_id && eligible.get(row.person_id);
			if (name && row.person_id && reviewPayload(row, "google_replace").resourceName === name) {
				eligible.delete(row.person_id);
				continue;
			}
			await closeReviewRow(
				tx,
				at,
				row,
				decision ? "resolved" : "dismissed",
				decision ? { decision } : { reason: "superseded" },
			);
			changed = true;
		}
		for (const [personId, resourceName] of eligible) {
			await closeReviewItems(
				tx,
				at,
				{ personId, kind: ["google_update", "google_conflict"] },
				"dismissed",
				{ reason: "reset" },
			);
			await openReviewItem(
				tx,
				at,
				{
					personId,
					kind: "google_replace",
					subjectKey: reviewSubject.googleReplace(personId),
					payload: { resourceName },
				},
				{ reopen: true },
			);
			changed = true;
		}
	}
	// A reset link accepts no answer about an extra contact. The first send after Replace asks again.
	const extras = await tx
		.selectFrom("review_item")
		.innerJoin("google_link", "google_link.person_id", "review_item.person_id")
		.selectAll("review_item")
		.select("baseline_json")
		.where("kind", "=", "google_merged")
		.where("review_item.status", "=", "open")
		.where("baseline_json", "like", '%"reset"%')
		.execute();
	for (const { baseline_json, ...row } of extras) {
		if (!isReset(baseline_json)) continue;
		await closeReviewRow(tx, at, row, "dismissed", { reason: "reset" });
		changed = true;
	}
	return changed;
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
		if (erased.has(person_id) || !affected(baseline_json, erased)) continue;
		await tx
			.updateTable("google_link")
			.set({ baseline_json: resetBaseline(baseline_json), last_error: "" })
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
		if (!copy || !affected(copy.baseline_json, erased)) continue;
		copy.baseline_json = resetBaseline(copy.baseline_json);
		copy.last_error = "";
		await tx
			.updateTable("change_log")
			.set({ after_json: JSON.stringify(record) })
			.where("id", "=", row.id)
			.execute();
	}
	return [...reset];
}
