import type { ExpressionBuilder } from "kysely";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { type ExtractionStatus, GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import { blobTransaction } from "../blobs/blobs.ts";
import { blobIsReferenced } from "../blobs/references.ts";
import type { AppContext } from "../context.ts";
import type { Database, Queryable } from "../db/schema.ts";
import { recordChange } from "./changelog.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { clearAvatarsForRemovedFaces } from "./faces.ts";
import { checkGoogleDelete } from "./merge.ts";
import { refreshPersonSearch } from "./people-read.ts";
import { closeReviewItems } from "./review.ts";

/**
 * Hiding, restoring and permanently deleting people and cards.
 *
 * Archiving hides a record and is undone with one click. Permanent deletion is the owner's
 * explicit request to erase: it removes the record, what hangs off it, and its history, and the
 * image bytes are swept afterwards.
 */

type Ctx = Pick<AppContext, "db" | "now">;

async function setPersonStatus(
	ctx: Ctx,
	personId: string,
	from: "active" | "archived",
	to: "active" | "archived",
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const person = await tx
			.selectFrom("person")
			.select(["status", "updated_at"])
			.where("id", "=", personId)
			.executeTakeFirst();
		if (person === undefined) throw new AppError("not_found", "Person not found");
		if (person.status === to) return;
		if (person.status !== from) {
			throw new AppError("conflict", "This person was merged into another one");
		}
		await tx
			.updateTable("person")
			.set({ status: to, updated_at: nextUpdatedAt(at, person.updated_at) })
			.where("id", "=", personId)
			.execute();
		if (to === "archived")
			await closeReviewItems(tx, at, { personId, kind: GOOGLE_REVIEW_KINDS }, "dismissed", {
				reason: "archived",
			});
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "person",
			entityId: personId,
			action: to === "archived" ? "archive" : "restore",
			before: { status: from },
			after: { status: to },
		});
	});
}

export const archivePerson = (ctx: Ctx, personId: string, actor: string) =>
	setPersonStatus(ctx, personId, "active", "archived", actor);
export const restorePerson = (ctx: Ctx, personId: string, actor: string) =>
	setPersonStatus(ctx, personId, "archived", "active", actor);

/**
 * Removes a person and every row that exists only because of them. Their cards and photos are
 * not touched here; the caller decides what happens to those first.
 */
export async function purgePersonRows(db: Queryable, personId: string): Promise<void> {
	await db
		.updateTable("card")
		.set({ introducer_person_id: null })
		.where("introducer_person_id", "=", personId)
		.execute();
	await db
		.updateTable("face")
		.set({ person_id: null, assigned_at: null })
		.where("person_id", "=", personId)
		.execute();
	await db.deleteFrom("face_rejection").where("person_id", "=", personId).execute();
	await db.deleteFrom("review_item").where("person_id", "=", personId).execute();
	await db.deleteFrom("person_tag").where("person_id", "=", personId).execute();
	await db.deleteFrom("contact_point").where("person_id", "=", personId).execute();
	// Titles and card links go with their identity (cascade).
	await db.deleteFrom("identity").where("person_id", "=", personId).execute();
	await db
		.updateTable("person")
		.set({ merged_into: null })
		.where("merged_into", "=", personId)
		.execute();
	await db
		.deleteFrom("change_log")
		.where("entity_type", "=", "person")
		.where("entity_id", "=", personId)
		.execute();
	await db.deleteFrom("person").where("id", "=", personId).execute();
}

