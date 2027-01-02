import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { MiddlewareHandler } from "hono";

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".wasm": "application/wasm",
	".gz": "application/gzip",
	".txt": "text/plain; charset=utf-8",
	".map": "application/json; charset=utf-8",
};

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/**
 * Serves the built web client. Files under `assets/` carry a content hash in their name and are
 * cached forever; everything else is revalidated. A path that is not a file and has no extension
 * is an in-app route, so it gets `index.html` and the client router takes over.
 */
export function webClient(webDir: string): MiddlewareHandler {
	const root = normalize(webDir);
	return async (c, next) => {
		if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
		const path = c.req.path;
		if (path === "/api" || path.startsWith("/api/")) return next();

		let decoded: string;
		try {
			decoded = decodeURIComponent(path);
		} catch {
			return next();
		}
		if (decoded.includes("\0")) return next();

		const candidate = normalize(join(root, decoded));
		const inside = candidate === root || candidate.startsWith(root + sep);
		let file: string | null = null;
		if (inside && decoded !== "/" && (await isFile(candidate))) file = candidate;
		else if (extname(decoded) === "") file = join(root, "index.html");
		if (file === null || !(await isFile(file))) return next();

		const body = await readFile(file);
		const hashed = file.startsWith(join(root, "assets") + sep);
		// The worker fetches its own shell. Sandboxing it breaks navigations it handles in Chrome.
		if (file === join(root, "sw.js")) {
			c.header(
				"Content-Security-Policy",
				"default-src 'none'; connect-src 'self'; frame-ancestors 'none'",
			);
		}
		if (file === join(root, "ocr", "worker.min.js")) {
			c.header(
				"Content-Security-Policy",
				"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors 'none'",
			);
		}
		const headers = {
			"Content-Type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
			"Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
			"X-Content-Type-Options": "nosniff",
		};
		return c.req.method === "HEAD" ? c.body(null, 200, headers) : c.body(body, 200, headers);
	};
}
