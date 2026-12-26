import { setTimeout as sleep } from "node:timers/promises";
import { AppError } from "../../shared/errors.ts";
import {
	type FailureScope,
	faultError,
	timeoutError,
	type UpstreamFault,
	unexpectedError,
} from "./errors.ts";

/**
 * The single retry layer for every adapter. The SDKs' own retries are switched off, because two
 * layers multiply the number of calls and the SDKs disagree on what `Retry-After: 0` means.
 *
 * `timeoutMs` bounds the whole request: every attempt and every wait between attempts.
 */

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 8_000;

export interface RetryPolicy {
	/** Extra attempts after the first one. */
	maxRetries: number;
	/** Whole-request time limit in milliseconds. */
	timeoutMs: number;
	/** First backoff step; each later step doubles it. */
	baseDelayMs: number;
	maxDelayMs: number;
	/** Jitter source in [0, 1). */
	random: () => number;
}

export interface Attempt {
	/** Aborts when the caller cancels or the time limit passes. */
	signal: AbortSignal;
	/** 0 for the first try. */
	index: number;
}

/** Wait before retry number `index + 1` when the provider gave no hint of its own. */
export function backoffDelayMs(
	index: number,
	policy: Pick<RetryPolicy, "baseDelayMs" | "maxDelayMs" | "random">,
): number {
	const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** index);
	// Jitter only shortens the wait, so the ceiling stays a ceiling.
	return Math.round(ceiling * (1 - 0.25 * policy.random()));
}

/**
 * Retries are for 429, 5xx and broken connections. A provider that says `x-should-retry: false`
 * is believed; nothing makes a 400, 401, 403 or 404 worth repeating.
 */
export function isRetryable(fault: UpstreamFault): boolean {
	if (fault.kind === "connection") return true;
	if (fault.kind !== "http" || fault.status === null) return false;
	if (fault.retryAllowed === false) return false;
	return fault.status === 429 || fault.status >= 500;
}

function cancellation(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	if (reason instanceof Error) return reason;
	return new DOMException("The request was cancelled by the caller.", "AbortError");
}

export interface RetryRun<T> {
	scope: FailureScope;
	policy: RetryPolicy;
	/** The caller's own signal. Cancelling it rejects with its abort reason, not an `AppError`. */
	callerSignal: AbortSignal | undefined;
	/** Reduces what the SDK threw to a fault, or null when it is not an upstream failure. */
	classify: (error: unknown) => UpstreamFault | null;
	run: (attempt: Attempt) => Promise<T>;
}

export async function runWithRetries<T>(options: RetryRun<T>): Promise<T> {
	const { scope, policy, callerSignal } = options;
	if (callerSignal?.aborted) throw cancellation(callerSignal);

	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), policy.timeoutMs);
	const signal =
		callerSignal === undefined ? deadline.signal : AbortSignal.any([callerSignal, deadline.signal]);
	const startedAt = performance.now();

	/** The two ways out that are not the provider's doing, checked before anything else. */
	const interruption = (attempts: number): Error | null => {
		if (callerSignal?.aborted) return cancellation(callerSignal);
		if (deadline.signal.aborted) return timeoutError(scope, policy.timeoutMs, attempts);
		return null;
	};

	try {
		for (let index = 0; ; index += 1) {
			const attempts = index + 1;
			const context = { attempts, timeoutMs: policy.timeoutMs };
			let fault: UpstreamFault;
			try {
				return await options.run({ signal, index });
			} catch (error) {
				const interrupted = interruption(attempts);
				if (interrupted !== null) throw interrupted;
				// An answer that arrived but cannot be used is final; asking again costs a second call.
				if (error instanceof AppError) throw error;
				const classified = options.classify(error);
				if (classified === null) throw unexpectedError(scope, error, attempts);
				fault = classified;
			}
			if (index >= policy.maxRetries || !isRetryable(fault)) {
				throw faultError(scope, fault, context);
			}
			const waitMs = fault.retryAfterMs ?? backoffDelayMs(index, policy);
			const remainingMs = policy.timeoutMs - (performance.now() - startedAt);
			// Waiting past the deadline would only turn a clear cause into a timeout.
			if (waitMs >= remainingMs) throw faultError(scope, fault, context);
			try {
				await sleep(waitMs, undefined, { signal });
			} catch {
				throw interruption(attempts) ?? timeoutError(scope, policy.timeoutMs, attempts);
			}
		}
	} finally {
		clearTimeout(timer);
	}
}
