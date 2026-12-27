import { AppError } from "../../shared/errors.ts";
import type { GoogleResult } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { ReviewAnswer } from "../../shared/review-answer.ts";
import type { AppContext } from "../context.ts";
import type { GoogleLinkTable, Queryable, ReviewItemTable } from "../db/schema.ts";
import { chunk } from "../db/util.ts";
import { currentPersonId } from "../domain/merge.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { closeReviewItems, getReviewRow, openReviewItem, reviewPayload } from "../domain/review.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import type { ManagedGroups } from "./labels.ts";
import {
	fieldsHash,
	googlePerson,
	type Mapped,
	projectionHash,
	reviewValues,
	withLabels,
} from "./mapping.ts";
import { googleAccount, requireGoogleAccount } from "./oauth.ts";
import { batchSize, peopleApi, type Remote } from "./people.ts";

// The queue deduplicates sends. This lease also excludes review writes and credential changes
// from other processes. Do not hold a database transaction over a network round trip.
export async function exclusiveGoogle<T>(ctx: AppContext, work: () => Promise<T>) {
	const key = "google_busy";
	const owner = newId();
	const lease = await ctx.db
		.insertInto("auth_secret")
		.values({ key, value_json: owner, updated_at: ctx.now().toISOString() })
		.onConflict((c) =>
			c
				.column("key")
				.doUpdateSet({ value_json: owner, updated_at: ctx.now().toISOString() })
				.where("auth_secret.updated_at", "<", new Date(ctx.now().getTime() - 45000).toISOString()),
		)
		.executeTakeFirst();
	if (!lease.numInsertedOrUpdatedRows) throw new AppError("conflict", "Google Contacts is busy.");
	const timer = setInterval(() => {
		void ctx.db
			.updateTable("auth_secret")
			.set({ updated_at: ctx.now().toISOString() })
			.where("key", "=", key)
			.where("value_json", "=", owner)
			.execute()
			.catch(() => ctx.log.warn("Google lease renewal failed"));
	}, 10000).unref();
	try {
		return await work();
	} finally {
		clearInterval(timer);
		await ctx.db
			.deleteFrom("auth_secret")
			.where("key", "=", key)
			.where("value_json", "=", owner)
			.execute();
	}
}

export async function startOverGoogle(
	ctx: AppContext,
	confirmed: { email: string; linkEmail: string | null },
) {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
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
			.where("kind", "=", "google_conflict")
			.where("status", "=", "open")
			.execute();
		await writeSetting(tx, at, "googleRun", { linkEmail: null, pending: 0, last: null });
	});
	ctx.events.publish({ type: "review" });
}

function remoteHash(remote: Remote, groups: ManagedGroups) {
	return projectionHash(reviewValues(remote.fields, groups, "resource"));
}

// Consent covers both versions, independent of display names and unrelated Google edits.
function reviewHash(mapped: Mapped, remote: Remote, groups: ManagedGroups) {
	return projectionHash({
		fields: mapped.fields,
		tagIds: mapped.tagIds,
		google: remoteHash(remote, groups),
	});
}

function linkFields(at: string, mapped: Mapped, remote: Remote, groups: ManagedGroups) {
	return {
		etag: remote.etag,
		fields_hash: fieldsHash(mapped, groups),
		remote_hash: remoteHash(remote, groups),
		last_synced_at: at,
		last_error: "",
	};
}

async function updateLink(
	db: Queryable,
	at: string,
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	decision = "sent",
) {
	// An owner can merge or delete a person while a request is on the wire.
	// Follow the resource to its new owner and never reinsert a deleted link.
	const saved = await db
		.updateTable("google_link")
		.set(linkFields(at, mapped, remote, groups))
		.where("resource_name", "=", remote.resourceName)
		.returning("person_id")
		.executeTakeFirst();
	if (saved?.person_id !== mapped.id) return;
	await closeReviewItems(db, at, { personId: mapped.id, kind: "google_conflict" }, "resolved", {
		decision,
	});
}

async function conflict(
	db: Queryable,
	at: string,
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
) {
	await db
		.updateTable("google_link")
		.set({ last_error: "conflict" })
		.where("person_id", "=", mapped.id)
		.execute();
	await openReviewItem(
		db,
		at,
		{
			kind: "google_conflict",
			subjectKey: reviewSubject.googleConflict(mapped.id),
			personId: mapped.id,
			payload: {
				resourceName: remote.resourceName,
				etag: remote.etag,
				hash: reviewHash(mapped, remote, groups),
				mine: { ...reviewValues(mapped.fields, groups), labels: mapped.labels },
				google: reviewValues(remote.fields, groups),
			},
		},
		{ reopen: true },
	);
}

