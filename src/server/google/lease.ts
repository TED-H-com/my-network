import { AsyncLocalStorage } from "node:async_hooks";
import { expressionBuilder } from "kysely";
import { AppError } from "../../shared/errors.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import type { Database, Queryable } from "../db/schema.ts";

const key = "google_busy";
const staleMs = 45_000;
const stopMs = 30_000;

export function googleBusy() {
	return new AppError("busy", googleBusyMessage, { details: { reason: key } });
}

interface GoogleLease {
	held: ReturnType<typeof held>;
	owns(tx: Queryable): Promise<boolean>;
	verify(tx: Queryable): Promise<void>;
	signal: AbortSignal;
	check(): void;
	beforeMutation(): Promise<void>;
}

const leases = new AsyncLocalStorage<GoogleLease>();

export function currentGoogleLease() {
	return leases.getStore();
}

async function acquire(db: Queryable, owner: string, now: Date) {
	const values = { value_json: owner, updated_at: now.toISOString() };
	const acquired = await db
		.insertInto("auth_secret")
		.values({ key, ...values })
		.onConflict((c) =>
			c
				.column("key")
				.doUpdateSet(values)
				.where("auth_secret.updated_at", "<", new Date(now.getTime() - staleMs).toISOString()),
		)
		.executeTakeFirst();
	if (!acquired.numInsertedOrUpdatedRows) throw googleBusy();
}

function held(owner: string) {
	const eb = expressionBuilder<Database>();
	return eb.exists(
		eb
			.selectFrom("auth_secret")
			.select("key")
			.where("key", "=", key)
			.where("value_json", "=", owner),
	);
}

// Undo and erasure only do local work. Claim the same lease inside their writer
// transaction. The insert/update and deletion become visible together at commit,
// so a competing acquisition cannot slip in, even during a long erasure.
export async function reserveGoogleUntilCommit(tx: Queryable, now: Date) {
	const owner = newId();
	await acquire(tx, owner, now);
	await tx
		.deleteFrom("auth_secret")
		.where("key", "=", key)
		.where("value_json", "=", owner)
		.execute();
}

// The queue deduplicates sends. This lease also excludes review writes and credential changes
// from other processes. Do not hold a database transaction over a network round trip.
export async function exclusiveGoogle<T>(ctx: AppContext, work: () => Promise<T>) {
	const owner = newId();
	const now = ctx.now();
	// Other processes compare against the stored time, so count from before each write.
	const started = performance.now();
	await acquire(ctx.db, owner, now);

	const abort = new AbortController();
	const { signal } = abort;
	const lose = () => abort.abort(googleBusy());
	let renewedAt = started;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	// Expire even if the database never answers. Also check elapsed time synchronously:
	// after a stall a request or a late renewal can resume before the timer runs.
	function extend(from: number) {
		renewedAt = from;
		clearTimeout(expiry);
		expiry = setTimeout(lose, Math.max(0, from + stopMs - performance.now())).unref();
	}
	extend(started);
	function check() {
		if (performance.now() - renewedAt >= stopMs) lose();
		signal.throwIfAborted();
	}

	// The database can already have handed the lease to another process
	// before this one's heartbeat or deadline callback gets a turn.
	async function owns(tx: Queryable) {
		if ((await tx.selectNoFrom(held(owner).as("held")).executeTakeFirstOrThrow()).held) return true;
		lose();
		return false;
	}
	async function verify(tx: Queryable) {
		await owns(tx);
		check();
	}

	async function renew() {
		check();
		const sent = performance.now();
		const result = await ctx.db
			.updateTable("auth_secret")
			.set({ updated_at: ctx.now().toISOString() })
			.where("key", "=", key)
			.where("value_json", "=", owner)
			.executeTakeFirst();
		if (!result.numUpdatedRows) lose();
		check();
		extend(sent);
	}

	function warn() {
		ctx.log.warn("Google lease renewal failed");
	}
	const heartbeat = setInterval(() => {
		if (!signal.aborted) void renew().catch(warn);
	}, 10_000).unref();

	async function beforeMutation() {
		try {
			await renew();
		} catch {
			// A missed heartbeat can recover. A write needs positive proof of ownership now.
			warn();
			lose();
			throw signal.reason;
		}
	}

	// Work that finished has recorded what it did. Report its result even if the lease ran out.
	try {
		return await leases.run(
			{ held: held(owner), owns, verify, signal, check, beforeMutation },
			work,
		);
	} finally {
		clearInterval(heartbeat);
		clearTimeout(expiry);
		try {
			await ctx.db
				.deleteFrom("auth_secret")
				.where("key", "=", key)
				.where("value_json", "=", owner)
				.execute();
		} catch {
			ctx.log.warn("Google lease release failed");
		}
	}
}
