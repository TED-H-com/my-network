import type { ExpressionBuilder } from "kysely";
import { type ReviewPayloads, reviewSubject } from "../../shared/review.ts";
import type { Database, GoogleLinkTable, Queryable } from "../db/schema.ts";
import { closeReviewItems, openReviewItem } from "../domain/review.ts";

type Link = Pick<GoogleLinkTable, "person_id" | "resource_name">;

export function googleLinkOwner(db: Queryable, name: string) {
	return db
		.selectFrom("google_link")
		.select(["person_id as personId", "resource_name as resourceName"])
		.where("resource_name", "=", name)
		.executeTakeFirst();
}

// Call inside the transaction recording the read. Follow ownership changes during
// a local merge by matching the unique old name. Leave the field agreements intact.
export async function moveGoogleLink(db: Queryable, from: string, to: string) {
	if (from === to) return null;
	const owner = await googleLinkOwner(db, to);
	if (owner) return owner;
	await db
		.updateTable("google_link")
		.set({ resource_name: to })
		.where("resource_name", "=", from)
		.execute();
	return null;
}

// A returned name belonging to another person must never enter the write batch.
export async function followGoogleLink(db: Queryable, at: string, link: Link, name: string) {
	if (link.resource_name === name) return true;
	const owner = await moveGoogleLink(db, link.resource_name, name);
	if (owner) {
		await askGoogle(db, at, link, { mergedWith: owner });
		return false;
	}
	link.resource_name = name;
	return true;
}

export async function askGoogle(
	db: Queryable,
	at: string,
	link: Link,
	{
		conflict,
		mergedWith,
	}: {
		conflict?: ReviewPayloads["google_conflict"];
		mergedWith?: ReviewPayloads["google_deleted"]["mergedWith"];
	} = {},
) {
	const personId = link.person_id;
	const active = db.selectFrom("person").select("id").where("status", "=", "active");
	// When names converge, leave both links alone. Only the question changes.
	const matches = (eb: ExpressionBuilder<Database, "google_link">) =>
		eb.and([
			eb("resource_name", "=", link.resource_name),
			eb("person_id", "=", personId),
			eb("person_id", "in", active),
		]);
	const saved = mergedWith
		? await db.selectFrom("google_link").select("person_id").where(matches).executeTakeFirst()
		: await db
				.updateTable("google_link")
				.set({ last_error: conflict ? "conflict" : "" })
				.where(matches)
				.returning("person_id")
				.executeTakeFirst();
	if (!saved) return;
	await closeReviewItems(
		db,
		at,
		{ personId, kind: conflict ? "google_deleted" : "google_conflict" },
		"dismissed",
		{ reason: "superseded" },
	);
	if (!conflict) {
		await openReviewItem(
			db,
			at,
			{
				kind: "google_deleted",
				subjectKey: reviewSubject.googleDeleted(personId),
				personId,
				payload: { resourceName: link.resource_name, mergedWith },
			},
			{ reopen: true },
		);
	} else {
		await openReviewItem(
			db,
			at,
			{
				kind: "google_conflict",
				subjectKey: reviewSubject.googleConflict(personId),
				personId,
				payload: conflict,
			},
			{ reopen: true },
		);
	}
}
