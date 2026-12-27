import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual as equal } from "node:util";
import type { ExpressionBuilder } from "kysely";
import { editFromDetail } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { type GoogleResult, type GoogleSendAgain, googleBusyMessage } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import { GOOGLE_CONTACT_REVIEW_KINDS, GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import { transientWriteError } from "../db/errors.ts";
import type { Database, Db, GoogleLinkTable, Queryable, ReviewItemTable } from "../db/schema.ts";
import { chunk, writeTransaction } from "../db/util.ts";
import { recordChange } from "../domain/changelog.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { applyPersonEdit } from "../domain/person-edit.ts";
import { closeReviewItems, getReviewRow, reviewPayload } from "../domain/review.ts";
import { defaultRegion, readSetting, writeSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import {
	incomingChanges,
	incomingPlan,
	knownTags,
	sendReviewData as reviewData,
} from "./incoming.ts";
import { ManagedGroups } from "./labels.ts";
import { currentGoogleLease, exclusiveGoogle } from "./lease.ts";
import { askGoogle, readLinkedContacts, reconcileGoogleLinks } from "./links.ts";
import {
	type Attempt,
	type BaselineChange,
	baseline,
	compare,
	googlePerson,
	type Mapped,
	projection,
	updateFields,
} from "./mapping.ts";
import { answerMerged, type MergedLink, mergedLinks, reviewMergedLinks } from "./merged.ts";
import { googleAccount, requireGoogleAccount } from "./oauth.ts";
import { batchSize, peopleApi, type Remote } from "./people.ts";

export { exclusiveGoogle };

export async function startOverGoogle(
	ctx: AppContext,
	confirmed: { email: string; linkEmail: string | null },
) {
	const at = ctx.now().toISOString();
	await writeTransaction(ctx.db, async (tx) => {
		const state = await googleAccount(tx);
		if (
			!state.accountMismatch ||
			state.email !== confirmed.email ||
			state.linkEmail !== confirmed.linkEmail
		)
			throw new AppError("conflict", "Google accounts changed. Check Settings again.");
		await tx.deleteFrom("google_link").execute();
		await tx
			.updateTable("review_item")
			.set({
				status: "dismissed",
				resolved_at: at,
				resolution_json: JSON.stringify({ decision: "start_over" }),
			})
			.where("kind", "in", GOOGLE_REVIEW_KINDS)
			.where("status", "=", "open")
			.execute();
		await writeSetting(tx, at, "googleRun", { linkEmail: null, pending: 0, last: null });
	});
	ctx.events.publish({ type: "review" });
}

export async function askDeleted(
	tx: Db,
	at: string,
	link: GoogleLinkTable,
	question?: ReviewItemTable,
) {
	const deletion = question?.kind === "google_deleted" && reviewPayload(question, "google_deleted");
	if (!deletion || deletion.resourceName !== link.resource_name || deletion.mergedWith)
		await askGoogle(tx, at, link);
}

type Api = ReturnType<typeof peopleApi>;
type Linked = { mapped: Mapped; link: GoogleLinkTable; question?: ReviewItemTable | undefined };

function linkFields(
	at: string,
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous?: string,
	keys?: BaselineChange[],
) {
	return {
		etag: remote.etag,
		baseline_json: baseline(mapped, remote, groups, previous, keys),
		last_synced_at: at,
		last_error: "",
	};
}

async function updateLink(
	db: Queryable,
	at: string,
	{ mapped, link }: Linked,
	remote: Remote,
	groups: ManagedGroups,
	keys: BaselineChange[],
	decision = "sent",
) {
	// Follow a merge while the request was in flight. Never reinsert a deleted link.
	const saved = await db
		.updateTable("google_link")
		.set(linkFields(at, mapped, remote, groups, link.baseline_json, keys))
		.where("resource_name", "=", link.resource_name)
		.returning("person_id")
		.executeTakeFirst();
	if (saved?.person_id === mapped.id)
		await closeReviewItems(
			db,
			at,
			{ personId: mapped.id, kind: GOOGLE_CONTACT_REVIEW_KINDS },
			"resolved",
			{ decision },
		);
}

async function writeUpdates(api: Api, ready: Parameters<Api["update"]>[0]) {
	try {
		return await api.update(ready);
	} catch (error) {
		if (
			error instanceof AppError &&
			(error.details?.upstreamCode === "failedPrecondition" ||
				error.details?.status === 409 ||
				error.details?.status === 412)
		)
			return [];
		throw error;
	}
}

async function updateBatch(
	ctx: AppContext,
	api: Api,
	items: Linked[],
	remotes: Map<string, Remote>,
	merged: MergedLink[],
	groups: ManagedGroups,
	result: GoogleResult,
	sending: Set<string>,
) {
	const region = await defaultRegion(ctx.db);
	const at = ctx.now().toISOString();
	// Re-read unconfirmed writes, including the last attempt. A lost response
	// and an etag race go through exactly the same comparison as a fresh send.
	let pending = items;
	let writesLeft = 2;
	const attempted = new Map<string, Attempt & { etag: string }>();
	while (pending.length) {
		const ready: (Linked & Attempt & { remote: Remote })[] = [];
		const reviewed = await writeTransaction(ctx.db, async (tx) => {
			const ownership = await reconcileGoogleLinks(tx, at, remotes);
			const changedReviews = await reviewMergedLinks(
				tx,
				at,
				merged,
				remotes,
				ownership.extras,
				groups,
			);
			for (const item of pending) {
				const { link, mapped, question } = item;
				const name = link.resource_name;
				const remote = remotes.get(name);
				if (!remote) {
					await askDeleted(tx, at, link, question);
					result.conflicts++;
				} else if (ownership.active.get(name)?.person_id !== mapped.id) {
					result.skipped++;
				} else if (ownership.shared.has(name)) {
					result.conflicts++;
				} else if (
					question?.kind === "google_conflict" &&
					reviewPayload(question, "google_conflict").deferred
				) {
					if (name !== remote.resourceName) {
						link.resource_name = remote.resourceName;
						const plan = compare(mapped, remote, groups, link.baseline_json, region);
						if (plan.conflicts.length)
							await askGoogle(tx, at, link, {
								conflict: { ...reviewData(mapped, remote, groups, plan), deferred: true },
							});
					}
					result.skipped++;
				} else {
					link.resource_name = remote.resourceName;
					const previous = attempted.get(mapped.id);
					const plan = compare(mapped, remote, groups, link.baseline_json, region, previous);
					const { changed, conflicts, writes } = plan;
					if (conflicts.length) {
						await askGoogle(tx, at, link, { conflict: reviewData(mapped, remote, groups, plan) });
						result.conflicts++;
					} else if (!writes.size) {
						if (changed.length || question || link.last_error)
							await updateLink(tx, at, item, remote, groups, changed);
						if (changed.length) result.updated++;
						else result.unchanged++;
					} else if (previous?.etag === remote.etag || writesLeft === 0) {
						await tx
							.updateTable("google_link")
							.set({ last_error: "upstream_failed" })
							.where("resource_name", "=", link.resource_name)
							.execute();
						result.failed++;
						result.error = "upstream_failed";
					} else {
						const fields = updateFields(remote, writes);
						ready.push({ ...item, remote, changed, fields });
						attempted.set(mapped.id, { etag: remote.etag, fields, changed });
						continue;
					}
				}
				sending.delete(mapped.id);
			}
			return changedReviews || ownership.dismissed > 0;
		});
		if (reviewed) ctx.events.publish({ type: "review" });
		merged = [];
		if (!ready.length) return;
		const updated = await writeUpdates(api, ready);
		writesLeft--;
		pending = [];
		await writeTransaction(ctx.db, async (tx) => {
			for (const [index, item] of ready.entries()) {
				const saved = updated[index];
				if (saved?.resourceName !== item.remote.resourceName) {
					pending.push(item);
					continue;
				}
				await updateLink(tx, at, item, saved, groups, item.changed);
				result.updated++;
				sending.delete(item.mapped.id);
			}
		});
		if (pending.length)
			remotes = await readLinkedContacts(
				ctx.db,
				api,
				pending.map((i) => i.link.resource_name),
			);
	}
}

type RunState = Awaited<ReturnType<typeof readSetting<"googleRun">>>;

// Preserve the outcome if both the local retries and the final progress write fail.
export interface SendAttempt {
	linkEmail?: string;
	fallback?: { pending: number; last: GoogleResult };
}

export async function ownedRun(ctx: AppContext, db: Db, expected: string | null | undefined) {
	const state = await readSetting(db, "googleRun");
	// A job that failed before it could start has no owner yet.
	if (expected === undefined || state.linkEmail === expected) return state;
	ctx.log.warn("Google account changed during sync. Skipping the old account's writes.");
	return null;
}

export async function writeRun(
	ctx: AppContext,
	expected: string | null | undefined,
	change: (tx: Db, state: RunState) => Promise<RunState> | RunState,
) {
	return writeTransaction(ctx.db, async (tx) => {
		const state = await ownedRun(ctx, tx, expected);
		if (!state) return null;
		const changed = await change(tx, state);
		const next = changed.linkEmail === state.linkEmail ? { ...state, ...changed } : changed;
		await writeSetting(tx, ctx.now().toISOString(), "googleRun", next);
		return next;
	});
}

// Retry only the local commit. Even shutdown gets one last try with the response in hand.
async function saveCreates<T>(ctx: AppContext, signal: AbortSignal, save: () => Promise<T>) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await save();
		} catch (error) {
			if (attempt >= 4 || !transientWriteError(error, ctx.dialect)) throw error;
			try {
				await delay(250 * 2 ** attempt, undefined, { signal });
			} catch (interrupted) {
				if (!signal.aborted) throw interrupted;
				return save();
			}
		}
	}
}

