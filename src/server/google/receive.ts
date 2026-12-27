import { AppError } from "../../shared/errors.ts";
import type { GoogleReceive } from "../../shared/google.ts";
import { GOOGLE_CONTACT_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { Db } from "../db/schema.ts";
import { inChunks } from "../db/util.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { closeReviewItems, reviewPayload } from "../domain/review.ts";
import { defaultRegion, readSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import { incomingPlan, instant } from "./incoming.ts";
import type { ManagedGroups } from "./labels.ts";
import { currentGoogleLease } from "./lease.ts";
import { askGoogle, reconcileGoogleLinks } from "./links.ts";
import { googlePerson } from "./mapping.ts";
import { googleAccount, requireGoogleAccount } from "./oauth.ts";
import { type Connection, peopleApi, type Remote } from "./people.ts";
import { emptyResult, sendFailure, writeRun } from "./sync.ts";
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
		unlinked: 0,
	};
}

async function listing(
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
		if (page.token) return { entries, token: page.token };
		if (!page.next || seen.has(page.next)) malformed();
		seen.add(page.next);
		pageToken = page.next;
	}
	return null;
}

// Resolve all names against one snapshot, including contacts on separate pages.
async function processCopies(
	tx: Db,
	entries: Connection[],
	groups: ManagedGroups,
	result: GoogleReceive,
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
	const linked = new Map(links.map((link) => [link.resource_name, link]));
	const copies = new Map<string, Remote>();
	const deleted = new Set<string>();
	for (const { names, remote } of entries) {
		const matches = names.filter((name) => linked.has(name));
		if (!matches.length && remote) result.unlinked++;
		for (const name of matches) {
			const link = linked.get(name);
			if (!link || link.deleted_in_google || link.status !== "active") continue;
			if (remote) copies.set(name, remote);
			else deleted.add(name);
		}
	}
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
		await askGoogle(tx, at, link);
		result.deleted++;
	}
	const { language } = await readSetting(tx, "preferences");
	const region = await defaultRegion(tx);

	const people = await loadPersonDetails(
		tx,
		[...ownership.active.values()].map((link) => link.person_id),
	);
	const byId = new Map(people.map((person) => [person.id, person]));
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
			googlePerson(person, language),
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
				await closeReviewItems(tx, at, { ids: [question.id] }, "dismissed", { reason: "reverted" });
			}
			incoming.payload.deferred = shown.deferred;
			if (shown.hash === incoming.payload.hash && shown.etag === remote.etag) continue;
		}
		if (!incoming.changes.length) continue;
		await askGoogle(
			tx,
			at,
			{ ...owner, resource_name: remote.resourceName },
			{ conflict: incoming.payload, update: incoming.update },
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
	const api = peopleApi(ctx, run.signal);
	const cancelled = async () => {
		run.signal.throwIfAborted();
		currentGoogleLease()?.check();
		return (await getJob(ctx.db, run.id)).payload === "cancel";
	};
	const token = account.run.syncToken;
	const result = receiveResult(ctx, run);
	const page = await listing(api, cancelled, token).catch((error) => {
		if (
			token &&
			error instanceof AppError &&
			(error.details?.status === 410 || error.details?.upstreamCode === "EXPIRED_SYNC_TOKEN")
		)
			return listing(api, cancelled);
		throw error;
	});
	const groups = page && !(await cancelled()) ? await api.labels() : null;
	result.cancelled = !groups || (await cancelled());
	const saved = await writeRun(ctx, attempt.linkEmail, async (tx, state) => {
		currentGoogleLease()?.check();
		if (!page || !groups || result.cancelled) return { ...state, lastReceive: result };
		await processCopies(tx, page.entries, groups, result);
		run.signal.throwIfAborted();
		return { ...state, linkEmail, lastReceive: result, syncToken: page.token };
	});
	if (!saved) return { ...receiveResult(ctx, run), cancelled: true };
	ctx.events.publish({ type: "review" });
	return result;
}
