import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { lookupCapture } from "../domain/cards.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { enqueueJob } from "../jobs/queue.ts";
import { encryptSecret } from "../secrets.ts";
import type { Credentials } from "./token.ts";
import {
	binding,
	captureKey,
	credentials,
	type Picture,
	pictureJob,
	picturePayload,
	type Reply,
	reply,
} from "./webhook.ts";
import { type DeliveryState, digest } from "./webhook-state.ts";

const messageSchema = z
	.object({
		type: z.string().min(1),
		id: picturePayload.shape.messageId,
		text: z.string().optional(),
		fileName: z.string().optional(),
		fileSize: z.int().nonnegative().optional(),
		contentProvider: z.object({ type: z.string() }).optional(),
		imageSet: z
			.object({
				id: z.string().min(1),
				index: z.int().positive().optional(),
				total: z.int().positive().optional(),
			})
			.optional(),
	})
	.refine((m) => {
		switch (m.type) {
			case "text":
				return m.text !== undefined;
			case "image":
				return !!m.contentProvider;
			case "file":
				return m.fileSize !== undefined && m.fileName !== undefined;
			default:
				return true;
		}
	});
const eventSchema = z
	.object({
		type: z.string().min(1),
		timestamp: z.int(),
		mode: z.enum(["active", "standby"]),
		webhookEventId: z.string().min(1),
		deliveryContext: z.object({ isRedelivery: z.boolean() }),
		source: z.object({ type: z.string(), userId: z.string().min(1).optional() }).optional(),
		replyToken: z.string().min(1).optional(),
		message: messageSchema.optional(),
	})
	.refine((e) => e.type !== "message" || !!e.message);
type Event = z.infer<typeof eventSchema>;
const deliverySchema = z.object({
	destination: z.string().min(1),
	events: z
		.custom<unknown[]>((v) => Array.isArray(v) && v.length <= 100)
		.pipe(z.array(eventSchema)),
});

export function signed(bytes: Buffer, header: string | null, auth: Credentials) {
	if (!header) return false;
	const value = Buffer.from(header, "base64");
	if (value.length !== 32 || value.toString("base64") !== header) return false;
	return timingSafeEqual(value, createHmac("sha256", auth.channelSecret).update(bytes).digest());
}

function decode(bytes: Buffer) {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return deliverySchema.safeParse(JSON.parse(text)).data;
	} catch {
		return undefined;
	}
}

// Under the installation writer lock, only this batch can add new keys.
// This is the only producer and it stops at 50 queued + running rows.
// Claiming or retrying never increases that sum. Read it once per batch.
async function pictureQueue(
	ctx: AppContext,
	tx: Queryable,
	channelId: string,
	stage: DeliveryState,
) {
	const rows = await tx
		.selectFrom("job")
		.select(["dedupe_key", "payload_json"])
		.where("kind", "=", pictureJob)
		.where("status", "in", ["queued", "running"])
		.execute();
	const active = new Set(rows.map((row) => row.dedupe_key));
	// Different event IDs can refer to the same last member. Only one
	// active job may hold its set's receipt.
	const receipts = new Set<string>();
	for (const row of rows) {
		const picture = JSON.parse(row.payload_json) as Picture;
		if (picture.replyTokenEncrypted && picture.setKey) receipts.add(picture.setKey);
	}
	return async function enqueue(
		userId: string,
		event: Event,
		message: z.infer<typeof messageSchema>,
		type: Picture["type"],
	) {
		const { imageSet, fileSize } = message;
		// Only a file message states a size.
		if ((fileSize ?? 0) > ctx.config.maxUploadBytes) return "file_too_large" as const;
		const clientKey = captureKey(channelId, message.id);
		const setKey = imageSet && digest(ctx, "set", channelId, userId, imageSet.id).toString("hex");
		const existing = await lookupCapture(tx, clientKey);
		if (existing) {
			if (existing.id === null) return "capture_deleted" as const;
			if (setKey) stage.remember(setKey, clientKey);
			return "duplicate" as const;
		}
		const dedupeKey = `${pictureJob}:${digest(ctx, "event", channelId, event.webhookEventId).toString("hex")}`;
		if (active.has(dedupeKey)) return "duplicate" as const;
		if (active.size >= 50) return "full" as const;
		active.add(dedupeKey);
		const last = !imageSet || (imageSet.index !== undefined && imageSet.index === imageSet.total);
		const sendReceipt = last && !receipts.has(setKey ?? "") && event.replyToken;
		if (sendReceipt && setKey) receipts.add(setKey);
		const payload: Picture = {
			type,
			messageId: message.id,
			fileSize: fileSize ?? null,
			timestamp: event.timestamp,
			binding: binding(ctx, channelId, userId),
			count: imageSet?.total ?? 1,
			...(setKey && {
				setKey,
				clientKey,
				known: last ? stage.knownMembers(setKey) : undefined,
			}),
			replyTokenEncrypted: sendReceipt ? encryptSecret(ctx.masterKey, sendReceipt) : null,
		};
		await enqueueJob(tx, ctx.now().toISOString(), { kind: pictureJob, dedupeKey, payload });
		return "queued" as const;
	};
}

