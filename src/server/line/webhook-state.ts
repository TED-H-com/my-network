import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";

export const pictureJob = "line.picture";
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// The context holds this state, so the state names what it reads from the runtime
// and does not import the context type.
interface Runtime {
	db: Db;
	masterKey: Buffer;
	now(): Date;
}

export function digest(ctx: Runtime, purpose: string, ...parts: string[]) {
	return createHmac("sha256", ctx.masterKey)
		.update(JSON.stringify(["line", purpose, ...parts]))
		.digest();
}

interface Pending {
	channelId: string;
	hash: Buffer;
	expires: number;
	attempts: Set<string>;
}

type Outcome =
	| "busy"
	| "oversize"
	| "unsigned"
	| "invalid"
	| "destination"
	| "verified"
	| "ignored"
	| "linked"
	| "prompt"
	| "file_too_large"
	| "full"
	| "queued"
	| "duplicate"
	| "disabled"
	| "created"
	| "capture_deleted"
	| "failed"
	| "reply_failed"
	| "unavailable";

// A private copy for one writer. Event IDs are digested and the twentieth
// distinct wrong event discards the entire set. Retain just the last link.
export class DeliveryState {
	pending: Pending | null = null;
	linkedEvent: string | null = null;
	// A known card may have no job here after a move. Carry at most one
	// batch worth of these associations across deliveries until the last
	// member can persist the matching keys with its receipt token.
	private known: { setKey: string; clientKey: string }[] = [];

	remember(setKey: string, clientKey: string) {
		this.known = [...this.known, { setKey, clientKey }].slice(-100);
	}

	knownMembers(setKey: string) {
		return this.known.filter((m) => m.setKey === setKey).map((m) => m.clientKey);
	}

	copy() {
		const next = new DeliveryState();
		next.linkedEvent = this.linkedEvent;
		next.known = this.known;
		if (this.pending) next.pending = { ...this.pending, attempts: new Set(this.pending.attempts) };
		return next;
	}

	issue(ctx: Runtime, channelId: string) {
		const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
		const expires = ctx.now().getTime() + 600_000;
		this.pending = { channelId, expires, attempts: new Set(), hash: digest(ctx, "code", code) };
		return { code, expiresAt: new Date(expires).toISOString() };
	}

	clear() {
		this.pending = null;
	}

	current(ctx: Runtime) {
		if (this.pending && ctx.now().getTime() >= this.pending.expires) this.clear();
		return this.pending;
	}

	// Called only while holding the same writer lock as the setting update.
	consume(ctx: Runtime, channelId: string, text: string, eventId: string) {
		const id = digest(ctx, "event", channelId, eventId).toString("hex");
		if (this.linkedEvent === id) return "duplicate";
		const pending = this.current(ctx);
		if (!pending) return null;
		if (pending.attempts.has(id)) return "duplicate";
		const match = /^[a-z0-9]{4}-?[a-z0-9]{4}$/i.exec(text.trim());
		if (
			match &&
			channelId === pending.channelId &&
			timingSafeEqual(pending.hash, digest(ctx, "code", match[0].replace("-", "").toUpperCase()))
		) {
			this.clear();
			this.linkedEvent = id;
			return "linked";
		}
		pending.attempts.add(id);
		if (pending.attempts.size >= 20) this.clear();
		return null;
	}
}

export class WebhookState {
	private committed = new DeliveryState();
	private writers = Promise.resolve();
	private readonly sending = new Set<Promise<unknown>>();
	private counts: Partial<Record<Outcome, number>> = {};
	private lastOutcome: Outcome | null = null;
	lastSignedAt: string | null = null;
	active = 0;
	private readonly since: string;
	constructor(since: string) {
		this.since = since;
	}

	// Acknowledgements do not wait for the Messaging API. Keep the delivery
	// slot until its best-effort replies finish, including during shutdown.
	get busy() {
		return this.active + this.sending.size >= 4;
	}

	send(batch: Promise<unknown>) {
		this.sending.add(batch);
		void batch.finally(() => this.sending.delete(batch));
	}

	async idle() {
		await Promise.all(this.sending);
	}

	record(outcome: Outcome) {
		this.counts[outcome] = (this.counts[outcome] ?? 0) + 1;
		this.lastOutcome = outcome;
	}

	knownMembers(setKey: string) {
		return this.committed.knownMembers(setKey);
	}

	jobFailed(kind: string) {
		if (kind === pictureJob) this.record("failed");
	}

	// Keep the next local writer out until commit *and* publication. Merge only
	// this batch's outcomes so concurrent busy/reply/worker counts survive.
	transaction<T>(
		ctx: Runtime,
		work: (tx: Db, link: DeliveryState, record: (outcome: Outcome) => void) => Promise<T>,
	) {
		const result = this.writers.then(async () => {
			const link = this.committed.copy();
			const outcomes: Outcome[] = [];
			const value = await writeTransaction(ctx.db, (tx) =>
				work(tx, link, (outcome) => {
					outcomes.push(outcome);
				}),
			);
			this.committed = link;
			for (const outcome of outcomes) this.record(outcome);
			return value;
		});
		this.writers = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	status(ctx: Runtime) {
		const pending = this.committed.current(ctx);
		return {
			since: this.since,
			lastSignedAt: this.lastSignedAt,
			counts: { ...this.counts },
			lastOutcome: this.lastOutcome,
			linkCodeWaiting: !!pending,
			linkCodeExpiresAt: pending ? new Date(pending.expires).toISOString() : null,
		};
	}
}
