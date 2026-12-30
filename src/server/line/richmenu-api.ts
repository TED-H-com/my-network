import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { AppContext } from "../context.ts";
import type { CheckReservation } from "./richmenu-reservation.ts";
import type { Credentials } from "./token.ts";
import { lineRequest, type MenuPath, malformed } from "./transport.ts";

export const menuIdSchema = z.string().regex(/^richmenu-[0-9a-f]{32}$/);
const identified = z.object({ richMenuId: menuIdSchema });
const size = z.object({ width: z.int().positive(), height: z.int().positive() });
const fullMenu = identified.extend({
	size,
	selected: z.boolean(),
	name: z.string(),
	chatBarText: z.string(),
	areas: z
		.array(
			z.object({
				bounds: size.extend({ x: z.int().nonnegative(), y: z.int().nonnegative() }),
				action: z.object({ type: z.string() }),
			}),
		)
		.min(1)
		.max(20),
});
const empty = z.object({}).default({});
const json = (body: string) => ({
	method: "POST",
	body,
	headers: { "Content-Type": "application/json" },
});

// Only classify failures of the actual POST. A failed token exchange or local
// prerequisite check never means that LINE might have applied the change.
function unknownResult(error: unknown): error is AppError {
	return (
		error instanceof AppError &&
		(error.details?.status === undefined || Number(error.details.status) >= 500)
	);
}

export function menuApi(
	ctx: AppContext,
	credentials: Credentials,
	user: string,
	check: CheckReservation,
) {
	const owner = `/v2/bot/user/${user}/richmenu` as const;
	const authorized = <T>(attempt: (token: string) => Promise<T>) =>
		ctx.lineTokens.authorized(ctx, credentials, attempt);

	async function request<T extends { richMenuId?: string }>(
		token: string,
		path: MenuPath,
		init: RequestInit,
		schema: z.ZodType<T>,
	) {
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${token}`);
		try {
			const result = await lineRequest(ctx, path, { ...init, headers }, schema);
			const id = result.richMenuId;
			if (id && (id.includes(token) || id.includes(credentials.channelSecret))) malformed();
			return result;
		} catch (error) {
			// Token failures and a rejected link must never be interpreted as absence.
			if (init.method !== "POST" && error instanceof AppError && error.details?.status === 404)
				return null;
			throw error;
		}
	}
	const current = async (token: string) =>
		(await request(token, owner, {}, identified))?.richMenuId ?? null;
	const remove = async (token: string, path: MenuPath) => {
		await check();
		await request(token, path, { method: "DELETE" }, empty);
	};
	return {
		validate: (body: string) =>
			authorized((token) => request(token, "/v2/bot/richmenu/validate", json(body), empty)),
		create: (body: string, name: string, createdAt: string, ready: () => Promise<void>) =>
			authorized(async (token) => {
				await ready();
				await check();
				try {
					const result = await request(token, "/v2/bot/richmenu", json(body), identified);
					return result?.richMenuId ?? malformed();
				} catch (error) {
					if (!unknownResult(error)) throw error;
					throw new AppError(
						error.code,
						`The menu may have been created. Retrying can leave a second menu. Check the LINE console for "${name}" at ${createdAt}.`,
						{
							details: { ...error.details, creationUncertain: true, name, createdAt },
						},
					);
				}
			}),
		upload: (menu: string, body: Uint8Array<ArrayBuffer>) =>
			authorized(async (token) => {
				await check();
				await request(
					token,
					`/v2/bot/richmenu/${menu}/content`,
					{ method: "POST", headers: { "Content-Type": "image/png" }, body },
					empty,
				);
			}),
		current: () => authorized(current),
		exists: (menu: string) =>
			authorized(async (token) => {
				const result = await request(token, `/v2/bot/richmenu/${menu}`, {}, fullMenu);
				if (result && result.richMenuId !== menu) malformed();
				return result !== null;
			}),
		// The read and its conditional write share a token. A 401 repeats both.
		link: (menu: string, allow: (current: string | null) => Promise<void>) =>
			authorized(async (token) => {
				await allow(await current(token));
				await check();
				try {
					await request(token, `${owner}/${menu}`, { method: "POST" }, empty);
					return { ok: true } as const;
				} catch (error) {
					if (!unknownResult(error)) throw error;
					return { ok: false, error } as const;
				}
			}),
		unlink: (menu: string) =>
			authorized(async (token) => {
				if ((await current(token)) === menu) await remove(token, owner);
			}),
		delete: (menu: string) => authorized((token) => remove(token, `/v2/bot/richmenu/${menu}`)),
	};
}
