import { sql } from "kysely";
import { newId } from "../../shared/ids.ts";
import { type ReviewPayloads, reviewPayloadSchemas, reviewSubject } from "../../shared/review.ts";
import { GOOGLE_CONTACT_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { Db, GoogleLinkTable, ReviewItemTable } from "../db/schema.ts";
import { chunk, inChunks } from "../db/util.ts";
import { closeReviewItems, type NewReviewItem, withoutContributors } from "../domain/review.ts";
import { linkedGroups, mergedGroups, questionGroups, stamp } from "./contributors.ts";
import { currentGoogleLease } from "./lease.ts";
import { hasSharedLinks, moveReservations } from "./links.ts";

// An answer can change only the payload (Decide later), close the question,
// or advance the link. Read all three with ownership in the same statement.
export async function readUpdateState(db: Db, names: string[]) {
	const lease = currentGoogleLease();
	const rows = await inChunks(names, (part) =>
		db
			.selectFrom("google_link")
			.innerJoin("person", "person.id", "google_link.person_id")
			.leftJoin("review_item as question", (join) =>
				join
					.onRef("question.person_id", "=", "person.id")
					.on("question.kind", "in", GOOGLE_CONTACT_REVIEW_KINDS)
					.on("question.status", "=", "open"),
			)
			.select([
				lease?.held.as("held") ?? sql<boolean>`true`.as("held"),
				"google_link.person_id",
				"resource_name",
				"deleted_in_google",
				"person.status",
				"etag",
				"baseline_json",
				"question.id as questionId",
				"question.kind as kind",
				"question.payload_json",
				"question.resolution_json",
			])
			.where("resource_name", "in", part)
			.execute(),
	);
	if (lease && (!rows.length || rows.some((row) => !row.held))) await lease.verify(db);
	return new Map(
		rows.map(({ held: _held, ...row }) => [
			row.resource_name,
			{ ...row, payload_json: row.payload_json && withoutContributors(row.payload_json) },
		]),
	);
}

export type UpdateState = Awaited<ReturnType<typeof readUpdateState>>;

export type Confirmation = Pick<
	GoogleLinkTable,
	"person_id" | "resource_name" | "etag" | "baseline_json"
>;

// The resource name follows a merge during the Google write. Record what Google
// accepted even on an inherited link, but only resolve the original person's reviews.
// UPDATE (never INSERT) also leaves a deleted or renamed link alone.
export async function confirmUpdates(tx: Db, at: string, updates: Confirmation[]) {
	const lease = currentGoogleLease();
	for (const part of chunk(updates, 300)) {
		const owners = new Map(part.map((row) => [row.resource_name, row.person_id]));
		const members = await linkedGroups(
			tx,
			part.map((row) => row.resource_name),
		);
		const values = part.map(
			(row) =>
				sql`(${row.resource_name}, ${row.etag}, ${stamp(row.baseline_json, members.get(row.resource_name))})`,
		);
		const saved = await tx
			.with(
				"changes(resource, version, baseline)",
				() =>
					sql<{
						resource: string;
						version: string;
						baseline: string;
					}>`(values ${sql.join(values)})`,
			)
			.updateTable("google_link")
			.from("changes")
			.set((eb) => ({
				etag: eb.ref("changes.version"),
				baseline_json: eb.ref("changes.baseline"),
				last_synced_at: at,
				last_error: "",
			}))
			.whereRef("resource_name", "=", "changes.resource")
			.where(lease?.held ?? sql<boolean>`true`)
			.returning(["person_id", "resource_name"])
			.execute();
		// Check ownership in the batch UPDATE. An expired holder must reconcile separately.
		if (!saved.length && lease && !(await lease.owns(tx))) return false;
		const ids = saved
			.filter((row) => owners.get(row.resource_name) === row.person_id)
			.map((row) => row.person_id);
		await closeReviewItems(
			tx,
			at,
			{ personId: ids, kind: GOOGLE_CONTACT_REVIEW_KINDS },
			"resolved",
			{ decision: "sent" },
		);
	}
	return true;
}

// A merge can add someone without changing any field. In that case
// leave the agreements, etag and sync time alone.
async function stampUnchanged(tx: Db, links: GoogleLinkTable[]) {
	const members = await mergedGroups(
		tx,
		links.map((link) => link.person_id),
	);
	const changes = links.flatMap(({ person_id, baseline_json }) => {
		const group = members.get(person_id);
		if (!group || group.length < 2) return [];
		const next = stamp(baseline_json, group);
		return next === baseline_json ? [] : [sql`(${person_id}, ${next})`];
	});
	for (const part of chunk(changes))
		await tx
			.with(
				"changes(owner, baseline)",
				() => sql<{ owner: string; baseline: string }>`(values ${sql.join(part)})`,
			)
			.updateTable("google_link")
			.from("changes")
			.set((eb) => ({ baseline_json: eb.ref("changes.baseline") }))
			.whereRef("person_id", "=", "changes.owner")
			.execute();
}

// Google questions always reopen. Preserve the id on refresh and the original
// creation time only while the same question stays open (as in askReviewItem).
async function reopen(tx: Db, questions: ReviewItemTable[]) {
	const members = await questionGroups(
		tx,
		questions.flatMap((row) => {
			if (!row.person_id || row.kind === "google_deleted") return [];
			const sourceId =
				row.kind === "google_merged" ? JSON.parse(row.payload_json).mergedId : row.person_id;
			return [{ personId: row.person_id, subjectKey: row.subject_key, sourceId }];
		}),
	);
	for (const row of questions) {
		const group = members.get(row.subject_key);
		if (group) row.payload_json = stamp(row.payload_json, group, "new");
	}
	for (const part of chunk(questions, 90)) {
		await tx
			.insertInto("review_item")
			.values(part)
			.onConflict((c) =>
				c.column("subject_key").doUpdateSet((eb) => ({
					status: "open",
					card_id: null,
					person_id: eb.ref("excluded.person_id"),
					payload_json: eb.ref("excluded.payload_json"),
					resolution_json: null,
					resolved_at: null,
					created_at: eb
						.case()
						.when("review_item.status", "=", "open")
						.then(eb.ref("review_item.created_at"))
						.else(eb.ref("excluded.created_at"))
						.end(),
				})),
			)
			.execute();
	}
}

type ContactQuestion = {
	conflict?: ReviewPayloads["google_conflict"];
	mergedWith?: ReviewPayloads["google_deleted"]["mergedWith"];
};

// Prepared before taking the writer lock. Apply only after rechecking every
// affected link against the ownership snapshot used to build this batch.
export class UpdateWrites {
	readonly at: string;
	readonly renames = new Map<string, string>();
	readonly protectedMerges: string[] = [];
	readonly gone: string[] = [];
	readonly confirmed: Confirmation[] = [];
	readonly unchanged: GoogleLinkTable[] = [];
	readonly failed: string[] = [];
	readonly conflicts: string[] = [];
	readonly incoming: string[] = [];
	readonly deleted: string[] = [];
	readonly shared: string[] = [];
	readonly questions: ReviewItemTable[] = [];

	constructor(at: string) {
		this.at = at;
	}

	open(
		item: NewReviewItem<"google_update" | "google_conflict" | "google_deleted" | "google_merged">,
	) {
		this.questions.push({
			id: newId(),
			kind: item.kind,
			status: "open",
			card_id: null,
			person_id: item.personId ?? null,
			subject_key: item.subjectKey,
			payload_json: JSON.stringify(reviewPayloadSchemas[item.kind].parse(item.payload)),
			resolution_json: null,
			created_at: this.at,
			resolved_at: null,
		});
	}

	receive(personId: string, update: boolean, payload: ReviewPayloads["google_conflict"]) {
		// A read alone cannot clear an earlier send error or advance the link.
		this.incoming.push(personId);
		this.open({
			kind: update ? "google_update" : "google_conflict",
			subjectKey: update
				? reviewSubject.googleUpdate(personId)
				: reviewSubject.googleConflict(personId),
			personId,
			payload,
		});
	}

	ask(personId: string, resourceName: string, { conflict, mergedWith }: ContactQuestion = {}) {
		if (conflict) {
			this.conflicts.push(personId);
			this.open({
				kind: "google_conflict",
				subjectKey: reviewSubject.googleConflict(personId),
				personId,
				payload: conflict,
			});
		} else {
			(mergedWith ? this.shared : this.deleted).push(personId);
			this.open({
				kind: "google_deleted",
				subjectKey: reviewSubject.googleDeleted(personId),
				personId,
				payload: { resourceName, mergedWith },
			});
		}
	}

	async apply(tx: Db) {
		const at = this.at;
		let reviewed = this.questions.some((row) => row.kind === "google_merged");
		for (const subjectKey of chunk(this.protectedMerges)) {
			if (await closeReviewItems(tx, at, { subjectKey }, "dismissed", { reason: "same_contact" }))
				reviewed = true;
		}
		for (const part of chunk([...this.renames])) {
			const values = part.map(([from, to]) => sql`(${from}, ${to})`);
			const moved = await tx
				.with(
					"moves(old_name, new_name)",
					() => sql<{ old_name: string; new_name: string }>`(values ${sql.join(values)})`,
				)
				.updateTable("google_link")
				.from("moves")
				.set((eb) => ({ resource_name: eb.ref("moves.new_name") }))
				.whereRef("resource_name", "=", "moves.old_name")
				.returning(["person_id", hasSharedLinks().as("hasAliases")])
				.execute();
			// Keep the ordinary batch to one rename statement when there are no aliases.
			if (moved[0]?.hasAliases) await moveReservations(tx, new Map(part));
			await closeReviewItems(
				tx,
				at,
				{
					personId: moved.map((row) => row.person_id),
					kind: GOOGLE_CONTACT_REVIEW_KINDS,
				},
				"dismissed",
				{ reason: "renamed" },
			);
		}
		for (const ids of chunk(this.gone)) {
			await tx.deleteFrom("google_link").where("person_id", "in", ids).execute();
			if (
				await closeReviewItems(
					tx,
					at,
					{ subjectKey: ids.map(reviewSubject.googleMerged) },
					"resolved",
					{ reason: "gone" },
				)
			)
				reviewed = true;
		}
		for (const [ids, last_error] of [
			[this.conflicts, "conflict"],
			[this.deleted, ""],
			[this.failed, "upstream_failed"],
		] as const) {
			for (const part of chunk(ids))
				await tx
					.updateTable("google_link")
					.set({ last_error })
					.where("person_id", "in", part)
					.execute();
		}
		for (const [ids, kind] of [
			[this.conflicts, "google_deleted"],
			[this.incoming, GOOGLE_CONTACT_REVIEW_KINDS],
			[this.deleted, "google_conflict"],
			// A rename can reveal a second owner outside this send, kept out by an
			// incoming update. Only the ownership question applies to it now.
			[this.shared, ["google_conflict", "google_update"]],
		] as const) {
			for (const personId of chunk(ids))
				await closeReviewItems(tx, at, { personId, kind }, "dismissed", { reason: "superseded" });
		}
		await stampUnchanged(tx, this.unchanged);
		await reopen(tx, this.questions);
		await confirmUpdates(tx, at, this.confirmed);
		return reviewed;
	}
}
