import type { Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { jsonTextSchema } from "../../../shared/api.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import {
	type LiffNotice,
	liffKey,
	liffKeys,
	liffLinkSchema,
	liffLoginUrl,
} from "../../../shared/line.ts";
import type { AppContext } from "../../context.ts";
import { readSetting } from "../../domain/settings.ts";
import {
	activeLogin,
	linkedOwner,
	PendingLinks,
	pendingSeconds,
	setLink,
	verifyIdentity,
} from "../../line/liff.ts";
import { liffPage } from "../../line/liff-page.ts";
import {
	type AppEnv,
	crossSite,
	isHttps,
	isSameOrigin,
	ownerOnly,
	requestOrigin,
	resolvePrincipal,
} from "../auth.ts";
import { loginAttempt, type SessionRouteDeps, signIn } from "./session.ts";

const cookie = "mn_liff_pending";
const path = "/api/settings/line";

export function registerLiffRoutes(
	app: Hono<AppEnv>,
	ctx: AppContext,
	deps: SessionRouteDeps,
	limitPublic: MiddlewareHandler,
) {
	const pending = new PendingLinks();
	const attempt = loginAttempt(ctx, deps, "line");
	for (const route of ["", ...liffKeys] as const) {
		app.get(route ? `/line/${route}` : "/line", async (c, next) => {
			const login = activeLogin(await readSetting(ctx.db, "line"));
			if (!login) return next();
			ctx.log.debug("LINE request", { method: c.req.method, path: c.req.path });
			c.header("Cache-Control", "no-store");
			const key = route || liffKey(c.req.query("liff.state"));
			if (await resolvePrincipal(c, ctx)) return c.redirect(`/${key}`, 303);
			const { language } = await readSetting(ctx.db, "preferences");
			const { html, policy } = liffPage(ctx, language, login.liffId, key, route);
			c.header("Content-Security-Policy", policy);
			return c.html(html);
		});
	}

	// This form navigation is outside /api. Apply the public limit only when enabled.
	app.post("/line/session", async (c) => {
		const login = activeLogin(await readSetting(ctx.db, "line"));
		if (!login) return c.notFound();
		ctx.log.debug("LINE request", { method: c.req.method, path: c.req.path });
		c.header("Cache-Control", "no-store");
		if (!isSameOrigin(c, ctx, requestOrigin(c, deps.trustedProxies))) throw crossSite();
		if (
			c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !==
			"application/x-www-form-urlencoded"
		)
			throw badRequest("Expected a URL-encoded form");
		return limitPublic(c, async () => {
			const form = new URLSearchParams(await c.req.text());
			const token = form.get("id_token");
			if (!token) throw badRequest("Missing LINE ID token");
			let notice: LiffNotice = "line_mismatch";
			let accepted: boolean | null = false;
			try {
				({ accepted } = await attempt(c, async (signal) => {
					const identity = await verifyIdentity(ctx, login, token);
					if (typeof identity === "string") {
						notice = identity;
						return false;
					}
					if (signal.aborted) throw badRequest("Cancelled");
					if (login.userId === null) {
						const id = pending.add(identity, ctx.now().getTime());
						if (!id) {
							notice = "line_unavailable";
							return false;
						}
						setCookie(c, cookie, id, {
							path,
							httpOnly: true,
							sameSite: "Lax",
							secure: isHttps(c, ctx),
							maxAge: pendingSeconds,
						});
						notice = "line_pending";
						return null;
					}
					return !!(await signIn(c, ctx, (tx) => linkedOwner(tx, identity)));
				}));
			} catch (error) {
				// Too many LINE failures end where every other one does: at ordinary sign-in.
				if (!(error instanceof AppError) || error.code !== "rate_limited") throw error;
				notice = "line_unavailable";
			}
			const key = liffKey(`/${form.get("key")}`);
			c.res = c.redirect(accepted ? `/${key}` : liffLoginUrl(key, notice), 303);
		});
	});

	app.get("/api/settings/line/liff-pending", ownerOnly, async (c) => {
		const current = await readSetting(ctx.db, "line");
		const entry = pending.get(getCookie(c, cookie) ?? "", current, ctx.now().getTime());
		if (!entry) return c.json({ pending: false });
		// A different tab can replace the cookie while the dialog is open.
		return c.json({ pending: true, name: entry.name, tag: entry.tag });
	});
	app.post("/api/settings/line/liff-link", ownerOnly, async (c) => {
		const { tag } = liffLinkSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const entry = pending.take(getCookie(c, cookie) ?? "");
		deleteCookie(c, cookie, { path, secure: isHttps(c, ctx) });
		await setLink(ctx, entry, tag);
		return c.body(null, 204);
	});
	app.delete("/api/settings/line/liff-link", ownerOnly, async (c) => {
		await setLink(ctx, null);
		return c.body(null, 204);
	});
}
