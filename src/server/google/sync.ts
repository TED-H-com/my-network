import { setTimeout as delay } from "node:timers/promises";
import type { ExpressionBuilder } from "kysely";
import { AppError } from "../../shared/errors.ts";
import { type GoogleResult, type GoogleSendAgain, googleBusyMessage } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import { GOOGLE_CONTACT_REVIEW_KINDS, GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import { transientWriteError } from "../db/errors.ts";
import type { Database, Db, GoogleLinkTable, Queryable, ReviewItemTable } from "../db/schema.ts";
import { chunk, writeTransaction } from "../db/util.ts";
import { recordChange } from "../domain/changelog.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { closeReviewItems, getReviewRow, openReviewItem, reviewPayload } from "../domain/review.ts";
import { defaultRegion, readSetting, writeSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import { ManagedGroups } from "./labels.ts";
import { currentGoogleLease, exclusiveGoogle } from "./lease.ts";
import {
	type Attempt,
	type BaselineChange,
	baseline,
	compare,
	googlePerson,
	type Mapped,
	projection,
	reviewData,
	updateFields,
} from "./mapping.ts";
import { answerMerged, mergedLinks, readLinkedContacts } from "./merged.ts";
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

async function askGoogle(
	db: Queryable,
	at: string,
	{ mapped, link }: Linked,
	conflict?: ReturnType<typeof reviewData>,
) {
	const personId = mapped.id;
	const saved = await db
		.updateTable("google_link")
		.set({ last_error: conflict ? "conflict" : "" })
		.where("resource_name", "=", link.resource_name)
		.where("person_id", "=", personId)
		.where("person_id", "in", db.selectFrom("person").select("id").where("status", "=", "active"))
		.executeTakeFirst();
	if (!saved.numUpdatedRows) return;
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
				payload: { resourceName: link.resource_name },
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
		await ctx.db.transaction().execute(async (tx) => {
			for (const item of pending) {
				const { link, mapped, question } = item;
				const remote = remotes.get(link.resource_name);
				if (!remote) {
					if (question?.kind !== "google_deleted") await askGoogle(tx, at, item);
					result.conflicts++;
				} else if (
					question?.kind === "google_conflict" &&
					reviewPayload(question, "google_conflict").deferred
				) {
					result.skipped++;
				} else {
					const previous = attempted.get(mapped.id);
					const plan = compare(mapped, remote, groups, link.baseline_json, region, previous);
					const { changed, conflicts, writes } = plan;
					if (conflicts.length) {
						await askGoogle(tx, at, item, reviewData(mapped, remote, groups, plan));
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
		});
		if (!ready.length) return;
		const updated = await writeUpdates(api, ready);
		writesLeft--;
		pending = [];
		await ctx.db.transaction().execute(async (tx) => {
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
		if (pending.length) remotes = await api.get(pending.map((i) => i.link.resource_name));
	}
}

type RunState = Awaited<ReturnType<typeof readSetting<"googleRun">>>;

// Preserve the outcome if both the local retries and the final progress write fail.
export interface SendAttempt {
	linkEmail?: string;
	fallback?: { pending: number; last: GoogleResult };
}

async function ownedRun(ctx: AppContext, db: Db, expected: string | null | undefined) {
	const state = await readSetting(db, "googleRun");
	// A job that failed before it could start has no owner yet.
	if (expected === undefined || state.linkEmail === expected) return state;
	ctx.log.warn("Google account changed during send. Skipping the old account's writes.");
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
		const next = await change(tx, state);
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
					if (!links.get(person.id)?.deleted_in_google) return true;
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
					ctx,
					api,
					update.map(({ link }) => link.resource_name),
					merged,
					groups,
				);
				await updateBatch(ctx, api, update, copies, groups, result, sending);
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
	}
	const last = failure ?? result;
	const saved = await writeRun(ctx, linkEmail, async (tx, state) => {
		if (sending.size && last.error)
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
			.select("resource_name")
			.where("person_id", "=", personId)
			.executeTakeFirst();
		if (!link || (input.resourceName !== undefined && input.resourceName !== link.resource_name))
			throw stale;
		requireGoogleAccount(await googleAccount(ctx.db));
		const resource = link.resource_name;
		const exists = (await peopleApi(ctx).lookup(resource)) !== null;
		const outcome = exists ? ("resume" as const) : ("create" as const);
		if (input.expected && input.expected !== outcome) throw stale;
		const result = { personId, outcome };
		if (input.preview) return result;

		await ctx.db.transaction().execute(async (tx) => {
			// A merge or undo can move the link during the lookup.
			const matches = (eb: ExpressionBuilder<Database, "google_link">) =>
				eb.and([
					eb("person_id", "=", personId),
					eb("resource_name", "=", resource),
					eb("deleted_in_google", "=", 1),
					eb(
						"person_id",
						"in",
						tx.selectFrom("person").select("id").where("status", "!=", "merged"),
					),
				]);
			const changed = exists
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
			await recordChange(tx, ctx.now().toISOString(), {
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
	questionId: string,
	link: GoogleLinkTable,
	decision: "stop" | "recreate",
) {
	const { person_id: personId, resource_name: resourceName } = link;
	const at = ctx.now().toISOString();
	const stale = new AppError("conflict", "The Google contact changed. Review it again.");
	if (decision === "recreate" && (await peopleApi(ctx).lookup(resourceName))) {
		await closeReviewItems(ctx.db, at, { ids: [questionId] }, "dismissed", { reason: "restored" });
		ctx.events.publish({ type: "review" });
		throw stale;
	}
	await ctx.db.transaction().execute(async (tx) => {
		const closed = await closeReviewItems(tx, at, { ids: [questionId] }, "resolved", { decision });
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
	});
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
			if (
				reviewPayload(current, "google_deleted").resourceName !== link.resource_name ||
				answer.resourceName !== link.resource_name
			)
				throw stale;
			return answerDeletion(ctx, row.id, link, answer.decision);
		}
		const payload = reviewPayload(current, "google_conflict");
		if (
			payload.resourceName !== link.resource_name ||
			answer.hash !== payload.hash ||
			answer.etag !== payload.etag
		)
			throw stale;
		const api = peopleApi(ctx);
		const read = async () => (await api.get([link.resource_name])).get(link.resource_name);
		const remote = await read();
		const [person] = await loadPersonDetails(ctx.db, [personId]);
		if (person?.status !== "active") throw stale;
		const mapped = googlePerson(person, (await readSetting(ctx.db, "preferences")).language);
		const item = { link, mapped };
		const missing = () => ctx.db.transaction().execute((tx) => askGoogle(tx, at, item));
		if (!remote) return missing();
		const region = await defaultRegion(ctx.db);
		let groups = await api.labels();
		// A stale answer or Keep Google's must never provision a missing group.
		const known = () => ({ ...mapped, tagIds: mapped.tagIds.filter((id) => groups.byTag.has(id)) });
		function check(copy: Remote, attempted?: Attempt) {
			return compare(known(), copy, groups, item.link.baseline_json, region, attempted);
		}
		async function refresh(copy: Remote, plan: ReturnType<typeof check>) {
			await ctx.db.transaction().execute(async (tx) => {
				if (plan.conflicts.length)
					await askGoogle(tx, at, item, reviewData(mapped, copy, groups, plan));
				else
					await closeReviewItems(tx, at, { ids: [row.id] }, "resolved", { reason: "superseded" });
			});
			ctx.events.publish({ type: "review" });
			throw stale;
		}
		const initial = check(remote);
		if (reviewData(mapped, remote, groups, initial).hash !== payload.hash)
			return refresh(remote, initial);
		if (answer.decision === "later") {
			await ctx.db
				.updateTable("review_item")
				.set({ payload_json: JSON.stringify({ ...payload, deferred: true }) })
				.where("id", "=", row.id)
				.where("status", "=", "open")
				.execute();
			return;
		}
		let plan = initial;
		let saved = remote;
		if (answer.decision === "send_mine") {
			groups = await api.labels(mapped.tagIds);
			plan = check(remote);
			if (reviewData(mapped, remote, groups, plan).hash !== payload.hash)
				return refresh(remote, plan);
			const { conflicts } = plan;
			const fields = updateFields(remote, plan.writes, conflicts);
			const [updated] = await writeUpdates(api, [{ remote, fields }]);
			if (updated?.resourceName === link.resource_name) saved = updated;
			else {
				const latest = await read();
				if (!latest) return missing();
				const now = check(latest, {
					fields,
					changed: plan.changed.filter(({ key }) => conflicts.includes(key)),
				});
				if (conflicts.some((key) => now.writes.has(key))) return refresh(latest, now);
				saved = latest;
			}
		}
		await ctx.db.transaction().execute((tx) =>
			updateLink(
				tx,
				at,
				{ ...item, mapped: known() },
				saved,
				groups,
				plan.changed
					.filter(({ key }) => plan.conflicts.includes(key))
					.map((change) =>
						answer.decision === "keep_google" && change.kept
							? { key: change.key, ...change.kept }
							: change,
					),
				answer.decision,
			),
		);
	});
}
