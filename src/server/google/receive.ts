import { AppError } from "../../shared/errors.ts";
import type { GoogleReceive } from "../../shared/google.ts";
import { reviewSubject } from "../../shared/review.ts";
import { GOOGLE_CONTACT_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { Db } from "../db/schema.ts";
import { chunk, groupBy, inChunks, writeTransaction } from "../db/util.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { closeReviewRow, reviewPayload } from "../domain/review.ts";
import { defaultRegion, readSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import { questionGroups } from "./contributors.ts";
import { incomingPlan, instant } from "./incoming.ts";
import type { ManagedGroups } from "./labels.ts";
import { currentGoogleLease, googleBusy } from "./lease.ts";
import {
	askGoogle,
	linkedResourceNames,
	moveGoogleLink,
	moveReservations,
	readLinkedCopies,
	reconcileGoogleLinks,
	sharedReservations,
} from "./links.ts";
import { googlePerson } from "./mapping.ts";
import { googleAccount, requireGoogleAccount } from "./oauth.ts";
import { batchSize, type Connection, connectionParams, peopleApi, type Remote } from "./people.ts";
import { deriveReplacements, isReset, paused } from "./reset.ts";
import { askDeleted, emptyResult, sendFailure, writeRun } from "./sync.ts";
import { malformed } from "./transport.ts";

export function receiveResult(ctx: AppContext, run: JobRun, error?: unknown): GoogleReceive {
	const initial = emptyResult(ctx, run);
	const {
		jobId,
		at,
		failed,
		cancelled,
		error: code,
		httpStatus,
		reason,
		message,
	} = error ? sendFailure(initial, 1, error) : initial;
	return {
		jobId,
		at,
		failed,
		cancelled,
		error: code,
		httpStatus,
		reason,
		message,
		changed: 0,
		deleted: 0,
		...(error && run.kind === "google_send" ? { dailyStopped: true } : {}),
	};
}

export function retainFullRead(result: GoogleReceive, previous?: GoogleReceive) {
	if (previous?.fullReadAt && previous.unlinked !== undefined) {
		result.fullReadAt = previous.fullReadAt;
		result.unlinked = previous.unlinked;
	}
	return result;
}

export async function listing(
	api: ReturnType<typeof peopleApi>,
	cancelled: () => Promise<boolean>,
	syncToken?: string,
) {
	const seen = new Set<string>();
	const entries: Connection[] = [];
	let pageToken: string | undefined;
	while (!(await cancelled())) {
		const page = await api.connections(syncToken, pageToken);
		entries.push(...page.connections);
		if (page.token) return { entries, token: page.token, full: !syncToken };
		if (!page.next || seen.has(page.next)) malformed();
		seen.add(page.next);
		pageToken = page.next;
	}
	return null;
}

// A full listing omits tombstones and former names. Only get() can confirm
// NOT_FOUND. Attach aliases to the listed copy so it is counted just once.
export async function checkMissing(
	ctx: AppContext,
	api: ReturnType<typeof peopleApi>,
	entries: Connection[],
	cancelled: () => Promise<boolean>,
	allLinks = false,
) {
	const listed = new Map(
		entries.flatMap((entry) => entry.names.map((name) => [name, entry] as const)),
	);
	const links = allLinks
		? await ctx.db.selectFrom("google_link").select("resource_name").execute()
		: (
				await ctx.db
					.selectFrom("google_link")
					.innerJoin("person", "person.id", "person_id")
					.select(["resource_name", "person.status", "baseline_json"])
					.where("deleted_in_google", "=", 0)
					.execute()
			).filter((link) => link.status !== "archived" || isReset(link.baseline_json));
	const missing = links.map((link) => link.resource_name).filter((name) => !listed.has(name));
	await checkReservations(ctx, api, cancelled, { listed, missing, entries });
}

// A full read can share the lookup with missing links. An apply has only a
// saved preview, so look up the reservations again before committing rows.
export async function checkReservations(
	ctx: AppContext,
	api: ReturnType<typeof peopleApi>,
	cancelled: () => Promise<boolean>,
	page?: { listed: Map<string, Connection>; missing: string[]; entries: Connection[] },
) {
	const missing = new Set(page?.missing);
	const targets = await sharedReservations(ctx.db);
	const names = new Set(missing);
	for (const target of targets.keys()) if (!page?.listed.has(target)) names.add(target);
	const redirects = new Map<string, string>();
	const expired = [];
	for (const batch of chunk([...names], batchSize)) {
		if (await cancelled()) return;
		const copies = await readLinkedCopies(ctx.db, api, new Set(batch));
		for (const name of batch) {
			const remote = copies.get(name);
			const reservations = targets.get(name);
			if (reservations) {
				// For a real resource name, get() omits only explicit NOT_FOUNDs.
				if (!remote) expired.push(...reservations.filter((r) => r.target !== name));
				else if (name !== remote.resourceName) redirects.set(name, remote.resourceName);
			}
			// A reservation alone must never reach receive's ownership plan.
			if (!page || !missing.has(name)) continue;
			const entry = remote && page.listed.get(remote.resourceName);
			if (entry) entry.names.push(name);
			else page.entries.push({ names: [name], remote: remote ?? null });
		}
	}
	// The folded contact may still redirect after the survivor's old name
	// expires. Never attach this lookup to the receive page.
	const byTarget = groupBy(expired, (r) => r.target);
	for (const batch of chunk([...byTarget.keys()], batchSize)) {
		if (await cancelled()) return;
		for (const [target, remote] of await api.get(batch)) {
			// The folded name can belong to a separate contact again.
			if (remote.resourceName === target) continue;
			for (const { alias } of byTarget.get(target) ?? []) redirects.set(alias, remote.resourceName);
		}
	}
	if (redirects.size && !(await cancelled()))
		await writeTransaction(ctx.db, async (tx) => {
			await currentGoogleLease()?.verify(tx);
			await moveReservations(tx, redirects);
		});
}

// Resolve all names against one snapshot, including contacts on separate pages.
async function processCopies(
	tx: Db,
	entries: Connection[],
	groups: ManagedGroups,
	result: GoogleReceive,
	masterKey: Buffer,
) {
	const links = await inChunks(
		entries.flatMap((entry) => entry.names),
		(names) =>
			tx
				.selectFrom("google_link")
				.innerJoin("person", "person.id", "google_link.person_id")
				.selectAll("google_link")
				.select("person.status")
				.where("resource_name", "in", names)
				.execute(),
	);
	// Count alias targets as linked without treating them as authorized sync destinations.
	const reserved = result.unlinked === undefined ? null : await linkedResourceNames(tx);
	const linked = new Map(links.map((link) => [link.resource_name, link]));
	const copies = new Map<string, Remote>();
	const deleted = new Set<string>();
	const redirects = new Map<string, string>();
	for (const { names, remote } of entries) {
		// Incremental listings include previousResourceNames, even for stopped aliases.
		if (!reserved && remote)
			for (const name of names)
				if (name !== remote.resourceName) redirects.set(name, remote.resourceName);
		const matches = names.filter((name) => linked.has(name));
		const sole = matches.length === 1 && matches[0] && linked.get(matches[0]);
		if (
			remote &&
			sole &&
			!sole.deleted_in_google &&
			isReset(sole.baseline_json) &&
			!linked.has(remote.resourceName)
		) {
			const moved = await moveGoogleLink(tx, result.at, sole.resource_name, remote.resourceName);
			if (moved) await deriveReplacements(tx, result.at, [moved]);
		}
		if (result.unlinked !== undefined && remote && !names.some((name) => reserved?.has(name)))
			result.unlinked++;
		for (const name of matches) {
			const link = linked.get(name);
			if (!link || paused(link) || link.status !== "active") continue;
			if (remote) copies.set(name, remote);
			else deleted.add(name);
		}
	}
	await moveReservations(tx, redirects);
	const questions = await inChunks(
		links.map((link) => link.person_id),
		(ids) =>
			tx
				.selectFrom("review_item")
				.selectAll()
				.where("kind", "in", GOOGLE_CONTACT_REVIEW_KINDS)
				.where("status", "=", "open")
				.where("person_id", "in", ids)
				.execute(),
	);
	const open = new Map(questions.map((q) => [q.person_id, q]));
	const { at } = result;
	currentGoogleLease()?.check();
	const ownership = await reconcileGoogleLinks(tx, at, copies);
	for (const name of deleted) {
		const link = linked.get(name);
		if (!link || copies.has(name)) continue;
		await askDeleted(tx, at, link, open.get(link.person_id));
		result.deleted++;
	}
	const { language } = await readSetting(tx, "preferences");
	const region = await defaultRegion(tx);

	const people = await loadPersonDetails(
		tx,
		[...ownership.active.values()].map((link) => link.person_id),
	);
	const byId = new Map(people.map((person) => [person.id, person]));
	const pending = [];
	for (const [name, owner] of ownership.active) {
		currentGoogleLease()?.check();
		if (ownership.shared.has(name)) {
			result.changed++;
			continue;
		}
		const person = byId.get(owner.person_id);
		const link = linked.get(name);
		const remote = copies.get(name);
		if (!link || !remote || !person) continue;
		const incoming = incomingPlan(
			googlePerson(person, language, masterKey),
			remote,
			groups,
			link.baseline_json,
			region,
		);
		const question = open.get(owner.person_id);
		if (question?.kind === "google_conflict" || question?.kind === "google_update") {
			const shown = reviewPayload(question, question.kind);
			const priorTime = shown.received?.updateTime;
			if (priorTime && remote.updateTime && instant(priorTime) > instant(remote.updateTime))
				continue;
			if (!incoming.changes.length && shown.received) {
				await closeReviewRow(tx, at, question, "dismissed", { reason: "reverted" });
			}
			incoming.payload.deferred = shown.deferred;
			if (shown.hash === incoming.payload.hash && shown.etag === remote.etag) continue;
		}
		if (!incoming.changes.length) continue;
		const personId = owner.person_id;
		const subjectKey = incoming.update
			? reviewSubject.googleUpdate(personId)
			: reviewSubject.googleConflict(personId);
		pending.push({
			personId,
			subjectKey,
			resourceName: remote.resourceName,
			conflict: incoming.payload,
			update: incoming.update,
		});
	}
	const members = await questionGroups(tx, pending);
	for (const { personId, resourceName, conflict, update } of pending) {
		await askGoogle(
			tx,
			at,
			{ person_id: personId, resource_name: resourceName },
			{ conflict, members, update },
		);
		result.changed++;
	}
	currentGoogleLease()?.check();
}

export interface ReceiveAttempt {
	linkEmail?: string | null;
}

export async function runReceive(ctx: AppContext, run: JobRun, attempt: ReceiveAttempt) {
	const account = await googleAccount(ctx.db);
	attempt.linkEmail = account.run.linkEmail;
	const linkEmail = requireGoogleAccount(account);
	await writeTransaction(ctx.db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		await deriveReplacements(tx, ctx.now().toISOString());
	});
	const api = peopleApi(ctx, run.signal);
	const cancelled = async () => {
		run.signal.throwIfAborted();
		currentGoogleLease()?.check();
		return (await getJob(ctx.db, run.id)).payload === "cancel";
	};
	const token = account.run.syncParams === connectionParams ? account.run.syncToken : undefined;
	let expected = account.run.syncToken;
	const discardToken = async () => {
		await writeRun(ctx, attempt.linkEmail, async (tx, state) => {
			await currentGoogleLease()?.verify(tx);
			if (state.syncToken !== expected) throw googleBusy();
			return { ...state, syncToken: undefined, syncParams: undefined };
		});
		expected = undefined;
	};
	if (account.run.syncToken && !token) await discardToken();
	const result = receiveResult(ctx, run);
	if (token && !(await cancelled())) await api.authenticate();
	const page = await listing(api, cancelled, token).catch(async (error) => {
		if (token && error instanceof AppError && error.details?.status === 400) {
			await discardToken();
			return listing(api, cancelled);
		}
		if (
			token &&
			error instanceof AppError &&
			(error.details?.status === 410 || error.details?.upstreamCode === "EXPIRED_SYNC_TOKEN")
		)
			return listing(api, cancelled);
		throw error;
	});
	if (page?.full) await checkMissing(ctx, api, page.entries, cancelled);
	const groups = page && !(await cancelled()) ? await api.labels() : null;
	result.cancelled = !groups || (await cancelled());
	if (result.cancelled && run.kind === "google_send") result.dailyStopped = true;
	const saved = await writeRun(ctx, attempt.linkEmail, async (tx, state) => {
		await currentGoogleLease()?.verify(tx);
		if (state.syncToken !== expected) throw googleBusy();
		if (!page || !groups || result.cancelled)
			return { ...state, lastReceive: retainFullRead(result, state.lastReceive) };
		if (page.full) result.unlinked = 0;
		await processCopies(tx, page.entries, groups, result, ctx.masterKey);
		run.signal.throwIfAborted();
		if (page.full) result.fullReadAt = ctx.now().toISOString();
		else retainFullRead(result, state.lastReceive);
		return {
			...state,
			linkEmail,
			lastReceive: result,
			unlinkedRead: undefined,
			syncToken: page.token,
			syncParams: connectionParams,
		};
	});
	if (!saved) return { ...receiveResult(ctx, run), cancelled: true };
	ctx.events.publish({ type: "review" });
	return result;
}
