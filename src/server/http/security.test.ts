import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { saveBlob } from "../blobs/blobs.ts";
import { CONTENT_SECURITY_POLICY, securityHeaders } from "./security.ts";

let runtime: TestRuntime;
let client: TestClient;

beforeEach(async () => {
	runtime = await createTestRuntime();
	const webDir = runtime.config.webDir;
	if (webDir === null) throw new Error("The test runtime always names a web folder");
	await mkdir(webDir, { recursive: true });
	await writeFile(join(webDir, "index.html"), "<!doctype html><title>t</title>");
	client = await signedInApp(runtime);
});

afterEach(async () => {
	await runtime.dispose();
});

function expectCommonHeaders(response: Response) {
	expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
	expect(response.headers.get("X-Frame-Options")).toBe("DENY");
	expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
	expect(response.headers.get("Permissions-Policy")).toContain("microphone=()");
}

describe("security headers", () => {
	it("keep API answers out of every cache and give them no document policy", async () => {
		const response = await client.request("/api/people");
		expect(response.status).toBe(200);
		expectCommonHeaders(response);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Content-Security-Policy")).toBeNull();
	});

	it("are on error answers too, thrown or routed", async () => {
		const thrown = await client.request("/api/people/0190f0e0-0000-7000-8000-000000000000");
		expect(thrown.status).toBe(404);
		expectCommonHeaders(thrown);
		expect(thrown.headers.get("Cache-Control")).toBe("no-store");

		const unknown = await client.anonymous("/api/no-such-route");
		expect(unknown.status).toBe(401);
		expectCommonHeaders(unknown);
		expect(unknown.headers.get("Cache-Control")).toBe("no-store");
	});

	const policy = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
	it.each(["image/svg+xml", "text/html", "image/jpeg", "image/png", "image/webp"])(
		"serves %s blobs with a sandbox and only safe images inline",
		async (mime) => {
			const sha = await saveBlob(runtime.ctx, runtime.ctx.db, {
				mime,
				bytes: Buffer.from("picture"),
			});
			const response = await client.request(`/api/blobs/${sha}`);
			expect(response.status).toBe(200);
			const safe = ["image/jpeg", "image/png", "image/webp"].includes(mime);
			expect(response.headers.get("Content-Type")).toBe(safe ? mime : "application/octet-stream");
			expect(response.headers.get("Content-Disposition")).toBe(safe ? null : "attachment");
			expect(response.headers.get("Content-Security-Policy")).toBe(policy);
			expect(response.headers.get("ETag")).toBe(`"${sha}"`);
			expectCommonHeaders(response);
		},
	);

	it("preserves an HTML route's own policy", async () => {
		const app = new Hono();
		app.use(securityHeaders());
		app.get("/", (c) => c.html("page", 200, { "Content-Security-Policy": policy }));
		expect((await app.request("/")).headers.get("Content-Security-Policy")).toBe(policy);
	});

	it("leave a route's own caching alone", async () => {
		const sha = "a".repeat(64);
		const response = await client.request(`/api/blobs/${sha}`, {
			headers: { "If-None-Match": `"${sha}"` },
		});
		expect(response.status).toBe(304);
		expect(response.headers.get("Content-Security-Policy")).toBe(policy);
		expect(response.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
		expectCommonHeaders(response);
	});

	it("give the web client a policy that allows only its own code and forbids framing", async () => {
		const response = await client.anonymous("/people");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expectCommonHeaders(response);
		const policy = response.headers.get("Content-Security-Policy");
		expect(policy).toBe(CONTENT_SECURITY_POLICY);
		expect(policy).toContain("script-src 'self'");
		expect(policy).toContain("frame-ancestors 'none'");
		expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
		// The client's files are not API answers: they keep their revalidation rule.
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
	});
});
