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
 * Each admitted attempt counts against both limits until it finishes. A failure keeps its
 * place for the window. Success clears the client's failures but leaves the overall history.
 *
 * Counts live in memory: a restart forgets them, which costs an attacker a restart they cannot
 * cause. Nothing here is a substitute for a long passphrase.
 */
export interface LoginLimiter {
	/** Reserves one attempt or throws `rate_limited`. Finish with fail, succeed or release. */
	check(client: string, nowMs: number): void;
	fail(client: string, nowMs: number): void;
	/** A correct sign-in clears the client's own failures. */
	succeed(client: string): void;
	/** Cancel an attempt without changing failure history. */
	release(client: string): void;
}

export function createLoginLimiter(options: LoginLimiterOptions = {}): LoginLimiter {
	const perClient = options.perClient ?? 5;
	const overall = options.overall ?? 100;
	const windowMs = options.windowMs ?? 15 * 60_000;
	const byClient = new Map<string, number[]>();
	let all: number[] = [];
	const pending = new Map<string, number>();
	let totalPending = 0;

	function release(client: string) {
		const count = pending.get(client);
		if (count === undefined) return;
		if (count === 1) pending.delete(client);
		else pending.set(client, count - 1);
		totalPending--;
	}

	const fresh = (times: number[], nowMs: number) => times.filter((time) => nowMs - time < windowMs);

	function refuse(oldest: number | undefined, nowMs: number): never {
		const retryAfterSeconds =
			oldest === undefined ? 3 : Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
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
			const count = pending.get(client) ?? 0;
			if (own.length + count >= perClient) refuse(count ? undefined : own[0], nowMs);
			if (all.length + totalPending >= overall) refuse(totalPending ? undefined : all[0], nowMs);
			pending.set(client, count + 1);
			totalPending++;
		},
		release,
		fail(client, nowMs) {
			release(client);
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
			release(client);
			byClient.delete(client);
		},
	};
}