/** Removes a card with its images, codes, faces found on it and questions about it. */
export async function purgeCardRows(db: Queryable, cardId: string, at: string): Promise<void> {
	// The cascade removes cardIds from editable roles, even on an archived card.
	const linked = await db
		.selectFrom("card_identity")
		.innerJoin("identity", "identity.id", "card_identity.identity_id")
		.select("identity.person_id")
		.where("card_identity.card_id", "=", cardId)
		.execute();
	// Portrait photos taken with the card outlive it when they belong to a person.
	const photos = db
		.selectFrom("person_photo")
		.select("id")
		.where("card_id", "=", cardId)
		.where("person_id", "is", null);
	const images = db.selectFrom("card_image").select("id").where("card_id", "=", cardId);
	const faces = await db
		.selectFrom("face")
		.select(["id", "person_id"])
		.where((eb) => eb.or([eb("card_image_id", "in", images), eb("person_photo_id", "in", photos)]))
		.execute();
	await clearAvatarsForRemovedFaces(
		db,
		at,
		faces,
		linked.map((row) => row.person_id),
	);
	await db.deleteFrom("person_photo").where("id", "in", photos).execute();
	await db
		.deleteFrom("change_log")
		.where("entity_type", "=", "card")
		.where("entity_id", "=", cardId)
		.execute();
	// Images, codes, faces on the card, role links and review items cascade; provenance
	// references on titles and contact details are set to null by the schema.
	await db.deleteFrom("card").where("id", "=", cardId).execute();
}

export interface DeletePersonOptions {
	/** Also erase the person's cards and photos. When false, the cards become unassigned drafts. */
	deleteCards: boolean;
}

/** Erases a person for good. People merged into them are erased too. */
export async function deletePerson(
	ctx: Ctx,
	personId: string,
	options: DeletePersonOptions,
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const person = await tx
			.selectFrom("person")
			.select(["id", "status"])
			.where("id", "=", personId)
			.executeTakeFirst();
		if (person === undefined) throw new AppError("not_found", "Person not found");
		if (person.status === "merged") {
			throw new AppError("conflict", "This person was merged into another one; delete that one");
		}
		// Records merged into this one, and records merged into those, are part of the same person.
		const absorbed: string[] = [];
		for (let frontier = [personId]; frontier.length > 0; ) {
			const rows = await tx
				.selectFrom("person")
				.select("id")
				.where("merged_into", "in", frontier)
				.execute();
			frontier = rows.map((row) => row.id).filter((id) => !absorbed.includes(id));
			absorbed.push(...frontier);
		}
		for (const id of absorbed) await checkGoogleDelete(tx, id, ctx.now());
		const cards = await tx
			.selectFrom("card")
			.select("id")
			.where("person_id", "=", personId)
			.execute();
		if (options.deleteCards) {
			const photos = tx.selectFrom("person_photo").select("id").where("person_id", "=", personId);
			const faces = await tx
				.selectFrom("face")
				.select(["id", "person_id"])
				.where("person_photo_id", "in", photos)
				.execute();
			await clearAvatarsForRemovedFaces(tx, at, faces);
			await tx.deleteFrom("person_photo").where("id", "in", photos).execute();
			for (const card of cards) await purgeCardRows(tx, card.id, at);
		} else {
			await tx
				.updateTable("card")
				.set({ person_id: null, status: "draft", confirmed_at: null, updated_at: at })
				.where("person_id", "=", personId)
				.execute();
			await tx
				.updateTable("person_photo")
				.set({ person_id: null })
				.where("person_id", "=", personId)
				.execute();
		}
		await tx
			.deleteFrom("change_log")
			.where("entity_type", "=", "merge")
			.where("entity_id", "in", [personId, ...absorbed])
			.execute();
		for (const other of absorbed) await purgePersonRows(tx, other);
		await purgePersonRows(tx, personId);
		// The log keeps the fact of the deletion, not the data.
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "person",
			entityId: personId,
			action: "delete",
			after: { cards: cards.length, cardsDeleted: options.deleteCards },
		});
	});
}

export const UNFINISHED_READINGS: readonly ExtractionStatus[] = ["pending", "running"];

/** Use the reading state at the instant the card leaves drafts, including any last worker update. */
export function settleCardReading(eb: ExpressionBuilder<Database, "card">) {
	const unfinished = eb("extraction_status", "in", UNFINISHED_READINGS);
	return {
		extraction_status: eb
			.case()
			.when(unfinished)
			.then("skipped" as const)
			.else(eb.ref("extraction_status"))
			.end(),
		extraction_error: eb.case().when(unfinished).then("").else(eb.ref("extraction_error")).end(),
	};
}

