import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ExpressionBuilder } from "kysely";
import { editFromDetail } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { type GoogleResult, type GoogleSendAgain, googleBusyMessage } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { type ReviewPayloads, reviewSubject } from "../../shared/review.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import { GOOGLE_CONTACT_REVIEW_KINDS, GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import { transientWriteError } from "../db/errors.ts";
import type { Database, Db, GoogleLinkTable, Queryable, ReviewItemTable } from "../db/schema.ts";
import { chunk, writeTransaction } from "../db/util.ts";
import { currentMerge, recordChange } from "../domain/changelog.ts";
import type { PersonMergeRecord } from "../domain/merge-record.ts";
import { googleOwnership, type MergedSource, transferred } from "../domain/merge-values.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { applyPersonEdit } from "../domain/person-edit.ts";
import {
	closeReviewRow,
	currentReview,
	reviewPayload,
	updateReviewRow,
	withoutContributors,
} from "../domain/review.ts";
import { defaultRegion, readSetting, writeSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import { linkedGroups, mergedGroups, questionGroup, stamp, union } from "./contributors.ts";
import { reclaimWrites, selectWrites } from "./erasure.ts";
import { type Field, fieldNames } from "./fields.ts";
import {
	incomingChanges,
	incomingPlan,
	knownTags,
	sendReviewData as reviewData,
} from "./incoming.ts";
import { ManagedGroups } from "./labels.ts";
import { currentGoogleLease, exclusiveGoogle, googleBusy } from "./lease.ts";
import {
	askGoogle,
	linkDestinations,
	linkOwnership,
	readLinkedContacts,
	reconcileGoogleLinks,
} from "./links.ts";
import {
	type Attempt,
	type BaselineChange,
	baseline,
	compare,
	confirmedSend,
	googlePerson,
	linkIdentity,
	type Mapped,
	projection,
	readBaseline,
	redactSent,
	stageMergedSend,
	updateFields,
} from "./mapping.ts";
import {
	answerMerged,
	checkAnswerReservation,
	clearPendingDeletes,
	type MergedLink,
	mergedLinks,
	prepareMergedLinks,
	readMergedState,
	reviewMergedLinks,
} from "./merged.ts";
import { googleAccount, requireGoogleAccount } from "./oauth.ts";
import { batchSize, peopleApi, type Remote } from "./people.ts";
import {
	type Confirmation,
	confirmUpdates,
	readUpdateState,
	type UpdateState,
	UpdateWrites,
} from "./update-writes.ts";

export { exclusiveGoogle };

export async function startOverGoogle(
	ctx: AppContext,
	confirmed: { email: string; linkEmail: string | null },
) {
	const at = ctx.now().toISOString();
	await writeTransaction(ctx.db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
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
		await clearPendingDeletes(tx);
		await writeSetting(tx, at, "googleRun", {
			generation: state.run.generation + 1,
			linkEmail: null,
			pending: 0,
			last: null,
		});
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
type Linked = {
	staged?: string | undefined;
	mapped: Mapped;
	link: GoogleLinkTable;
	question?: ReviewItemTable | undefined;
};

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
	{ mapped, link, current, stale }: ContactReview,
	remote: Remote,
	groups: ManagedGroups,
	keys: BaselineChange[],
	decision: string,
) {
	// Follow a merge while the request was in flight. Never reinsert a deleted link.
	const owners = await linkedGroups(db, [link.resource_name]);
	const fields = linkFields(at, mapped, remote, groups, link.baseline_json, keys);
	fields.baseline_json = stamp(fields.baseline_json, owners.get(link.resource_name));
	const saved = await db
		.updateTable("google_link")
		.set(fields)
		.where("resource_name", "=", link.resource_name)
		.returning("person_id")
		.executeTakeFirst();
	if (saved?.person_id === mapped.id)
		await closeReviewRow(db, at, current, "resolved", { decision }, stale);
}

type Update = Linked & Parameters<Api["update"]>[0][number] & { keys: Field[] };

// A second merge can carry an already combined contact onward. Keep
// the individual sources in merge order, including those below a keeper.
async function activeSources(db: Db, ids: string[]) {
	const groups = new Map<string, MergedSource[]>();
	for (const [root, members] of await mergedGroups(db, ids)) {
		for (const id of members) {
			if (id === root) continue;
			const entry = await currentMerge(db, id, "merge");
			if (!entry?.after_json) continue;
			const record = JSON.parse(entry.after_json) as PersonMergeRecord;
			const group = groups.get(root) ?? [];
			group.push({ start: entry.group_id, record, data: transferred(record) });
			groups.set(root, group);
		}
	}
	for (const group of groups.values()) group.sort((a, b) => a.start.localeCompare(b.start));
	return groups;
}

async function stageMergedUpdates(
	{ db, masterKey }: AppContext,
	ready: Update[],
	region: Awaited<ReturnType<typeof defaultRegion>>,
) {
	const sources = await activeSources(
		db,
		ready.map((item) => item.mapped.id),
	);
	const staged = new Map<Update, string>();
	for (const item of ready) {
		const group = sources.get(item.mapped.id);
		if (!group) continue;
		const keys = item.keys.filter((key) => key !== "memberships");
		if (keys.length)
			staged.set(
				item,
				stageMergedSend(
					masterKey,
					item.link.baseline_json,
					item.mapped,
					keys,
					item.fields,
					group,
					region,
				),
			);
	}
	const evidence = new Set(staged.keys());
	// Evidence is prepared outside the lock. Read membership again under
	// the lock, even for a labels-only request that needs no evidence.
	await writeTransaction(db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		const members = await linkedGroups(
			tx,
			ready.map(({ link }) => link.resource_name),
		);
		for (const item of ready) {
			const { link } = item;
			const baseline_json = stamp(
				staged.get(item) ?? link.baseline_json,
				members.get(link.resource_name),
			);
			if (baseline_json === link.baseline_json) continue;
			staged.set(item, baseline_json);
			const result = await tx
				.updateTable("google_link")
				.set({ baseline_json })
				.where("resource_name", "=", link.resource_name)
				.where("person_id", "=", link.person_id)
				.where("etag", "=", link.etag)
				.where("baseline_json", "=", link.baseline_json)
				.executeTakeFirst();
			if (!result.numUpdatedRows) throw googleBusy();
		}
	});
	return { staged, evidence };
}

async function writeUpdates(
	ctx: AppContext,
	api: Api,
	ready: Update[],
	region: Awaited<ReturnType<typeof defaultRegion>>,
) {
	const { staged, evidence } = await stageMergedUpdates(ctx, ready, region);
	// The transport starts a fresh retry counter after a 401. Count
	// mutation checks on this run's async-local lease across the entire
	// update, including retries and token refresh. Always delegate to the
	// original check, and restore it before the next request on this run.
	const lease = staged.size ? currentGoogleLease() : undefined;
	const check = lease?.beforeMutation;
	let attempts = 0;
	if (lease && check)
		lease.beforeMutation = async () => {
			await check();
			attempts++;
		};
	let updated: Awaited<ReturnType<Api["update"]>> | null;
	try {
		updated = await api.update(ready);
	} catch (error) {
		const details = error instanceof AppError ? error.details : undefined;
		const precondition =
			details?.upstreamCode === "failedPrecondition" ||
			details?.status === 409 ||
			details?.status === 412;
		// A refusal of a retry says nothing about an earlier dispatch. Likewise
		// an unreadable item can be an accepted write. Roll back only a definite
		// first refusal, and only if the exact reservation is still ours.
		if (details?.attempts === 1 && (details.status === 403 || precondition) && attempts === 1) {
			for (const [{ link }, pending] of staged) {
				await ctx.db
					.updateTable("google_link")
					.set({ baseline_json: link.baseline_json })
					.where("resource_name", "=", link.resource_name)
					.where("etag", "=", link.etag)
					.where("baseline_json", "=", pending)
					.execute();
			}
			staged.clear();
		}
		if (!precondition) throw error;
		updated = null;
	} finally {
		if (lease && check) lease.beforeMutation = check;
	}
	for (const [i, item] of ready.entries()) {
		const pending = staged.get(item);
		// Stamping alone must not confirm an older mergedSend or bypass reclaimWrites.
		if (pending && !evidence.has(item)) item.link.baseline_json = pending;
		if (!pending || !evidence.has(item)) {
			if (
				updated?.[i]?.resourceName === item.remote.resourceName &&
				item.keys.some((k) => k !== "memberships")
			) {
				const saved = readBaseline(item.link.baseline_json);
				if (saved.erased) {
					const { own, keeperNotes } = googleOwnership(item.mapped.detail());
					saved.erased = reclaimWrites(ctx.masterKey, saved.erased, own, keeperNotes);
					item.link.baseline_json = JSON.stringify(saved);
				}
			}
			continue;
		}
		item.staged = pending;
		if (updated?.[i]?.resourceName !== item.remote.resourceName) item.link.baseline_json = pending;
	}
	return updated;
}

type Ready = Update & Attempt;
type Tried = Attempt & { etag: string };
type Outcome = "conflicts" | "updated" | "unchanged" | "skipped" | "failed";

function confirmation(
	{ mapped, link, staged }: Linked,
	remote: Remote,
	groups: ManagedGroups,
	changed: BaselineChange[],
): Confirmation {
	return {
		person_id: mapped.id,
		resource_name: remote.resourceName,
		etag: remote.etag,
		baseline_json: baseline(
			mapped,
			remote,
			groups,
			staged ? confirmedSend(staged) : link.baseline_json,
			changed,
		),
	};
}

// If a request outlives its lease, undo can change the person and erasure
// can redact the link without changing the Google etag. Start from the live
// agreement. redactSent keeps the owner's tag memberships and retains
// only verifiable digests for the other fields sent.
function lateBaseline(masterKey: Buffer, accepted: string, fields: Field[], current?: string) {
	const saved = readBaseline(current);
	const sent = readBaseline(accepted);
	if (!current) saved.linkId = sent.linkId;
	for (const key of fields) saved[key] = redactSent(masterKey, key, sent[key]);
	return JSON.stringify(saved);
}

async function recordLateUpdate(
	tx: Db,
	masterKey: Buffer,
	at: string,
	item: Linked,
	saved: Confirmation,
	changed: BaselineChange[],
	members?: Awaited<ReturnType<typeof linkedGroups>>,
) {
	const live = await tx
		.selectFrom("google_link")
		.innerJoin("person", "person.id", "person_id")
		.select(["person_id", "person.updated_at", "baseline_json", "etag", "deleted_in_google"])
		.where("resource_name", "=", saved.resource_name)
		.executeTakeFirst();
	if (
		!live ||
		live.deleted_in_google ||
		live.etag !== item.link.etag ||
		linkIdentity(live.baseline_json) !== linkIdentity(item.staged ?? item.link.baseline_json)
	)
		return;
	const unchanged =
		live.person_id === item.mapped.id &&
		live.updated_at === item.mapped.updatedAt &&
		live.baseline_json === (item.staged ?? item.link.baseline_json);
	const accepted = unchanged
		? saved.baseline_json
		: lateBaseline(
				masterKey,
				saved.baseline_json,
				// A language change can re-render a declined move without
				// writing the job. Keep the live decision, including any erasure.
				changed.filter((c) => !c.keptPastJob).map((c) => c.key),
				live.baseline_json,
			);
	const owners = members ?? (await linkedGroups(tx, [saved.resource_name]));
	await tx
		.updateTable("google_link")
		.set({
			etag: saved.etag,
			last_synced_at: at,
			baseline_json: stamp(accepted, owners.get(saved.resource_name)),
		})
		.where("resource_name", "=", saved.resource_name)
		.execute();
}

interface UpdateRound {
	at: string;
	pending: Linked[];
	remotes: Map<string, Remote>;
	merged: MergedLink[];
	groups: ManagedGroups;
	region: Awaited<ReturnType<typeof defaultRegion>>;
	attempted: Map<string, Tried>;
	writesLeft: number;
}

function planContact(
	item: Linked,
	remote: Remote,
	{ groups, region, attempted, writesLeft }: UpdateRound,
	batch: UpdateWrites,
): Ready | Outcome {
	const previous = attempted.get(item.mapped.id);
	const { link, mapped, question } = item;
	const shown =
		question?.kind === "google_conflict" ? reviewPayload(question, "google_conflict") : undefined;
	const deferred = shown?.deferred;
	if (deferred && link.resource_name === remote.resourceName) return "skipped";
	const plan = compare(
		mapped,
		remote,
		groups,
		link.baseline_json,
		region,
		deferred ? undefined : previous,
	);
	const { changed, conflicts, writes } = plan;
	if (conflicts.length) {
		const preview = reviewData(mapped, remote, groups, plan);
		const revision =
			shown?.hash === preview.hash && shown.etag === preview.etag ? shown.revision : newId();
		batch.ask(mapped.id, remote.resourceName, {
			conflict: { ...preview, revision, deferred: !!deferred },
		});
		return deferred ? "skipped" : "conflicts";
	}
	if (deferred) return "skipped";
	if (!writes.size) {
		if (changed.length || question || link.last_error)
			batch.confirmed.push(confirmation(item, remote, groups, changed));
		else batch.unchanged.push(link);
		return changed.length ? "updated" : "unchanged";
	}
	if (previous?.etag === remote.etag || writesLeft === 0) {
		batch.failed.push(mapped.id);
		return "failed";
	}
	return {
		...item,
		link: { ...link, resource_name: remote.resourceName },
		// A rename dismisses the old question before a refused write is retried.
		question: link.resource_name === remote.resourceName ? question : undefined,
		remote,
		changed,
		keys: [...writes.keys()],
		fields: updateFields(remote, writes),
	};
}

function knownUpdates(pending: Linked[]) {
	const known: UpdateState = new Map();
	for (const {
		link: { person_id, resource_name, deleted_in_google, etag, baseline_json },
		question,
	} of pending)
		known.set(resource_name, {
			person_id,
			resource_name,
			deleted_in_google,
			status: "active",
			etag,
			baseline_json,
			questionId: question?.id ?? null,
			kind: question?.kind ?? null,
			payload_json: question ? withoutContributors(question.payload_json) : null,
			resolution_json: question?.resolution_json ?? null,
		});
	return known;
}

function sharedQuestions(links: UpdateState, hasSharedDestinations: boolean) {
	const shared = new Set<string>();
	if (hasSharedDestinations) {
		for (const row of links.values()) {
			if (
				row.kind === "google_deleted" &&
				row.payload_json &&
				reviewPayload({ kind: row.kind, payload_json: row.payload_json }, "google_deleted")
					.mergedWith
			)
				shared.add(row.person_id);
		}
	}
	return shared;
}

function skipChanged<T extends { person_id: string }>(
	stale: Set<string>,
	before: Map<string, T>,
	after: Map<string, T>,
) {
	for (const [key, row] of before)
		if (!isDeepStrictEqual(row, after.get(key))) stale.add(row.person_id);
}

async function prepareUpdates(
	ctx: AppContext,
	round: UpdateRound,
	result: GoogleResult,
	sending: Set<string>,
) {
	const { at, pending, remotes, merged, groups } = round;
	const destinations = linkDestinations(remotes);
	const names = [
		...pending.map(({ link }) => link.resource_name),
		...remotes.keys(),
		...destinations.keys(),
	];
	const read = async (db: Db) => ({
		links: await readUpdateState(db, names),
		merges: merged.length ? await readMergedState(db, merged) : null,
	});
	// In the usual case runSend already read all the owners. A rename can
	// involve people outside this batch, and a merge may span several links.
	const known = knownUpdates(pending);
	let state =
		merged.length || [...remotes].some(([name, copy]) => name !== copy.resourceName)
			? await read(ctx.db)
			: { links: known, merges: null };

	// Replan ownership after a merge or undo, but never reuse an old comparison
	// for a contact whose link or Review answer changed. Other contacts can finish.
	// Ownership, shared questions, renames and merged reviews come from the current
	// state on every pass, so only the comparisons need the stale set.
	const stale = new Set<string>();
	if (known !== state.links) skipChanged(stale, known, state.links);
	for (;;) {
		const shared = sharedQuestions(state.links, destinations.size < remotes.size);
		const ownership = linkOwnership(destinations, state.links, shared);
		const batch = new UpdateWrites(at);
		for (const id of ownership.protectedMerges)
			batch.protectedMerges.push(reviewSubject.googleMerged(id));
		for (const [name, link] of ownership.active) {
			const mergedWith = ownership.shared.get(name);
			const remote = remotes.get(name);
			if (mergedWith) batch.ask(link.person_id, name, { mergedWith });
			else if (remote && name !== remote.resourceName) batch.renames.set(name, remote.resourceName);
		}
		if (state.merges)
			reviewMergedLinks(
				ctx.masterKey,
				batch,
				merged,
				state.merges,
				remotes,
				ownership.extras,
				groups,
			);

		const ready: Ready[] = [];
		const done = new Map<string, Outcome>();
		for (const item of pending) {
			const { link, mapped, question } = item;
			if (stale.has(mapped.id)) {
				done.set(mapped.id, "skipped");
				continue;
			}
			const name = link.resource_name;
			const remote = remotes.get(name);
			if (!remote) {
				const deletion =
					question?.kind === "google_deleted" && reviewPayload(question, "google_deleted");
				const owner = state.links.get(name);
				if (
					owner?.person_id === mapped.id &&
					owner.status === "active" &&
					(!deletion || deletion.resourceName !== name || deletion.mergedWith)
				)
					batch.ask(mapped.id, name);
				done.set(mapped.id, "conflicts");
			} else if (ownership.active.get(name)?.person_id !== mapped.id) {
				done.set(mapped.id, "skipped");
			} else if (ownership.shared.has(name)) {
				done.set(mapped.id, "conflicts");
			} else {
				const outcome = planContact(item, remote, round, batch);
				if (typeof outcome === "string") done.set(mapped.id, outcome);
				else ready.push(outcome);
			}
		}

		// A merge, undo or archive may have raced the Google lookup. Replan
		// outside the lock, with no counters or attempted writes to roll back.
		const saved = await writeTransaction(ctx.db, async (tx) => {
			const current = await read(tx);
			currentGoogleLease()?.check();
			if (!isDeepStrictEqual(state, current)) return current;
			return batch.apply(tx);
		});
		if (typeof saved !== "boolean") {
			skipChanged(stale, state.links, saved.links);
			state = saved;
			continue;
		}
		for (const [id, outcome] of done) {
			result[outcome]++;
			if (outcome === "failed") result.error = "upstream_failed";
			sending.delete(id);
		}
		if (saved) ctx.events.publish({ type: "review" });
		return ready;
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
	const attempted: Map<string, Tried> = new Map();
	while (pending.length) {
		const ready = await prepareUpdates(
			ctx,
			{ at, pending, remotes, merged, groups, region, attempted, writesLeft },
			result,
			sending,
		);
		merged = [];
		if (!ready.length) return;
		const updated = await writeUpdates(ctx, api, ready, region);
		writesLeft--;
		// A refused batch used a request but attempted no individual writes.
		if (updated === null) attempted.clear();
		pending = [];
		const confirmed: { item: Ready; saved: Confirmation }[] = [];
		for (const [index, item] of ready.entries()) {
			const saved = updated?.[index];
			if (saved?.resourceName !== item.remote.resourceName) {
				pending.push(item);
				if (updated)
					attempted.set(item.mapped.id, {
						etag: item.remote.etag,
						fields: item.fields,
						changed: item.changed,
					});
			} else {
				confirmed.push({ item, saved: confirmation(item, saved, groups, item.changed) });
			}
		}
		// Google already accepted these mutations. Record them even if we lost the lease.
		if (confirmed.length) {
			await writeTransaction(ctx.db, async (tx) => {
				if (
					await confirmUpdates(
						tx,
						at,
						confirmed.map((c) => c.saved),
					)
				)
					return;
				const members = await linkedGroups(
					tx,
					confirmed.map(({ saved }) => saved.resource_name),
				);
				for (const { item, saved } of confirmed)
					await recordLateUpdate(tx, ctx.masterKey, at, item, saved, item.changed, members);
			});
			result.updated += confirmed.length;
			for (const { saved } of confirmed) sending.delete(saved.person_id);
		}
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
	change: (
		tx: Db,
		state: RunState,
	) => Promise<Omit<RunState, "generation">> | Omit<RunState, "generation">,
) {
	return writeTransaction(ctx.db, async (tx) => {
		const state = await ownedRun(ctx, tx, expected);
		if (!state) return null;
		const value = await change(tx, state);
		// All links may have been individually removed before binding another account.
		const rebound = state.linkEmail !== null && state.linkEmail !== value.linkEmail;
		// The same account keeps what this change does not mention; another account starts clean.
		const kept = value.linkEmail === state.linkEmail ? { ...state, ...value } : value;
		const next = { ...kept, generation: state.generation + (rebound ? 1 : 0) };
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
async function insertCreatedLinks(
	tx: Db,
	links: GoogleLinkTable[],
	dispatched: Map<string, string[]>,
) {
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
	const members = await mergedGroups(
		tx,
		insert.map((link) => link.person_id),
	);
	for (const link of insert)
		link.baseline_json = stamp(
			link.baseline_json,
			union(dispatched.get(link.person_id), members.get(link.person_id)),
		);
	for (const rows of chunk(insert, 120)) await tx.insertInto("google_link").values(rows).execute();
	// A previous attempt may have committed despite losing its reply.
	return (
		insert.length +
		links.filter((link) => existing.get(link.person_id) === link.resource_name).length
	);
}

// Creates have no link to mark until Google assigns a resource. Keep the
// transfers in memory for this request only. An undo followed by deletion
// can remove the original change log before the reply reaches us.
async function lateCreates(
	tx: Db,
	masterKey: Buffer,
	links: GoogleLinkTable[],
	transfers: Map<string, MergedSource[]>,
) {
	const ids = links.map((link) => link.person_id).filter((id) => transfers.has(id));
	const keepers = new Map((await loadPersonDetails(tx, ids)).map((p) => [p.id, p]));
	return links.map((link) => {
		const json = lateBaseline(masterKey, link.baseline_json, fieldNames);
		const keeper = keepers.get(link.person_id);
		if (!keeper) return { ...link, baseline_json: json };
		const { own, keeperNotes } = googleOwnership(keeper);
		const owners = new Set(transfers.get(keeper.id)?.map((t) => t.record.mergedId));
		const erased = selectWrites(
			masterKey,
			readBaseline(link.baseline_json).erased,
			owners,
			own,
			keeperNotes,
		)?.saved;
		return { ...link, baseline_json: JSON.stringify({ ...readBaseline(json), erased }) };
	});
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
	const transfers = await activeSources(
		ctx.db,
		items.map((item) => item.id),
	);
	const region = transfers.size ? await defaultRegion(ctx.db) : undefined;
	// No link exists until Google supplies the resource name. Build the
	// evidence from the same immutable projection before dispatch.
	const requests = items.map((item) => projection(item, groups));
	const evidence = items.map((item, i) => {
		const sources = transfers.get(item.id);
		const request = requests[i];
		if (!sources || !region || !request) return undefined;
		return confirmedSend(
			stageMergedSend(ctx.masterKey, "{}", item, fieldNames, request, sources, region),
		);
	});
	// Google has no idempotency key for creates. If the process dies after Google commits,
	// a resumed or daily job must not automatically repeat a batch whose outcome is unknown.
	let dispatched = new Map<string, string[]>();
	const staged = await writeRun(ctx, linkEmail, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		dispatched = await mergedGroups(
			tx,
			items.map((item) => item.id),
		);
		return { linkEmail, last: result, pending: items.length };
	});
	if (!staged) return null;
	const dispatch = { dispatched: false };
	let created: Awaited<ReturnType<Api["create"]>>;
	let failure: GoogleResult | undefined;
	try {
		created = await api.create(requests, dispatch);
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
			...linkFields(at, item, remote, groups, evidence[i]),
		});
	}
	try {
		const saved = await saveCreates(ctx, signal, () =>
			writeRun(ctx, linkEmail, async (tx) => {
				const lease = currentGoogleLease();
				const accepted =
					links.length && lease && !(await lease.owns(tx))
						? await lateCreates(tx, ctx.masterKey, links, transfers)
						: links;
				const linked = await insertCreatedLinks(tx, accepted, dispatched);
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

interface SendState {
	ctx: AppContext;
	run: JobRun;
	attempt: SendAttempt;
	linkEmail: string;
	api: Api;
	language: Mapped["language"];
	extras: Map<string, MergedLink[]>;
	ids: string[];
	result: GoogleResult;
	// Only contacts still in flight count towards a failure.
	sending: Set<string>;
}

function publishSendProgress({ ctx, result, ids }: SendState) {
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
}

async function sendCancelled({ ctx, run, result }: SendState) {
	run.signal.throwIfAborted();
	currentGoogleLease()?.check();
	const job = await getJob(ctx.db, run.id);
	result.cancelled = job.payload === "cancel";
	return result.cancelled;
}

async function prepareSendBatch(state: SendState, part: string[]) {
	const { ctx, api, result, language } = state;
	const links = new Map(
		(
			await ctx.db.selectFrom("google_link").selectAll().where("person_id", "in", part).execute()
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
		.map((person) => googlePerson(person, language, ctx.masterKey));
	// A rename needs a group write even when every contact is unchanged.
	state.sending = new Set(people.map((person) => person.id));
	const groups = people.length
		? await api.labels(people.flatMap((person) => person.tagIds))
		: new ManagedGroups([]);
	state.sending.clear();
	for (const mapped of people) {
		const link = links.get(mapped.id);
		if (!link) create.push(mapped);
		else update.push({ mapped, link, question: questions.get(mapped.id) });
	}
	return { create, update, groups };
}

async function sendUpdates(state: SendState, update: Linked[], groups: ManagedGroups) {
	const { ctx, api, extras, result } = state;
	state.sending = new Set(update.map((p) => p.mapped.id));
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
	await updateBatch(ctx, api, update, copies, merged, groups, result, state.sending);
}

// A change of account returns immediately, without writing the old account's final progress.
async function sendBatches(state: SendState) {
	const { ctx, run, ids, api, attempt, linkEmail } = state;
	const batches = chunk(ids, batchSize);
	for (const part of batches) {
		if (await sendCancelled(state)) break;
		const { create, update, groups } = await prepareSendBatch(state, part);
		// Let an in-flight mutation finish and commit its links before observing shutdown/cancel.
		if (create.length) {
			if (await sendCancelled(state)) break;
			state.sending = new Set(create.map((p) => p.id));
			const saved = await createBatch(
				ctx,
				api,
				create,
				groups,
				state.result,
				linkEmail,
				run.signal,
				attempt,
			);
			if (!saved) return { ...state.result, cancelled: true };
			state.sending.clear();
			const failed = saved.failed > state.result.failed;
			state.result = saved;
			if (failed) break;
		}
		if (update.length) {
			if (await sendCancelled(state)) break;
			await sendUpdates(state, update, groups);
		}
		state.sending.clear();
		// The final write below also records the last batch.
		if (part === batches.at(-1)) break;
		if (!(await writeRun(ctx, linkEmail, () => ({ linkEmail, last: state.result, pending: 0 }))))
			return { ...state.result, cancelled: true };
		publishSendProgress(state);
	}
	await sendCancelled(state);
	return null;
}

async function finishSend(send: SendState, last: GoogleResult, stamp: boolean) {
	const { ctx, linkEmail, sending, attempt } = send;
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
	send.result = last;
	if (last.conflicts) ctx.events.publish({ type: "review" });
	publishSendProgress(send);
	return last;
}

export async function runSend(ctx: AppContext, run: JobRun, attempt: SendAttempt = {}) {
	const account = await googleAccount(ctx.db);
	const linkEmail = requireGoogleAccount(account);
	if (account.run.pending)
		throw new AppError("conflict", "Check Google Contacts before repeating an interrupted create.");
	const result = emptyResult(ctx, run);
	const ids = await selectedIds(ctx);
	await prepareMergedLinks(ctx, run.signal);
	const extras = await mergedLinks(ctx.db);
	// The first send binds an unowned account. Compare the raw owner read at preflight.
	if (
		!(await writeRun(ctx, account.run.linkEmail, () => ({ linkEmail, last: result, pending: 0 })))
	)
		return { ...result, cancelled: true };
	attempt.linkEmail = linkEmail;
	const api = peopleApi(ctx, run.signal);
	const { language } = await readSetting(ctx.db, "preferences");
	const state: SendState = {
		ctx,
		run,
		attempt,
		linkEmail,
		api,
		language,
		extras,
		ids,
		result,
		sending: new Set(),
	};
	let failure: GoogleResult | undefined;
	let stamp = true;
	try {
		const cancelled = await sendBatches(state);
		if (cancelled) return cancelled;
	} catch (error) {
		if (run.signal.aborted) throw error;
		// A lost lease normally retries. A reset by the new holder ends this job.
		const lease = currentGoogleLease();
		if (lease?.signal.aborted && !(await ownedRun(ctx, ctx.db, linkEmail)))
			return { ...state.result, cancelled: true };
		lease?.check();
		failure = attempt.fallback?.last ?? sendFailure(state.result, state.sending.size, error);
		// A malformed answer says nothing about the contacts in this batch.
		if (error instanceof AppError && error.details?.reason === "malformed") stamp = false;
	}
	return finishSend(state, failure ?? state.result, stamp);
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
			await currentGoogleLease()?.verify(tx);
			// A merge can move the link during the lookup.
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
		await currentGoogleLease()?.verify(tx);
		await currentReview(tx, row, stale);
		if (copies.has(resourceName)) {
			const plan = await reconcileGoogleLinks(tx, at, copies);
			if (plan.active.get(resourceName)?.person_id !== personId) return false;
			const owner = plan.shared.get(resourceName);
			if (!owner) {
				// Reconciliation already dismissed the old question on a rename.
				if (copies.get(resourceName)?.resourceName === resourceName)
					await closeReviewRow(tx, at, row, "dismissed", { reason: "restored" }, stale);
				return false;
			}
			if (owner.personId !== mergedWith?.personId || owner.resourceName !== mergedWith.resourceName)
				return false;
		} else if (mergedWith) {
			await askGoogle(tx, at, link);
			return false;
		}
		await closeReviewRow(tx, at, row, "resolved", { decision }, stale);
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
type ContactAnswer = Extract<GoogleAnswer, { action: "google_update" | "google_conflict" }>;

interface ReviewTarget {
	current: ReviewItemTable;
	ctx: AppContext;
	at: string;
	link: GoogleLinkTable;
	answer: ContactAnswer;
	payload: ReviewPayloads["google_conflict"];
	stale: AppError;
}

interface ContactReview extends ReviewTarget {
	person: PersonDetail;
	mapped: Mapped;
	api: Api;
	copies: Map<string, Remote>;
	region: Awaited<ReturnType<typeof defaultRegion>>;
	groups: ManagedGroups;
}

async function reviewMissingContact({
	ctx,
	at,
	link,
	payload,
	answer,
	stale,
	current,
}: ReviewTarget) {
	await writeTransaction(ctx.db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		await currentReview(tx, current, stale);
		return askGoogle(tx, at, link);
	});
	if (payload.received || answer.decision === "take_google") throw stale;
}

function checkReview(review: ContactReview, copy: Remote, attempted?: Attempt) {
	const { payload, mapped, groups, link, region } = review;
	if (payload.received) return incomingPlan(mapped, copy, groups, link.baseline_json, region);
	const plan = compare(
		knownTags(mapped, groups),
		copy,
		groups,
		link.baseline_json,
		region,
		attempted,
	);
	return { plan, payload: reviewData(mapped, copy, groups, plan), update: false };
}

type ReviewPlan = ReturnType<typeof checkReview>;

async function refreshReview(
	review: ContactReview,
	copy: Remote,
	latest: ReviewPlan,
): Promise<never> {
	const { ctx, at, copies, link, mapped, payload, current, stale } = review;
	await writeTransaction(ctx.db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		await currentReview(tx, current, stale);
		const ownership = await reconcileGoogleLinks(tx, at, copies);
		if (
			ownership.active.get(link.resource_name)?.person_id !== mapped.id ||
			ownership.shared.has(link.resource_name)
		)
			return;
		const renamed = link.resource_name !== copy.resourceName;
		link.resource_name = copy.resourceName;
		if (latest.plan.conflicts.length)
			await askGoogle(tx, at, link, {
				conflict: { ...latest.payload, deferred: payload.deferred },
				update: latest.update,
			});
		else if (!renamed)
			await closeReviewRow(tx, at, current, "resolved", { reason: "superseded" }, stale);
	});
	ctx.events.publish({ type: "review" });
	throw stale;
}

async function verifyReview(tx: Db, { current, person, stale }: ContactReview) {
	await currentGoogleLease()?.verify(tx);
	await currentReview(tx, current, stale);
	const [latest] = await loadPersonDetails(tx, [person.id]);
	if (!isDeepStrictEqual(person, latest)) throw stale;
}

async function deferReview(review: ContactReview) {
	const { ctx, payload, current } = review;
	await writeTransaction(ctx.db, async (tx) => {
		await verifyReview(tx, review);
		await updateReviewRow(
			tx,
			current,
			{
				payload_json: JSON.stringify({
					...payload,
					deferred: true,
					contributors: await questionGroup(tx, {
						personId: review.mapped.id,
						subjectKey: current.subject_key,
					}),
				}),
			},
			review.stale,
		);
	});
}

async function takeGoogleChanges(review: ContactReview, remote: Remote, initial: ReviewPlan) {
	const { ctx, at, mapped, groups, link, region, person, stale, answer } = review;
	const take =
		"edit" in initial
			? initial
			: incomingChanges(mapped, remote, groups, link.baseline_json, region, initial.plan.conflicts);
	await writeTransaction(ctx.db, async (tx) => {
		await verifyReview(tx, review);
		if (!isDeepStrictEqual(take.edit, editFromDetail(person))) {
			await applyPersonEdit(tx, at, person.id, take.edit, {
				actor: "owner",
				action: "update",
				baseUpdatedAt: person.updatedAt,
				defaultRegion: region,
			});
		}
		const [after] = await loadPersonDetails(tx, [person.id]);
		if (!after) throw stale;
		const agreed = knownTags(googlePerson(after, mapped.language, ctx.masterKey), groups);
		currentGoogleLease()?.check();
		await updateLink(
			tx,
			at,
			{ ...review, mapped: agreed },
			remote,
			groups,
			take.changes,
			answer.decision,
		);
	});
}

async function sendReviewChanges(review: ContactReview, remote: Remote) {
	const { ctx, api, mapped, link, payload } = review;
	await writeTransaction(ctx.db, (tx) => verifyReview(tx, review));
	review.groups = await api.labels(mapped.tagIds);
	const confirmed = checkReview(review, remote);
	const { plan } = confirmed;
	if (confirmed.payload.hash !== payload.hash) return refreshReview(review, remote, confirmed);
	const { conflicts } = plan;
	const fields = updateFields(remote, plan.writes, conflicts);
	const item: Update = {
		link,
		mapped,
		remote,
		fields,
		keys: conflicts.filter((key) => plan.writes.has(key)),
	};
	const updated = (await writeUpdates(ctx, api, [item], review.region))?.[0];
	if (updated?.resourceName === link.resource_name)
		return { saved: updated, plan, staged: item.staged };

	review.copies = await readLinkedContacts(ctx.db, api, [link.resource_name]);
	const latest = review.copies.get(link.resource_name);
	if (!latest) return reviewMissingContact(review);
	const now = checkReview(review, latest, {
		fields,
		changed: plan.changed.filter(({ key }) => conflicts.includes(key)),
	});
	if (
		latest.resourceName !== link.resource_name ||
		(payload.received
			? conflicts.some((key) => !isDeepStrictEqual(latest.fields[key] ?? [], fields[key]))
			: conflicts.some((key) => now.plan.writes.has(key)))
	)
		return refreshReview(review, latest, now);
	return { saved: latest, plan, staged: item.staged };
}

function reviewAgreements(
	review: ContactReview,
	remote: Remote,
	initial: ReviewPlan,
	plan: ReviewPlan["plan"],
	send: boolean,
): BaselineChange[] {
	const { mapped, groups, link, region, answer } = review;
	if (!("changes" in initial))
		return plan.changed
			.filter(({ key }) => plan.conflicts.includes(key))
			.map((change) =>
				answer.decision === "keep_google" && change.kept
					? { key: change.key, ...change.kept }
					: change,
			);

	// Keep Google's must retain the send path's agreement about a
	// declined move to another organization, including keptPastJob.
	const kept = send
		? []
		: compare(knownTags(mapped, groups), remote, groups, link.baseline_json, region).changed;
	return initial.changes.map(({ key, carried, keptPastJob }) => {
		if (send && plan.writes.has(key)) return { key };
		const accepted = kept.find((change) => change.key === key)?.kept;
		return accepted
			? { key, ...accepted }
			: { key, ...(carried && { carried }), ...(keptPastJob && { keptPastJob }) };
	});
}

async function resolveReview(review: ContactReview, remote: Remote, initial: ReviewPlan) {
	const { ctx, at, answer, link, mapped } = review;
	const { plan } = initial;
	const send = answer.decision === "send_mine" || answer.decision === "keep_mine";
	const sending = send && plan.conflicts.some((key) => plan.writes.has(key));
	const outcome = sending
		? await sendReviewChanges(review, remote)
		: { saved: remote, plan, staged: undefined };
	if (!outcome) return;
	const changes = reviewAgreements(review, remote, initial, outcome.plan, send);
	if (!send) for (const change of changes) change.acceptGoogle = true;
	const { groups } = review;
	const recorded = await writeTransaction(ctx.db, async (tx) => {
		const lease = currentGoogleLease();
		if (sending && lease && !(await lease.owns(tx))) {
			const item = { link, mapped: knownTags(mapped, groups), staged: outcome.staged };
			await recordLateUpdate(
				tx,
				ctx.masterKey,
				at,
				item,
				confirmation(item, outcome.saved, groups, changes),
				changes,
			);
			return false;
		}
		await verifyReview(tx, review);
		await updateLink(
			tx,
			at,
			{
				...review,
				link: outcome.staged ? { ...link, baseline_json: confirmedSend(outcome.staged) } : link,
				mapped: knownTags(mapped, groups),
			},
			outcome.saved,
			groups,
			changes,
			answer.decision,
		);
		return true;
	});
	if (!recorded) throw review.stale;
}

async function answerContact(
	ctx: AppContext,
	current: ReviewItemTable,
	personId: string,
	link: GoogleLinkTable,
	at: string,
	answer: ContactAnswer,
	stale: AppError,
) {
	const payload = reviewPayload(current, answer.action);
	if (answer.hash !== payload.hash || answer.etag !== payload.etag) throw stale;
	const api = peopleApi(ctx);
	const copies = await readLinkedContacts(ctx.db, api, [link.resource_name]);
	const remote = copies.get(link.resource_name);
	const [person] = await loadPersonDetails(ctx.db, [personId]);
	if (person?.status !== "active") throw stale;
	const mapped = googlePerson(
		person,
		(await readSetting(ctx.db, "preferences")).language,
		ctx.masterKey,
	);
	const target = { ctx, at, link, answer, payload, stale, current };
	if (!remote) return reviewMissingContact(target);
	const region = await defaultRegion(ctx.db);
	const groups = await api.labels();
	const review = { ...target, person, mapped, api, copies, region, groups };
	const initial = checkReview(review, remote);
	if (
		remote.resourceName !== link.resource_name ||
		payload.resourceName !== link.resource_name ||
		((payload.received || answer.decision === "take_google") && remote.etag !== payload.etag) ||
		initial.payload.hash !== payload.hash
	)
		return refreshReview(review, remote, initial);
	if (answer.decision === "later") return deferReview(review);
	if (answer.decision === "take_google") return takeGoogleChanges(review, remote, initial);
	return resolveReview(review, remote, initial);
}

export async function answerGoogle(ctx: AppContext, row: ReviewItemTable, answer: GoogleAnswer) {
	if (answer.action === "google_merged") await checkAnswerReservation(ctx, row);
	await exclusiveGoogle(ctx, async () => {
		const stale = new AppError("conflict", "The contact changed. Review both values again.");
		const current = await currentReview(ctx.db, row, stale);
		const personId = current.person_id;
		if (!personId) throw stale;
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
		return answerContact(ctx, current, personId, link, at, answer, stale);
	});
}
