import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import { type LineInput, type LineView, menuFields } from "../../shared/line.ts";
import { readAuthSecret, writeAuthSecret } from "../auth/secrets-store.ts";
import type { AppContext } from "../context.ts";
import { writeTransaction } from "../db/util.ts";
import { botInfo } from "../line/info.ts";
import { decryptSecret, encryptSecret } from "../secrets.ts";
import { readSetting, type StoredLine, writeSetting } from "./settings.ts";

export function publicBase(publicUrl: string) {
	const url = new URL(publicUrl);
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
	return url;
}

export function urls({ config: { publicUrl } }: AppContext) {
	if (!publicUrl)
		return { webhookUrl: null, liffEndpointUrl: null, urlReason: "public_url_unset" as const };
	const url = new URL(publicUrl);
	if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(publicUrl))
		return { webhookUrl: null, liffEndpointUrl: null, urlReason: "https_required" as const };
	const base = publicBase(publicUrl);
	return {
		webhookUrl: new URL("api/line/webhook", base).href,
		liffEndpointUrl: new URL("line", base).href,
		urlReason: null,
	};
}

function view(ctx: AppContext, s: StoredLine): LineView {
	return {
		version: s.version,
		enabled: s.enabled,
		channelId: s.channelId,
		hasSecret: s.channelSecretEncrypted !== null,
		webhook: { enabled: s.webhook.enabled, linked: !!s.webhook.userId },
		liff: {
			enabled: s.liff.enabled,
			loginChannelId: s.liff.loginChannelId,
			liffId: s.liff.liffId,
			linked: !!s.liff.userId,
		},
		...menuFields.parse(s),
		bot: s.bot && { basicId: s.bot.basicId, displayName: s.bot.displayName },
		...urls(ctx),
	};
}

export async function lineStatus(ctx: AppContext) {
	return view(ctx, await readSetting(ctx.db, "line"));
}

export function conflict(ctx: AppContext, current: StoredLine): never {
	throw new AppError("conflict", "LINE settings changed while you were editing.", {
		details: { reason: "line_changed", stored: view(ctx, current) },
	});
}

export function disconnectedLine(s: StoredLine): StoredLine {
	return {
		...s,
		enabled: false,
		channelSecretEncrypted: null,
		webhook: { enabled: false, userId: null },
		liff: { ...s.liff, enabled: false, userId: null },
		...menuFields.parse({}),
		bot: null,
	};
}

export function missingMessaging(): never {
	throw new AppError("not_configured", "Enter a LINE channel ID and secret.", {
		details: { reason: "line_credentials" },
	});
}

function updated(ctx: AppContext, s: StoredLine, input: LineInput): StoredLine {
	const { enabled, channelId, channelSecret, webhook, liff } = input;
	const previous = channelId === s.channelId ? s : disconnectedLine(s);
	let encrypted = previous.channelSecretEncrypted;
	if (channelSecret !== null)
		encrypted = channelSecret ? encryptSecret(ctx.masterKey, channelSecret) : null;
	const messaging = !!channelId && !!encrypted;
	const login = !!liff.loginChannelId && !!liff.liffId;
	if (!messaging && (webhook.enabled || (enabled && !login))) missingMessaging();
	if (liff.enabled && !login)
		throw new AppError("not_configured", "Enter a LINE Login channel ID and LIFF ID.", {
			details: { reason: "line_liff" },
		});
	return {
		...previous,
		enabled,
		channelId,
		channelSecretEncrypted: encrypted,
		webhook: { enabled: webhook.enabled, userId: previous.webhook.userId },
		liff: {
			...liff,
			userId:
				liff.loginChannelId === s.liff.loginChannelId && liff.liffId === s.liff.liffId
					? previous.liff.userId
					: null,
		},
	};
}

async function edit(ctx: AppContext, base: LineInput["base"], input: LineInput | null) {
	const result = await writeTransaction(ctx.db, async (tx) => {
		const s = await readSetting(tx, "line");
		if (base !== null && base.version !== s.version) conflict(ctx, s);
		const next = input ? updated(ctx, s, input) : disconnectedLine(s);
		const at = ctx.now().toISOString();
		let marker = await readAuthSecret(tx, "line_installation", z.uuid());
		if (!marker) {
			marker = randomUUID();
			await writeAuthSecret(tx, "line_installation", marker, at);
		}
		next.installation = marker;
		next.version = randomUUID();
		await writeSetting(tx, at, "line", next);
		return {
			state: view(ctx, next),
			invalidate:
				s.channelId !== next.channelId || s.channelSecretEncrypted !== next.channelSecretEncrypted,
		};
	});
	if (result.invalidate) ctx.lineTokens.clear();
	ctx.events.publish({ type: "system" });
	return result.state;
}

export function saveLineSettings(ctx: AppContext, input: LineInput) {
	return edit(ctx, input.base, input);
}

export function deleteLineSettings(ctx: AppContext, base: LineInput["base"]) {
	return edit(ctx, base, null);
}

export async function checkLine(ctx: AppContext) {
	const before = await readSetting(ctx.db, "line");
	if (!before.channelId || !before.channelSecretEncrypted) missingMessaging();
	const bot = await botInfo(ctx, {
		channelId: before.channelId,
		channelSecret: decryptSecret(ctx.masterKey, before.channelSecretEncrypted),
	});
	// The network call runs outside the writer lock. Do not reattach a profile
	// after disconnect, restore, or credential replacement.
	await writeTransaction(ctx.db, async (tx) => {
		const current = await readSetting(tx, "line");
		if (
			current.channelId !== before.channelId ||
			current.channelSecretEncrypted !== before.channelSecretEncrypted
		)
			conflict(ctx, current);
		await writeSetting(tx, ctx.now().toISOString(), "line", { ...current, bot });
	});
	ctx.events.publish({ type: "system" });
	const { webhookUrl, liffEndpointUrl } = urls(ctx);
	return {
		ok: true,
		bot: { basicId: bot.basicId, displayName: bot.displayName },
		webhookUrl,
		liffEndpointUrl,
	};
}