type Api = ReturnType<typeof peopleApi>;
type Linked = { mapped: Mapped; link: GoogleLinkTable };
async function updateBatch(
	ctx: AppContext,
	api: Api,
	items: Linked[],
	groups: ManagedGroups,
	result: GoogleResult,
	sending: Set<string>,
	recheck = true,
) {
	const at = ctx.now().toISOString();
	const remotes = await api.get(items.map((i) => i.link.resource_name));
	const ready: (Linked & { remote: Remote; fields: ReturnType<typeof withLabels> })[] = [];
	for (const { mapped, link } of items) {
		const remote = remotes.get(link.resource_name);
		if (!remote) {
			await ctx.db
				.updateTable("google_link")
				.set({ last_error: "not_found" })
				.where("person_id", "=", mapped.id)
				.execute();
			result.failed++;
			result.error = "not_found";
			sending.delete(mapped.id);
		} else if (link.etag !== remote.etag && link.remote_hash !== remoteHash(remote, groups)) {
			await ctx.db.transaction().execute((tx) => conflict(tx, at, mapped, remote, groups));
			result.conflicts++;
			sending.delete(mapped.id);
		} else if (link.fields_hash === fieldsHash(mapped, groups)) {
			await ctx.db.transaction().execute((tx) => updateLink(tx, at, mapped, remote, groups));
			result.unchanged++;
			sending.delete(mapped.id);
		} else {
			ready.push({
				mapped,
				link,
				remote,
				fields: withLabels(mapped, groups, remote.fields),
			});
		}
	}
	if (!ready.length) return;
	// If a write raced a Google edit, recheck the managed values before using a newer etag.
	const updated = await api.update(ready).catch((error: unknown) => {
		if (
			error instanceof AppError &&
			(error.details?.upstreamCode === "failedPrecondition" ||
				error.details?.status === 409 ||
				error.details?.status === 412)
		)
			return [];
		throw error;
	});
	const missing = ready.filter((_, i) => !updated[i]);
	const latest = missing.length
		? await api.get(missing.map((i) => i.remote.resourceName))
		: new Map<string, Remote>();
	const retry: Linked[] = [];
	await ctx.db.transaction().execute(async (tx) => {
		for (const [index, { mapped, remote, link }] of ready.entries()) {
			const saved = updated[index];
			const current = latest.get(remote.resourceName);
			if (saved && saved.resourceName === remote.resourceName) {
				await updateLink(tx, at, mapped, saved, groups);
				result.updated++;
			} else if (
				current &&
				current.etag !== remote.etag &&
				remoteHash(current, groups) !== link.remote_hash
			) {
				await conflict(tx, at, mapped, current, groups);
				result.conflicts++;
			} else if (recheck && current && current.etag !== remote.etag) {
				retry.push({ mapped, link });
				continue;
			} else {
				await tx
					.updateTable("google_link")
					.set({ last_error: "upstream_failed" })
					.where("person_id", "=", mapped.id)
					.execute();
				result.failed++;
				result.error = "upstream_failed";
			}
			sending.delete(mapped.id);
		}
	});
	if (retry.length) await updateBatch(ctx, api, retry, groups, result, sending, false);
}

