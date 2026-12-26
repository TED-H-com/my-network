import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { DOWNLOAD_USER_AGENT } from "../../src/server/face/models.ts";
import { fetchModels } from "./fetch-models.ts";

const baseUrl = "https://models.test/pinned/";
const contents = new Map([
	["a.onnx", "detector"],
	["b.onnx", "recognizer"],
]);
const files = Array.from(contents, ([name, body]) => ({
	name,
	url: name,
	bytes: Buffer.byteLength(body),
	sha256: createHash("sha256").update(body).digest("hex"),
	licence: "MIT",
}));

const requests: string[] = [];
const server = createServer((req, res) => {
	const path = req.url ?? "";
	requests.push(path);
	if (req.headers["user-agent"] !== DOWNLOAD_USER_AGENT) {
		res.writeHead(403).end();
	} else if (path === "/pinned/a.onnx") {
		res.writeHead(302, { location: "../raw/a.onnx" }).end();
	} else if (path === "/pinned/downgrade") {
		res.writeHead(302, { location: "http://models.test/raw/a.onnx" }).end();
	} else if (path === "/pinned/loop") {
		res.writeHead(307, { location: "loop" }).end();
	} else if (path === "/raw/a.onnx" || path === "/pinned/b.onnx") {
		res.end(contents.get(path.slice(path.lastIndexOf("/") + 1)));
	} else {
		res.writeHead(404).end();
	}
});

let root: string;
let dir: string;
let local: string;

// Keep HTTPS validation in the production path. Only the test transport uses loopback HTTP.
const localFetch: typeof fetch = (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input.toString());
	expect(url.origin).toBe("https://models.test");
	expect(init?.redirect).toBe("manual");
	return fetch(local + url.pathname, init);
};
const options = { files, baseUrl, fetch: localFetch };

beforeAll(async () => {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing local HTTP address");
	local = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mn-fetch-"));
	dir = join(root, "models");
	requests.length = 0;
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("downloads both models through HTTPS redirects, skips valid files and repairs same-size damage", async () => {
	await fetchModels(dir, options);
	expect(requests).toEqual(["/pinned/a.onnx", "/raw/a.onnx", "/pinned/b.onnx"]);
	for (const [name, body] of contents) expect(await readFile(join(dir, name), "utf8")).toBe(body);
	requests.length = 0;
	await fetchModels(dir, options);
	expect(requests).toEqual([]);
	await writeFile(join(dir, "b.onnx"), "x".repeat("recognizer".length));
	await fetchModels(dir, options);
	expect(requests).toEqual(["/pinned/b.onnx"]);
	expect(await readFile(join(dir, "b.onnx"), "utf8")).toBe("recognizer");
});

it("rejects an incorrect digest without replacing an existing file or leaving a partial download", async () => {
	await writeFile(join(root, "a.onnx"), "old");
	const bad = files.map((file) => ({ ...file, sha256: "0".repeat(64) }));
	await expect(fetchModels(root, { ...options, files: bad })).rejects.toThrow("SHA-256");
	expect(await readdir(root)).toEqual(["a.onnx"]);
	expect(await readFile(join(root, "a.onnx"), "utf8")).toBe("old");
});

it.each(["http://models.test/", "file:///tmp/", "invalid"])(
	"refuses %s before requesting a file",
	async (base) => {
		await expect(fetchModels(dir, { ...options, baseUrl: base })).rejects.toThrow("HTTPS");
		expect(requests).toEqual([]);
	},
);

it("rejects an absolute HTTP URL even with an HTTPS base", async () => {
	const insecure = files.map((file) => ({ ...file, url: local }));
	await expect(fetchModels(dir, { ...options, files: insecure })).rejects.toThrow("HTTPS");
	expect(requests).toEqual([]);
});

it.each([
	["downgrade", "HTTPS"],
	["loop", "Too many redirects"],
	["missing", "HTTP 404"],
])("aborts on %s without writing a model", async (url, message) => {
	const broken = files.map((file) => ({ ...file, url }));
	await expect(fetchModels(dir, { ...options, files: broken })).rejects.toThrow(message);
	expect(await readdir(dir)).toEqual([]);
	expect(requests.every((path) => path === `/pinned/${url}`)).toBe(true);
});
