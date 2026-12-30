import { readFile } from "node:fs/promises";
import { AppError } from "../../shared/errors.ts";
import { type MenuFields, menuFields, type RichMenuInput } from "../../shared/line.ts";
import type { AppContext } from "../context.ts";
import { writeTransaction } from "../db/util.ts";
import { conflict, missingMessaging, publicBase, urls } from "../domain/line.ts";
import { readSetting, type StoredLine, writeSetting } from "../domain/settings.ts";
import { decryptSecret } from "../secrets.ts";
import { menuApi, menuIdSchema } from "./richmenu-api.ts";
import { columns, menuImage, menuSize } from "./richmenu-layout.ts";
import { type CheckReservation, withMenuReservation } from "./richmenu-reservation.ts";
import { malformed } from "./transport.ts";

function required(reason: string, message: string): never {
	throw new AppError("not_configured", message, { details: { reason } });
}

async function connection(ctx: AppContext, check: CheckReservation) {
	const before = await readSetting(ctx.db, "line");
	if (!before.enabled) required("line_disabled", "Turn on LINE first.");
	if (!before.channelId || !before.channelSecretEncrypted) missingMessaging();
	const user = before.webhook.userId;
	// Never let restored strings address the account-wide /user/all endpoint.
	if (!user || !/^U[0-9a-f]{32}$/.test(user))
		required("line_owner", "Link your LINE account first.");
	for (const id of [before.richMenuId, before.unfinishedMenuId])
		if (!menuIdSchema.nullable().safeParse(id).success) malformed();
	const api = menuApi(
		ctx,
		{
			channelId: before.channelId,
			channelSecret: decryptSecret(ctx.masterKey, before.channelSecretEncrypted),
		},
		user,
		check,
	);
	return { before, api };
}

function destination(ctx: AppContext, { liff }: StoredLine, target: "browser" | "liff") {
	const { urlReason } = urls(ctx);
	if (urlReason)
		required(urlReason, "Set a public HTTPS URL without credentials, query or fragment.");
	if (target === "browser") {
		const base = publicBase(ctx.config.publicUrl as string);
		return (path: string) => new URL(`${path.slice(1)}?openExternalBrowser=1`, base).href;
	}
	if (!liff.enabled || !liff.loginChannelId || !liff.liffId)
		required("line_menu_liff", "Enable LIFF and enter the LINE Login channel ID and LIFF ID.");
	return (path: string) => new URL(path.slice(1), `https://liff.line.me/${liff.liffId}/`).href;
}

function sameOwnerAndMenu(before: StoredLine, current: StoredLine) {
	return (
		current.channelId === before.channelId &&
		current.webhook.userId === before.webhook.userId &&
		current.richMenuId === before.richMenuId
	);
}

function settings(
	ctx: AppContext,
	before: StoredLine,
	check: CheckReservation,
	target?: RichMenuInput["target"],
) {
	function unchanged(current: StoredLine) {
		if (
			!current.enabled ||
			!sameOwnerAndMenu(before, current) ||
			current.channelSecretEncrypted !== before.channelSecretEncrypted ||
			(target === "liff" &&
				(!current.liff.enabled ||
					current.liff.loginChannelId !== before.liff.loginChannelId ||
					current.liff.liffId !== before.liff.liffId))
		)
			conflict(ctx, current);
	}
	return {
		ready: async () => unchanged(await readSetting(ctx.db, "line")),
		async commit(fields: MenuFields, expected: string | null) {
			await writeTransaction(ctx.db, async (tx) => {
				const current = await readSetting(tx, "line");
				unchanged(current);
				if (current.unfinishedMenuId !== expected) conflict(ctx, current);
				await check(tx);
				await writeSetting(tx, ctx.now().toISOString(), "line", { ...current, ...fields });
			});
			ctx.events.publish({ type: "system" });
		},
		// Journal the ID before uploading. A crash or lost reservation must not
		// leave another process guessing which object it can safely remove.
		async unfinished(id: string | null, expected: string | null) {
			await writeTransaction(ctx.db, async (tx) => {
				const current = await readSetting(tx, "line");
				await check(tx);
				if ((id && current.channelId !== before.channelId) || current.unfinishedMenuId !== expected)
					conflict(ctx, current);
				await writeSetting(tx, ctx.now().toISOString(), "line", {
					...current,
					unfinishedMenuId: id,
				});
			});
			ctx.events.publish({ type: "system" });
		},
	};
}