export function sendFailure(result: GoogleResult, count: number, error: unknown): GoogleResult {
	const status = error instanceof AppError ? error.details?.status : null;
	const last: GoogleResult = {
		...result,
		failed: result.failed + count,
		error: error instanceof AppError ? error.code : "internal",
		httpStatus: typeof status === "number" ? status : result.httpStatus,
	};
	if (error instanceof AppError && error.details?.reason === "google_busy") {
		last.reason = "google_busy";
		last.message = googleBusyMessage;
	}
	return last;
}

// A merged person's own link stays dormant until undo. A survivor may have
// inherited another link during the request. Never replace that link.
async function insertCreatedLinks(tx: Db, links: GoogleLinkTable[]) {
	if (!links.length) return 0;
	const people = await tx
		.selectFrom("person")
		.leftJoin("google_link", "google_link.person_id", "person.id")
		.select(["person.id", "google_link.resource_name"])
		.where(
			"person.id",
			"in",
			links.map((link) => link.person_id),
		)
		.execute();
	const existing = new Map(people.map((row) => [row.id, row.resource_name]));
	const insert = links.filter((link) => existing.get(link.person_id) === null);
	for (const rows of chunk(insert, 120)) await tx.insertInto("google_link").values(rows).execute();
	// A previous attempt may have committed despite losing its reply.
	return (
		insert.length +
		links.filter((link) => existing.get(link.person_id) === link.resource_name).length
	);
}

