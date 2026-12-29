import { sql } from "kysely";
import { joinBilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { type ReviewPayloads, reviewSubject } from "../../shared/review.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import type { AppContext } from "../context.ts";
import type { Queryable, ReviewItemTable } from "../db/schema.ts";
import { chunk, groupBy, inChunks, likeEscaped, writeTransaction } from "../db/util.ts";
import { recordChange } from "../domain/changelog.ts";
import {
	checkGoogleDelete,
	currentPersonId,
	googleDeleteCutoff,
	googleDeleteKey,
	pendingDeleteKey,
	visitMergePerson,
} from "../domain/merge.ts";
import { closeReviewRow, currentReview, reviewPayload, updateReviewRow } from "../domain/review.ts";
import { readSetting } from "../domain/settings.ts";
import { questionGroup } from "./contributors.ts";
import { linkErasure } from "./erasure.ts";
import { fieldNames } from "./fields.ts";
import type { ManagedGroups } from "./labels.ts";
import { currentGoogleLease } from "./lease.ts";
import {
	moveGoogleLink,
	planGoogleLinks,
	readLinkedContacts,
	reconcileGoogleLinks,
} from "./links.ts";
import { mergedReviewData, readAgreement, readBaseline } from "./mapping.ts";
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

// This extra link stopped syncing when its person merged. Only its local
// snapshots establish ownership. The combined contact and Google's copy
// can both include values that never belonged to this person.
function extraHistory(json?: string) {
	const saved = readBaseline(json);
	if (!saved.erased) return {};
	const local = Object.fromEntries(
		fieldNames.map((key) => [key, readAgreement(key, saved[key])?.mine ?? []]),
	);
	return { erased: saved.erased, local };
}

// UNION visits each reachable person once, even for shared paths or cycles.
// Keep depth out of the recursive rows so a repeated person is always a duplicate.
export async function readMergedState(db: Queryable, links: MergedLink[]) {
	const ids = links.map((link) => link.mergedId);
	const rows = await inChunks(ids, async (part) => {
		const people = await db
			.withRecursive("chain(id, status, merged_into)", (qb) =>
				qb
					.selectFrom("person")
					.select(["id", "status", "merged_into"])
					.where("id", "in", part)
					.where("status", "=", "merged")
					.union(
						qb
							.selectFrom("chain")
							.innerJoin("person", "person.id", "chain.merged_into")
							.select(["person.id", "person.status", "person.merged_into"])
							.where("chain.status", "=", "merged"),
					),
			)
			.selectFrom("chain")
			.leftJoin("google_link", "google_link.person_id", "chain.id")
			.leftJoin("review_item as question", (join) =>
				join
					.on(
						"question.subject_key",
						"=",
						sql<string>`${reviewSubject.googleMerged("")} || google_link.person_id`,
					)
					.on("question.status", "=", "open"),
			)
			.select([
				"chain.id",
				"chain.status",
				"chain.merged_into",
				"google_link.person_id",
				"google_link.resource_name",
				"google_link.keep_after_merge",
				"google_link.baseline_json",
				"question.payload_json",
			])
			.execute();
		const byId = new Map(people.map((row) => [row.id, row]));
		return part.flatMap((person_id) => {
			const extra = byId.get(person_id);
			if (
				extra?.status !== "merged" ||
				extra.keep_after_merge !== 0 ||
				extra.resource_name === null
			)
				return [];
			const path = new Set<string>();
			let target = extra;
			while (target.status === "merged") {
				visitMergePerson(path, target.id);
				const next = target.merged_into && byId.get(target.merged_into);
				if (!next) return [];
				target = next;
			}
			if (target.status !== "active") return [];
			return [
				{
					person_id,
					depth: path.size,
					resource_name: extra.resource_name,
					keptId: target.person_id,
					payload_json: extra.payload_json,
					...extraHistory(extra.baseline_json ?? undefined),
				},
			];
		});
	});
	return new Map(rows.map((row) => [row.person_id, row]));
}

export function reviewMergedLinks(
	masterKey: Buffer,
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
				...mergedReviewData(
					keptId,
					moved,
					remote,
					groups,
					linkErasure(masterKey, pair, pair.local),
				),
				deferred: open
					? reviewPayload({ kind: "google_merged", payload_json: open }, "google_merged").deferred
					: false,
			},
		});
	}
}

interface Deletion {
	mergedId: string;
	keptId: string;
	rowId: string;
	/** Older pending deletes did not bind the preview. */
	hash?: string;
	deferred?: boolean;
	linkedResourceName: string;
	name: string;
	linkEmail: string | null;
	generation: number;
}

