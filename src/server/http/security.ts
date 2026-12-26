import type { MiddlewareHandler } from "hono";

/**
 * The web client loads only its own scripts, styles, images and API. Styles allow inline values
 * because the no-JavaScript notice in `index.html` uses them; scripts never run inline. Blob and
 * data URLs carry previews of photos and cards the owner just picked.
 */
export const CONTENT_SECURITY_POLICY = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self'",
	"connect-src 'self'",
	"worker-src 'self'",
	"manifest-src 'self'",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join("; ");

/**
 * Headers every answer carries. Contact data is private: nothing is framed by other sites, no
 * address leaks to another site through the Referer header, and API answers are never stored by a
 * shared cache. Routes that set their own `Cache-Control` (pictures by hash, the web client's
 * hashed assets) keep it.
 */
export function securityHeaders(): MiddlewareHandler {
	return async (c, next) => {
		await next();
		const headers = c.res.headers;
		headers.set("X-Content-Type-Options", "nosniff");
		headers.set("Referrer-Policy", "no-referrer");
		headers.set("X-Frame-Options", "DENY");
		headers.set("Cross-Origin-Opener-Policy", "same-origin");
		headers.set("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), payment=()");
		const type = headers.get("Content-Type") ?? "";
		// Only documents need a policy. A PDF opened in a tab must not get `object-src 'none'`,
		// or the browser's own viewer is refused.
		if (type.startsWith("text/html") && !headers.has("Content-Security-Policy"))
			headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
		if (c.req.path.startsWith("/api/") && !headers.has("Cache-Control")) {
			headers.set("Cache-Control", "no-store");
		}
	};
}