async function createBatch(
	ctx: AppContext,
	api: Api,
	items: Mapped[],
	groups: ManagedGroups,
	result: GoogleResult,
	linkEmail: string,
) {
	const at = ctx.now().toISOString();
	await api.authenticate();
	// Google has no idempotency key for creates. If the process dies after Google commits,
	// a resumed or daily job must not automatically repeat a batch whose outcome is unknown.
	await writeSetting(ctx.db, at, "googleRun", { linkEmail, last: result, pending: items.length });
	const created = await api.create(items.map((item) => withLabels(item, groups)));
	const confirmed = created.filter((remote) => remote !== null).length;
	const pending = items.length - confirmed;
	const next = { ...result, created: result.created + confirmed, failed: result.failed + pending };
	if (pending) next.error = "upstream_failed";
	await ctx.db.transaction().execute(async (tx) => {
		const owners = new Map(
			(
				await tx
					.selectFrom("person")
					.select(["id", "merged_into"])
					.where(
						"id",
						"in",
						items.map((item) => item.id),
					)
					.execute()
			).map((row) => [row.id, row.merged_into]),
		);
		const links: GoogleLinkTable[] = [];
		for (const [i, item] of items.entries()) {
			const remote = created[i];
			if (!remote || !owners.has(item.id)) continue;
			const person_id = owners.get(item.id) ? await currentPersonId(tx, item.id) : item.id;
			links.push({
				person_id,
				resource_name: remote.resourceName,
				...linkFields(at, item, remote, groups),
			});
		}
		// Stay under the portable SQL parameter limit. A merge may have supplied a link already.
		for (const rows of chunk(links, 140)) {
			await tx
				.insertInto("google_link")
				.values(rows)
				.onConflict((c) => c.column("person_id").doNothing())
				.execute();
		}
		await writeSetting(tx, at, "googleRun", { linkEmail, last: next, pending });
	});
	Object.assign(result, next);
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

export async function runSend(ctx: AppContext, run: JobRun) {
	const account = await googleAccount(ctx.db);
	const linkEmail = requireGoogleAccount(account);
	if (account.run.pending)
		throw new AppError("conflict", "Check Google Contacts before repeating an interrupted create.");
	const result: GoogleResult = {
		jobId: run.id,
		at: ctx.now().toISOString(),
		created: 0,
		updated: 0,
		unchanged: 0,
		conflicts: 0,
		failed: 0,
		cancelled: false,
		error: null,
		httpStatus: null,
	};
	const ids = await selectedIds(ctx);
	await writeSetting(ctx.db, result.at, "googleRun", { linkEmail, last: result, pending: 0 });
	const api = peopleApi(ctx, run.signal);
	const { language } = await readSetting(ctx.db, "preferences");
	const progress = () =>
		ctx.events.publish({
			type: "google",
			processed:
				result.created + result.updated + result.unchanged + result.conflicts + result.failed,
			total: ids.length,
		});
	async function cancelled() {
		run.signal.throwIfAborted();
		const job = await getJob(ctx.db, run.id);
		result.cancelled = job.payload === "cancel";
		return result.cancelled;
	}
	let sending = new Set<string>();
	try {
		for (const part of chunk(ids, batchSize)) {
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
			const create: Mapped[] = [];
			const update: Linked[] = [];
			const people = (await loadPersonDetails(ctx.db, part))
				.filter((person) => person.status === "active")
				.map((person) => googlePerson(person, language));
			// A rename needs a group write even when every contact is unchanged.
			sending = new Set(people.map((person) => person.id));
			const groups = await api.labels(people.flatMap((person) => person.tagIds));
			sending.clear();
			for (const mapped of people) {
				const link = links.get(mapped.id);
				if (!link) create.push(mapped);
				else if (link.fields_hash !== fieldsHash(mapped, groups) || link.last_error === "conflict")
					update.push({ mapped, link });
				else result.unchanged++;
			}
			// Let an in-flight mutation finish and commit its links before observing shutdown/cancel.
			if (create.length) {
				if (await cancelled()) break;
				sending = new Set(create.map((p) => p.id));
				const failedBefore = result.failed;
				await createBatch(ctx, api, create, groups, result, linkEmail);
				if (result.failed > failedBefore) break;
			}
			if (update.length) {
				if (await cancelled()) break;
				sending = new Set(update.map((p) => p.mapped.id));
				await updateBatch(ctx, api, update, groups, result, sending);
			}
			sending.clear();
			await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
				linkEmail,
				last: result,
				pending: 0,
			});
			progress();
		}
		await cancelled();
	} catch (error) {
		if (run.signal.aborted) throw error;
		result.failed += sending.size;
		result.error = error instanceof AppError ? error.code : "internal";
		if (error instanceof AppError && typeof error.details?.status === "number")
			result.httpStatus = error.details.status;
		if (sending.size)
			await ctx.db
				.updateTable("google_link")
				.set({ last_error: result.error })
				.where("person_id", "in", [...sending])
				.execute();
	}
	const { pending } = await readSetting(ctx.db, "googleRun");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
		linkEmail,
		last: result,
		pending: result.httpStatus === 429 ? 0 : pending,
	});
	if (result.conflicts) ctx.events.publish({ type: "review" });
	progress();
	return result;
}

export async function answerGoogle(
	ctx: AppContext,
	row: ReviewItemTable,
	answer: Extract<ReviewAnswer, { action: "google_conflict" }>,
) {
	if (answer.decision === "later") return;
	await exclusiveGoogle(ctx, async () => {
		const current = await getReviewRow(ctx.db, row.id);
		const payload = reviewPayload(current, "google_conflict");
		const stale = new AppError("conflict", "The contact changed. Review both values again.");
		if (
			!current.person_id ||
			current.status !== "open" ||
			answer.etag !== payload.etag ||
			answer.hash !== payload.hash
		)
			throw stale;
		const [person] = await loadPersonDetails(ctx.db, [current.person_id]);
		const link = await ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", current.person_id)
			.executeTakeFirst();
		if (person?.status !== "active" || link?.resource_name !== payload.resourceName) throw stale;
		const mapped = googlePerson(person, (await readSetting(ctx.db, "preferences")).language);
		const api = peopleApi(ctx);
		let remote = (await api.get([link.resource_name])).get(link.resource_name);
		if (!remote) throw new AppError("not_found", "Google did not return the requested contact.");
		let groups = await api.labels();
		if (reviewHash(mapped, remote, groups) !== payload.hash) {
			const changed = remote;
			await ctx.db
				.transaction()
				.execute((tx) => conflict(tx, ctx.now().toISOString(), mapped, changed, groups));
			ctx.events.publish({ type: "review" });
			throw stale;
		}
		// Both answers store the outbound hash, which needs a Google label for each of the person's tags.
		groups = await api.labels(mapped.tagIds);
		if (answer.decision === "send_mine") {
			const fields = withLabels(mapped, groups, remote.fields);
			remote = (await api.update([{ remote, fields }]))[0] ?? undefined;
			if (!remote || remote.resourceName !== link.resource_name) throw stale;
		}
		const saved = remote;
		await ctx.db
			.transaction()
			.execute((tx) =>
				updateLink(tx, ctx.now().toISOString(), mapped, saved, groups, answer.decision),
			);
	});
}
