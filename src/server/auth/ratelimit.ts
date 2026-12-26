import { AppError } from "../../shared/errors.ts";

export interface LoginLimiterOptions {
	/** Failed attempts one client may make inside the window. Default 5. */
	perClient?: number;
	/** Failed attempts all clients together may make inside the window. Default 100. */
	overall?: number;
	/** Default 15 minutes. */
	windowMs?: number;
}

/**
 * Slows passphrase guessing. Failures are counted per client address and for the installation as a
 * whole; once either count is reached, further attempts are refused until the oldest failure is
 * older than the window. Successful sign-ins are never counted and never blocked by their own
 * history, only by failures.
 *
 * Counts live in memory: a restart forgets them, which costs an attacker a restart they cannot
 * cause. Nothing here is a substitute for a long passphrase.
 */
export interface LoginLimiter {
	/** Throws `rate_limited` when this client must wait. Call before checking a secret. */
	check(client: string, nowMs: number): void;
	fail(client: string, nowMs: number): void;
	/** A correct sign-in clears the client's own failures. */
	succeed(client: string): void;
}

export function createLoginLimiter(options: LoginLimiterOptions = {}): LoginLimiter {
	const perClient = options.perClient ?? 5;
	const overall = options.overall ?? 100;
	const windowMs = options.windowMs ?? 15 * 60_000;
	const byClient = new Map<string, number[]>();
	let all: number[] = [];

	const fresh = (times: number[], nowMs: number) => times.filter((time) => nowMs - time < windowMs);

	function refuse(oldest: number, nowMs: number): never {
		const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
		throw new AppError("rate_limited", "Too many failed attempts. Try again later.", {
			details: { retryAfterSeconds },
		});
	}

	return {
		check(client, nowMs) {
			const own = fresh(byClient.get(client) ?? [], nowMs);
			if (own.length === 0) byClient.delete(client);
			else byClient.set(client, own);
			all = fresh(all, nowMs);
			const ownOldest = own[own.length - perClient];
			if (ownOldest !== undefined) refuse(ownOldest, nowMs);
			const allOldest = all[all.length - overall];
			if (allOldest !== undefined) refuse(allOldest, nowMs);
		},
		fail(client, nowMs) {
			const own = fresh(byClient.get(client) ?? [], nowMs);
			own.push(nowMs);
			byClient.set(client, own);
			all = fresh(all, nowMs);
			all.push(nowMs);
			// A flood of made-up client addresses must not grow the map without bound.
			if (byClient.size > 10_000) {
				for (const [key, times] of byClient) {
					if (fresh(times, nowMs).length === 0) byClient.delete(key);
				}
			}
		},
		succeed(client) {
			byClient.delete(client);
		},
	};
}
