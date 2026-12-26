import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
	cardListSchema,
	cardSummarySchema,
	cardsQuerySchema,
	healthSchema,
} from "../../shared/api.ts";
import { AppError, badRequest, toErrorBody } from "../../shared/errors.ts";
import type { ScryptCost } from "../auth/passphrase.ts";
import { createLoginLimiter, type LoginLimiter } from "../auth/ratelimit.ts";
import type { SupabaseAuthDeps } from "../auth/supabase.ts";
import { readBlob } from "../blobs/blobs.ts";
import { assertSha256 } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import { createCard, getCard, listCards } from "../domain/cards.ts";
import { appVersion } from "../version.ts";
import { type AppEnv, buildProxyList, requireAuth } from "./auth.ts";
import { errorResponse } from "./errors.ts";
import { registerDashboardRoutes } from "./routes/dashboard.ts";
import { registerEventsRoutes } from "./routes/events.ts";
import { registerOrganizationsRoutes } from "./routes/organizations.ts";
import { registerPeopleRoutes } from "./routes/people.ts";
import { registerReviewRoutes } from "./routes/review.ts";
import { registerSearchRoutes } from "./routes/search.ts";
import { registerSessionRoutes } from "./routes/session.ts";
import { registerSettingsRoutes } from "./routes/settings.ts";
import { registerTagsRoutes } from "./routes/tags.ts";
import { webClient } from "./static.ts";

async function fileBytes(value: unknown, field: string): Promise<Uint8Array | undefined> {
	if (value === undefined || value === "") return undefined;
	if (!(value instanceof File)) throw badRequest(`Field "${field}" must be an image file`);
	if (value.size === 0) throw badRequest(`Field "${field}" is an empty file`);
	return new Uint8Array(await value.arrayBuffer());
}

export interface AppOptions {
	/** Counts failed sign-ins. Default: a fresh limiter with the standard limits. */
	limiter?: LoginLimiter;
	/** Cost of new passphrase hashes. Tests lower it; the server never passes one. */
	scryptCost?: ScryptCost;
	supabaseAuth?: SupabaseAuthDeps;
}

export function createApp(ctx: AppContext, options: AppOptions = {}): Hono<AppEnv> {
	const app = new Hono<AppEnv>();
	const trustedProxies = buildProxyList(ctx.config.trustedProxies);

	app.onError((error, c) => errorResponse(error, c, ctx.log));

	app.use(
		"/api/*",
		bodyLimit({
			maxSize: ctx.config.maxUploadBytes,
			onError: () => {
				throw new AppError("payload_too_large", "The upload is larger than this server accepts", {
					details: { maxBytes: ctx.config.maxUploadBytes },
				});
			},
		}),
	);

	app.use("/api/*", requireAuth(ctx, trustedProxies));

	app.get("/api/health", (c) =>
		c.json(
			healthSchema.parse({ status: "ok", version: appVersion(), backend: ctx.config.backend }),
		),
	);

	registerSessionRoutes(app, ctx, {
		limiter: options.limiter ?? createLoginLimiter(),
		trustedProxies,
		...(options.scryptCost === undefined ? {} : { scryptCost: options.scryptCost }),
		...(options.supabaseAuth === undefined ? {} : { supabaseAuth: options.supabaseAuth }),
	});
	registerPeopleRoutes(app, ctx);
	registerOrganizationsRoutes(app, ctx);
	registerTagsRoutes(app, ctx);
	registerReviewRoutes(app, ctx);
	registerSearchRoutes(app, ctx);
	registerDashboardRoutes(app, ctx);
	registerSettingsRoutes(app, ctx);
	registerEventsRoutes(app, ctx);

	app.post("/api/cards", async (c) => {
		const contentType = c.req.header("content-type") ?? "";
		if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
			throw new AppError("unsupported_media", "Send the photos as multipart/form-data");
		}
		const form = await c.req.parseBody();
		const front = await fileBytes(form.front, "front");
		const back = await fileBytes(form.back, "back");
		if (front === undefined) throw badRequest('The front photo is required (field "front")');
		const card = await createCard(ctx, back === undefined ? { front } : { front, back });
		return c.json(cardSummarySchema.parse(card), 201);
	});

	app.get("/api/cards", async (c) => {
		const query = cardsQuerySchema.parse(c.req.query());
		return c.json(cardListSchema.parse(await listCards(ctx.db, query)));
	});

	app.get("/api/cards/:id", async (c) => {
		return c.json(cardSummarySchema.parse(await getCard(ctx.db, c.req.param("id"))));
	});

	app.get("/api/blobs/:sha", async (c) => {
		const sha = c.req.param("sha");
		assertSha256(sha);
		const etag = `"${sha}"`;
		const cache = "private, max-age=31536000, immutable";
		if (c.req.header("if-none-match") === etag) {
			return c.body(null, 304, { ETag: etag, "Cache-Control": cache });
		}
		const { meta, bytes } = await readBlob(ctx, sha);
		return c.body(new Uint8Array(bytes), 200, {
			"Content-Type": meta.mime,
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
