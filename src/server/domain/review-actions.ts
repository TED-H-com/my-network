import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import { AppError } from "../../shared/errors.ts";
import { googleDeletedSchema } from "../../shared/google.ts";
import { isId } from "../../shared/ids.ts";
import {
	type FaceMatchPayload,
	reviewPayloadSchemas,
	type TagSuggestionPayload,
} from "../../shared/review.ts";
import type { ReviewAnswer, ReviewAnswerResult, ReviewList } from "../../shared/review-answer.ts";
import { isGoogleReview } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { Db, Queryable, ReviewItemTable, Tx } from "../db/schema.ts";
import { inChunks, isPostgres, readTransaction, writeTransaction } from "../db/util.ts";
import { answerGoogle } from "../google/sync.ts";
import { applyTitleAnswer, tagKey } from "./confirm.ts";
import { assignFace, rejectFace } from "./faces.ts";
import { currentPairIds, currentPersonId, mergePeople } from "./merge.ts";
import { loadPersonSummaries } from "./people-read.ts";
import {
	checkReviewRevision,
	closeReviewRow,
	contactsChanged,
	countOpenReviewItems,
	currentReview,
	getReviewRow,
	listReviewItems,
	type ReviewQuery,
	reviewChanged,
	reviewObject,
	reviewPayload,
	toReviewItem,
	updateReviewRow,
} from "./review.ts";
import { reconcilePairs } from "./review-pairs.ts";
import { tagPeople } from "./tags.ts";

/**
 * What answering a question does. The review list is where the system puts everything it was not
 * sure about; each answer here is the owner's decision, applied in one transaction.
 */

function refuse(row: ReviewItemTable, action: string): never {
	throw new AppError("bad_request", `A ${row.kind} question cannot be answered with "${action}"`);
}

async function finish(db: Queryable, itemId: string, personId: string | null) {
	return { item: toReviewItem(await getReviewRow(db, itemId)), personId };
}

export async function answerReviewItem(
	ctx: AppContext,
	itemId: string,
	answer: ReviewAnswer,
	actor: string,
): Promise<ReviewAnswerResult> {
	const revision = "revision" in answer ? answer.revision : undefined;
	const initial = await getReviewRow(ctx.db, itemId, revision !== undefined);
	// Preserve the read-to-write guard for callers without a pair. Recheck
	// the question under the writer lock before making any decision.
	if (initial.kind === "duplicate_person")
		return ctx.db
			.transaction()
			.execute((tx) => answerDuplicatePerson(tx, initial, answer, actor, ctx.now().toISOString()));
	if (initial.status !== "open" && revision === undefined)
		throw new AppError("conflict", "This question is already answered");

	const at = ctx.now().toISOString();
	if (answer.personIds !== undefined) refusePersonIds();
	if (isGoogleReview(initial.kind)) {
		if (actor !== "owner")
			throw new AppError("forbidden", "Only the owner can answer Google questions.");
		if (answer.action !== initial.kind) refuse(initial, answer.action);
		await answerGoogle(ctx, initial, answer);
		return finish(ctx.db, itemId, initial.person_id);
	}

	const kind = initial.kind;
	const result = await writeTransaction(ctx.db, async (tx) => {
		if (kind === "title_history") {
			if (answer.action !== "title_history" && answer.action !== "dismiss")
				refuse(initial, answer.action);
			const row =
				revision === undefined
					? await currentReview(tx, initial)
					: await getReviewRow(tx, itemId, true);
			const decision = answer.action === "dismiss" ? "dismiss" : answer.decision;
			const outcome = await applyTitleAnswer(tx, at, row, decision, actor, revision);
			if (outcome === "changed") return null;
			return finish(tx, itemId, row.person_id);
		}
		const row = await currentReview(tx, initial, undefined, revision);
		if (answer.action === "dismiss") {
			await closeReviewRow(tx, at, row, "dismissed", { by: actor });
			return finish(tx, itemId, row.person_id);
		}

		switch (kind) {
			case "field_uncertain": {
				if (answer.action !== "checked") refuse(row, answer.action);
				await closeReviewRow(tx, at, row, "resolved", { by: actor });
				return finish(tx, itemId, row.person_id);
			}

			case "duplicate_role":
				throw new AppError(
					"bad_request",
					"Use the role merge preview to combine these roles, or dismiss to keep both.",
				);

			case "face_match": {
				if (answer.action !== "assign_face" && answer.action !== "reject_face")
					refuse(row, answer.action);
				const payload: FaceMatchPayload = reviewPayload(row, "face_match");
				if (answer.action === "assign_face") {
					const personId = await currentPersonId(tx, answer.personId);
					await assignFace(tx, at, payload.faceId, personId, { actor, question: row });
					return finish(tx, itemId, personId);
				}
				const offered = await Promise.all(
					payload.candidates.map((candidate) => currentPersonId(tx, candidate.personId)),
				);
				await rejectFace(tx, at, payload.faceId, offered, { actor }, row);
				return finish(tx, itemId, null);
			}

			case "tag_suggestion": {
				if (answer.action !== "accept_tags") refuse(row, answer.action);
				const payload: TagSuggestionPayload = reviewPayload(row, "tag_suggestion");
				if (row.person_id === null) {
					await closeReviewRow(tx, at, row, "dismissed", {
						reason: "person_gone",
					});
					return finish(tx, itemId, null);
				}
				const personId = await currentPersonId(tx, row.person_id);
				const offered = new Set(payload.tags.map((tag) => tagKey(tag.category, tag.name)));
				const accepted = answer.tags.filter((tag) => offered.has(tagKey(tag.category, tag.name)));
				if (accepted.length !== answer.tags.length) {
					throw new AppError("bad_request", "Only the suggested tags can be accepted here");
				}
				for (const tag of accepted) {
					await tagPeople(tx, at, [personId], tag, "add", { actor, source: "ai" });
				}
				await closeReviewRow(tx, at, row, "resolved", {
					accepted: accepted.map((tag) => tag.name),
				});
				return finish(tx, itemId, personId);
			}
		}
	});
	// A lost target is dismissed even when the guarded request needs a reload.
	if (result === null) reviewChanged();
	return result;
}

