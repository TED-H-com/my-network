import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { blobUrl } from "../../shared/api.ts";
import { saveBlob } from "../blobs/blobs.ts";
import { createLogger } from "../log.ts";

let runtime: TestRuntime;
let client: TestClient;
let logs: string[];
beforeEach(async () => {
	logs = [];
	runtime = await createTestRuntime({}, { log: createLogger("error", (line) => logs.push(line)) });
	client = await signedInApp(runtime);
	return () => runtime.dispose();
});

it("serves unknown asset types as immutable bytes and gives HEAD the same headers", async () => {
	const root = runtime.config.webDir;
	if (!root) throw new Error("Missing web directory");
	await mkdir(join(root, "assets"), { recursive: true });
	const bytes = Buffer.from([0, 255, 1]);
	await writeFile(join(root, "assets", "icons-c03f.bin"), bytes);
	for (const method of ["GET", "HEAD"]) {
		const response = await client.anonymous("/assets/icons-c03f.bin", { method });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(Buffer.from(await response.arrayBuffer())).toEqual(
			method === "HEAD" ? Buffer.alloc(0) : bytes,
		);
	}
});

it("returns JSON 404 for missing assets even with an app shell, and for routes without a shell", async () => {
	const root = runtime.config.webDir;
	if (!root) throw new Error("Missing web directory");
	async function missing(path: string) {
		const response = await client.anonymous(path);
		expect(response.status).toBe(404);
		expect(response.headers.get("Content-Type")).toContain("application/json");
		expect(await response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
	}
	await missing("/people");
	await mkdir(root);
	await writeFile(join(root, "index.html"), "<main>Contacts</main>");
	await missing("/assets/missing.js");
	expect(await (await client.anonymous("/people")).text()).toBe("<main>Contacts</main>");
});

it("addresses stored photos by hash and only caches them privately", async () => {
	const { ctx } = runtime;
	const bytes = await renderTestCard();
	const key = await saveBlob(ctx, ctx.db, { bytes, mime: "image/jpeg" });
	const path = blobUrl(key);
	expect((await client.anonymous(path)).status).toBe(401);
	const response = await client.request(path);
	expect(response.status).toBe(200);
	expect(response.headers.get("ETag")).toBe(`"${key}"`);
	expect(response.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
	expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
});

it.each([
	[413, "Too many bytes", 413, "payload_too_large", "Too many bytes"],
	[415, "", 415, "unsupported_media", "unsupported_media"],
	[502, "private transport error", 500, "internal", "Something went wrong on the server"],
] as const)(
	"preserves mapped reader failures and hides unexpected HTTP %i details",
	async (status, message, expected, code, publicMessage) => {
		// A body with a declared length is read by the JSON route itself.
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new HTTPException(status, { message }));
			},
		});
		const init = {
			method: "POST",
			headers: { "Content-Type": "application/json", "Content-Length": "10" },
			body,
			duplex: "half" as const,
		};
		const path = "/api/export/contacts.json";
		const response = await client.request(path, init);
		expect(response.status).toBe(expected);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual({ error: { code, message: publicMessage } });
		expect(logs.map((line) => JSON.parse(line))).toEqual(
			expected === 500
				? [expect.objectContaining({ path, method: "POST", message: "request failed" })]
				: [],
		);
	},
);
