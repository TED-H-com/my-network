import type { GoogleImportApply } from "../../shared/api.ts";
import { joinBilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { type GoogleReceive, type GoogleStatus, receiveMessages } from "../../shared/google.ts";
import { localDate } from "../../shared/ids.ts";
import { GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { withWork } from "../jobs/maintenance.ts";
import { enqueueJob } from "../jobs/queue.ts";
import { createJobWorker, isRetryable, type JobRun } from "../jobs/worker.ts";
import { importKind, pendingImport, requireImportPreview, runGoogleImport } from "./import.ts";
import { googleBusy } from "./lease.ts";
import { googleAccount, redirectUri, requireGoogleAccount } from "./oauth.ts";
import { type ReceiveAttempt, receiveResult, retainFullRead, runReceive } from "./receive.ts";
import { isReset } from "./reset.ts";
import {
	emptyResult,
	exclusiveGoogle,
	ownedRun,
	runSend,
	type SendAttempt,
	sendFailure,
	stoppedLinks,
	writeRun,
} from "./sync.ts";

const kind = "google_send";
const receiveKind = "google_receive";
// Status and scheduling don't need to load a potentially large list of decisions.
function activeGoogleJob(db: Queryable, kinds: string[]) {
	return db
		.selectFrom("job")
		.select("id")
		.where("dedupe_key", "in", kinds)
		.where("status", "in", ["queued", "running"])
		.executeTakeFirst();
}
async function stoppedStatus(ctx: AppContext, includeContacts: boolean) {
	const query = stoppedLinks(ctx.db);
	if (!includeContacts) {
		const row = await query.select((eb) => eb.fn.countAll().as("count")).executeTakeFirstOrThrow();
		return { stopped: Number(row.count) };
	}
	const rows = await query
		.select([
			"person_id",
			"resource_name",
			"last_synced_at",
			"baseline_json",
			"name_local",
			"name_latin",
			"nickname",
		])
		.orderBy("last_synced_at", "desc")
		.orderBy("person_id")
		.execute();
	return {
		stopped: rows.length,
		stoppedContacts: rows.map((row) => ({
			personId: row.person_id,
			resourceName: row.resource_name,
			lastSyncedAt: row.last_synced_at,
			googleSyncCleared: isReset(row.baseline_json),
			name: joinBilingual({ local: row.name_local, latin: row.name_latin }) || row.nickname,
		})),
	};
}

export async function googleStatus(
	ctx: AppContext,
	includeContacts = false,
): Promise<GoogleStatus> {
	const [account, options, active, conflicts, stopped] = await Promise.all([
		googleAccount(ctx.db),
		readSetting(ctx.db, "googleOptions"),
		activeGoogleJob(ctx.db, [kind, receiveKind, importKind]),
		ctx.db
			.selectFrom("review_item")
			.select((eb) => eb.fn.countAll().as("count"))
			.where("kind", "in", GOOGLE_REVIEW_KINDS)
			.where("status", "=", "open")
			.executeTakeFirstOrThrow(),
		stoppedStatus(ctx, includeContacts),
	]);
	const { auth, run, email, linkEmail, accountMismatch } = account;
	const sameAccount = !run.importRead || run.importRead.email === email;
	const emptyAt = run.importRead?.emptyAt;
	// A preview can also have supplied the read count shown under Last receive.
	if (!sameAccount && emptyAt && run.lastReceive?.fullReadAt === emptyAt)
		delete run.lastReceive.fullReadAt;
	// Older versions reported a per-receive count with no full-read timestamp.
	if (run.lastReceive && !run.lastReceive.fullReadAt) delete run.lastReceive.unlinked;
	return {
		redirectUri: redirectUri(ctx),
		configured: !!auth.clientEncrypted,
		connected: !!email,
		reconnect: auth.reconnect,
		email,
		linkEmail,
		accountMismatch,
		options,
		active: !!active,
		importPreview:
			email && !accountMismatch
				? sameAccount && emptyAt
					? { count: 0, at: emptyAt }
					: await pendingImport(ctx.db, email)
				: undefined,
		unlinkedRead: sameAccount ? run.unlinkedRead : undefined,
		lastReceive: run.lastReceive ?? null,
		conflicts: Number(conflicts.count),
		...stopped,
		last: run.last,
		pending: run.pending,
	};
}
// CLI and MCP have no viewer locale. Include both languages and use the installation's day.
export function receiveNotes(result: GoogleReceive, zone: string) {
	const notes: string[] = [];
	for (const text of Object.values(receiveMessages)) {
		if (result.dailyStopped) notes.push(text.googleDailyStopped);
		if (result.fullReadAt && result.unlinked !== undefined)
			notes.push(
				text.googleUnlinked
					.replace("{date}", localDate(zone, new Date(result.fullReadAt)))
					.replace("{count}", String(result.unlinked)),
			);
	}
	return notes;
}

export async function queueSend(ctx: AppContext, retry = false) {
	// A confirmed retry clears pending creates before enqueueing. Protect that
	// decision from the first account read through the queue commit.
	return withWork(ctx.db, kind, () => prepareSend(ctx, retry));
}

async function prepareSend(ctx: AppContext, retry: boolean) {
	const state = await googleStatus(ctx);
	requireGoogleAccount(state);
	if (state.pending && !state.active) {
		if (!retry)
			throw new AppError(
				"conflict",
				"Check interrupted creates in Google Contacts before retrying in Settings.",
			);
		await writeRun(ctx, state.linkEmail, (_, current) => ({ ...current, pending: 0 }));
	}
	return queueGoogle(ctx, kind);
}
export async function queueReceive(ctx: AppContext) {
	requireGoogleAccount(await googleAccount(ctx.db));
	return queueGoogle(ctx, receiveKind);
}
function enqueueGoogle(db: Queryable, at: string, kind: string, payload: unknown) {
	return enqueueJob(db, at, {
		kind,
		dedupeKey: kind,
		// The worker retries after 5, 20 and 80 seconds, beyond a stale 45s Google lease.
		maxAttempts: 4,
		payload,
	});
}
export function queueGoogleImport(ctx: AppContext, input: GoogleImportApply | null) {
	return queueGoogle(ctx, importKind, input);
}
async function queueGoogle(
	ctx: AppContext,
	requested: string,
	input: GoogleImportApply | null = null,
) {
	const job = await writeTransaction(ctx.db, async (tx) => {
		if (
			await activeGoogleJob(
				tx,
				requested === importKind ? [kind, receiveKind, importKind] : [importKind],
			)
		)
			throw googleBusy();
		if (requested === importKind) {
			const account = await googleAccount(tx);
			const email = requireGoogleAccount(account);
			if (input) await requireImportPreview(tx, input, email);
			else if (account.run.importRead?.emptyAt) {
				delete account.run.importRead.emptyAt;
				await writeSetting(tx, ctx.now().toISOString(), "googleRun", account.run);
			}
		}
		return enqueueGoogle(tx, ctx.now().toISOString(), requested, input);
	});
	ctx.events.publish({ type: "job" });
	return job;
}
export async function cancelSend(ctx: AppContext) {
	await ctx.db
		.updateTable("job")
		.set({ payload_json: JSON.stringify("cancel") })
		.where("kind", "in", [kind, receiveKind, importKind])
		.where("status", "in", ["queued", "running"])
		.execute();
	ctx.events.publish({ type: "job" });
}
async function receiveJob(ctx: AppContext, run: JobRun) {
	const attempt: ReceiveAttempt = {};
	try {
		return await exclusiveGoogle(ctx, () => runReceive(ctx, run, attempt));
	} catch (error) {
		if (
			error instanceof AppError &&
			error.details?.reason === "google_busy" &&
			attempt.linkEmail !== undefined &&
			!(await ownedRun(ctx, ctx.db, attempt.linkEmail))
		)
			return { ...receiveResult(ctx, run), cancelled: true };
		if (!run.signal.aborted && (!isRetryable(error) || run.attempt >= run.maxAttempts)) {
			const lastReceive = receiveResult(ctx, run, error);
			const saved = await writeRun(ctx, attempt.linkEmail, (_, state) => ({
				...state,
				lastReceive: retainFullRead(lastReceive, state.lastReceive),
			}));
			if (!saved) return { ...receiveResult(ctx, run), cancelled: true };
		}
		throw error;
	}
}
async function sendJob(ctx: AppContext, run: JobRun, daily: boolean) {
	if (daily) {
		const received = await receiveJob(ctx, run);
		if (received.cancelled) return { ...emptyResult(ctx, run), cancelled: true };
	}
	const attempt: SendAttempt = {};
	try {
		return await exclusiveGoogle(ctx, () => runSend(ctx, run, attempt));
	} catch (error) {
		const terminal = !run.signal.aborted && (!isRetryable(error) || run.attempt >= run.maxAttempts);
		if (terminal || attempt.fallback) {
			// The lease has been released. Serialize with Start over and preserve any
			// outcome that failed to commit before handing the job back to the worker.
			const saved = await writeRun(ctx, attempt.linkEmail, (_, state) => {
				if (attempt.fallback) return { ...state, ...attempt.fallback };
				const last = state.last?.jobId === run.id ? state.last : emptyResult(ctx, run);
				if (last.httpStatus !== null && last.httpStatus >= 400 && last.httpStatus < 500)
					return { ...state, last };
				return { ...state, last: sendFailure(last, 0, error) };
			});
			if (!saved) return { ...emptyResult(ctx, run), cancelled: true };
		}
		throw error;
	}
}
export function googleWorker(ctx: AppContext) {
	return createJobWorker(
		ctx,
		{
			[kind]: (payload, run) => sendJob(ctx, run, payload === "daily"),
			[receiveKind]: (_, run) => receiveJob(ctx, run),
			[importKind]: (_, run) => runGoogleImport(ctx, run),
		},
		{ concurrency: 1 },
	);
}

export async function dailySend(ctx: AppContext) {
	return withWork(ctx.db, "google_daily", () => scheduleDaily(ctx));
}

async function scheduleDaily(ctx: AppContext) {
	const options = await readSetting(ctx.db, "googleOptions");
	if (!options.daily) return;
	const { run, email, accountMismatch } = await googleAccount(ctx.db);
	if (!email || accountMismatch || run.pending) return;
	const zone = ctx.config.timeZone;
	const now = ctx.now();
	const today = localDate(zone, now);
	const due = (state: typeof run) =>
		(state.dailyDay ?? (state.last ? localDate(zone, new Date(state.last.at)) : "")) < today;
	if (!due(run)) return;
	// Recheck under the writer lock. A failed or cancelled job still used today's slot.
	let queued = false;
	await writeRun(ctx, run.linkEmail, async (tx, state) => {
		if (!due(state) || state.pending || (await activeGoogleJob(tx, [receiveKind, importKind])))
			return state;
		const job = await enqueueGoogle(tx, now.toISOString(), kind, "daily");
		queued = job.created;
		return queued ? { ...state, dailyDay: today } : state;
	});
	if (queued) ctx.events.publish({ type: "job" });
}
export function startGoogleWorker(ctx: AppContext) {
	const worker = googleWorker(ctx);
	let checking: Promise<void> | undefined;
	const tick = () => {
		checking ??= dailySend(ctx)
			.catch(() => ctx.log.warn("Could not schedule Google Contacts"))
			.finally(() => {
				checking = undefined;
			});
	};
	const timer = setInterval(tick, 60000).unref();
	ctx.onClose(async () => {
		clearInterval(timer);
		await checking;
		await worker.stop();
	});
	worker.start();
	tick();
}
