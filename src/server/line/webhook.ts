import { createHash } from "node:crypto";
import { sql } from "kysely";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { createCard } from "../domain/cards.ts";
import { readSetting, type StoredLine, writeSetting } from "../domain/settings.ts";
import { checkPictureFormat } from "../imaging/normalize.ts";
import { isRetryable, type JobHandler } from "../jobs/worker.ts";
import { decryptSecret } from "../secrets.ts";
import type { Credentials } from "./token.ts";
import { lineContent, lineRequest } from "./transport.ts";
import { digest, pictureJob } from "./webhook-state.ts";

export { pictureJob };

function storedCredentials(ctx: AppContext, line: StoredLine): Credentials | null {
	if (!line.channelId || !line.channelSecretEncrypted) return null;
	try {
		const channelSecret = decryptSecret(ctx.masterKey, line.channelSecretEncrypted);
		return channelSecret ? { channelId: line.channelId, channelSecret } : null;
	} catch {
		return null;
	}
}

export function credentials(ctx: AppContext, line: StoredLine) {
	return line.enabled && line.webhook.enabled ? storedCredentials(ctx, line) : null;
}

export function issueCode(ctx: AppContext) {
	return ctx.lineWebhook.transaction(ctx, async (tx, link) => {
		const line = await readSetting(tx, "line");
		if (!storedCredentials(ctx, line))
			throw new AppError("not_configured", "Enter a LINE channel ID and secret.", {
				details: { reason: "line_credentials" },
			});
		return link.issue(ctx, line.channelId);
	});
}

export async function unlink(ctx: AppContext) {
	await ctx.lineWebhook.transaction(ctx, async (tx, link) => {
		const line = await readSetting(tx, "line");
		link.clear();
		if (line.webhook.userId)
			await writeSetting(tx, ctx.now().toISOString(), "line", {
				...line,
				webhook: { ...line.webhook, userId: null },
			});
	});
	ctx.events.publish({ type: "system" });
}

const messages = {
	en: {
		linked: "Your LINE account is linked to My Network.",
		prompt: "Send a photo of a business card.",
		full: "Please try again later.",
		deleted: "Already handled.",
		partial: (k: number, n: number) => `Saved ${k} of ${n} pictures. Please check My Network.`,
		received: (n: number) =>
			n === 1
				? "Received 1 picture. It is waiting in My Network."
				: `Received ${n} pictures. They are waiting in My Network.`,
	},
	"zh-TW": {
		linked: "你的 LINE 帳號已連結到「我的人脈」。",
		prompt: "請傳送名片照片。",
		full: "請稍後再試。",
		deleted: "已經處理過了。",
		partial: (k: number, n: number) => `共 ${n} 張照片，已儲存 ${k} 張，請到「我的人脈」查看。`,
		received: (n: number) => `已收到 ${n} 張照片，請到「我的人脈」查看。`,
	},
};
export type Reply = "linked" | "prompt" | "full" | "deleted" | { saved: number; total: number };

export async function reply(
	ctx: AppContext,
	auth: Credentials,
	replyToken: string,
	kind: Reply,
	sender?: string,
	encrypted = false,
) {
	try {
		const tokenValue = encrypted ? decryptSecret(ctx.masterKey, replyToken) : replyToken;
		const { language } = await readSetting(ctx.db, "preferences");
		const words = messages[language];
		const text =
			typeof kind === "string"
				? words[kind]
				: kind.saved === kind.total
					? words.received(kind.total)
					: words.partial(kind.saved, kind.total);
		await ctx.lineTokens.authorized(ctx, auth, async (token) => {
			// A token refresh can itself take time. Check again immediately before POST.
			if (sender && !(await boundCredentials(ctx, ctx.db, sender))) return;
			await lineRequest(
				ctx,
				"/v2/bot/message/reply",
				{
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					body: JSON.stringify({ replyToken: tokenValue, messages: [{ type: "text", text }] }),
				},
				z.object({}),
			);
		});
	} catch {
		ctx.lineWebhook.record("reply_failed");
	}
}

export function captureKey(channelId: string, messageId: string) {
	const hash = createHash("sha256").update(
		JSON.stringify(["line", "capture", channelId, messageId]),
	);
	return `line:${hash.digest("hex")}`;
}