async function createBatch(
	ctx: AppContext,
	api: Api,
	items: Mapped[],
	groups: ManagedGroups,
	result: GoogleResult,
	linkEmail: string,
	signal: AbortSignal,
	attempt: SendAttempt,
) {
	const at = ctx.now().toISOString();
	await api.authenticate();
	// Google has no idempotency key for creates. If the process dies after Google commits,
	// a resumed or daily job must not automatically repeat a batch whose outcome is unknown.
	const staged = await writeRun(ctx, linkEmail, () => ({
		linkEmail,
		last: result,
		pending: items.length,
	}));
	if (!staged) return null;
	const dispatch = { dispatched: false };
	let created: Awaited<ReturnType<Api["create"]>>;
	let failure: GoogleResult | undefined;
	try {
		created = await api.create(
			items.map((item) => projection(item, groups)),
			dispatch,
		);
	} catch (error) {
		failure = sendFailure(result, items.length, error);
		const status = failure.httpStatus;
		const refused = !dispatch.dispatched || (status !== null && status >= 400 && status < 500);
		created = items.map(() => (refused ? "refused" : null));
	}

	// Without a committed link, every success and every unreadable entry remains pending.
	const pending = created.filter((remote) => remote !== "refused").length;
	const unknown = created.filter((remote) => remote === null).length;
	const links: GoogleLinkTable[] = [];
	for (const [i, item] of items.entries()) {
		const remote = created[i];
		if (!remote || remote === "refused") continue;
		links.push({
			person_id: item.id,
			resource_name: remote.resourceName,
			deleted_in_google: 0,
			keep_after_merge: 0,
			...linkFields(at, item, remote, groups),
		});
	}
	try {
		const saved = await saveCreates(ctx, signal, () =>
			writeRun(ctx, linkEmail, async (tx) => {
				const linked = await insertCreatedLinks(tx, links);
				const failed = items.length - linked;
				const last: GoogleResult = failure ?? {
					...result,
					created: result.created + linked,
					failed: result.failed + failed,
					error: failed ? "upstream_failed" : result.error,
				};
				return { linkEmail, last, pending: pending - linked };
			}),
		);
		if (saved && saved.pending > unknown)
			ctx.log.warn(
				"New Google contacts could not be linked. Check Google Contacts before retrying.",
			);
		return saved?.last ?? null;
	} catch (error) {
		// The staged marker is already correct if every contact may exist.
		if (failure) attempt.fallback = { pending, last: failure };
		else if (pending < items.length)
			attempt.fallback = {
				pending,
				last: { ...result, failed: result.failed + items.length, error: "upstream_failed" },
			};
		throw error;
	}
}

