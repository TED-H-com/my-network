import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { download } from "./download.ts";
import { readManifest } from "./manifest.ts";

const fixtures = resolve(import.meta.dirname, "../../test/fixtures/faces");
const manifest = join(fixtures, "manifest.json");
const [portrait] = await readManifest(manifest);
const bytes = await readFile(join(fixtures, "abraham-lincoln-1.jpg"));
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const sha256 = digest(bytes);
const requests: string[] = [];
let local: URL;
let dir: string;
let path: string;
let folder: string;

const server = createServer(async (req, res) => {
	requests.push(req.url ?? "");
	if (req.headers["user-agent"] !== "my-network-face-eval/1") {
		res.writeHead(403).end();
	} else if (req.url === "/redirect") {
		res.writeHead(302, { location: "/ok" }).end();
	} else if (req.url === "/other") {
		res.writeHead(302, { location: `http://localhost:${local.port}/ok` }).end();
	} else if (req.url === "/large") {
		res.writeHead(200, { "content-length": 30_000_001 }).end();
	} else if (req.url === "/chunked") {
		res.write(Buffer.alloc(15_000_000));
		res.end(Buffer.alloc(15_000_001));
	} else if (req.url === "/race") {
		await writeFile(join(folder, "race.jpg"), "created during download");
		res.end(bytes);
	} else if (req.url === "/ok") {
		res.end(bytes);
	} else {
		res.writeHead(404).end();
	}
});

beforeAll(async () => {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback address");
	local = new URL(`http://127.0.0.1:${address.port}`);
});
afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "mn-face-download-"));
	path = join(dir, "manifest.json");
	folder = join(dir, "photos");
	requests.length = 0;
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function entry(file: string, url = "/ok") {
	return { ...portrait, file, downloadUrl: new URL(url, local).href, sha256 };
}
async function run(...entries: unknown[]) {
	await writeFile(path, JSON.stringify(entries));
	return download(path, folder, local);
}

it("saves verified bytes after a same-host redirect and skips a valid file", async () => {
	const image = { ...entry("verified.jpg", "/redirect"), sha256: sha256.toUpperCase() };
	expect(await run(image)).toEqual({ saved: 1, skipped: 0, failed: 0 });
	expect(await readdir(folder)).toEqual(["verified.jpg"]);
	expect((await readFile(join(folder, "verified.jpg"))).equals(bytes)).toBe(true);
	expect(await run(image)).toEqual({ saved: 0, skipped: 1, failed: 0 });
	expect(requests).toEqual(["/redirect", "/ok"]);
});

it("removes a hash mismatch and continues to the next file", async () => {
	expect(await run({ ...entry("wrong.jpg"), sha256: "0".repeat(64) }, entry("good.jpg"))).toEqual({
		saved: 1,
		skipped: 0,
		failed: 1,
	});
	expect(requests).toEqual(["/ok", "/ok"]);
	expect(await readdir(folder)).toEqual(["good.jpg"]);
});

it("reports a wrong existing hash without replacing the file or making a request", async () => {
	await mkdir(folder);
	const target = join(folder, "existing.jpg");
	await writeFile(target, "keep me");
	await writeFile(path, JSON.stringify([entry("existing.jpg")]));
	await expect(
		promisify(execFile)(process.execPath, [join(import.meta.dirname, "download.ts"), path, folder]),
	).rejects.toMatchObject({
		code: 1,
		stderr: expect.stringContaining("Existing file has the wrong SHA-256"),
		stdout: "0 saved, 0 skipped, 1 failed\n",
	});
	expect(await readFile(target, "utf8")).toBe("keep me");
	expect(requests).toEqual([]);
});

it("preserves a file created while the request is in flight", async () => {
	expect(await run(entry("race.jpg", "/race"))).toMatchObject({ failed: 1 });
	expect(await readdir(folder)).toEqual(["race.jpg"]);
	expect(await readFile(join(folder, "race.jpg"), "utf8")).toBe("created during download");
});

it("refuses oversized declared and streamed bodies even with a matching hash", async () => {
	const large = { ...entry("large.jpg", "/chunked"), sha256: digest(Buffer.alloc(30_000_001)) };
	expect(await run(entry("declared.jpg", "/large"), large)).toEqual({
		saved: 0,
		skipped: 0,
		failed: 2,
	});
	expect(requests).toEqual(["/large", "/chunked"]);
	expect(await readdir(folder)).toEqual([]);
});

it("refuses another host before following a redirect and cleans up HTTP failures", async () => {
	expect(await run(entry("other.jpg", "/other"), entry("missing.jpg", "/missing"))).toMatchObject({
		failed: 2,
	});
	expect(requests).toEqual(["/other", "/missing"]);
	expect(await readdir(folder)).toEqual([]);
});

it("refuses HTTP, unlisted hosts and missing download metadata by default", async () => {
	await writeFile(
		path,
		JSON.stringify([
			entry("http.jpg", "http://upload.wikimedia.org/file"),
			entry("host.jpg", "https://127.0.0.1/file"),
			portrait,
		]),
	);
	await expect(
		promisify(execFile)(process.execPath, [join(import.meta.dirname, "download.ts"), path, folder]),
	).rejects.toMatchObject({
		code: 1,
		stderr: expect.stringMatching(
			/http.jpg.*not allowed\nhost.jpg.*not allowed\n.*downloadUrl and sha256/,
		),
		stdout: "0 saved, 0 skipped, 3 failed\n",
	});
	expect(requests).toEqual([]);
	expect(await readdir(folder)).toEqual([]);
});

it("validates all names before writing or requesting anything", async () => {
	for (const file of ["../escape", "a/b", "a\\b", "a..b", ".", "/absolute", ""]) {
		await expect(run(entry("valid.jpg"), entry(file))).rejects.toThrow("plain file name");
	}
	expect(existsSync(folder)).toBe(false);
	expect(requests).toEqual([]);
});

it("pins every photo of the modern set to an allowed URL and a SHA-256", async () => {
	// The README quotes results on exactly this set: re-measure before changing it.
	const modern = await readManifest(resolve(import.meta.dirname, "modern.json"));
	expect(modern).toHaveLength(46);
	expect(new Set(modern.map((item) => item.person)).size).toBe(19);
	for (const item of modern) {
		expect(item.expectedFaces).toBe(1);
		expect(new URL(item.downloadUrl ?? "").origin).toBe("https://upload.wikimedia.org");
		expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(item.license).toMatch(/^Public domain \(PD-/);
	}
});
