import { createHash, randomBytes } from "node:crypto";
import type { Queryable } from "../db/schema.ts";
import { restoreInProgress } from "../jobs/maintenance.ts";

/** A session ends after this long without a request … */
export const SESSION_IDLE_MS = 30 * 86_400_000;
/** … and in any case this long after signing in. */
export const SESSION_MAX_MS = 90 * 86_400_000;
/** `last_seen_at` is written at most this often, so reading pages does not write on every request. */
const TOUCH_EVERY_MS = 10 * 60_000;

export const SESSION_COOKIE = "mn_session";

export function hashToken(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

export interface SessionView {
	/** Stable handle for "sign this device out"; the hash of the token, never the token. */
	id: string;
	createdAt: string;
	lastSeenAt: string;
	expiresAt: string;
	userAgent: string;
}

const plus = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();
const earlier = (a: string, b: string): string => (a < b ? a : b);

/**
 * Starts a session. Only the SHA-256 of the token is stored, so a copy of the database does not
 * let anyone in; the token itself exists in the browser's cookie alone.
 */
export async function createSession(
	db: Queryable,
	at: string,
	userAgent: string,
): Promise<{ token: string; session: SessionView }> {
	const token = randomBytes(32).toString("base64url");
	const session: SessionView = {
		id: hashToken(token),
		createdAt: at,
		lastSeenAt: at,
		expiresAt: earlier(plus(at, SESSION_IDLE_MS), plus(at, SESSION_MAX_MS)),
		userAgent: userAgent.slice(0, 300),
	};
	await db
		.insertInto("session")
		.values({
			id_hash: session.id,
			created_at: session.createdAt,
			last_seen_at: session.lastSeenAt,
			expires_at: session.expiresAt,
			user_agent: session.userAgent,
		})
		.execute();
	return { token, session };
}

/**
 * The live session a token belongs to, or null. Using a session pushes its idle deadline out,
 * never beyond the absolute limit.
 */
export async function findSession(
	db: Queryable,
	at: string,
	token: string,
): Promise<SessionView | null> {
	if (token.length < 20 || token.length > 200) return null;
	const id = hashToken(token);
	const row = await db
		.selectFrom("session")
		.selectAll()
		.where("id_hash", "=", id)
		.executeTakeFirst();
	if (row === undefined) return null;
	if (row.expires_at <= at) {
		await db
			.deleteFrom("session")
			.where("id_hash", "=", id)
			.where((eb) => eb.not(eb.exists(restoreInProgress(db))))
			.execute();
		return null;
	}
	let { last_seen_at: lastSeenAt, expires_at: expiresAt } = row;
	if (Date.parse(at) - Date.parse(lastSeenAt) >= TOUCH_EVERY_MS) {
		lastSeenAt = at;
		expiresAt = earlier(plus(at, SESSION_IDLE_MS), plus(row.created_at, SESSION_MAX_MS));
		const saved = await db
			.updateTable("session")
			.set({ last_seen_at: lastSeenAt, expires_at: expiresAt })
			.where("id_hash", "=", id)
			.where((eb) => eb.not(eb.exists(restoreInProgress(db))))
			.executeTakeFirst();
		if (!saved.numUpdatedRows) {
			lastSeenAt = row.last_seen_at;
			expiresAt = row.expires_at;
		}
	}
	return { id, createdAt: row.created_at, lastSeenAt, expiresAt, userAgent: row.user_agent };
}

export async function listSessions(db: Queryable, at: string): Promise<SessionView[]> {
	const rows = await db
		.selectFrom("session")
		.selectAll()
		.where("expires_at", ">", at)
		.orderBy("last_seen_at", "desc")
		.orderBy("id_hash")
		.execute();
	return rows.map((row) => ({
		id: row.id_hash,
		createdAt: row.created_at,
		lastSeenAt: row.last_seen_at,
		expiresAt: row.expires_at,
		userAgent: row.user_agent,
	}));
}

export async function deleteSession(db: Queryable, id: string): Promise<boolean> {
	const result = await db.deleteFrom("session").where("id_hash", "=", id).executeTakeFirst();
	return Number(result.numDeletedRows) > 0;
}

/** Signs out every device, or every device but one. Returns how many sessions ended. */
export async function deleteSessions(db: Queryable, except?: string): Promise<number> {
	let query = db.deleteFrom("session");
	if (except !== undefined) query = query.where("id_hash", "<>", except);
	return Number((await query.executeTakeFirst()).numDeletedRows);
}

export async function pruneSessions(db: Queryable, at: string): Promise<number> {
	const result = await db.deleteFrom("session").where("expires_at", "<=", at).executeTakeFirst();
	return Number(result.numDeletedRows);
}