async function selectedIds(ctx: AppContext) {
	const { tagIds } = await readSetting(ctx.db, "googleOptions");
	let q = ctx.db.selectFrom("person").select("id").where("status", "=", "active");
	if (tagIds) {
		if (!tagIds.length) return [];
		q = q.where(
			"id",
			"in",
			ctx.db.selectFrom("person_tag").select("person_id").where("tag_id", "in", tagIds),
		);
	}
	return (await q.orderBy("id").execute()).map((p) => p.id);
}

export function emptyResult(ctx: AppContext, run: JobRun): GoogleResult {
	return {
		jobId: run.id,
		at: ctx.now().toISOString(),
		created: 0,
		updated: 0,
		unchanged: 0,
		skipped: 0,
		conflicts: 0,
		failed: 0,
		cancelled: false,
		error: null,
		httpStatus: null,
	};
}

export async function runSend(ctx: AppContext, run: JobRun, attempt: SendAttempt = {}) {
	const account = await googleAccount(ctx.db);
	const linkEmail = requireGoogleAccount(account);
	if (account.run.pending)
		throw new AppError("conflict", "Check Google Contacts before repeating an interrupted create.");
	let result = emptyResult(ctx, run);
	const ids = await selectedIds(ctx);
	const extras = await mergedLinks(ctx.db);
	// The first send binds an unowned account. Compare the raw owner read at preflight.
	if (
		!(await writeRun(ctx, account.run.linkEmail, () => ({ linkEmail, last: result, pending: 0 })))
	)
		return { ...result, cancelled: true };
	attempt.linkEmail = linkEmail;
	const api = peopleApi(ctx, run.signal);
	const { language } = await readSetting(ctx.db, "preferences");
	const progress = () =>
		ctx.events.publish({
			type: "google",
			processed:
				result.created +
				result.updated +
				result.unchanged +
				result.skipped +
				result.conflicts +
				result.failed,
			total: ids.length,
		});
	async function cancelled() {
		run.signal.throwIfAborted();
		currentGoogleLease()?.check();
		const job = await getJob(ctx.db, run.id);
		result.cancelled = job.payload === "cancel";
		return result.cancelled;
	}
	let sending = new Set<string>();
	let failure: GoogleResult | undefined;
	let stamp = true;
	try {
		const batches = chunk(ids, batchSize);
		for (const part of batches) {
			if (await cancelled()) break;
			const links = new Map(
				(
					await ctx.db
						.selectFrom("google_link")
						.selectAll()
						.where("person_id", "in", part)
						.execute()
				).map((row) => [row.person_id, row]),
			);
			const questions = new Map(
				(
					await ctx.db
						.selectFrom("review_item")
						.selectAll()
						.where("person_id", "in", part)
						.where("kind", "in", GOOGLE_CONTACT_REVIEW_KINDS)
						.where("status", "=", "open")
						.execute()
				).map((row) => [row.person_id, row]),
			);
			const create: Mapped[] = [];
			const update: Linked[] = [];
			const people = (await loadPersonDetails(ctx.db, part))
				.filter((person) => {
					if (person.status !== "active") return false;
					const question = questions.get(person.id);
					const received =
						question?.kind === "google_update" ||
						(question?.kind === "google_conflict" &&
							reviewPayload(question, "google_conflict").received);
					if (!received && !links.get(person.id)?.deleted_in_google) return true;
					result.skipped++;
					return false;
				})
				.map((person) => googlePerson(person, language));
			// A rename needs a group write even when every contact is unchanged.
			sending = new Set(people.map((person) => person.id));
			const groups = people.length
				? await api.labels(people.flatMap((person) => person.tagIds))
				: new ManagedGroups([]);
			sending.clear();
			for (const mapped of people) {
				const link = links.get(mapped.id);
				if (!link) create.push(mapped);
				else update.push({ mapped, link, question: questions.get(mapped.id) });
			}
			// Let an in-flight mutation finish and commit its links before observing shutdown/cancel.
			if (create.length) {
				if (await cancelled()) break;
				sending = new Set(create.map((p) => p.id));
				const saved = await createBatch(
					ctx,
					api,
					create,
					groups,
					result,
					linkEmail,
					run.signal,
					attempt,
				);
				if (!saved) return { ...result, cancelled: true };
				sending.clear();
				const failed = saved.failed > result.failed;
				result = saved;
				if (failed) break;
			}
			if (update.length) {
				if (await cancelled()) break;
				sending = new Set(update.map((p) => p.mapped.id));
				const merged = update.flatMap(({ mapped }) => extras.get(mapped.id) ?? []);
				const copies = await readLinkedContacts(
					ctx.db,
					api,
					[
						...update.map(({ link }) => link.resource_name),
						...merged.map((link) => link.linkedResourceName),
					],
					merged.length > 0,
				);
				await updateBatch(ctx, api, update, copies, merged, groups, result, sending);
			}
			sending.clear();
			// The final write below also records the last batch.
			if (part === batches.at(-1)) break;
			if (!(await writeRun(ctx, linkEmail, () => ({ linkEmail, last: result, pending: 0 }))))
				return { ...result, cancelled: true };
			progress();
		}
		await cancelled();
	} catch (error) {
		if (run.signal.aborted) throw error;
		// A lost lease normally retries. A reset by the new holder ends this job.
		const lease = currentGoogleLease();
		if (lease?.signal.aborted && !(await ownedRun(ctx, ctx.db, linkEmail)))
			return { ...result, cancelled: true };
		lease?.check();
		failure = attempt.fallback?.last ?? sendFailure(result, sending.size, error);
		// A malformed answer says nothing about the contacts in this batch.
		if (error instanceof AppError && error.details?.reason === "malformed") stamp = false;
	}
	const last = failure ?? result;
	const saved = await writeRun(ctx, linkEmail, async (tx, state) => {
		if (sending.size && last.error && stamp)
			await tx
				.updateTable("google_link")
				.set({ last_error: last.error })
				.where("person_id", "in", [...sending])
				.execute();
		return { ...state, last, pending: attempt.fallback?.pending ?? state.pending };
	});
	if (!saved) return { ...last, cancelled: true };
	result = last;
	if (result.conflicts) ctx.events.publish({ type: "review" });
	progress();
	return result;
}

