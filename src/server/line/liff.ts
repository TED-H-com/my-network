import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { AppContext } from "../context.ts";
import type { Db } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";
import { conflict } from "../domain/line.ts";
import { readSetting, type StoredLine, writeSetting } from "../domain/settings.ts";
import { lineRequest } from "./transport.ts";

type Login = StoredLine["liff"];
export function activeLogin({ enabled, liff }: StoredLine) {
	return enabled && liff.enabled && liff.loginChannelId && liff.liffId ? liff : null;
}

interface Identity {
	loginChannelId: string;
	liffId: string;
	sub: string;
	name?: string;
}

export async function verifyIdentity(
	ctx: AppContext,
	{ loginChannelId, liffId }: Login,
	token: string,
): Promise<Identity | "line_refused" | "line_unavailable"> {
	const body = new URLSearchParams({ id_token: token, client_id: loginChannelId });
	try {
		const { sub, name, exp } = await lineRequest(
			ctx,
			"/oauth2/v2.1/verify",
			{ method: "POST", body },
			z.object({
				iss: z.literal("https://access.line.me"),
				aud: z.literal(loginChannelId),
				sub: z.string().regex(/^U[0-9a-f]{32}$/i),
				exp: z.int(),
				iat: z.int(),
				name: z.string().optional(),
			}),
		);
		if (exp * 1000 <= ctx.now().getTime()) return "line_refused";
		// Never forward the raw token, even if the upstream reflects it.
		if (sub.includes(token) || name?.includes(token)) return "line_unavailable";
		return { loginChannelId, liffId, sub, ...(name && { name }) };
	} catch (error) {
		if (!(error instanceof AppError)) throw error;
		return error.details?.status === 400 ? "line_refused" : "line_unavailable";
	}
}

function matches(login: Pick<Login, "loginChannelId" | "liffId"> | null, identity: Identity) {
	return (
		login !== null &&
		login.loginChannelId === identity.loginChannelId &&
		login.liffId === identity.liffId
	);
}

export async function linkedOwner(tx: Db, identity: Identity) {
	const login = activeLogin(await readSetting(tx, "line"));
	return matches(login, identity) && login?.userId === identity.sub;
}

export const pendingSeconds = 600;
interface Pending extends Identity {
	expires: number;
	tag: string;
}

function canLink(current: StoredLine, entry: Pending, now: number) {
	return (
		entry.expires > now && matches(activeLogin(current), entry) && current.liff.userId === null
	);
}

// In memory per app, at most 100 entries bounded by the transport's 64 KiB response limit.
// Only the latest sign-in for a subject on the same login channel and LIFF app can be used.
// Expired entries leave on the next sign-in or read, so no timer is needed.
export class PendingLinks {
	private entries = new Map<string, Pending>();

	add(identity: Identity, now: number) {
		for (const [id, entry] of this.entries) {
			if (entry.expires <= now || (entry.sub === identity.sub && matches(identity, entry)))
				this.entries.delete(id);
		}
		if (this.entries.size >= 100) return null;
		const id = randomUUID();
		this.entries.set(id, {
			...identity,
			expires: now + pendingSeconds * 1000,
			tag: randomUUID(),
		});
		return id;
	}

	get(id: string, current: StoredLine, now: number) {
		const entry = this.entries.get(id);
		if (entry && !canLink(current, entry, now)) this.entries.delete(id);
		return this.entries.get(id);
	}

	take(id: string) {
		const entry = this.entries.get(id);
		this.entries.delete(id);
		return entry;
	}
}

export async function setLink(ctx: AppContext, pending: Pending | null | undefined, tag?: string) {
	await writeTransaction(ctx.db, async (tx) => {
		const current = await readSetting(tx, "line");
		// null explicitly unlinks. A missing or spent cookie never unlinks.
		if (
			pending !== null &&
			(!pending || !canLink(current, pending, ctx.now().getTime()) || pending.tag !== tag)
		)
			conflict(ctx, current);
		await writeSetting(tx, ctx.now().toISOString(), "line", {
			...current,
			liff: { ...current.liff, userId: pending?.sub ?? null },
		});
	});
	ctx.events.publish({ type: "system" });
}