// An answer belongs to the contacts shown. Once they are kept separate,
// erasing a former source must not remove this decision about its keeper.
async function keepSeparate(
	db: Tx,
	at: string,
	row: ReviewItemTable,
	resolution: { by: string } | { answer: "different" },
) {
	const payload = JSON.parse(row.payload_json);
	delete payload.originalPersonIds;
	await updateReviewRow(db, row, {
		status: "dismissed",
		resolved_at: at,
		resolution_json: JSON.stringify(resolution),
		payload_json: JSON.stringify(payload),
	});
}

function refusePersonIds(): never {
	throw new AppError("bad_request", "personIds is only valid for a duplicate contact pair.");
}

// Older clients can start answering while a merge of these same contacts
// is in flight. Report its winner without writing or offering another undo.
async function closedDuplicate(
	tx: Tx,
	initial: ReviewItemTable,
	row: ReviewItemTable,
	answer: ReviewAnswer,
): Promise<ReviewAnswerResult> {
	if (
		initial.status === "open" &&
		!answer.personIds &&
		reviewPayload(initial, "duplicate_person").scope === "pair"
	) {
		if (answer.action === "different" || answer.action === "dismiss") contactsChanged();
		const resolution = reviewObject(row.resolution_json ?? "{}");
		if (
			answer.action === "merge" &&
			row.status === "resolved" &&
			resolution.answer === "merged" &&
			row.payload_json === initial.payload_json &&
			resolution.keptId === (await currentPersonId(tx, answer.keepPersonId))
		)
			return { item: toReviewItem(row), personId: resolution.keptId };
	}
	throw new AppError("conflict", "This question is already answered");
}

async function answerDuplicatePerson(
	tx: Tx,
	initial: ReviewItemTable,
	answer: ReviewAnswer,
	actor: string,
	at: string,
): Promise<ReviewAnswerResult> {
	const itemId = initial.id;
	// Postgres locks at BEGIN. Take SQLite's writer lock before the first read
	// even when another process shares the file. This statement changes no rows.
	if (!isPostgres(tx)) await sql`update review_item set status = status where 0`.execute(tx);
	const revision =
		answer.action === "dismiss" && reviewPayload(initial, "duplicate_person").scope === "card"
			? answer.revision
			: undefined;
	let row = await getReviewRow(tx, itemId, revision !== undefined);
	if (revision !== undefined) checkReviewRevision(row, revision);
	if (row.status !== "open") return closedDuplicate(tx, initial, row, answer);
	if (!isDeepStrictEqual(initial, row)) contactsChanged();
	let payload = reviewPayload(row, "duplicate_person");
	if (payload.scope === "card") {
		if (answer.personIds !== undefined) refusePersonIds();
		if (answer.action === "dismiss") {
			await closeReviewRow(tx, at, row, "dismissed", { by: actor });
			return finish(tx, itemId, row.person_id);
		}
		// Whose card it is gets decided on the card itself, by confirming it.
		throw new AppError(
			"bad_request",
			"Open the card and choose the person there; that answers this question",
			{ details: { cardId: row.card_id } },
		);
	}
	let [first, second] = await currentPairIds(tx, payload.personIds);
	// A redirected contact can still have its old ID in the stored question.
	// Require the list and the live endpoints to agree before accepting a guard.
	if (answer.personIds && (first !== payload.personIds[0] || second !== payload.personIds[1]))
		contactsChanged();
	// A client can answer a restored question without listing it first. Recover
	// its subject too, so a decision survives the next scan of the current pair.
	if (!payload.originalPersonIds && first !== second) {
		await reconcilePairs(tx, at, undefined, row);
		row = await getReviewRow(tx, itemId);
		payload = reviewPayload(row, "duplicate_person");
		if (row.status !== "open" || payload.scope !== "pair") contactsChanged();
		[first, second] = payload.personIds;
	}
	if (answer.personIds) {
		const [a, b] = answer.personIds;
		if (
			!isId(a) ||
			!isId(b) ||
			first === second ||
			!((a === first && b === second) || (a === second && b === first))
		)
			contactsChanged();
	}
	if (answer.action === "dismiss") {
		await keepSeparate(tx, at, row, { by: actor });
		return finish(tx, itemId, row.person_id);
	}
	if (answer.action === "different") {
		await keepSeparate(tx, at, row, { answer: "different" });
		return finish(tx, itemId, null);
	}
	if (answer.action !== "merge") refuse(row, answer.action);
	const keep = await currentPersonId(tx, answer.keepPersonId);
	if (keep !== first && keep !== second) {
		throw new AppError("bad_request", "The record to keep must be one of the two in question");
	}
	if (first !== second) {
		// `mergePeople` closes the pair's question itself, as part of the merge.
		const { mergedId, keptId, mergeId } = await mergePeople(
			{ tx, at },
			keep,
			keep === first ? second : first,
			actor,
			row,
		);
		const result = await finish(tx, itemId, keep);
		return { ...result, keptId, mergedId, item: { ...result.item, mergeId } };
	}
	await closeReviewRow(tx, at, row, "resolved", { keptId: keep });
	return finish(tx, itemId, keep);
}

