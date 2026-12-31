import { setImmediate } from "node:timers/promises";
import {
	deletedImportPerson,
	type GoogleImportApply,
	type GoogleImportPreview,
	googleImportJobSchema,
	googleImportPreviewSchema,
	type ImportDecision,
	type ImportReport,
	type Preferences,
	type StoredGoogleApply,
	storedGoogleApplySchema,
} from "../../shared/api.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import { describeFailure, formatFailure, parseFailure } from "../../shared/failure.ts";
import { asArray } from "../ai/shape.ts";
import type { AppContext } from "../context.ts";
import { transientWriteError } from "../db/errors.ts";
import type { Database, Db, Queryable } from "../db/schema.ts";
import { chunk, inChunks, writeTransaction } from "../db/util.ts";
import {
	chooseOrganizations,
	describeCandidates,
	previewContacts,
	reportSave,
	saveImportContact,
} from "../domain/import.ts";
import { getPerson } from "../domain/people.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import type { JobRun } from "../jobs/worker.ts";
import { mergedGroups, stamp } from "./contributors.ts";
import { type GoogleContact, googleContact, importBaseline } from "./import-contact.ts";
import type { ManagedGroups } from "./labels.ts";
import { currentGoogleLease, exclusiveGoogle } from "./lease.ts";
import { linkedResourceNames } from "./links.ts";
import { googleAccount, requireGoogleAccount } from "./oauth.ts";
import { batchSize, peopleApi, type Remote } from "./people.ts";
import { checkMissing, checkReservations, listing } from "./receive.ts";

export const importKind = "google_import";
type Row = Database["google_import"];
type Saved = {
	applyId?: string;
	personId: string | null;
	created: boolean;
	notice: "person_linked" | "person_stopped" | null;
};
const previewRow = googleImportPreviewSchema.shape.contacts.element;
const storedSummary = previewRow.extend({
	candidates: previewRow.shape.candidates.element.pick({ personId: true, reasons: true }).array(),
});

function staleGoogleImport() {
	return new AppError("conflict", "Preview Google contacts again.", {
		details: { reason: "google_import_stale" },
	});
}
export async function requireImportPreview(
	db: Queryable,
	{ previewId, decisions }: GoogleImportApply,
	email: string,
) {
	const row = await db
		.selectFrom("google_import")
		.select("job_id")
		.where("job_id", "=", previewId)
		.where("email", "=", email)
		.executeTakeFirst();
	if (!row) throw staleGoogleImport();
	// Do not put a stale browser's deleted target back into the queue.
	const ids = new Set(decisions.flatMap((d) => (d.action === "merge" ? [d.personId] : [])));
	const people = await inChunks([...ids], (part) =>
		db.selectFrom("person").select("id").where("id", "in", part).execute(),
	);
	if (people.length !== ids.size) throw staleGoogleImport();
}

export async function pendingImport(db: Queryable, email: string) {
	const row = await db
		.selectFrom("google_import")
		.select(["created_at", (eb) => eb.fn.countAll().as("count")])
		.where("email", "=", email)
		.groupBy("created_at")
		.executeTakeFirst();
	return row && { count: Number(row.count), at: row.created_at };
}

export async function readGooglePreview(db: Queryable): Promise<GoogleImportPreview> {
	const email = requireGoogleAccount(await googleAccount(db));
	const rows = await db
		.selectFrom("google_import")
		.select(["job_id", "summary_json"])
		.where("email", "=", email)
		.orderBy("position")
		.execute();
	if (!rows[0]) throw staleGoogleImport();
	return googleImportPreviewSchema.parse({
		previewId: rows[0].job_id,
		contacts: await describeCandidates(
			db,
			rows.map((row) => storedSummary.parse(JSON.parse(row.summary_json))),
		),
	});
}

export async function googleImportJob(db: Queryable, id: string) {
	const job = await db
		.selectFrom("job")
		.select(["status", "last_error", "result_json"])
		.where("id", "=", id)
		.where("kind", "=", importKind)
		.executeTakeFirst();
	if (!job) throw new AppError("not_found", "Import job not found");
	const failure = job.status === "failed" ? parseFailure(job.last_error) : null;
	const result = googleImportJobSchema.parse({
		...(failure && { error: failure.code, reason: failure.reason }),
		status: job.status,
		// Earlier successful previews stored only the count.
		...(job.status === "done" && job.result_json
			? { cancelled: false, ...JSON.parse(job.result_json) }
			: {}),
	});
	if (result.status === "done" && result.report)
		result.saved = result.report.created.length + result.report.merged.length;
	return result;
}

