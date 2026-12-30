import { BlockList, isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { AppError } from "../../shared/errors.ts";
import {
	DEVICE_COOKIE,
	DEVICE_MAX_AGE_SECONDS,
	issueDeviceCookie,
	verifiedDeviceId,
} from "../auth/device.ts";
import { findSession, SESSION_COOKIE, SESSION_MAX_MS } from "../auth/sessions.ts";
import { findApiToken, type TokenScope } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import type { Credentials } from "../line/token.ts";

/** Who is making a request. */
export type Principal =
	| { kind: "session"; sessionId: string; scope: "write"; actor: string }
	| { kind: "token"; tokenId: string; scope: TokenScope; actor: string };

export type AppEnv = { Variables: { principal: Principal; webhook?: Credentials } };
type Ctx = Context<AppEnv>;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Routes that answer without a sign-in. Everything else under `/api/` needs one. */
const PUBLIC_ROUTES = new Set([
	"GET /api/health",
	"GET /api/session",
	"POST /api/setup",
	"POST /api/login",
	"POST /api/logout",
	"GET /line",
	"GET /line/capture",
	"GET /line/cards",
	"GET /line/people",
	"POST /line/session",
]);
/** The calendar feed carries its own secret in the address: calendar apps cannot send headers. */
const CALENDAR_FEED = /^\/api\/calendar\/[A-Za-z0-9_-]{20,}\.ics$/;

export function isPublicRoute(method: string, path: string, webhook = true): boolean {
	if (method === "POST" && path === "/api/line/webhook") return webhook;
	const verb = method === "HEAD" ? "GET" : method;
	return PUBLIC_ROUTES.has(`${verb} ${path}`) || (verb === "GET" && CALENDAR_FEED.test(path));
}

/**
 * Requests that use POST only to carry a body and change nothing: a read-only token may make them.
 */
const READ_ONLY_POSTS: readonly RegExp[] = [
	/^\/api\/mcp$/,
	/^\/api\/export\/[^/]+$/,
	/^\/api\/people\/find-by-face$/,
	/^\/api\/cards\/[^/]+\/preview$/,
];

export function buildProxyList(entries: readonly string[]): BlockList {
	const list = new BlockList();
	for (const entry of entries) {
		const [address = "", prefix] = entry.split("/");
		const family = isIP(address) === 6 ? "ipv6" : "ipv4";
		if (prefix === undefined) list.addAddress(address, family);
		else list.addSubnet(address, Number(prefix), family);
	}
	return list;
}

function plainAddress(address: string): string {
	const text = address.trim();
	return text.toLowerCase().startsWith("::ffff:") && isIP(text.slice(7)) === 4
		? text.slice(7)
		: text;
}

function forwardedAddress(value: string): string | null {
	const hop = value.trim();
	if (isIP(hop)) return plainAddress(hop);
	// Only bracketed IPv6 has an unambiguous port separator.
	const match = /^(?:([\d.]+)|\[([^\]]+)\]):(\d{1,5})$/.exec(hop);
	if (!match || Number(match[3]) > 65535) return null;
	const address = match[1] ?? match[2] ?? "";
	if (isIP(address) !== (match[1] ? 4 : 6)) return null;
	return plainAddress(address);
}

function listed(list: BlockList, address: string): boolean {
	const family = isIP(address);
	return family !== 0 && list.check(address, family === 6 ? "ipv6" : "ipv4");
}

function peerAddress(c: Context): string | null {
	try {
		const address = getConnInfo(c).remote.address;
		return address === undefined ? null : plainAddress(address);
	} catch {
		// No socket behind this request (it was handed to the app directly).
		return null;
	}
}

export interface RequestOrigin {
	/** Address failed sign-ins are counted against. */
	client: string;
	/** Whether the connection came from a reverse proxy this installation trusts. */
	viaTrustedProxy: boolean;
}

