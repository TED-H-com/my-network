import { joinBilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import type { AppContext } from "../context.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";
import { groupBy, writeTransaction } from "../db/util.ts";
import { recordChange } from "../domain/changelog.ts";
import { currentPersonId, googleDeleteCutoff, googleDeleteKey } from "../domain/merge.ts";
import { closeReviewItems, getReviewRow, openReviewItem, reviewPayload } from "../domain/review.ts";
import type { ManagedGroups } from "./labels.ts";
import {
	moveGoogleLink,
	planGoogleLinks,
	readLinkedContacts,
	reconcileGoogleLinks,
} from "./links.ts";
import { mergedReviewData } from "./mapping.ts";
import { peopleApi, type Remote } from "./people.ts";

export interface MergedLink {
	keptId: string;
	mergedId: string;
	mergedName: string;
	linkedResourceName: string;
}

// Follow chains through people without a link as well. Only selected, linked
// active people will use this index when their batch is sent.
export async function mergedLinks(db: Queryable) {
	const rows = await db
		.selectFrom("person")
		.innerJoin("google_link", "person.id", "google_link.person_id")
		.innerJoin("person as parent", "parent.id", "person.merged_into")
		.select([
			"person.id",
			"parent.id as parentId",
			"parent.status as parentStatus",
			"person.name_local",
			"person.name_latin",
			"person.nickname",
			"resource_name",
		])
		.where("person.status", "=", "merged")
		.where("keep_after_merge", "=", 0)
		.where("deleted_in_google", "=", 0)
		.execute();
	const links: MergedLink[] = [];
	for (const row of rows) {
		const keptId =
			row.parentStatus === "merged" ? await currentPersonId(db, row.parentId) : row.parentId;
		links.push({
			keptId,
			mergedId: row.id,
			mergedName: joinBilingual({ local: row.name_local, latin: row.name_latin }) || row.nickname,
			linkedResourceName: row.resource_name,
		});
	}
	return groupBy(links, (link) => link.keptId);
}

async function stillMerged(db: Queryable, { keptId, mergedId, linkedResourceName }: MergedLink) {
	const pair = await db
		.selectFrom("google_link as extra")
		.innerJoin("google_link as kept", (join) => join.on("kept.person_id", "=", keptId))
		.innerJoin("person", "person.id", "kept.person_id")
		.select("kept.resource_name")
		.where("person.status", "=", "active")
		.where("extra.person_id", "=", mergedId)
		.where("extra.resource_name", "=", linkedResourceName)
		.where("extra.keep_after_merge", "=", 0)
		.where("extra.deleted_in_google", "=", 0)
		.executeTakeFirst();
	return pair &&
		pair.resource_name !== linkedResourceName &&
		(await currentPersonId(db, mergedId)) === keptId
		? pair.resource_name
		: null;
}

export async function reviewMergedLinks(
	db: Queryable,
	at: string,
	links: MergedLink[],
	copies: Map<string, Remote>,
	extras: Set<string>,
	groups: ManagedGroups,
) {
	let changed = false;
	for (const link of links) {
		const { mergedId, keptId, linkedResourceName } = link;
		const subjectKey = reviewSubject.googleMerged(mergedId);
		const kept = await stillMerged(db, link);
		if (!kept) continue;
		const remote = copies.get(linkedResourceName);
		if (!remote) {
			await db.deleteFrom("google_link").where("person_id", "=", mergedId).execute();
			if (await closeReviewItems(db, at, { subjectKey }, "resolved", { reason: "gone" }))
				changed = true;
			continue;
		}
		if (!extras.has(linkedResourceName)) continue;
		if (remote.resourceName !== linkedResourceName)
			await moveGoogleLink(db, at, linkedResourceName, remote.resourceName);
		const open = await db
			.selectFrom("review_item")
			.selectAll()
			.where("subject_key", "=", subjectKey)
			.where("status", "=", "open")
			.executeTakeFirst();
		if (open && linkedResourceName === remote.resourceName) continue;
		const moved = { ...link, linkedResourceName: remote.resourceName };
		await openReviewItem(
			db,
			at,
			{
				kind: "google_merged",
				personId: keptId,
				subjectKey,
				payload: {
					...mergedReviewData(keptId, moved, remote, groups),
					deferred: open ? reviewPayload(open, "google_merged").deferred : false,
				},
			},
			{ reopen: true },
		);
		changed = true;
	}
	return changed;
}

function deleteReservation(
	ctx: AppContext,
	mergedId: string,
	validate: (db: Queryable) => Promise<void>,
) {
	const key = googleDeleteKey(mergedId);
	const token = newId();
	return {
		reserve: () =>
			writeTransaction(ctx.db, async (tx) => {
				await validate(tx);
				// The Google lease can expire before an already dispatched request.
				// Only its own token may renew a fresh reservation.
				const now = ctx.now();
				const values = { value_json: token, updated_at: now.toISOString() };
				const result = await tx
					.insertInto("auth_secret")
					.values({ key, ...values })
					.onConflict((c) =>
						c
							.column("key")
							.doUpdateSet(values)
							.where((eb) =>
								eb.or([
									eb("auth_secret.value_json", "=", token),
									eb("auth_secret.updated_at", "<=", googleDeleteCutoff(now)),
								]),
							),
					)
					.executeTakeFirst();
				if (!result.numInsertedOrUpdatedRows)
					throw new AppError("busy", googleBusyMessage, { details: { reason: "google_busy" } });
			}),
		release: (db: Queryable) =>
			db.deleteFrom("auth_secret").where("key", "=", key).where("value_json", "=", token).execute(),
	};
}

async function deleteContact(
	api: ReturnType<typeof peopleApi>,
	name: string,
	reserve: () => Promise<void>,
) {
	try {
		await api.deleteContact(name, reserve);
		return true;
	} catch (error) {
		if (
			error instanceof AppError &&
			error.details?.status === 404 &&
			error.details.upstreamCode === "NOT_FOUND"
		)
			return false;
		throw error;
	}
}

// Once Google confirms deletion, the resource is gone even if local ownership
// changed. Never delete a replacement link just because it has the same owner.
async function recordDeletion(db: Queryable, at: string, row: ReviewItemTable, name: string) {
	const { mergedId, linkedResourceName } = reviewPayload(row, "google_merged");
	await db
		.deleteFrom("google_link")
		.where("resource_name", "in", [linkedResourceName, name])
		.where("deleted_in_google", "=", 0)
		.execute();
	await db
		.updateTable("review_item")
		.set({
			status: "resolved",
			resolved_at: at,
			resolution_json: JSON.stringify({ decision: "delete" }),
		})
		.where("id", "=", row.id)
		.execute();
	await recordChange(db, at, {
		groupId: newId(),
		actor: "owner",
		entityType: "person",
		entityId: mergedId,
		action: "google_contact_deleted",
		before: { resourceName: name },
		after: { googleContactDeleted: true },
	});
}

export async function answerMerged(
	ctx: AppContext,
	row: ReviewItemTable,
	keptId: string,
	answer: Extract<ReviewAnswer, { action: "google_merged" }>,
) {
	const payload = reviewPayload(row, "google_merged");
	const { decision } = answer;
	const stale = new AppError("conflict", "The Google contact changed. Review it again.");
	if (answer.hash !== payload.hash) throw stale;
	const link = { ...payload, keptId };
	const at = ctx.now().toISOString();
	async function check(db: Queryable) {
		const current = await getReviewRow(db, row.id);
		const kept = await stillMerged(db, link);
		if (
			!kept ||
			current.status !== "open" ||
			current.person_id !== keptId ||
			current.payload_json !== row.payload_json
		)
			throw stale;
		return kept;
	}
	const api = peopleApi(ctx);
	const kept = await check(ctx.db);
	const extra = payload.linkedResourceName;
	async function read(name: string) {
		const copies = await readLinkedContacts(ctx.db, api, [name, kept], true);
		// A failed mutation was addressed to the returned name. Attribute its
		// recheck to the original link until we commit the answer.
		const remote = copies.get(name);
		if (name !== extra) {
			copies.delete(name);
			if (remote) copies.set(extra, remote);
		}
		return copies;
	}
	let copies = await read(extra);
	let remote = copies.get(extra);
	let protectedContact = remote && !(await planGoogleLinks(ctx.db, copies)).extras.has(extra);
	let refresh = decision === "delete" && remote && remote.etag !== payload.etag;
	if (decision === "delete" && remote && !refresh && !protectedContact) {
		const name = remote.resourceName;
		const reservation = deleteReservation(ctx, payload.mergedId, async (tx) => {
			if ((await check(tx)) !== kept || !(await planGoogleLinks(tx, copies)).extras.has(extra))
				throw stale;
		});
		try {
			const deleted = await deleteContact(api, name, reservation.reserve);
			// A rename between the lookup and DELETE also answers NOT_FOUND.
			if (!deleted) copies = await read(name);
			remote = deleted ? undefined : copies.get(extra);
		} catch (error) {
			await reservation.release(ctx.db);
			throw error;
		}
		if (!remote) {
			await writeTransaction(ctx.db, async (tx) => {
				const finished = ctx.now().toISOString();
				await recordDeletion(tx, finished, row, name);
				copies.delete(extra);
				await reconcileGoogleLinks(tx, finished, copies);
				await reservation.release(tx);
			});
			return;
		}
		await reservation.release(ctx.db);
		refresh = true;
		protectedContact = !(await planGoogleLinks(ctx.db, copies)).extras.has(extra);
	}
	const replacement =
		remote &&
		!protectedContact &&
		(refresh || (decision === "later" && remote.resourceName !== extra))
			? mergedReviewData(
					keptId,
					{ ...link, linkedResourceName: remote.resourceName },
					remote,
					await api.labels(),
				)
			: payload;
	const same = await writeTransaction(ctx.db, async (tx) => {
		if ((await check(tx)) !== kept) throw stale;
		const plan = await reconcileGoogleLinks(tx, at, copies);
		if (remote && !plan.extras.has(extra)) return true;
		if (protectedContact) throw stale;
		if (remote && remote.resourceName !== extra)
			await moveGoogleLink(tx, at, extra, remote.resourceName);
		if (decision === "later" || refresh) {
			await tx
				.updateTable("review_item")
				.set({ payload_json: JSON.stringify({ ...replacement, deferred: decision === "later" }) })
				.where("id", "=", row.id)
				.execute();
			return false;
		}
		if (decision === "delete") {
			// Already absent at lookup. No DELETE was sent, so the merge must still apply.
			await recordDeletion(tx, at, row, extra);
			return false;
		}
		if (decision === "keep") {
			await tx
				.updateTable("google_link")
				.set({ keep_after_merge: 1 })
				.where("person_id", "=", payload.mergedId)
				.execute();
		}
		await closeReviewItems(tx, at, { ids: [row.id] }, "resolved", { decision });
		return false;
	});
	if (same || refresh) {
		ctx.events.publish({ type: "review" });
		throw stale;
	}
}