export const picturePayload = z.object({
	type: z.enum(["image", "file"]),
	messageId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
	fileSize: z.int().nonnegative().nullable(),
	timestamp: z.int(),
	binding: z.string(),
	replyTokenEncrypted: z.string().nullable(),
	count: z.int().positive(),
	setKey: z.string().optional(),
	clientKey: z.string().optional(),
	known: z.array(z.string()).optional(),
});
export type Picture = z.infer<typeof picturePayload>;

export function binding(ctx: AppContext, channelId: string, userId: string) {
	return digest(ctx, "sender", channelId, userId).toString("hex");
}

async function boundCredentials(ctx: AppContext, db: Queryable, sender: string) {
	const line = await readSetting(db, "line");
	if (binding(ctx, line.channelId, line.webhook.userId ?? "") !== sender) return null;
	return credentials(ctx, line);
}

// Job rows survive separate deliveries and restarts. Count live cards, not
// attempts, so repeated messages, failed jobs and deletions cannot inflate k.
async function savedMembers(ctx: AppContext, picture: Picture, setKey: string) {
	const payload = ctx.dialect === "postgres" ? sql`payload_json::json` : sql`payload_json`;
	const members = ctx.db
		.selectFrom("job")
		.select(sql<string>`${payload} ->> 'clientKey'`.as("key"))
		.where("kind", "=", pictureJob)
		.where(sql<string>`${payload} ->> 'setKey'`, "=", setKey);
	// The saved snapshot covers restart. A known member may also have
	// arrived after this job was queued, even in the same delivery.
	const known = [...(picture.known ?? []), ...ctx.lineWebhook.knownMembers(setKey)];
	const row = await ctx.db
		.selectFrom("card")
		.select((eb) => eb.fn.countAll<number>().as("saved"))
		.where((eb) =>
			eb.or([eb("client_key", "in", members), eb("client_key", "in", [null, ...known])]),
		)
		.executeTakeFirstOrThrow();
	return Math.min(Number(row.saved), picture.count);
}

async function receipt(ctx: AppContext, picture: Picture, deleted = false) {
	if (!picture.replyTokenEncrypted) return;
	try {
		const auth = await boundCredentials(ctx, ctx.db, picture.binding);
		if (!auth) return;
		const saved = picture.setKey ? await savedMembers(ctx, picture, picture.setKey) : 1;
		if (!saved) return;
		await reply(
			ctx,
			auth,
			picture.replyTokenEncrypted,
			deleted ? "deleted" : { saved, total: picture.count },
			picture.binding,
			true,
		);
	} catch {
		ctx.lineWebhook.record("reply_failed");
	}
}

async function receivePicture(ctx: AppContext, picture: Picture, signal: AbortSignal) {
	const auth = await boundCredentials(ctx, ctx.db, picture.binding);
	if (!auth) return ctx.lineWebhook.record("disabled");
	const front = await ctx.lineTokens.authorized(ctx, auth, (token) =>
		lineContent(ctx, picture.messageId, token),
	);
	signal.throwIfAborted();
	await checkPictureFormat(front);
	const clientKey = captureKey(auth.channelId, picture.messageId);
	try {
		const card = await createCard(ctx, { front, clientKey }, "LINE", async (tx) => {
			if (!(await boundCredentials(ctx, tx, picture.binding)))
				throw new AppError("conflict", "LINE receiver changed", {
					details: { reason: "line_changed" },
				});
		});
		ctx.lineWebhook.record(card.created ? "created" : "duplicate");
		if (!card.created && !picture.setKey) return;
	} catch (error) {
		if (error instanceof AppError && error.details?.reason === "line_changed")
			return ctx.lineWebhook.record("disabled");
		if (!(error instanceof AppError && error.details?.reason === "capture_deleted")) throw error;
		ctx.lineWebhook.record("capture_deleted");
		return receipt(ctx, picture, true);
	}
	await receipt(ctx, picture);
}

export function pictureHandler(ctx: AppContext): JobHandler {
	return async (payload, run) => {
		let picture: Picture | undefined;
		try {
			picture = picturePayload.parse(payload);
			await receivePicture(ctx, picture, run.signal);
		} catch (error) {
			run.signal.throwIfAborted();
			const retry = isRetryable(error);
			if (picture?.setKey && (!retry || run.attempt >= run.maxAttempts))
				await receipt(ctx, picture);
			// The worker logs its exception and persists its message. Drop upstream data and causes.
			throw new AppError(retry ? "internal" : "bad_request", "line_picture_failed");
		}
	};
}
