import { AppError } from "../../shared/errors.ts";

export interface LoginLimiterOptions {
	/** Failures per address without a recognised device. Default 5. */
	perClient?: number;
	/** Failures across all unrecognised clients. Default 100. */
	overall?: number;
	/** Failures per signed device cookie, independent of address. Default 10. */
	perDevice?: number;
	/** Default 15 minutes. */
	windowMs?: number;
}

interface AttemptLimits {
	/** Reserves one attempt or throws `rate_limited`. Finish with fail, succeed or release. */
	check(key: string, nowMs: number): void;
	fail(key: string, nowMs: number): void;
	/** A correct sign-in clears only this key's failures. */
	succeed(key: string): void;
	/** Cancel an attempt without changing failure history. */
	release(key: string): void;
}

/** Unknown clients use the address and overall limits. Recognised devices use only `devices`. */
export interface LoginLimiter extends AttemptLimits {
	devices: AttemptLimits;
}

export function createLoginLimiter(options: LoginLimiterOptions = {}): LoginLimiter {
	const windowMs = options.windowMs ?? 15 * 60_000;
	return {
		...attemptLimits(windowMs, options.perClient ?? 5, options.overall ?? 100),
		devices: attemptLimits(windowMs, options.perDevice ?? 10),
	};
}

const MAX_BUCKETS = 10_000;
interface Bucket {
	failures: number[];
	pending: number;
}

/** In-memory sliding windows. A pending attempt occupies its slot until it finishes. */
function attemptLimits(windowMs: number, limit: number, overall?: number): AttemptLimits {
	const buckets = new Map<string, Bucket>();
	const all: Bucket = { failures: [], pending: 0 };

	function prune(bucket: Bucket, nowMs: number) {
		bucket.failures = bucket.failures.filter((time) => nowMs - time < windowMs);
	}

	function refuse(oldest: number | undefined, nowMs: number): never {
		const retryAfterSeconds =
			oldest === undefined ? 3 : Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
		throw new AppError("rate_limited", "Too many failed attempts. Try again later.", {
			details: { retryAfterSeconds },
		});
	}

	function checkLimit(bucket: Bucket, max: number, nowMs: number) {
		prune(bucket, nowMs);
		if (bucket.failures.length + bucket.pending >= max) {
			refuse(bucket.pending ? undefined : bucket.failures[0], nowMs);
		}
	}

	function bucketFor(key: string, nowMs: number): Bucket {
		const found = buckets.get(key);
		if (found) return found;
		if (buckets.size >= MAX_BUCKETS) {
			for (const [id, bucket] of buckets) {
				if (bucket.pending === 0 && nowMs - (bucket.failures.at(-1) ?? 0) >= windowMs) {
					buckets.delete(id);
				}
			}
			// Never evict a live lock or an in-flight reservation to make room.
			if (buckets.size >= MAX_BUCKETS) refuse(undefined, nowMs);
		}
		const bucket = { failures: [], pending: 0 };
		buckets.set(key, bucket);
		return bucket;
	}

	function release(key: string) {
		const bucket = buckets.get(key);
		if (!bucket?.pending) return;
		bucket.pending--;
		if (overall !== undefined) all.pending--;
		if (!bucket.pending && !bucket.failures.length) buckets.delete(key);
	}

	return {
		check(key, nowMs) {
			if (overall !== undefined) checkLimit(all, overall, nowMs);
			const bucket = bucketFor(key, nowMs);
			checkLimit(bucket, limit, nowMs);
			bucket.pending++;
			if (overall !== undefined) all.pending++;
		},
		release,
		fail(key, nowMs) {
			const bucket = bucketFor(key, nowMs);
			prune(bucket, nowMs);
			bucket.failures.push(nowMs);
			if (overall !== undefined) {
				prune(all, nowMs);
				all.failures.push(nowMs);
			}
			release(key);
		},
		succeed(key) {
			const bucket = buckets.get(key);
			if (!bucket) return;
			bucket.failures = [];
			if (bucket.pending === 0) buckets.delete(key);
			else release(key);
		},
	};
}