// A merged-away person's own link is dormant until undo. Only expose the kept person's link.
export function stoppedLinks(db: Queryable) {
	return db
		.selectFrom("google_link")
		.innerJoin("person", "person.id", "google_link.person_id")
		.where("person.status", "!=", "merged")
		.where("deleted_in_google", "=", 1);
}

export function sendAgainGoogle(
	ctx: AppContext,
	input: Omit<GoogleSendAgain, "resourceName"> & { resourceName?: string },
) {
	return exclusiveGoogle(ctx, async () => {
		const { personId } = input;
		const stale = new AppError("conflict", "The Google contact changed. Review it again.");
		const link = await stoppedLinks(ctx.db)
			.select(["person_id", "resource_name"])
			.where("person_id", "=", personId)
			.executeTakeFirst();
		if (!link || (input.resourceName !== undefined && input.resourceName !== link.resource_name))
			throw stale;
		requireGoogleAccount(await googleAccount(ctx.db));
		const resource = link.resource_name;
		const copies = await readLinkedContacts(ctx.db, peopleApi(ctx), [resource]);
		const remote = copies.get(resource);
		const outcome = remote ? ("resume" as const) : ("create" as const);
		if (input.expected && input.expected !== outcome) throw stale;
		const result = { personId, outcome };
		if (input.preview) return result;

		await writeTransaction(ctx.db, async (tx) => {
			// A merge or undo can move the link during the lookup.
			const matches = (eb: ExpressionBuilder<Database, "google_link">) =>
				eb.and([
					eb("person_id", "=", personId),
					eb("resource_name", "=", link.resource_name),
					eb("deleted_in_google", "=", 1),
					eb(
						"person_id",
						"in",
						tx.selectFrom("person").select("id").where("status", "!=", "merged"),
					),
				]);
			const at = ctx.now().toISOString();
			if (remote) {
				const plan = await reconcileGoogleLinks(tx, at, copies, resource);
				if (plan.active.get(resource)?.person_id !== personId) throw stale;
				if (!plan.shared.has(resource)) link.resource_name = remote.resourceName;
			}
			const changed = remote
				? await tx
						.updateTable("google_link")
						.set({ deleted_in_google: 0 })
						.where(matches)
						.returning("person_id")
						.executeTakeFirst()
				: await tx
						.deleteFrom("google_link")
						.where(matches)
						.returning("person_id")
						.executeTakeFirst();
			if (!changed) throw stale;
			await recordChange(tx, at, {
				groupId: newId(),
				actor: "owner",
				entityType: "person",
				entityId: personId,
				action: "google_send_again",
				after: { outcome },
			});
		});
		ctx.events.publish({ type: "review" });
		return result;
	});
}