async function setCardArchived(
	ctx: Ctx,
	cardId: string,
	archived: boolean,
	actor: string,
): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const card = await tx
			.selectFrom("card")
			.select(["status", "person_id"])
			.where("id", "=", cardId)
			.executeTakeFirst();
		if (card === undefined) throw new AppError("not_found", "Card not found");
		const next = archived ? "archived" : card.person_id === null ? "draft" : "confirmed";
		if ((card.status === "archived") === archived) return;
		await tx
			.updateTable("card")
			.set({ status: next, updated_at: at })
			.$if(archived, (query) => query.set(settleCardReading))
			.where("id", "=", cardId)
			.execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: archived ? "archive" : "restore",
			before: { status: card.status },
			after: { status: next },
		});
		if (card.person_id !== null) await refreshPersonSearch(tx, card.person_id);
	});
}

export const archiveCard = (ctx: Ctx, cardId: string, actor: string) =>
	setCardArchived(ctx, cardId, true, actor);
export const restoreCard = (ctx: Ctx, cardId: string, actor: string) =>
	setCardArchived(ctx, cardId, false, actor);

/** Erases a card for good. What it taught about its person stays with the person. */
export async function deleteCard(ctx: Ctx, cardId: string, actor: string): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const card = await tx
			.selectFrom("card")
			.select(["status", "person_id"])
			.where("id", "=", cardId)
			.executeTakeFirst();
		if (card === undefined) throw new AppError("not_found", "Card not found");
		await purgeCardRows(tx, cardId, at);
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "card",
			entityId: cardId,
			action: "delete",
			after: { personId: card.person_id },
		});
		if (card.person_id !== null) await refreshPersonSearch(tx, card.person_id);
	});
}

/** How long an unreferenced blob is left alone, so uploads in flight are never swept. */
const SWEEP_GRACE_MS = 60 * 60 * 1000;
type SweepResult = { blobs: number; bytes: number };
type SweepContext = Pick<AppContext, "db" | "blobs" | "now">;
/** The sweep in progress per blob store, so callers holding different context objects still queue. */
const pendingSweeps = new WeakMap<object, Promise<SweepResult>>();

/**
 * Deletes image bytes that no record refers to any more (after a permanent deletion, a replaced
 * crop, or an upload that failed half-way). Returns what was freed.
 */
export async function sweepUnreferencedBlobs(
	ctx: SweepContext,
	options: { graceMs?: number } = {},
): Promise<SweepResult> {
	// A backup can start during a scheduled sweep. Wait for it to finish, even on failure,
	// then select fresh candidates using this caller's grace period.
	const previous = pendingSweeps.get(ctx.blobs);
	const run = () => removeUnreferencedBlobs(ctx, options.graceMs ?? SWEEP_GRACE_MS);
	const sweep = previous ? previous.then(run, run) : run();
	pendingSweeps.set(ctx.blobs, sweep);
	try {
		return await sweep;
	} finally {
		if (pendingSweeps.get(ctx.blobs) === sweep) pendingSweeps.delete(ctx.blobs);
	}
}

async function removeUnreferencedBlobs(ctx: SweepContext, graceMs: number): Promise<SweepResult> {
	const before = new Date(ctx.now().getTime() - graceMs).toISOString();
	const candidates = await ctx.db
		.selectFrom("blob")
		.select(["sha256", "size"])
		.where("created_at", "<", before)
		.where((eb) => eb.not(blobIsReferenced(eb)))
		.execute();
	let blobs = 0;
	let bytes = 0;
	for (const candidate of candidates) {
		// The scan is only a hint. Recheck both conditions in the DELETE so a refresh,
		// a new reference or another sweep wins even across processes.
		const removed = await blobTransaction(ctx, async (tx) => {
			const result = await tx
				.deleteFrom("blob")
				.where("sha256", "=", candidate.sha256)
				.where("created_at", "<", before)
				.where((eb) => eb.not(blobIsReferenced(eb)))
				.executeTakeFirst();
			if (result.numDeletedRows !== 1n) return false;

			// Keep the SQLite writer or Postgres row lock through the store delete. A
			// same-key upsert must wait until saveBlob can see that the bytes are gone.
			// Commit per object to release the installation's transaction lock promptly.
			await ctx.blobs.delete(candidate.sha256);
			return true;
		});
		if (!removed) continue;
		blobs += 1;
		bytes += Number(candidate.size);
	}
	return { blobs, bytes };
}