async function currentAccount(db: Queryable, operation: Deletion) {
	const run = await readSetting(db, "googleRun");
	return run.linkEmail === operation.linkEmail && run.generation === operation.generation;
}

// A fresh reservation takes precedence over the shorter Google lease, even
// when a second answer arrives before that lease expires.
export async function checkAnswerReservation(ctx: AppContext, row: ReviewItemTable) {
	const { mergedId } = reviewPayload(row, "google_merged");
	const active = await ctx.db
		.selectFrom("auth_secret")
		.select("key")
		.where("key", "=", googleDeleteKey(mergedId))
		.where("updated_at", ">", googleDeleteCutoff(ctx.now()))
		.executeTakeFirst();
	if (active) await checkGoogleDelete(ctx.db, mergedId, ctx.now());
}

function deleteReservation(
	ctx: AppContext,
	operation: Deletion,
	validate: (db: Queryable) => Promise<void>,
) {
	const key = googleDeleteKey(operation.mergedId);
	const value_json = JSON.stringify({ ...operation, token: newId() });
	const release = (db: Queryable) =>
		db
			.deleteFrom("auth_secret")
			.where("key", "=", key)
			.where("value_json", "=", value_json)
			.execute();
	return {
		value_json,
		reserve: () =>
			writeTransaction(ctx.db, async (tx) => {
				await currentGoogleLease()?.verify(tx);
				await checkGoogleDelete(tx, operation.mergedId, ctx.now(), value_json);
				await validate(tx);
				const values = { value_json, updated_at: ctx.now().toISOString() };
				await tx
					.insertInto("auth_secret")
					.values({ key, ...values })
					.onConflict((c) => c.column("key").doUpdateSet(values))
					.execute();
			}),
		release,
		finish: (db: Queryable) =>
			db
				.deleteFrom("auth_secret")
				.where("key", "in", [key, pendingDeleteKey(operation.mergedId)])
				.where("value_json", "=", value_json)
				.execute(),
		// A retry can return NOT_FOUND after a lost success reply, or after a
		// rename. Persist the uncertainty before the fallible verification read.
		pending: () =>
			writeTransaction(ctx.db, async (tx) => {
				if (!(await currentAccount(tx, operation))) return;
				await tx
					.updateTable("auth_secret")
					.set({ key: pendingDeleteKey(operation.mergedId) })
					.where("key", "=", key)
					.where("value_json", "=", value_json)
					.execute();
			}),
	};
}

// Start over clears all pending work belonging to the old account in one transaction.
export async function clearPendingDeletes(db: Queryable) {
	await db.deleteFrom("google_import").execute();
	return db
		.deleteFrom("auth_secret")
		.where("key", "like", `${pendingDeleteKey("")}%`)
		.execute();
}

async function verifyPending(
	ctx: AppContext,
	api: ReturnType<typeof peopleApi>,
	mergedId?: string,
) {
	const query = ctx.db.selectFrom("auth_secret").selectAll();
	const rows = await (mergedId
		? query.where("key", "=", pendingDeleteKey(mergedId))
		: query.where("key", "like", `${pendingDeleteKey("")}%`)
	).execute();
	for (const row of rows) {
		const operation = JSON.parse(row.value_json) as Deletion;
		if (!(await currentAccount(ctx.db, operation))) continue;
		// peopleApi accepts absence only for an explicit per-contact NOT_FOUND.
		const remote = await api.lookup(operation.name);
		const settled = await writeTransaction(ctx.db, async (tx) => {
			await currentGoogleLease()?.verify(tx);
			const removed = await tx
				.deleteFrom("auth_secret")
				.where("key", "=", row.key)
				.where("value_json", "=", row.value_json)
				.executeTakeFirst();
			if (!removed.numDeletedRows || !(await currentAccount(tx, operation))) return false;
			if (!remote) await recordDeletion(tx, ctx.now().toISOString(), operation);
			return true;
		});
		if (settled) {
			ctx.events.publish({ type: "review" });
			if (mergedId) return remote ? "present" : "gone";
		}
	}
	return undefined;
}