function check(run: JobRun) {
	run.signal.throwIfAborted();
	currentGoogleLease()?.check();
}
async function cancelled(db: Queryable, run: JobRun) {
	check(run);
	const job = await db
		.selectFrom("job")
		.select("id")
		.where("id", "=", run.id)
		.where("payload_json", "=", JSON.stringify("cancel"))
		.executeTakeFirst();
	return !!job;
}

// Commit the result with the preview change. If the worker exits before
// acknowledging completion, another attempt must not reuse the preview ID
// for a different set of positions, or lose an already committed report.
async function checkpoint(tx: Db, run: JobRun, result: unknown) {
	const update = await tx
		.updateTable("job")
		.set({ result_json: JSON.stringify(result) })
		.where("id", "=", run.id)
		.where("status", "=", "running")
		.where("attempts", "=", run.attempt)
		.executeTakeFirst();
	if (!update.numUpdatedRows) throw staleGoogleImport();
	check(run);
}

async function preview(ctx: AppContext, run: JobRun, email: string) {
	const api = peopleApi(ctx, run.signal, true);
	const stopped = () => cancelled(ctx.db, run);
	const page = await listing(api, stopped);
	if (!page) return { cancelled: true };
	await checkMissing(ctx, api, page.entries, stopped, true);
	if (await stopped()) return { cancelled: true };
	const groups = await api.labels();
	const { language } = await readSetting(ctx.db, "preferences");
	const linked = await linkedResourceNames(ctx.db);
	const unlinked = new Map<string, Remote>();
	for (const { remote, names } of page.entries) {
		if (remote && !names.some((name) => linked.has(name)) && !linked.has(remote.resourceName))
			unlinked.set(remote.resourceName, remote);
	}
	const copies = [...unlinked.values()];
	const contacts = copies.map((remote, i) => googleContact(remote, i + 1, groups, language));
	const summaries = await previewContacts(ctx, contacts);
	const at = ctx.now().toISOString();
	const rows = contacts.map((contact, i) => {
		const remote = copies[i];
		if (!remote) throw staleGoogleImport();
		return {
			job_id: run.id,
			position: contact.position,
			created_at: at,
			email,
			resource_name: remote.resourceName,
			etag: remote.etag,
			contact_json: JSON.stringify(contact),
			summary_json: JSON.stringify({ ...summaries[i], sharedWork: contact.sharedWork }),
			saved_json: null,
		};
	});
	return writeTransaction(ctx.db, async (tx) => {
		if (await cancelled(tx, run)) return { cancelled: true };
		const account = await googleAccount(tx);
		if (requireGoogleAccount(account) !== email) throw staleGoogleImport();
		await currentGoogleLease()?.verify(tx);
		await tx.deleteFrom("google_import").execute();
		for (const batch of chunk(rows, 90)) {
			check(run);
			await tx.insertInto("google_import").values(batch).execute();
		}
		const state = account.run;
		// A receive or an apply can also leave the full-read count at zero.
		// Keep the empty preview's own timestamp even after the job is pruned.
		state.importRead = { email, emptyAt: rows.length === 0 ? at : undefined };
		const count = { unlinked: rows.length, fullReadAt: at };
		if (state.lastReceive) Object.assign(state.lastReceive, count);
		else state.unlinkedRead = count;
		await writeSetting(tx, at, "googleRun", state);
		const result = { count: rows.length, cancelled: false };
		await checkpoint(tx, run, result);
		return result;
	});
}

async function linkPerson(
	tx: Db,
	at: string,
	personId: string,
	remote: Remote,
	groups: ManagedGroups,
	preferences: Preferences,
	contact: GoogleContact,
) {
	const existing = await tx
		.selectFrom("google_link")
		.select("deleted_in_google")
		.where("person_id", "=", personId)
		.executeTakeFirst();
	// A stopped link is also a deliberate choice. Never replace it implicitly.
	if (existing) return existing.deleted_in_google ? "person_stopped" : "person_linked";

	const person = await getPerson(tx, personId);
	const members = await mergedGroups(tx, [personId]);
	await tx
		.insertInto("google_link")
		.values({
			person_id: personId,
			resource_name: remote.resourceName,
			etag: remote.etag,
			deleted_in_google: 0,
			keep_after_merge: 0,
			last_synced_at: at,
			last_error: "",
			baseline_json: stamp(
				importBaseline(person, contact, remote, groups, preferences),
				members.get(personId),
				"new",
			),
		})
		.execute();
	return null;
}

interface ImportContext {
	ctx: AppContext;
	run: JobRun;
	preferences: Preferences;
	groups: ManagedGroups | null;
}

