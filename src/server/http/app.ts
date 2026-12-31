import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getPath } from "hono/utils/url";
import { healthSchema } from "../../shared/api.ts";
import { AppError, toErrorBody } from "../../shared/errors.ts";
import { liffKeys } from "../../shared/line.ts";
import type { ScryptCost } from "../auth/passphrase.ts";
import { createLoginLimiter, type LoginLimiter } from "../auth/ratelimit.ts";
import type { SupabaseAuthDeps } from "../auth/supabase.ts";
import { readBlob } from "../blobs/blobs.ts";
import { assertSha256, isPictureMime } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import { urls } from "../domain/line.ts";
import { registerMcpRoutes } from "../mcp/http.ts";
import { appVersion } from "../version.ts";
import {
	type AppEnv,
	buildProxyList,
	isPublicRoute,
	rejectCrossSite,
	requireAuth,
} from "./auth.ts";
import { errorResponse } from "./errors.ts";
import { registerBackupRoutes } from "./routes/backup.ts";
import { registerCardRoutes } from "./routes/cards.ts";
import { registerDashboardRoutes } from "./routes/dashboard.ts";
import { registerEventsRoutes } from "./routes/events.ts";
import { registerExportRoutes } from "./routes/exports.ts";
import { registerFaceRoutes } from "./routes/faces.ts";
import { registerGoogleRoutes } from "./routes/google.ts";
import { registerImportRoutes } from "./routes/import.ts";
import { registerLiffRoutes } from "./routes/line-liff.ts";
import { registerLineRichMenuRoutes } from "./routes/line-richmenu.ts";
import { registerLineWebhookRoutes, webhookGate } from "./routes/line-webhook.ts";
import { registerOrganizationsRoutes } from "./routes/organizations.ts";
import { registerPeopleRoutes } from "./routes/people.ts";
import { registerPrintRoutes } from "./routes/print.ts";
import { registerReviewRoutes } from "./routes/review.ts";
import { registerSearchRoutes } from "./routes/search.ts";
import { registerSessionRoutes } from "./routes/session.ts";
import { registerSettingsRoutes } from "./routes/settings.ts";
import { registerTagsRoutes } from "./routes/tags.ts";
import { registerWalletRoutes } from "./routes/wallet.ts";
import { securityHeaders } from "./security.ts";
import { webClient } from "./static.ts";

export interface AppOptions {
	/** Counts failed sign-ins. Default: a fresh limiter with the standard limits. */
	limiter?: LoginLimiter;
	/** Cost of new passphrase hashes. Tests lower it; the server never passes one. */
	scryptCost?: ScryptCost;
	supabaseAuth?: SupabaseAuthDeps;
}

// Match literal advertised paths, never interpret a configured prefix as a Hono
// route pattern. Keep the original request (including query and body) intact.
function lineEntryPath(ctx: AppContext) {
	const { webhookUrl, liffEndpointUrl } = urls(ctx);
	if (!webhookUrl || !liffEndpointUrl) return getPath;
	const entry = new URL(liffEndpointUrl).pathname;
	if (entry === "/line") return getPath;
	const webhook = new URL(webhookUrl).pathname;
	const pages = new Map([[entry, "/line"]]);
	for (const key of liffKeys) pages.set(`${entry}/${key}`, `/line/${key}`);
	return (request: Request) => {
		const path = getPath(request);
		// Leave the application's API namespace to its own routes.
		if (path.startsWith("/api/")) return path;
		const advertised = new URL(request.url).pathname;
		if (request.method === "POST") {
			if (advertised === webhook) return "/api/line/webhook";
			if (advertised === `${entry}/session`) return "/line/session";
		}
		if (request.method === "GET" || request.method === "HEAD") return pages.get(advertised) ?? path;
		return path;
	};
}