async function answerDeletion(
	ctx: AppContext,
	row: ReviewItemTable,
	link: GoogleLinkTable,
	decision: "stop" | "recreate",
) {
	const { person_id: personId, resource_name: resourceName } = link;
	const at = ctx.now().toISOString();
	const stale = new AppError("conflict", "The Google contact changed. Review it again.");
	const { mergedWith } = reviewPayload(row, "google_deleted");
	const other =
		mergedWith &&
		(await ctx.db
			.selectFrom("google_link")
			.select("resource_name")
			.where("person_id", "=", mergedWith.personId)
			.executeTakeFirst());
	const copies = await readLinkedContacts(
		ctx.db,
		peopleApi(ctx),
		other ? [resourceName, other.resource_name] : [resourceName],
	);
	const resolved = await writeTransaction(ctx.db, async (tx) => {
		if (copies.has(resourceName)) {
			const plan = await reconcileGoogleLinks(tx, at, copies);
			if (plan.active.get(resourceName)?.person_id !== personId) return false;
			const owner = plan.shared.get(resourceName);
			if (!owner) {
				await closeReviewItems(tx, at, { ids: [row.id] }, "dismissed", { reason: "restored" });
				return false;
			}
			if (owner.personId !== mergedWith?.personId || owner.resourceName !== mergedWith.resourceName)
				return false;
		} else if (mergedWith) {
			await askGoogle(tx, at, link);
			return false;
		}
		const closed = await closeReviewItems(tx, at, { ids: [row.id] }, "resolved", { decision });
		if (!closed) throw stale;
		const changed =
			decision === "stop"
				? await tx
						.updateTable("google_link")
						.set({ deleted_in_google: 1, last_error: "" })
						.where("person_id", "=", personId)
						.where("resource_name", "=", resourceName)
						.returning("person_id")
						.executeTakeFirst()
				: await tx
						.deleteFrom("google_link")
						.where("person_id", "=", personId)
						.where("resource_name", "=", resourceName)
						.returning("person_id")
						.executeTakeFirst();
		if (!changed) throw stale;
		return true;
	});
	if (!resolved) {
		ctx.events.publish({ type: "review" });
		throw stale;
	}
}