async function saveRow(
	{ ctx, run, preferences, groups }: ImportContext,
	row: Row,
	contact: GoogleContact,
	decision: Exclude<ImportDecision, { action: "skip" }>,
	remote: Remote,
) {
	if (!groups) throw staleGoogleImport();
	const { job_id: previewId, email } = row;
	chooseOrganizations(contact, decision);
	return writeTransaction(ctx.db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		check(run);
		// A suspended worker can resume before its next heartbeat. Only the
		// current job attempt can commit a row, just as for the final report.
		const current = await tx
			.selectFrom("google_import")
			.innerJoin("job", (join) => join.on("job.id", "=", run.id))
			.select("position")
			.where("job.status", "=", "running")
			.where("job.attempts", "=", run.attempt)
			.where("job_id", "=", previewId)
			.where("position", "=", row.position)
			.executeTakeFirst();
		if (!current) throw staleGoogleImport();
		const claimed = await linkedResourceNames(tx, row.resource_name);
		if (claimed.has(row.resource_name)) return null;
		const now = ctx.now();
		const target = decision.action === "merge" ? decision.personId : null;
		// File import can follow a merge. Google may only merge into the
		// exact active person offered in this preview.
		if (
			target &&
			!(await tx
				.selectFrom("person")
				.select("id")
				.where("id", "=", target)
				.where("status", "=", "active")
				.executeTakeFirst())
		)
			throw badRequest("Choose an active previewed candidate");
		const { personId, created } = await saveImportContact(
			tx,
			contact,
			target,
			"owner",
			preferences,
			now,
			ctx.config.timeZone,
		);
		const notice = await linkPerson(
			tx,
			now.toISOString(),
			personId,
			remote,
			groups,
			preferences,
			contact,
		);
		if (!notice) {
			const state = await readSetting(tx, "googleRun");
			state.linkEmail = email;
			const count = state.lastReceive?.fullReadAt ? state.lastReceive : state.unlinkedRead;
			if (count?.unlinked !== undefined) count.unlinked = Math.max(0, count.unlinked - 1);
			await writeSetting(tx, now.toISOString(), "googleRun", state);
		}
		// Checkpoint even a merge into an already linked person. A retry must
		// not append the imported note a second time.
		const saved: Saved = { applyId: run.id, personId, created, notice };
		await tx
			.updateTable("google_import")
			.set({ saved_json: JSON.stringify(saved) })
			.where("position", "=", row.position)
			.execute();
		check(run);
		return saved;
	});
}

