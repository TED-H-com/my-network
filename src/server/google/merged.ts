import { joinBilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import type { AppContext } from "../context.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";
import { chunk, groupBy, writeTransaction } from "../db/util.ts";
import { currentPersonId } from "../domain/merge.ts";
import { closeReviewItems, getReviewRow, openReviewItem, reviewPayload } from "../domain/review.ts";
import type { ManagedGroups } from "./labels.ts";
import { followGoogleLink, googleLinkOwner, moveGoogleLink } from "./links.ts";
import { mergedReviewData } from "./mapping.ts";
import { batchSize, peopleApi, type Remote } from "./people.ts";

interface MergedLink {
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
		.executeTakeFirst();
	return pair &&
		pair.resource_name !== linkedResourceName &&
		(await currentPersonId(db, mergedId)) === keptId
		? pair.resource_name
		: null;
}

// Fill spare places in the normal update read before requesting another batch.
export async function readLinkedContacts(
	ctx: AppContext,
	api: ReturnType<typeof peopleApi>,
	names: string[],
	merged: MergedLink[],
	groups: ManagedGroups,
) {
	if (!merged.length) return api.get(names);
	const copies = new Map<string, Remote>();
	const all = [...names, ...merged.map((link) => link.linkedResourceName)];
	for (const batch of chunk(all, batchSize)) {
		for (const [name, remote] of await api.get(batch)) copies.set(name, remote);
	}
	const changed = await writeTransaction(ctx.db, (tx) =>
		reviewMergedLinks(tx, ctx.now().toISOString(), merged, copies, groups),
	);
	if (changed) ctx.events.publish({ type: "review" });
	return copies;
}

async function reviewMergedLinks(
	db: Queryable,
	at: string,
	links: MergedLink[],
	copies: Map<string, Remote>,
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
		// Google can return the same contact for two different requested names.
		if (
			remote.resourceName === (copies.get(kept)?.resourceName ?? kept) ||
			(await moveGoogleLink(db, linkedResourceName, remote.resourceName))
		) {
			if (await closeReviewItems(db, at, { subjectKey }, "dismissed", { reason: "same_contact" }))
				changed = true;
			continue;
		}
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
	// Recheck both names even for Keep and Later so undo and later reads use the current link.
	const copies = await api.get([payload.linkedResourceName, kept]);
	const remote = copies.get(payload.linkedResourceName);
	const keptName = copies.get(kept)?.resourceName ?? kept;
	const renamed = remote && remote.resourceName !== payload.linkedResourceName;
	const same =
		remote &&
		(remote.resourceName === keptName ||
			(renamed && (await googleLinkOwner(ctx.db, remote.resourceName))));
	const refresh = remote && decision === "delete" && remote.etag !== payload.etag;
	const replacement =
		remote && !same && (refresh || (decision === "later" && renamed))
			? mergedReviewData(
					keptId,
					{ ...link, linkedResourceName: remote.resourceName },
					remote,
					await api.labels(),
				)
			: payload;

	if (decision === "delete" && remote && !same && !refresh) {
		// Undo or a further merge can happen while Google answers the lookup.
		if ((await check(ctx.db)) !== kept) throw stale;
		try {
			await api.deleteContact(remote.resourceName);
		} catch (error) {
			if (
				!(
					error instanceof AppError &&
					error.details?.status === 404 &&
					error.details.upstreamCode === "NOT_FOUND"
				)
			)
				throw error;
		}
	}
	await writeTransaction(ctx.db, async (tx) => {
		if ((await check(tx)) !== kept) throw stale;
		if (keptName !== kept && keptName !== payload.linkedResourceName) {
			const active = { person_id: keptId, resource_name: kept };
			if (await followGoogleLink(tx, at, active, keptName))
				await closeReviewItems(tx, at, { personId: keptId, kind: "google_deleted" }, "dismissed", {
					reason: "restored",
				});
		}
		if (same) {
			await closeReviewItems(tx, at, { ids: [row.id] }, "dismissed", { reason: "same_contact" });
			return;
		}
		if (remote && (await moveGoogleLink(tx, payload.linkedResourceName, remote.resourceName)))
			throw stale;
		if (decision === "later" || refresh) {
			await tx
				.updateTable("review_item")
				.set({ payload_json: JSON.stringify({ ...replacement, deferred: decision === "later" }) })
				.where("id", "=", row.id)
				.execute();
			return;
		}
		if (decision === "keep") {
			await tx
				.updateTable("google_link")
				.set({ keep_after_merge: 1 })
				.where("person_id", "=", payload.mergedId)
				.execute();
		} else {
			await tx.deleteFrom("google_link").where("person_id", "=", payload.mergedId).execute();
		}
		await closeReviewItems(tx, at, { ids: [row.id] }, "resolved", { decision });
	});
	if (same || refresh) {
		ctx.events.publish({ type: "review" });
		throw stale;
	}
}