type GoogleAnswer = Extract<ReviewAnswer, { action: (typeof GOOGLE_REVIEW_KINDS)[number] }>;

export async function answerGoogle(ctx: AppContext, row: ReviewItemTable, answer: GoogleAnswer) {
	await exclusiveGoogle(ctx, async () => {
		const current = await getReviewRow(ctx.db, row.id);
		const stale = new AppError("conflict", "The contact changed. Review both values again.");
		const personId = current.person_id;
		if (!personId || current.status !== "open") throw stale;
		if (answer.action === "google_merged") return answerMerged(ctx, current, personId, answer);
		const link = await ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", personId)
			.executeTakeFirst();
		if (!link) throw stale;
		const at = ctx.now().toISOString();
		if (answer.action === "google_deleted") {
			const shown = reviewPayload(current, "google_deleted");
			if (
				shown.mergedWith?.personId !== answer.mergedWith?.personId ||
				shown.mergedWith?.resourceName !== answer.mergedWith?.resourceName ||
				shown.resourceName !== link.resource_name ||
				answer.resourceName !== link.resource_name
			)
				throw stale;
			return answerDeletion(ctx, current, link, answer.decision);
		}
		const payload = reviewPayload(current, answer.action);
		if (answer.hash !== payload.hash || answer.etag !== payload.etag) throw stale;
		const api = peopleApi(ctx);
		const read = () => readLinkedContacts(ctx.db, api, [link.resource_name]);
		let copies = await read();
		const remote = copies.get(link.resource_name);
		const [person] = await loadPersonDetails(ctx.db, [personId]);
		if (person?.status !== "active") throw stale;
		const mapped = googlePerson(person, (await readSetting(ctx.db, "preferences")).language);
		const item = { link, mapped };
		const missing = async () => {
			await writeTransaction(ctx.db, (tx) => {
				currentGoogleLease()?.check();
				return askGoogle(tx, at, link);
			});
			if (payload.received || answer.decision === "take_google") throw stale;
		};
		if (!remote) return missing();
		const region = await defaultRegion(ctx.db);
		let groups = await api.labels();

		const known = () => knownTags(mapped, groups);
		function check(copy: Remote, attempted?: Attempt) {
			if (payload.received)
				return incomingPlan(mapped, copy, groups, item.link.baseline_json, region);
			const plan = compare(known(), copy, groups, item.link.baseline_json, region, attempted);
			return { plan, payload: reviewData(mapped, copy, groups, plan), update: false };
		}
		async function refresh(copy: Remote, latest: ReturnType<typeof check>) {
			await writeTransaction(ctx.db, async (tx) => {
				currentGoogleLease()?.check();
				const ownership = await reconcileGoogleLinks(tx, at, copies);
				if (
					ownership.active.get(item.link.resource_name)?.person_id !== personId ||
					ownership.shared.has(item.link.resource_name)
				)
					return;
				item.link.resource_name = copy.resourceName;
				if (latest.plan.conflicts.length)
					await askGoogle(tx, at, item.link, {
						conflict: { ...latest.payload, deferred: payload.deferred },
						update: latest.update,
					});
				else
					await closeReviewItems(tx, at, { ids: [row.id] }, "resolved", { reason: "superseded" });
			});
			ctx.events.publish({ type: "review" });
			throw stale;
		}
		const initial = check(remote);
		if (
			remote.resourceName !== link.resource_name ||
			payload.resourceName !== link.resource_name ||
			((payload.received || answer.decision === "take_google") && remote.etag !== payload.etag) ||
			initial.payload.hash !== payload.hash
		)
			return refresh(remote, initial);
		const verify = async (tx: Db) => {
			currentGoogleLease()?.check();
			const question = await getReviewRow(tx, row.id);
			const [latest] = await loadPersonDetails(tx, [personId]);
			if (
				question.status !== "open" ||
				question.payload_json !== current.payload_json ||
				!equal(person, latest)
			)
				throw stale;
		};
		if (answer.decision === "later") {
			await writeTransaction(ctx.db, async (tx) => {
				await verify(tx);
				await tx
					.updateTable("review_item")
					.set({ payload_json: JSON.stringify({ ...payload, deferred: true }) })
					.where("id", "=", row.id)
					.where("status", "=", "open")
					.execute();
			});
			return;
		}
		if (answer.decision === "take_google") {
			const take =
				"edit" in initial
					? initial
					: incomingChanges(
							mapped,
							remote,
							groups,
							link.baseline_json,
							region,
							initial.plan.conflicts,
						);
			await writeTransaction(ctx.db, async (tx) => {
				await verify(tx);
				if (!equal(take.edit, editFromDetail(person))) {
					await applyPersonEdit(tx, at, personId, take.edit, {
						actor: "owner",
						action: "update",
						baseUpdatedAt: person.updatedAt,
						defaultRegion: region,
					});
				}
				const [after] = await loadPersonDetails(tx, [personId]);
				if (!after) throw stale;
				const agreed = knownTags(googlePerson(after, mapped.language), groups);
				currentGoogleLease()?.check();
				await updateLink(
					tx,
					at,
					{ link, mapped: agreed },
					remote,
					groups,
					take.changes,
					answer.decision,
				);
			});
			return;
		}
		let { plan } = initial;
		let saved = remote;
		const send = answer.decision === "send_mine" || answer.decision === "keep_mine";
		if (send && plan.conflicts.some((key) => plan.writes.has(key))) {
			await writeTransaction(ctx.db, verify);
			groups = await api.labels(mapped.tagIds);
			const confirmed = check(remote);
			plan = confirmed.plan;
			if (confirmed.payload.hash !== payload.hash) return refresh(remote, confirmed);
			const { conflicts } = plan;
			const fields = updateFields(remote, plan.writes, conflicts);
			const [updated] = await writeUpdates(api, [{ remote, fields }]);
			if (updated?.resourceName === link.resource_name) saved = updated;
			else {
				copies = await read();
				const latest = copies.get(link.resource_name);
				if (!latest) return missing();
				const now = check(latest, {
					fields,
					changed: plan.changed.filter(({ key }) => conflicts.includes(key)),
				});
				if (
					latest.resourceName !== link.resource_name ||
					(payload.received
						? conflicts.some((key) => !equal(latest.fields[key] ?? [], fields[key]))
						: conflicts.some((key) => now.plan.writes.has(key)))
				)
					return refresh(latest, now);
				saved = latest;
			}
		}
		// Keep Google's must retain the send path's agreement about a
		// declined move to another organization, including keptPastJob.
		const kept =
			!send && "changes" in initial
				? compare(known(), remote, groups, link.baseline_json, region).changed
				: [];
		const changes: BaselineChange[] =
			"changes" in initial
				? initial.changes.map(({ key, carried, keptPastJob }) => {
						if (send && plan.writes.has(key)) return { key };
						const accepted = kept.find((change) => change.key === key)?.kept;
						return accepted
							? { key, ...accepted }
							: { key, ...(carried && { carried }), ...(keptPastJob && { keptPastJob }) };
					})
				: plan.changed
						.filter(({ key }) => plan.conflicts.includes(key))
						.map((change) =>
							answer.decision === "keep_google" && change.kept
								? { key: change.key, ...change.kept }
								: change,
						);
		await writeTransaction(ctx.db, async (tx) => {
			await verify(tx);
			await updateLink(
				tx,
				at,
				{ ...item, mapped: known() },
				saved,
				groups,
				changes,
				answer.decision,
			);
		});
	});
}
