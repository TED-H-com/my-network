import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { AppError } from "../../src/shared/errors.ts";

const root = resolve(import.meta.dirname, "../../dist/site");
const prefix = "/my-network/";
const types: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css",
	".js": "text/javascript",
	".svg": "image/svg+xml",
	".webp": "image/webp",
	".png": "image/png",
	".txt": "text/plain",
	".wasm": "application/wasm",
	".gz": "application/gzip",
	".webmanifest": "application/manifest+json",
};
export async function serve() {
	const server = createServer(async (req, res) => {
		const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
		const file = resolve(root, pathname.slice(prefix.length) || "index.html");
		const mime = types[extname(file)];
		if (pathname.startsWith(prefix) && file.startsWith(root + sep) && mime) {
			const data = await readFile(file).catch(() => null);
			if (data) {
				res
					.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=300" })
					.end(data);
				return;
			}
		}
		res.writeHead(404).end();
	});
	await new Promise<void>((ready, reject) =>
		server.once("error", reject).listen(0, "127.0.0.1", ready),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new AppError("internal", "No test port");
	return {
		url: `http://127.0.0.1:${address.port}${prefix}`,
		close: () => new Promise<void>((done) => server.close(() => done())),
	};
}
