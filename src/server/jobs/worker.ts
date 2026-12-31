import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { AppError } from "../../shared/errors.ts";
import type { AppContext } from "../context.ts";
import { reserveWork, withWork } from "./maintenance.ts";
import {
	claimJob,
	completeJob,
	extendLease,
	failJob,
	type Job,
	pruneJobs,
	releaseJob,
	retryDelayMs,
} from "./queue.ts";

/** What a handler is told about the attempt it is running. */
export interface JobRun {
	id: string;
	kind: string;
	/** 1 for the first attempt. */
	attempt: number;
	maxAttempts: number;
	/** Aborted when the worker shuts down or loses its claim on the job. */
	signal: AbortSignal;
}

/** Does the work of one kind of job. What it returns is stored as the job's result. */
export type JobHandler = (payload: unknown, run: JobRun) => Promise<unknown>;

export interface WorkerOptions {
	/** Jobs run side by side. Default 2. */
	concurrency?: number;
	/** How often the queue is checked when nothing wakes the worker. Default 2 s. */
	pollMs?: number;
	/** How long a claim holds without renewal. Renewed three times per period. Default 60 s. */
	leaseMs?: number;
	workerId?: string;
	/** Wait before the next attempt. Default: `retryDelayMs`. */
	retryDelayMs?: (attempt: number) => number;
}

export interface JobWorker {
	readonly workerId: string;
	start(): void;
	/** Stops taking jobs, interrupts the running ones and hands them back. */
	stop(): Promise<void>;
	/** Resolves once nothing is running and nothing is due. */
	idle(): Promise<void>;
	/** From `stop` until the next `start`: no job is taken, and `idle` returns without running any. */
	readonly stopped: boolean;
}

type Ctx = Pick<AppContext, "db" | "dialect" | "now" | "log" | "events" | "lineWebhook">;

/** HTTP statuses with which a service turns a request down for now, not for good. */
const PASSING_CLIENT_STATUSES = [408, 409, 425, 429];

/** A failure's own wait is honoured up to this long; beyond it the attempt is simply spent. */
const MAX_REQUESTED_DELAY_MS = 3_600_000;

/**
 * Whether trying again can help. A refused key, a request the other side turns down as such
 * (unknown model, image too large) or a missing record will fail the same way next time; a
 * timeout, a busy provider, a garbled answer or an unexpected error may not.
 */
export function isRetryable(error: unknown): boolean {
	if (!(error instanceof AppError)) return true;
	switch (error.code) {
		case "busy":
		case "upstream_timeout":
		case "rate_limited":
		case "internal":
			return true;
		case "upstream_failed": {
			const reason = error.details?.reason;
			// A complete but oversized reading needs an owner decision before another paid call.
			if (reason === "auth" || reason === "refused" || reason === "too_long") return false;
			const status = error.details?.status;
			if (typeof status === "number" && status >= 400 && status < 500) {
				return PASSING_CLIENT_STATUSES.includes(status);
			}
			return true;
		}
		default:
			return false;
	}
}

/**
 * The wait a failure itself asks for, such as a provider's `Retry-After`, in milliseconds. Null
 * when it names none.
 */
export function requestedDelayMs(error: unknown): number | null {
	if (!(error instanceof AppError)) return null;
	const seconds = error.details?.retryAfterSeconds;
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
	return Math.min(Math.ceil(seconds * 1000), MAX_REQUESTED_DELAY_MS);
}

function describe(error: unknown): string {
	if (error instanceof AppError && error.code === "quota_exceeded")
		return `${error.code}: ${error.message}`;
	if (error instanceof Error) return error.message;
	return typeof error === "string" ? error : "Unknown error";
}

interface WorkerState {
	ctx: Ctx;
	handlers: Readonly<Record<string, JobHandler>>;
	workerId: string;
	kinds: string[];
	concurrency: number;
	leaseMs: number;
	delayFor: (attempt: number) => number;
	now: () => string;
	running: Map<string, { done: Promise<void>; abort: AbortController }>;
	stopping: boolean;
	lastPrune: number;
}

/** Renew the claim while the handler works and stop the handler if the claim is lost. */
function startHeartbeat(
	{ ctx, now, workerId, leaseMs }: WorkerState,
	job: Job,
	abort: AbortController,
) {
	const heartbeat = setInterval(
		() => {
			extendLease(ctx.db, now(), job.id, workerId, leaseMs).then(
				(held) => {
					if (!held) abort.abort(new AppError("conflict", "The claim on this job was lost"));
				},
				(error: unknown) => ctx.log.warn("job lease renewal failed", { jobId: job.id, error }),
			);
		},
		Math.max(50, Math.floor(leaseMs / 3)),
	);
	heartbeat.unref();
	return heartbeat;
}