async function apply(ctx: AppContext, run: JobRun, email: string, input: StoredGoogleApply) {
	const { previewId, decisions } = input;
	const rows = await ctx.db
		.selectFrom("google_import")
		.selectAll()
		.where("job_id", "=", previewId)
		.where("email", "=", email)
		.orderBy("position")
		.execute();
	if (!rows.length) throw staleGoogleImport();
	const chosen = new Map<number, Exclude<ImportDecision, { action: "skip" }>>();
	const workRoles = new Map<string, string>();
	for (const decision of decisions) {
		const row = rows[decision.position - 1];
		if (!row || row.position !== decision.position) throw badRequest("Unknown contact position");
		if (decision.action === "merge") {
			if (decision.personId === null) {
				// A prior attempt may have committed this row before deletion.
				if (!row.saved_json) throw staleGoogleImport();
				continue;
			}
			const summary = storedSummary.parse(JSON.parse(row.summary_json));
			if (!summary.candidates.some((c) => c.personId === decision.personId))
				throw badRequest("Choose a previewed candidate");
		}
		if (decision.action === "skip") continue;
		// A preview saved before the placement rule could still assign work
		// details to the first of several roles. Reject it before saving any rows.
		if (!row.saved_json) {
			const { identities } = (JSON.parse(row.contact_json) as GoogleContact).draft;
			if (identities[0]?.contacts.length) {
				if (identities.length > 1) throw staleGoogleImport();
				workRoles.set(row.resource_name, row.etag);
			}
		}
		chosen.set(decision.position, decision);
	}
	const report: ImportReport = { created: [], merged: [], skipped: [], failed: [], notices: [] };
	const preferences = await readSetting(ctx.db, "preferences");
	const api = peopleApi(ctx, run.signal, true);
	const groups = chosen.size ? await api.labels() : null;
	if (groups) await checkReservations(ctx, api, () => cancelled(ctx.db, run));
	let stopped = false;
	for (const batch of chunk(rows, batchSize)) {
		await setImmediate();
		stopped ||= await cancelled(ctx.db, run);
		const names = batch
			.filter((row) => !row.saved_json && chosen.has(row.position))
			.map((row) => row.resource_name);
		const copies = !stopped && names.length ? await api.get(names) : new Map<string, Remote>();
		// Blank organizations were dropped from older drafts. Check the raw
		// count on the normal reread before committing any row in this batch.
		for (const remote of copies.values())
			if (
				workRoles.get(remote.resourceName) === remote.etag &&
				asArray(remote.fields.organizations).length > 1
			)
				throw staleGoogleImport();
		let changed: string | undefined;
		for (const row of batch) {
			check(run);
			const { position } = row;
			const decision = chosen.get(position);
			const contact = JSON.parse(row.contact_json) as GoogleContact;
			let saved: Saved | null = row.saved_json ? JSON.parse(row.saved_json) : null;
			if (!saved) {
				// Cancellation can arrive during batchGet or between two row commits.
				if (decision) stopped ||= await cancelled(ctx.db, run);
				if (stopped || !decision) {
					report.skipped.push(position);
					continue;
				}
				const remote = copies.get(row.resource_name);
				if (!remote || remote.etag !== row.etag || remote.resourceName !== row.resource_name) {
					report.skipped.push(position);
					report.notices?.push({ position, reason: "google_changed" });
					continue;
				}
				try {
					saved = await saveRow({ ctx, run, preferences, groups }, row, contact, decision, remote);
				} catch (error) {
					check(run);
					if (
						transientWriteError(error, ctx.dialect) ||
						(error instanceof AppError && error.details?.reason === "google_import_stale")
					)
						throw error;
					await reportSave(ctx, report, { contact, error }, "owner");
					continue;
				}
				if (!saved) {
					report.skipped.push(position);
					report.notices?.push({ position, reason: "resource_linked" });
					continue;
				}
			}
			if (saved.notice) report.notices?.push({ position, reason: saved.notice });
			if (saved.personId === null) {
				(saved.created ? report.created : report.merged).push({ position, ...deletedImportPerson });
				continue;
			}
			await reportSave(ctx, report, { contact, ...saved, personId: saved.personId }, "owner");
			changed ??= saved.personId;
		}
		if (changed) ctx.events.publish({ type: "person", personId: changed });
	}
	const result = { report, cancelled: stopped };
	await writeTransaction(ctx.db, async (tx) => {
		await currentGoogleLease()?.verify(tx);
		check(run);
		await tx.deleteFrom("google_import").where("job_id", "=", previewId).execute();
		await checkpoint(tx, run, result);
	});
	return result;
}

async function finishCancelled(ctx: AppContext, run: JobRun) {
	// "cancel" replaces the payload for both previews and applies. Only a row
	// committed by this job can identify a preview it is safe to consume.
	const { email, accountMismatch } = await googleAccount(ctx.db);
	if (!email || accountMismatch) return { cancelled: true };
	const saved = await ctx.db
		.selectFrom("google_import")
		.select(["job_id", "saved_json"])
		.where("email", "=", email)
		.where("saved_json", "is not", null)
		.$narrowType<{ saved_json: string }>()
		.execute();
	const row = saved.find((r) => (JSON.parse(r.saved_json) as Saved).applyId === run.id);
	if (!row) return { cancelled: true };
	// No decisions means no label, reservation or contact reads. Use the same
	// report, erasure markers and atomic checkpoint as a stop during a batch.
	return apply(ctx, run, email, { previewId: row.job_id, decisions: [] });
}

export async function runGoogleImport(ctx: AppContext, run: JobRun) {
	try {
		return await exclusiveGoogle(ctx, async () => {
			const job = await ctx.db
				.selectFrom("job")
				.select(["result_json", "payload_json"])
				.where("id", "=", run.id)
				.executeTakeFirstOrThrow();
			if (job.result_json) return JSON.parse(job.result_json);
			if (await cancelled(ctx.db, run)) return finishCancelled(ctx, run);
			const email = requireGoogleAccount(await googleAccount(ctx.db));
			// The claim can predate a deletion. Read its sanitized decisions under the lease.
			const payload: unknown = JSON.parse(job.payload_json);
			return payload === null
				? preview(ctx, run, email)
				: apply(ctx, run, email, storedGoogleApplySchema.parse(payload));
		});
	} catch (error) {
		// Preserve the code and reason through the queue's text-only last_error.
		if (!(error instanceof AppError)) throw error;
		throw new AppError(error.code, formatFailure(describeFailure(error)), {
			cause: error,
			...(error.details && { details: error.details }),
		});
	}
}
