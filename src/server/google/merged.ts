import { sql } from "kysely";
import { joinBilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import type { AppContext } from "../context.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";
import { groupBy, inChunks, writeTransaction } from "../db/util.ts";
import { checkMergeDepth, currentPersonId, mergeChainLimit } from "../domain/merge.ts";
import { closeReviewItems, getReviewRow, reviewPayload } from "../domain/review.ts";
import type { ManagedGroups } from "./labels.ts";
import {
	moveGoogleLink,
	planGoogleLinks,
	readLinkedContacts,
	reconcileGoogleLinks,
} from "./links.ts";
import { mergedReviewData } from "./mapping.ts";
import { peopleApi, type Remote } from "./people.ts";
import type { UpdateWrites } from "./update-writes.ts";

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

// Recheck all the chains in one read, including intermediate people with no link.
// Start at each extra so the query never needs to walk unrelated merge trees.
export async function readMergedState(db: Queryable, links: MergedLink[]) {
	const ids = links.map((link) => link.mergedId);
	const rows = await inChunks(ids, (part) =>
		db
			.withRecursive("chain(extra_id, next_id, depth)", (qb) =>
				qb
					.selectFrom("person")
					.select(["id as extra_id", "merged_into as next_id", sql<number>`1`.as("depth")])
					.where("id", "in", part)
					.where("status", "=", "merged")
					.unionAll(
						qb
							.selectFrom("chain")
							.innerJoin("person", "person.id", "chain.next_id")
							.select([
								"chain.extra_id",
								"person.merged_into as next_id",
								sql<number>`chain.depth + 1`.as("depth"),
							])
							.where("person.status", "=", "merged")
							.where("chain.depth", "<", mergeChainLimit),
					),
			)
			.selectFrom("chain")
			.innerJoin("person", "person.id", "chain.next_id")
			.leftJoin("google_link as kept", "kept.person_id", "person.id")
			.innerJoin("google_link as extra", "extra.person_id", "chain.extra_id")
			.leftJoin("review_item as question", (join) =>
				join
					.on(
						"question.subject_key",
						"=",
						sql<string>`${reviewSubject.googleMerged("")} || extra.person_id`,
					)
					.on("question.status", "=", "open"),
			)
			.select([
				"extra.person_id",
				"chain.depth",
				"extra.resource_name",
				"kept.person_id as keptId",
				"question.payload_json",
			])
			.where((eb) =>
				eb.or([eb("person.status", "=", "active"), eb("chain.depth", "=", mergeChainLimit)]),
			)
			.where("extra.keep_after_merge", "=", 0)
			.execute(),
	);
	for (const row of rows) checkMergeDepth(row.depth);
	return new Map(rows.map((row) => [row.person_id, row]));
}

export function reviewMergedLinks(
	batch: UpdateWrites,
	links: MergedLink[],
	state: Awaited<ReturnType<typeof readMergedState>>,
	copies: Map<string, Remote>,
	extras: Set<string>,
	groups: ManagedGroups,
) {
	for (const link of links) {
		const { mergedId, keptId, linkedResourceName } = link;
		const pair = state.get(mergedId);
		if (pair?.keptId !== keptId || pair.resource_name !== linkedResourceName) continue;
		const remote = copies.get(linkedResourceName);
		if (!remote) {
			batch.gone.push(mergedId);
			continue;
		}
		if (!extras.has(linkedResourceName)) continue;
		const subjectKey = reviewSubject.googleMerged(mergedId);
		const open = pair.payload_json;
		if (remote.resourceName !== linkedResourceName)
			batch.renames.set(linkedResourceName, remote.resourceName);
		else if (open) continue;
		const moved = { ...link, linkedResourceName: remote.resourceName };
		batch.open({
			kind: "google_merged",
			personId: keptId,
			subjectKey,
			payload: {
				...mergedReviewData(keptId, moved, remote, groups),
				deferred: open
					? reviewPayload({ kind: "google_merged", payload_json: open }, "google_merged").deferred
					: false,
			},
		});
	}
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
			copies = await read(remote.resourceName);
			remote = copies.get(extra);
			refresh = !!remote;
			protectedContact = remote && !(await planGoogleLinks(ctx.db, copies)).extras.has(extra);
		}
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
		return false;
	});
	if (same || refresh) {
		ctx.events.publish({ type: "review" });
		throw stale;
	}
}