function unfinishedError(error: unknown, id: string) {
	const fault =
		error instanceof AppError ? error : new AppError("internal", "LINE menu cleanup failed.");
	return new AppError(fault.code, `${fault.message} Unfinished LINE menu: ${id}.`, {
		details: { ...fault.details, unfinishedMenuId: id },
	});
}

export function createRichMenu(
	ctx: AppContext,
	{ target = "browser", replace = false }: RichMenuInput,
) {
	return withMenuReservation(ctx, async (check) => {
		const { before, api } = await connection(ctx, check);
		const local = settings(ctx, before, check, target);
		const uri = destination(ctx, before, target);
		const { language } = await readSetting(ctx.db, "preferences");
		const picture = await readFile(menuImage(language));
		const created = ctx.now().toISOString();
		const name = `My Network ${created.slice(0, 10)}`;
		const body = JSON.stringify({
			size: menuSize,
			selected: true,
			name,
			chatBarText: language === "en" ? "My Network" : "我的人脈",
			areas: columns.map(({ x, width, path }) => ({
				bounds: { x, y: 0, width, height: menuSize.height },
				action: { type: "uri", uri: uri(path) },
			})),
		});
		await api.validate(body);
		if (before.unfinishedMenuId) {
			await api.unlink(before.unfinishedMenuId);
			await api.delete(before.unfinishedMenuId);
			await local.unfinished(null, before.unfinishedMenuId);
		}
		const richMenuId = await api.create(body, name, created, local.ready);
		const old = before.richMenuId;
		if (richMenuId === old) malformed();
		const fields = {
			richMenuId,
			richMenuTarget: target,
			richMenuLanguage: language,
			richMenuCreatedAt: created,
			unfinishedMenuId: old,
		};
		try {
			await local.unfinished(richMenuId, null);
			await api.upload(richMenuId, picture);

			const link = await api.link(richMenuId, async (current) => {
				if (current && current !== before.richMenuId && !replace)
					throw new AppError("conflict", "Confirm replacing your other LINE menu.", {
						details: { reason: "line_menu_replace" },
					});
				await local.ready();
			});
			if (!link.ok && (await api.current()) !== richMenuId) throw link.error;
			await local.commit(fields, richMenuId);
		} catch (error) {
			try {
				await api.unlink(richMenuId);
				await api.delete(richMenuId);
			} catch {
				ctx.log.warn("Failed to remove an unfinished LINE menu.", { richMenuId });
				throw unfinishedError(error, richMenuId);
			}
			await local
				.unfinished(null, richMenuId)
				.catch(() => ctx.log.warn("Could not clear the unfinished LINE menu ID.", { richMenuId }));
			throw error;
		}
		// A replacement is committed. Do not roll it back on cleanup failure.
		let cleanupFailedId: string | null = null;
		if (old) {
			try {
				await api.delete(old);
				await local.unfinished(null, old);
			} catch {
				cleanupFailedId = old;
			}
		}
		return { ...fields, unfinishedMenuId: cleanupFailedId, cleanupFailedId };
	});
}

export function removeRichMenu(ctx: AppContext) {
	return withMenuReservation(ctx, async (check) => {
		const { before, api } = await connection(ctx, check);
		const fields = menuFields.parse({});
		if (before.richMenuId || before.unfinishedMenuId) {
			for (const id of [before.unfinishedMenuId, before.richMenuId]) {
				if (!id) continue;
				await api.unlink(id);
				await api.delete(id);
			}
			await settings(ctx, before, check).commit(fields, before.unfinishedMenuId);
		}
		return fields;
	});
}

export function checkRichMenu(ctx: AppContext) {
	return withMenuReservation(ctx, async (check) => {
		const { before, api } = await connection(ctx, check);
		const id = before.richMenuId;
		const exists = id !== null && (await api.exists(id));
		return { ...menuFields.parse(before), exists, linked: exists && (await api.current()) === id };
	});
}