async function runJob(worker: WorkerState, job: Job, abort: AbortController): Promise<void> {
	const { ctx, workerId, now, delayFor } = worker;
	const handler = worker.handlers[job.kind];
	const release = await reserveWork(ctx.db, job.kind);
	const heartbeat = startHeartbeat(worker, job, abort);
	try {
		abort.signal.throwIfAborted();
		// A stopped or erased attempt could have disappeared while the claim was
		// in transit, even across an entire restore.
		const current = await ctx.db
			.selectFrom("job")
			.select("id")
			.where("id", "=", job.id)
			.where("status", "=", "running")
			.where("locked_by", "=", workerId)
			.where("attempts", "=", job.attempts)
			.executeTakeFirst();
		if (!current) return;
		abort.signal.throwIfAborted();
		if (handler === undefined) {
			throw new AppError("bad_request", `No handler for job kind "${job.kind}"`);
		}
		const result = await handler(job.payload, {
			id: job.id,
			kind: job.kind,
			attempt: job.attempts,
			maxAttempts: job.maxAttempts,
			signal: abort.signal,
		});
		await completeJob(ctx.db, now(), job.id, workerId, result);
		ctx.log.debug("job done", { jobId: job.id, kind: job.kind, attempt: job.attempts });
	} catch (error) {
		if (worker.stopping) {
			// Interrupted by shutdown, not failed: the next start picks it up as if untouched.
			await releaseJob(ctx.db, now(), job.id, workerId);
			return;
		}
		const outcome = await failJob(ctx.db, now(), job.id, workerId, {
			message: describe(error),
			retry: isRetryable(error),
			// Never sooner than the other side asked for.
			delayMs: Math.max(delayFor(job.attempts), requestedDelayMs(error) ?? 0),
		});
		if (outcome === "failed") ctx.lineWebhook.jobFailed(job.kind);
		ctx.log[outcome === "failed" ? "error" : "warn"]("job attempt failed", {
			jobId: job.id,
			kind: job.kind,
			attempt: job.attempts,
			outcome,
			error,
		});
	} finally {
		clearInterval(heartbeat);
		await release();
	}
}

/** Register the attempt before its handler can run, then refill the slot when it settles. */
function startJob(worker: WorkerState, job: Job, pump: () => Promise<void>) {
	const { ctx, running } = worker;
	const abort = new AbortController();
	const entry = { abort, done: Promise.resolve() };
	running.set(job.id, entry);
	entry.done = runJob(worker, job, abort)
		.catch((error: unknown) => ctx.log.error("job bookkeeping failed", { jobId: job.id, error }))
		.finally(() => {
			running.delete(job.id);
			pump();
		});
}

async function pumpOnce(worker: WorkerState, pump: () => Promise<void>): Promise<void> {
	const { ctx, now, workerId, leaseMs, kinds, running, concurrency } = worker;
	while (!worker.stopping && running.size < concurrency) {
		const job = await claimJob(ctx, now(), { workerId, leaseMs, kinds });
		if (job === null) break;
		if (worker.stopping) {
			// The worker was stopped while the claim was on its way to the database and back.
			// Nobody would interrupt this job any more, so it goes back unstarted.
			await releaseJob(ctx.db, now(), job.id, workerId);
			break;
		}
		startJob(worker, job, pump);
	}
	const due = Date.now() - worker.lastPrune > 3_600_000;
	if (due && !worker.stopping) {
		worker.lastPrune = Date.now();
		// Finished jobs are kept for a week, for the settings screen and for diagnosis.
		await withWork(ctx.db, "prune", () =>
			pruneJobs(ctx.db, new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString()),
		);
	}
}

export function createJobWorker(
	ctx: Ctx,
	handlers: Readonly<Record<string, JobHandler>>,
	options: WorkerOptions = {},
): JobWorker {
	const concurrency = Math.max(1, options.concurrency ?? 2);
	const pollMs = options.pollMs ?? 2_000;
	const leaseMs = options.leaseMs ?? 60_000;
	const delayFor = options.retryDelayMs ?? retryDelayMs;
	const workerId =
		options.workerId ?? `${hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;
	const kinds = Object.keys(handlers);

	const worker: WorkerState = {
		ctx,
		handlers,
		workerId,
		kinds,
		concurrency,
		leaseMs,
		delayFor,
		now: () => ctx.now().toISOString(),
		running: new Map(),
		stopping: false,
		lastPrune: 0,
	};
	const { running } = worker;
	let started = false;
	let timer: NodeJS.Timeout | undefined;
	let unsubscribe: (() => void) | undefined;
	let pumping: Promise<void> | undefined;
	let pumpAgain = false;

	/** Runs `pumpOnce`, never twice at once; a request during a run triggers one more run. */
	function pump(): Promise<void> {
		if (pumping !== undefined) {
			pumpAgain = true;
			return pumping;
		}
		pumping = (async () => {
			do {
				pumpAgain = false;
				try {
					await pumpOnce(worker, pump);
				} catch (error) {
					ctx.log.error("job queue check failed", { error });
				}
			} while (pumpAgain && !worker.stopping);
		})().finally(() => {
			pumping = undefined;
		});
		return pumping;
	}

	return {
		workerId,
		get stopped() {
			return worker.stopping;
		},
		start() {
			if (started) return;
			started = true;
			worker.stopping = false;
			unsubscribe = ctx.events.subscribe((event) => {
				if (event.type === "job") void pump();
			});
			timer = setInterval(() => void pump(), pollMs);
			timer.unref();
			void pump();
		},
		async stop() {
			worker.stopping = true;
			started = false;
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
			unsubscribe?.();
			unsubscribe = undefined;
			for (const entry of running.values()) {
				entry.abort.abort(new AppError("conflict", "The server is shutting down"));
			}
			await pumping;
			await Promise.all([...running.values()].map((entry) => entry.done));
		},
		async idle() {
			for (;;) {
				await pump();
				if (running.size === 0) {
					// One more look: a job may have queued a follow-up job while it ran.
					await pump();
					if (running.size === 0) return;
				}
				await Promise.all([...running.values()].map((entry) => entry.done));
			}
		},
	};
}