export async function deliver(ctx: AppContext, auth: Credentials, bytes: Buffer) {
	const state = ctx.lineWebhook;
	const body = decode(bytes);
	if (!body) {
		state.lastSignedAt = ctx.now().toISOString();
		state.record("invalid");
		return 400;
	}
	const replies: { token: string; kind: Reply; sender?: string }[] = [];
	let queued = false,
		linked = false;
	// Serialize the code comparison, owner changes and queue cap across deliveries.
	// No network calls until all pictures have committed.
	await state.transaction(ctx, async (tx, link, record) => {
		const line = await readSetting(tx, "line");
		const current = credentials(ctx, line);
		if (
			!current ||
			current.channelId !== auth.channelId ||
			current.channelSecret !== auth.channelSecret
		)
			return record("disabled");
		if (line.bot && line.bot.userId !== body.destination) return record("destination");
		if (!body.events.length) return record("verified");
		let enqueue: Awaited<ReturnType<typeof pictureQueue>> | undefined;
		for (const event of body.events) {
			const { source, message, replyToken } = event;
			if (
				event.mode !== "active" ||
				event.type !== "message" ||
				!message ||
				source?.type !== "user" ||
				!source.userId
			) {
				record("ignored");
				continue;
			}
			const respond = (kind: "prompt" | "full" | "linked") => {
				record(kind);
				if (replyToken) replies.push({ token: replyToken, kind });
			};
			const action =
				message.type === "text" &&
				link.consume(ctx, line.channelId, message.text ?? "", event.webhookEventId);
			if (action === "duplicate") record("duplicate");
			else if (action === "linked") {
				line.webhook.userId = source.userId;
				await writeSetting(tx, ctx.now().toISOString(), "line", line);
				linked = true;
				respond("linked");
			} else if (
				source.userId !== line.webhook.userId ||
				(message.type === "image" && message.contentProvider?.type !== "line")
			) {
				record("ignored");
			} else if (message.type === "image" || message.type === "file") {
				enqueue ??= await pictureQueue(ctx, tx, line.channelId, link);
				const outcome = await enqueue(source.userId, event, message, message.type);
				if (outcome === "full") respond(outcome);
				else record(outcome);
				if (outcome === "queued") queued = true;
				if (outcome === "capture_deleted" && replyToken)
					replies.push({
						token: replyToken,
						kind: "deleted",
						sender: binding(ctx, line.channelId, source.userId),
					});
			} else respond("prompt");
		}
	});
	state.lastSignedAt = ctx.now().toISOString();
	if (linked) ctx.events.publish({ type: "system" });
	if (queued) ctx.events.publish({ type: "job" });
	if (replies.length)
		state.send(
			Promise.all(replies.map(({ token, kind, sender }) => reply(ctx, auth, token, kind, sender))),
		);
	return 200;
}