/**
 * Who is on the other end. `X-Forwarded-For` is believed only when the connection comes from a
 * trusted proxy; then the client is the right-most address in it that is not itself a trusted
 * proxy. Anyone else's `X-Forwarded-For` is ignored, so it cannot be used to dodge the sign-in
 * limit.
 */
export function requestOrigin(c: Context, trusted: BlockList): RequestOrigin {
	const peer = peerAddress(c);
	if (peer === null) return { client: "direct", viaTrustedProxy: false };
	if (!listed(trusted, peer)) return { client: peer, viaTrustedProxy: false };
	const hops = (c.req.header("x-forwarded-for") ?? "").split(",");
	let client = peer;
	for (let index = hops.length - 1; index >= 0; index--) {
		const hop = forwardedAddress(hops[index] ?? "");
		if (hop === null) break;
		client = hop;
		if (!listed(trusted, hop)) break;
	}
	return { client, viaTrustedProxy: true };
}

/** Whether the browser reached us over HTTPS, so the cookie can be marked `Secure`. */
export function isHttps(c: Context, ctx: AppContext): boolean {
	if (ctx.config.publicUrl?.startsWith("https://") === true) return true;
	if (new URL(c.req.url).protocol === "https:") return true;
	// Believed from anyone: a false claim only makes the claimant's own cookie stricter.
	const forwarded = (c.req.header("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase();
	return forwarded === "https";
}

export async function setSignInCookies(c: Context, ctx: AppContext, token: string): Promise<void> {
	const device = bearerToken(c) === null ? await issueDeviceCookie(ctx.db, ctx.now()) : null;
	const secure = isHttps(c, ctx);
	setCookie(c, SESSION_COOKIE, token, {
		path: "/",
		httpOnly: true,
		sameSite: "Lax",
		secure,
		// The browser may keep it for the longest a session can live; the server decides when it ends.
		maxAge: Math.floor(SESSION_MAX_MS / 1000),
	});
	if (device !== null) {
		setCookie(c, DEVICE_COOKIE, device, {
			path: "/api",
			httpOnly: true,
			sameSite: "Strict",
			secure,
			maxAge: DEVICE_MAX_AGE_SECONDS,
		});
	}
}

export function requestDeviceId(c: Context, ctx: AppContext): Promise<string | null> {
	return verifiedDeviceId(ctx.db, getCookie(c, DEVICE_COOKIE), ctx.now().getTime());
}

export function clearBrowserCache(c: Context): void {
	// Keep the device cookie and IndexedDB's unsent captures across sign-out.
	c.header("Clear-Site-Data", '"cache"');
}

export function clearSessionCookie(c: Context, ctx: AppContext): void {
	clearBrowserCache(c);
	deleteCookie(c, SESSION_COOKIE, { path: "/", secure: isHttps(c, ctx) });
}

export function sessionToken(c: Context): string | undefined {
	return getCookie(c, SESSION_COOKIE);
}

/**
 * Whether a state-changing request carrying the session cookie really comes from this app's own
 * pages. Browsers attach cookies to requests other sites trigger; this is what stops such a
 * request from acting as the owner.
 *
 * `Sec-Fetch-Site` is set by the browser and cannot be forged by a page. Browsers without it send
 * `Origin` on every such request, which must then name this server. A request with neither is
 * refused: programs that are not browsers sign in with an API token instead of the cookie.
 */
export function isSameOrigin(c: Context, ctx: AppContext, origin: RequestOrigin): boolean {
	const site = c.req.header("sec-fetch-site");
	if (site !== undefined) return site === "same-origin" || site === "none";
	const header = c.req.header("origin");
	if (header === undefined) return false;
	let host: string;
	try {
		host = new URL(header).host.toLowerCase();
	} catch {
		return false;
	}
	if (host === "") return false;
	const own = new Set<string>([new URL(c.req.url).host.toLowerCase()]);
	const hostHeader = c.req.header("host");
	if (hostHeader !== undefined) own.add(hostHeader.toLowerCase());
	if (ctx.config.publicUrl !== null) own.add(new URL(ctx.config.publicUrl).host.toLowerCase());
	if (origin.viaTrustedProxy) {
		const forwarded = c.req.header("x-forwarded-host")?.split(",")[0]?.trim().toLowerCase();
		if (forwarded !== undefined && forwarded !== "") own.add(forwarded);
	}
	return own.has(host);
}

function bearerToken(c: Context): string | null {
	const header = c.req.header("authorization");
	if (header === undefined) return null;
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	return match?.[1] ?? "";
}

/**
 * Recognises the caller from an API token or the session cookie. Returns null when there is
 * neither, or when what was sent is not valid; never throws for a bad credential.
 */
export async function resolvePrincipal(c: Context, ctx: AppContext): Promise<Principal | null> {
	const at = ctx.now().toISOString();
	const bearer = bearerToken(c);
	if (bearer !== null) {
		// A request that presents a token is judged by the token alone, never by a cookie as well.
		const token = await findApiToken(ctx.db, at, bearer);
		if (token === null) return null;
		return { kind: "token", tokenId: token.id, scope: token.scope, actor: `token:${token.name}` };
	}
	const cookie = sessionToken(c);
	if (cookie === undefined) return null;
	const session = await findSession(ctx.db, at, cookie);
	if (session === null) return null;
	return { kind: "session", sessionId: session.id, scope: "write", actor: "owner" };
}

const loginRequired = () =>
	new AppError("unauthorized", "Sign in to continue", { details: { reason: "login_required" } });

export const crossSite = () =>
	new AppError("forbidden", "This request did not come from the app itself", {
		details: { reason: "cross_site" },
	});

/** Block browser-initiated downloads and expensive reads from other origins, including sibling sites.
 * Direct navigations and clients without Fetch Metadata can still use these GETs. */
export const rejectCrossSite: MiddlewareHandler<AppEnv> = async (c, next) => {
	const site = c.req.header("sec-fetch-site");
	if (site === "cross-site" || site === "same-site") throw crossSite();
	return next();
};

/** Guards everything under `/api/`: sign-in, the same-origin rule for cookies, and token scope. */
export function requireAuth(ctx: AppContext, trusted: BlockList): MiddlewareHandler<AppEnv> {
	return async (c: Ctx, next) => {
		const method = c.req.method;
		const path = c.req.path;
		if (isPublicRoute(method, path, !!c.get("webhook"))) return next();

		const principal = await resolvePrincipal(c, ctx);
		if (principal === null) {
			if (sessionToken(c) !== undefined || c.req.header("sec-fetch-site") === "same-origin") {
				clearBrowserCache(c);
			}
			throw loginRequired();
		}

		if (
			!SAFE_METHODS.has(method) ||
			(principal.kind === "token" && path.startsWith("/api/import/wallet/"))
		) {
			if (principal.kind === "session") {
				if (!isSameOrigin(c, ctx, requestOrigin(c, trusted))) {
					throw crossSite();
				}
			} else if (
				principal.scope === "read" &&
				!(method === "POST" && READ_ONLY_POSTS.some((pattern) => pattern.test(path)))
			) {
				throw new AppError("forbidden", "This API token can read but not change anything", {
					details: { reason: "read_only_token" },
				});
			}
		}
		c.set("principal", principal);
		return next();
	};
}

/**
 * For what only the owner in person may do: manage tokens and devices, change the passphrase,
 * point the app at an AI provider, restore a backup. An API token, however broad, is refused, so
 * a leaked token cannot mint more tokens or redirect card images elsewhere.
 */
export const ownerOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
	sessionId(c);
	return next();
};

/** Require an owner session and return its id, including for owner-only request options. */
export function sessionId(c: Ctx): string {
	const principal = c.get("principal");
	if (principal.kind !== "session") {
		throw new AppError("forbidden", "Sign in with the passphrase to do this", {
			details: { reason: "session_required" },
		});
	}
	return principal.sessionId;
}
