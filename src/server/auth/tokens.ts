import { randomBytes } from "node:crypto";
import { AppError, badRequest, notFound } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { ApiTokenTable, Queryable } from "../db/schema.ts";
import { restoreInProgress } from "../jobs/maintenance.ts";
import { hashToken } from "./sessions.ts";

/**
 * API tokens let another program (an AI assistant over MCP, a script, the CLI against a remote
 * server) use the contact database without the passphrase. A token is shown once, when created;
 * only its SHA-256 is stored. A read token can update only its own last-used time.
 */
export type TokenScope = ApiTokenTable["scope"];

export interface ApiTokenView {
	id: string;
	name: string;
	/** `mn_` plus eight characters: enough to tell tokens apart, useless for signing in. */
	prefix: string;
	scope: TokenScope;
	createdAt: string;
	lastUsedAt: string | null;
	revokedAt: string | null;
}

const TOKEN_PATTERN = /^mn_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
/** `last_used_at` is written at most this often. */
const TOUCH_EVERY_MS = 60_000;

function toView(row: ApiTokenTable): ApiTokenView {
	return {
		id: row.id,
		name: row.name,
		prefix: row.token_prefix,
		scope: row.scope,
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at,
		revokedAt: row.revoked_at,
	};
}

export async function createApiToken(
	db: Queryable,
	at: string,
	input: { name: string; scope: TokenScope },
): Promise<{ token: string; view: ApiTokenView }> {
	const name = input.name.trim();
	if (name === "") throw badRequest("Give the token a name, so you know later what uses it");
	if (name.length > 80) throw badRequest("The token name is too long");
	const prefix = `mn_${randomBytes(4).toString("hex")}`;
	const token = `${prefix}_${randomBytes(32).toString("base64url")}`;
	const row: ApiTokenTable = {
		id: newId(),
		name,
		token_hash: hashToken(token),
		token_prefix: prefix,
		scope: input.scope,
		created_at: at,
		last_used_at: null,
		revoked_at: null,
	};
	await db.insertInto("api_token").values(row).execute();
	return { token, view: toView(row) };
}

export async function listApiTokens(db: Queryable): Promise<ApiTokenView[]> {
	const rows = await db
		.selectFrom("api_token")
		.selectAll()
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.execute();
	return rows.map(toView);
}

/** Revoked tokens stay listed, so the owner can see what was once allowed in. */
export async function revokeApiToken(db: Queryable, at: string, id: string): Promise<ApiTokenView> {
	const row = await db.selectFrom("api_token").selectAll().where("id", "=", id).executeTakeFirst();
	if (row === undefined) throw notFound("API token", id);
	if (row.revoked_at !== null) return toView(row);
	await db.updateTable("api_token").set({ revoked_at: at }).where("id", "=", id).execute();
	return toView({ ...row, revoked_at: at });
}

/** Removes a revoked token from the list for good. A live token must be revoked first. */
export async function deleteApiToken(db: Queryable, id: string): Promise<void> {
	const row = await db
		.selectFrom("api_token")
		.select(["id", "revoked_at"])
		.where("id", "=", id)
		.executeTakeFirst();
	if (row === undefined) throw notFound("API token", id);
	if (row.revoked_at === null) {
		throw new AppError("conflict", "Revoke the token before removing it from the list");
	}
	await db.deleteFrom("api_token").where("id", "=", id).execute();
}

/** The live token a bearer string belongs to, or null. */
export async function findApiToken(
	db: Queryable,
	at: string,
	token: string,
): Promise<ApiTokenView | null> {
	if (!TOKEN_PATTERN.test(token)) return null;
	const row = await db
		.selectFrom("api_token")
		.selectAll()
		.where("token_hash", "=", hashToken(token))
		.executeTakeFirst();
	if (row === undefined || row.revoked_at !== null) return null;
	if (
		row.last_used_at === null ||
		Date.parse(at) - Date.parse(row.last_used_at) >= TOUCH_EVERY_MS
	) {
		const saved = await db
			.updateTable("api_token")
			.set({ last_used_at: at })
			.where("id", "=", row.id)
			.where((eb) => eb.not(eb.exists(restoreInProgress(db))))
			.executeTakeFirst();
		if (!saved.numUpdatedRows) return toView(row);
		return toView({ ...row, last_used_at: at });
	}
	return toView(row);
}