export function createApp(ctx: AppContext, options: AppOptions = {}): Hono<AppEnv> {
	const app = new Hono<AppEnv>({ getPath: lineEntryPath(ctx) });
	const trustedProxies = buildProxyList(ctx.config.trustedProxies);

	app.use("*", securityHeaders());
	app.onError((error, c) => errorResponse(error, c, ctx.log));

	const tooLarge = (maxBytes: number) => {
		throw new AppError("payload_too_large", "The upload is larger than this server accepts", {
			details: { maxBytes },
		});
	};
	const publicMax = 16 * 1024;
	const limitPublic = bodyLimit({ maxSize: publicMax, onError: () => tooLarge(publicMax) });
	const limitUpload = bodyLimit({
		maxSize: ctx.config.maxUploadBytes,
		onError: () => tooLarge(ctx.config.maxUploadBytes),
	});
	const gate = webhookGate(ctx, async (c, next) => {
		// A disabled alias outside /api is still an ordinary unknown POST.
		if (!getPath(c.req.raw).startsWith("/api/")) return c.notFound();
		return limitUpload(c, next);
	});
	app.use("/api/*", (c, next) => {
		const { method, path } = c.req;
		if (method === "POST") {
			if (
				path === "/api/backup/restore" ||
				path === "/api/backup/inspect" ||
				path === "/api/import/wallet/preview"
			)
				return next();
			if (path === "/api/line/webhook") return gate(c, next);
			if (isPublicRoute(method, path)) {
				if (Number(c.req.header("content-length")) > publicMax) return tooLarge(publicMax);
				// Select the smaller limit before Hono buffers a chunked body.
				return limitPublic(c, next);
			}
		}
		return limitUpload(c, next);
	});

	app.use("/api/*", requireAuth(ctx, trustedProxies));

	app.get("/api/health", (c) =>
		c.json(
			healthSchema.parse({ status: "ok", version: appVersion(), backend: ctx.config.backend }),
		),
	);

	// LINE counts its own failures. Trouble there must never use up ordinary sign-in.
	registerLiffRoutes(app, ctx, { limiter: createLoginLimiter(), trustedProxies }, limitPublic);
	registerSessionRoutes(app, ctx, {
		limiter: options.limiter ?? createLoginLimiter(),
		trustedProxies,
		...(options.scryptCost === undefined ? {} : { scryptCost: options.scryptCost }),
		...(options.supabaseAuth === undefined ? {} : { supabaseAuth: options.supabaseAuth }),
	});
	registerMcpRoutes(app, ctx);
	registerPeopleRoutes(app, ctx);
	registerOrganizationsRoutes(app, ctx);
	registerTagsRoutes(app, ctx);
	registerReviewRoutes(app, ctx);
	registerSearchRoutes(app, ctx);
	registerDashboardRoutes(app, ctx);
	registerSettingsRoutes(app, ctx);
	registerLineRichMenuRoutes(app, ctx);
	registerLineWebhookRoutes(app, ctx);
	registerEventsRoutes(app, ctx);
	registerExportRoutes(app, ctx);
	registerPrintRoutes(app, ctx);
	registerBackupRoutes(app, ctx);
	registerImportRoutes(app, ctx);
	registerWalletRoutes(app, ctx);
	registerGoogleRoutes(app, ctx);

	registerCardRoutes(app, ctx);
	registerFaceRoutes(app, ctx);

	app.get("/api/blobs/:sha", rejectCrossSite, async (c) => {
		const sha = c.req.param("sha");
		assertSha256(sha);
		const etag = `"${sha}"`;
		const cache = "private, max-age=31536000, immutable";
		if (c.req.header("if-none-match") === etag) {
			return c.body(null, 304, { ETag: etag, "Cache-Control": cache });
		}
		const { meta, bytes } = await readBlob(ctx, sha);
		const inline = isPictureMime(meta.mime);
		if (!inline) c.header("Content-Disposition", "attachment");
		return c.body(new Uint8Array(bytes), 200, {
			"Content-Type": inline ? meta.mime : "application/octet-stream",
			"Content-Length": String(bytes.byteLength),
			"Cache-Control": cache,
			ETag: etag,
			"X-Content-Type-Options": "nosniff",
		});
	});

	app.all("/api/*", (c) =>
		c.json(toErrorBody(new AppError("not_found", "No such API route")), 404),
	);

	if (ctx.config.webDir !== null) app.use("*", webClient(ctx.config.webDir));

	app.notFound((c) => c.json(toErrorBody(new AppError("not_found", "Not found")), 404));

	return app;
}