/** The people, faces and cards a page of questions mentions. */
export async function listReviewWithContext(
	db: Db,
	query: ReviewQuery,
	now = () => new Date(),
): Promise<ReviewList> {
	const result = await readTransaction(db, async (tx) => {
		const page = await listReviewItems(tx, query);
		if (page.hasLegacyPair) return;
		const context = await reviewContext(tx, page);
		// Reuse the summaries already loaded for this page. A restored pair
		// can have origins but still name a missing or redirected contact.
		for (const { kind, status, payload } of page.items) {
			if (status !== "open" || kind !== "duplicate_person") continue;
			const { data } = reviewPayloadSchemas.duplicate_person.safeParse(payload);
			if (data?.scope !== "pair") continue;
			for (const id of data.personIds) {
				const person = context.people[id];
				if (!person || person.status === "merged") return;
			}
		}
		return context;
	});
	if (result) return result;

	// Release the read snapshot before taking the writer lock. A repair can
	// displace or close rows, so rebuild even the cursor in the new snapshot.
	await writeTransaction(db, (tx) => reconcilePairs(tx, now().toISOString()));
	return readTransaction(db, async (tx) => reviewContext(tx, await listReviewItems(tx, query)));
}

async function reviewContext(
	db: Db,
	page: Awaited<ReturnType<typeof listReviewItems>>,
): Promise<ReviewList> {
	const personIds = new Set<string>();
	const faceIds = new Set<string>();
	const cardIds = new Set<string>();
	for (const item of page.items) {
		if (item.personId !== null) personIds.add(item.personId);
		if (item.cardId !== null) cardIds.add(item.cardId);
		const payload = item.payload;
		if (item.kind === "google_deleted") {
			const { mergedWith } = googleDeletedSchema.parse(payload);
			if (mergedWith) personIds.add(mergedWith.personId);
		}
		if (item.kind === "duplicate_person") {
			if (Array.isArray(payload.personIds)) {
				for (const id of payload.personIds) if (typeof id === "string") personIds.add(id);
			}
			if (Array.isArray(payload.candidates)) {
				for (const candidate of payload.candidates as Array<{ personId?: unknown } | null>) {
					if (typeof candidate?.personId === "string") personIds.add(candidate.personId);
				}
			}
		}
		if (item.kind === "face_match") {
			if (typeof payload.faceId === "string") faceIds.add(payload.faceId);
			if (Array.isArray(payload.candidates)) {
				for (const candidate of payload.candidates as Array<{ personId?: unknown } | null>) {
					if (typeof candidate?.personId === "string") personIds.add(candidate.personId);
				}
			}
		}
	}

	const [people, faces, images, counts] = await Promise.all([
		loadPersonSummaries(db, [...personIds]),
		inChunks([...faceIds], (part) =>
			db.selectFrom("face").select(["id", "crop_sha"]).where("id", "in", part).execute(),
		),
		inChunks([...cardIds], (part) =>
			db
				.selectFrom("card_image")
				.select(["card_id", "side", "thumb_sha", "cropped_sha", "original_sha"])
				.where("card_id", "in", part)
				.execute(),
		),
		countOpenReviewItems(db),
	]);

	const cardThumbs: Record<string, string> = {};
	for (const image of [...images].sort((a, b) =>
		a.side === b.side ? 0 : a.side === "front" ? -1 : 1,
	)) {
		if (cardThumbs[image.card_id] === undefined) {
			cardThumbs[image.card_id] = image.thumb_sha ?? image.cropped_sha ?? image.original_sha;
		}
	}
	const faceCrops: Record<string, string> = {};
	for (const face of faces) if (face.crop_sha !== null) faceCrops[face.id] = face.crop_sha;

	return {
		items: page.items,
		nextCursor: page.nextCursor,
		people: Object.fromEntries(people.map((person) => [person.id, person])),
		faceCrops,
		cardThumbs,
		counts,
	};
}
