import type { BlockList } from "node:net";
import type { Context, Hono } from "hono";
import {
	apiTokenCreatedSchema,
	apiTokenCreateSchema,
	apiTokenListSchema,
	apiTokenSchema,
	deviceSessionListSchema,
	loginRequestSchema,
	passphraseChangeSchema,
	type SessionState,
	sessionStateSchema,
	setupRequestSchema,
} from "../../../shared/api.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import {
	assertScryptAvailable,
	PASSPHRASE_MIN_LENGTH,
	type ScryptCost,
} from "../../auth/passphrase.ts";
import type { LoginLimiter } from "../../auth/ratelimit.ts";
import {
	createSession,
	deleteSession,
	deleteSessions,
	hashToken,
	listSessions,
	pruneSessions,
} from "../../auth/sessions.ts";
import {
	changePassphrase,
	checkPassphrase,
	completeSetup,
	hasPassphrase,
	type LoginMethod,
	loginMethod,
} from "../../auth/setup.ts";
import { type SupabaseAuthDeps, verifySupabaseOwner } from "../../auth/supabase.ts";
import {
	createApiToken,
	deleteApiToken,
	listApiTokens,
	revokeApiToken,
} from "../../auth/tokens.ts";
import type { AppContext } from "../../context.ts";
import type { Db } from "../../db/schema.ts";
import { writeTransaction } from "../../db/util.ts";
import { requireId } from "../../entity-ids.ts";
import {
	type AppEnv,
	clearBrowserCache,
	clearSessionCookie,
	isSameOrigin,
	ownerOnly,
	type Principal,
	requestDeviceId,
	requestOrigin,
	resolvePrincipal,
	sessionId,
	sessionToken,
	setSignInCookies,
} from "../auth.ts";

export interface SessionRouteDeps {
	limiter: LoginLimiter;
	trustedProxies: BlockList;
	/** Cost of new passphrase hashes. Tests lower it; the server never passes one. */
	scryptCost?: ScryptCost;
	supabaseAuth?: SupabaseAuthDeps;
}

const wrongCredentials = (reason: string, message: string) =>
	new AppError("unauthorized", message, { details: { reason } });

export function loginAttempt(
	ctx: AppContext,
	deps: SessionRouteDeps,
	method: LoginMethod | "line" = loginMethod(ctx.config),
) {
	// Reserve each attempt immediately, but let one device submit only one passphrase check
	// at a time. Its ten reservations must not fill the process-wide scrypt queue by themselves.
	const deviceChecks = new Map<string, Promise<unknown>>();

	async function checkDevice(device: string, verify: () => Promise<boolean | null>) {
		const previous = deviceChecks.get(device);
		const result = Promise.resolve(previous).then(verify);
		const done = result.catch(() => undefined);
		deviceChecks.set(device, done);
		try {
			return await result;
		} finally {
			if (deviceChecks.get(device) === done) deviceChecks.delete(device);
		}
	}

	async function attempt(
		c: Context<AppEnv>,
		verify: (signal: AbortSignal) => Promise<boolean | null>,
	) {
		const { client } = requestOrigin(c, deps.trustedProxies);
		const { signal } = c.req.raw;
		const device = await requestDeviceId(c, ctx);
		const limiter = device === null ? deps.limiter : deps.limiter.devices;
		const key = device ?? client;
		limiter.check(key, ctx.now().getTime());
		let accepted: boolean | null;
		try {
			if (signal.aborted) throw badRequest("Cancelled");
			if (method === "passphrase") assertScryptAvailable();
			if (device !== null && method === "passphrase") {
				accepted = await checkDevice(device, () => {
					if (signal.aborted) throw badRequest("Cancelled");
					return verify(signal);
				});
			} else {
				accepted = await verify(signal);
			}
			if (signal.aborted) throw badRequest("Cancelled");
		} catch (error) {
			limiter.release(key);
			throw error;
		}
		// A pending identity proves no ownership and must not clear previous failures.
		if (accepted === null) limiter.release(key);
		else if (accepted) limiter.succeed(key);
		else limiter.fail(key, ctx.now().getTime());
		return { client, accepted };
	}

	return attempt;
}

/** Keep a conditional authorization check and the new session in the same write. */
export async function signIn(
	c: Context<AppEnv>,
	ctx: AppContext,
	authorize?: (tx: Db) => Promise<boolean>,
): Promise<Principal | null> {
	const now = ctx.now().toISOString();
	const opened = await writeTransaction(ctx.db, async (tx) => {
		if (authorize && !(await authorize(tx))) return null;
		await pruneSessions(tx, now);
		return createSession(tx, now, c.req.header("user-agent") ?? "");
	});
	if (!opened) return null;
	const { token, session } = opened;
	await setSignInCookies(c, ctx, token);
	ctx.log.info("signed in", { sessionId: session.id.slice(0, 12) });
	return { kind: "session", sessionId: session.id, scope: "write", actor: "owner" };
}