export async function prepareMergedLinks(ctx: AppContext, signal: AbortSignal) {
	const now = ctx.now();
	const changed = await writeTransaction(ctx.db, async (tx) => {
		const expired = await tx
			.selectFrom("auth_secret")
			.select("key")
			.where(likeEscaped("key", `${googleDeleteKey("").replaceAll("_", "\\_")}%`))
			.where("updated_at", "<=", googleDeleteCutoff(now))
			.limit(100)
			.execute();
		if (expired.length)
			await tx
				.deleteFrom("auth_secret")
				.where(
					"key",
					"in",
					expired.map((r) => r.key),
				)
				.execute();
		const stopped = await tx
			.selectFrom("google_link")
			.select("person_id")
			.where("deleted_in_google", "=", 1)
			.execute();
		let dismissed = 0;
		for (const part of chunk(stopped)) {
			const rows = await tx
				.selectFrom("review_item")
				.selectAll()
				.where("status", "=", "open")
				.where("kind", "=", "google_merged")
				.where(
					"subject_key",
					"in",
					part.map((link) => reviewSubject.googleMerged(link.person_id)),
				)
				.execute();
			for (const row of rows) {
				await closeReviewRow(tx, now.toISOString(), row, "dismissed", { reason: "stopped" });
				dismissed++;
			}
		}
		return dismissed > 0;
	});
	if (changed) ctx.events.publish({ type: "review" });
	await verifyPending(ctx, peopleApi(ctx, signal));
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
async function recordDeletion(db: Queryable, at: string, operation: Deletion) {
	const { mergedId, keptId, linkedResourceName, name, rowId } = operation;
	const people = await db
		.selectFrom("person")
		.select("id")
		.where("id", "in", [mergedId, keptId])
		.execute();
	if (people.length !== 2) return false;
	const current = await currentAccount(db, operation);
	// Even a late DELETE removed the resource. Its old lookup must not
	// resolve an undone question or reconcile other contacts after takeover.
	const lease = currentGoogleLease();
	const reconcile = current && (!lease || (await lease.owns(db)));
	if (current) {
		await db
			.deleteFrom("google_link")
			.where("resource_name", "in", [linkedResourceName, name])
			.where("deleted_in_google", "=", 0)
			.execute();
	}
	if (reconcile) {
		const row = await db
			.selectFrom("review_item")
			.selectAll()
			.where("id", "=", rowId)
			.where("kind", "=", "google_merged")
			.where("status", "=", "open")
			.where("person_id", "=", keptId)
			.executeTakeFirst();
		if (row) {
			const payload = reviewPayload(row, "google_merged");
			if (
				payload.mergedId === mergedId &&
				payload.linkedResourceName === linkedResourceName &&
				(operation.hash === undefined ||
					(operation.hash === payload.hash && operation.deferred === payload.deferred))
			)
				await closeReviewRow(db, at, row, "resolved", { decision: "delete" });
		}
	}
	await recordChange(db, at, {
		groupId: newId(),
		actor: "owner",
		entityType: "person",
		entityId: mergedId,
		action: "google_contact_deleted",
		before: {
			resourceName: name,
			linkEmail: operation.linkEmail,
			generation: operation.generation,
		},
		after: { googleContactDeleted: true },
	});
	return reconcile;
}

interface MergeTarget {
	row: ReviewItemTable;
	link: MergedLink;
	operation: Deletion;
	stale: AppError;
}

interface MergeReview extends MergeTarget {
	ctx: AppContext;
	api: ReturnType<typeof peopleApi>;
	kept: string;
	at: string;
	payload: ReviewPayloads["google_merged"];
	decision: Extract<ReviewAnswer, { action: "google_merged" }>["decision"];
}

async function checkMergeTarget(db: Queryable, { row, link, operation, stale }: MergeTarget) {
	await currentReview(db, row, stale);
	const kept = await stillMerged(db, link);
	if (!kept || !(await currentAccount(db, operation)) || row.person_id !== link.keptId) throw stale;
	return kept;
}

async function readMergedContacts(review: MergeReview, name: string) {
	const { ctx, api, kept, link } = review;
	const extra = link.linkedResourceName;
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

// A confirmed deletion settles the review here. Only a surviving contact needs a fresh review.
async function deleteMergedContact(review: MergeReview, copies: Map<string, Remote>, name: string) {
	const { ctx, api, kept, operation, stale, link } = review;
	const extra = link.linkedResourceName;
	operation.name = name;
	const reservation = deleteReservation(ctx, operation, async (tx) => {
		if (
			(await checkMergeTarget(tx, review)) !== kept ||
			!(await planGoogleLinks(tx, copies)).extras.has(extra)
		)
			throw stale;
	});
	let remote: Remote | undefined;
	try {
		const deleted = await deleteContact(api, name, reservation.reserve);
		// A rename between the lookup and DELETE also answers NOT_FOUND.
		if (!deleted) {
			await reservation.pending();
			copies = await readMergedContacts(review, name);
		}
		remote = deleted ? undefined : copies.get(extra);
	} catch (error) {
		await reservation.release(ctx.db);
		throw error;
	}
	if (!remote) {
		await writeTransaction(ctx.db, async (tx) => {
			const finished = ctx.now().toISOString();
			await checkGoogleDelete(tx, link.mergedId, ctx.now(), reservation.value_json);
			if (await recordDeletion(tx, finished, operation)) {
				copies.delete(extra);
				await reconcileGoogleLinks(tx, finished, copies);
			}
			await reservation.finish(tx);
		});
		return;
	}
	await reservation.finish(ctx.db);
	return copies;
}

interface MergedContactState {
	copies: Map<string, Remote>;
	protectedContact: boolean;
	refresh: boolean;
}

async function saveMergedAnswer(review: MergeReview, state: MergedContactState) {
	const { copies, protectedContact, refresh } = state;
	const { ctx, api, row, link, operation, kept, payload, decision, stale, at } = review;
	const { keptId, linkedResourceName: extra } = link;
	const remote = copies.get(extra);
	const refreshLink =
		remote &&
		!protectedContact &&
		(refresh || (decision === "later" && remote.resourceName !== extra));
	const prior = refreshLink
		? await ctx.db
				.selectFrom("google_link")
				.select("baseline_json")
				.where("person_id", "=", link.mergedId)
				.executeTakeFirst()
		: undefined;
	const history = extraHistory(prior?.baseline_json);
	const replacement =
		remote && refreshLink
			? mergedReviewData(
					keptId,
					{ ...link, linkedResourceName: remote.resourceName },
					remote,
					await api.labels(),
					linkErasure(ctx.masterKey, history, history.local),
				)
			: payload;
	const same = await writeTransaction(ctx.db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		await checkGoogleDelete(tx, payload.mergedId, ctx.now());
		if ((await checkMergeTarget(tx, review)) !== kept) throw stale;
		const plan = await reconcileGoogleLinks(tx, at, copies);
		if (remote && !plan.extras.has(extra)) return true;
		if (protectedContact) throw stale;
		if (remote && remote.resourceName !== extra)
			await moveGoogleLink(tx, at, extra, remote.resourceName);
		if (decision === "later" || refresh) {
			await updateReviewRow(
				tx,
				row,
				{
					payload_json: JSON.stringify({
						...replacement,
						deferred: decision === "later",
						contributors: await questionGroup(tx, {
							personId: keptId,
							subjectKey: row.subject_key,
							sourceId: link.mergedId,
						}),
					}),
				},
				stale,
			);
			return false;
		}
		if (decision === "delete") {
			// Already absent at lookup. No DELETE was sent, so the merge must still apply.
			await recordDeletion(tx, at, operation);
			return false;
		}
		if (decision === "keep") {
			await tx
				.updateTable("google_link")
				.set({ keep_after_merge: 1 })
				.where("person_id", "=", payload.mergedId)
				.execute();
		}
		await closeReviewRow(tx, at, row, "resolved", { decision }, stale);
		return false;
	});
	if (same || refresh) {
		ctx.events.publish({ type: "review" });
		throw stale;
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
	const { generation, linkEmail } = await readSetting(ctx.db, "googleRun");
	const operation: Deletion = {
		generation,
		linkEmail,
		mergedId: payload.mergedId,
		keptId,
		linkedResourceName: payload.linkedResourceName,
		name: payload.linkedResourceName,
		rowId: row.id,
		hash: payload.hash,
		deferred: payload.deferred,
	};
	const api = peopleApi(ctx);
	const verified = await verifyPending(ctx, api, payload.mergedId);
	if (verified === "gone") {
		if (decision !== "delete") throw stale;
		return;
	}
	const target = { row, link, operation, stale };
	const kept = await checkMergeTarget(ctx.db, target);
	const review = { ...target, ctx, api, kept, at, payload, decision };
	const extra = payload.linkedResourceName;
	let copies = await readMergedContacts(review, extra);
	const remote = copies.get(extra);
	let protectedContact = !!remote && !(await planGoogleLinks(ctx.db, copies)).extras.has(extra);
	let refresh =
		decision === "delete" && !!remote && (verified === "present" || remote.etag !== payload.etag);
	if (decision === "delete" && remote && !refresh && !protectedContact) {
		const remaining = await deleteMergedContact(review, copies, remote.resourceName);
		if (!remaining) return;
		copies = remaining;
		refresh = true;
		protectedContact = !(await planGoogleLinks(ctx.db, copies)).extras.has(extra);
	}
	return saveMergedAnswer(review, { copies, protectedContact, refresh });
}