export function registerSessionRoutes(
	app: Hono<AppEnv>,
	ctx: AppContext,
	deps: SessionRouteDeps,
): void {
	const method = loginMethod(ctx.config);
	const at = () => ctx.now().toISOString();

	const attempt = loginAttempt(ctx, deps);
	async function state(principal: Principal | null): Promise<SessionState> {
		return sessionStateSchema.parse({
			authenticated: principal !== null,
			setupRequired: method === "passphrase" && !(await hasPassphrase(ctx.db)),
			loginMethod: method,
			passphraseMinLength: PASSPHRASE_MIN_LENGTH,
			via: principal?.kind ?? null,
			scope: principal?.scope ?? null,
		});
	}

	app.get("/api/session", async (c) => {
		const principal = await resolvePrincipal(c, ctx);
		// This may be the first request after expiry or revocation from another device.
		if (!principal && sessionToken(c) !== undefined) clearBrowserCache(c);
		return c.json(await state(principal));
	});

	app.post("/api/setup", async (c) => {
		if (method !== "passphrase") {
			throw new AppError("not_configured", "This installation signs in with Supabase", {
				details: { reason: "supabase_login" },
			});
		}
		const input = setupRequestSchema.parse(await c.req.json());
		const { client, accepted } = await attempt(c, (signal) =>
			completeSetup(ctx.db, at(), input, deps.scryptCost, signal),
		);
		if (!accepted) {
			ctx.log.warn("setup refused: wrong setup code", { client });
			throw wrongCredentials("invalid_setup_code", "That setup code is not valid");
		}
		return c.json(await state(await signIn(c, ctx)));
	});

	app.post("/api/login", async (c) => {
		const input = loginRequestSchema.parse(await c.req.json());
		const { client, accepted } = await attempt(c, async (signal) => {
			if (method === "supabase") {
				const supabase = ctx.config.supabase;
				if (supabase === null) throw new AppError("internal", "Supabase is not configured");
				return verifySupabaseOwner(
					supabase,
					input.email ?? "",
					input.passphrase,
					deps.supabaseAuth,
				);
			}
			if (!(await hasPassphrase(ctx.db))) {
				throw new AppError("not_configured", "Finish the first-run setup before signing in", {
					details: { reason: "setup_required" },
				});
			}
			return checkPassphrase(ctx.db, input.passphrase, signal);
		});
		if (!accepted) {
			ctx.log.warn("sign-in refused", { client });
			throw wrongCredentials(
				"invalid_credentials",
				method === "supabase" ? "Wrong email or password" : "Wrong passphrase",
			);
		}
		return c.json(await state(await signIn(c, ctx)));
	});

	app.use("/api/passphrase", ownerOnly);
	app.post("/api/passphrase", async (c) => {
		if (method !== "passphrase") {
			throw new AppError("not_configured", "The password is managed in Supabase", {
				details: { reason: "supabase_login" },
			});
		}
		const input = passphraseChangeSchema.parse(await c.req.json());
		// Counted like a sign-in: an unattended, signed-in browser must not be a place to guess from.
		const { accepted } = await attempt(c, (signal) =>
			changePassphrase(
				ctx.db,
				at(),
				{ current: input.current, next: input.next, keepSessionId: sessionId(c) },
				deps.scryptCost,
				signal,
			),
		);
		if (!accepted) {
			throw new AppError("forbidden", "The current passphrase is wrong", {
				details: { reason: "wrong_passphrase" },
			});
		}
		ctx.log.info("passphrase changed; other devices signed out");
		return c.body(null, 204);
	});

	registerDeviceRoutes(app, ctx, deps);
}

function registerDeviceRoutes(app: Hono<AppEnv>, ctx: AppContext, deps: SessionRouteDeps) {
	const at = () => ctx.now().toISOString();
	app.post("/api/logout", async (c) => {
		const token = sessionToken(c);
		if (token !== undefined) {
			// Another site must not be able to sign the owner out either.
			if (!isSameOrigin(c, ctx, requestOrigin(c, deps.trustedProxies))) {
				throw new AppError("forbidden", "This request did not come from the app itself", {
					details: { reason: "cross_site" },
				});
			}
			await deleteSession(ctx.db, hashToken(token));
		}
		clearSessionCookie(c, ctx);
		return c.body(null, 204);
	});

	app.use("/api/sessions/*", ownerOnly);
	app.get("/api/sessions", async (c) => {
		const current = sessionId(c);
		const items = (await listSessions(ctx.db, at())).map((session) => ({
			...session,
			current: session.id === current,
		}));
		return c.json(deviceSessionListSchema.parse({ items }));
	});
	app.post("/api/sessions/revoke-others", async (c) => {
		const ended = await deleteSessions(ctx.db, sessionId(c));
		return c.json({ ended });
	});
	app.delete("/api/sessions/:id", async (c) => {
		const id = c.req.param("id");
		if (!/^[0-9a-f]{64}$/.test(id) || !(await deleteSession(ctx.db, id)))
			throw new AppError("not_found", "Session not found");
		if (id === sessionId(c)) clearSessionCookie(c, ctx);
		return c.body(null, 204);
	});

	app.use("/api/tokens/*", ownerOnly);
	app.get("/api/tokens", async (c) =>
		c.json(apiTokenListSchema.parse({ items: await listApiTokens(ctx.db) })),
	);
	app.post("/api/tokens", async (c) => {
		const input = apiTokenCreateSchema.parse(await c.req.json());
		const { token, view } = await createApiToken(ctx.db, at(), input);
		ctx.log.info("API token created", { tokenId: view.id, scope: view.scope });
		return c.json(apiTokenCreatedSchema.parse({ ...view, token }), 201);
	});
	app.post("/api/tokens/:id/revoke", async (c) =>
		c.json(
			apiTokenSchema.parse(
				await revokeApiToken(ctx.db, at(), requireId(c.req.param("id"), "API token")),
			),
		),
	);
	app.delete("/api/tokens/:id", async (c) => {
		await deleteApiToken(ctx.db, requireId(c.req.param("id"), "API token"));
		return c.body(null, 204);
	});
}
