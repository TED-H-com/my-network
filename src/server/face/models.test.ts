import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	checkModels,
	DOWNLOAD_USER_AGENT,
	downloadModels,
	FACE_MODEL_FILES,
	type ModelFile,
} from "./models.ts";

const realModels = resolve(
	import.meta.dirname,
	"../../..",
	process.env.MYNETWORK_MODEL_DIR ?? "./models",
);
it.skipIf(!existsSync(realModels))("verifies both installed ONNX files", async () => {
	expect(await checkModels(realModels)).toEqual({
		present: FACE_MODEL_FILES,
		missing: [],
		damaged: [],
	});
});

describe("model installation", () => {
	const a = Buffer.from("local detector bytes");
	const b = Buffer.from([8, 0, 255, 3, 1, 42, 55]);
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(req.url ?? "");
		if (
			req.headers["user-agent"] !== DOWNLOAD_USER_AGENT ||
			req.headers.cookie ||
			req.headers.authorization
		) {
			res.writeHead(400).end();
			return;
		}
		switch (req.url) {
			case "/one":
				res.write(a.subarray(0, 3));
				res.end(a.subarray(3));
				break;
			case "/two":
				res.end(b);
				break;
			case "/redirect":
				res.writeHead(302, { location: "/two" }).end();
				break;
			case "/long":
				// Keep the response open. Waiting until EOF to count would hang here.
				res.write(Buffer.concat([a, b]));
				break;
			case "/stall":
				res.write(a.subarray(0, 2));
				break;
			case "/disconnect":
				res.destroy();
				break;
			default:
				res.writeHead(404).end();
		}
	});
	let root: string;
	let dir: string;
	let base: string;
	let one: ModelFile;
	let two: ModelFile;
	let files: ModelFile[];
	beforeAll(async () => {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No local test port");
		base = `http://127.0.0.1:${address.port}`;
		function model(name: string, data: Buffer): ModelFile {
			return {
				name,
				url: `${base}/${name}`,
				bytes: data.length,
				sha256: createHash("sha256").update(data).digest("hex"),
				licence: "CC0",
			};
		}
		one = model("one", a);
		two = model("two", b);
		files = [one, two];
	});
	afterAll(async () => {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	});
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "mn-models-"));
		dir = join(root, "install");
		requests.length = 0;
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("reports missing files, installs, skips verified files and replaces only damaged ones", async () => {
		expect(await checkModels(dir, files)).toEqual({ present: [], missing: files, damaged: [] });
		const progress = new Map<string, number>();
		await downloadModels(dir, {
			files,
			fetch,
			onProgress: (file, received) => progress.set(file.name, received),
		});
		expect(progress).toEqual(
			new Map([
				["one", a.length],
				["two", b.length],
			]),
		);
		expect(await readFile(join(dir, "one"))).toEqual(a);
		expect(await readFile(join(dir, "two"))).toEqual(b);
		expect((await checkModels(dir, files)).present).toEqual(files);
		await downloadModels(dir, { files });
		expect(requests).toEqual(["/one", "/two"]);
		await writeFile(join(dir, "one"), Buffer.alloc(a.length));
		expect((await checkModels(dir, files)).damaged).toEqual([one]);
		expect((await checkModels(dir, files, false)).present).toEqual(files);
		await downloadModels(dir, { files });
		expect(await readFile(join(dir, "one"))).toEqual(a);
		expect(requests).toEqual(["/one", "/two", "/one"]);
		expect((await readdir(dir)).sort()).toEqual(["one", "two"]);
	});

	it("rejects manifest paths outside the installation directory before fetching", async () => {
		await expect(
			downloadModels(dir, { files: [{ ...one, name: "../one" }] }),
		).rejects.toMatchObject({
			code: "bad_request",
		});
		expect(requests).toEqual([]);
		expect(await readdir(root)).toEqual([]);
	});

	it("follows HTTP redirects", async () => {
		await downloadModels(dir, { files: [{ ...two, url: `${base}/redirect` }] });
		expect(requests).toEqual(["/redirect", "/two"]);
		expect(await readFile(join(dir, "two"))).toEqual(b);
	});

	it.each(["wrong digest", "too short", "long", "404", "disconnect"])(
		"cleans up after %s",
		async (failure) => {
			const file = { ...one };
			if (failure === "wrong digest") file.sha256 = two.sha256;
			else if (failure === "too short") file.bytes++;
			else file.url = `${base}/${failure}`;
			await expect(downloadModels(dir, { files: [file] })).rejects.toMatchObject({
				code: "upstream_failed",
				message: expect.stringContaining(one.name),
			});
			expect(await readdir(dir)).toEqual([]);
		},
		5000,
	);

	it("aborts a stream in progress without replacing an existing file", async () => {
		const controller = new AbortController();
		await writeFile(join(root, one.name), b);
		await expect(
			downloadModels(root, {
				files: [{ ...one, url: `${base}/stall` }],
				signal: controller.signal,
				onProgress: () => controller.abort(),
			}),
		).rejects.toMatchObject({
			code: "upstream_failed",
			message: expect.stringContaining(one.name),
		});
		expect(await readdir(root)).toEqual([one.name]);
		expect(await readFile(join(root, one.name))).toEqual(b);
	});

	it("asks with a user agent that names neither the product nor the installation", () => {
		expect(DOWNLOAD_USER_AGENT).toBe("model-fetch/1.0");
	});

	// Root may write anywhere, so the folder below would not stop it.
	it.skipIf(process.getuid?.() === 0)(
		"blames the folder, not the download site, when it cannot be written",
		async () => {
			await mkdir(dir);
			await chmod(dir, 0o555);
			try {
				await expect(downloadModels(dir, { files: [one] })).rejects.toMatchObject({
					code: "internal",
					message: expect.stringContaining(dir),
				});
				expect(requests).toEqual([]);
				expect(await readdir(dir)).toEqual([]);
			} finally {
				await chmod(dir, 0o755);
			}
		},
	);

	it("distinguishes a timed out request", async () => {
		await expect(
			downloadModels(dir, {
				files: [{ ...one, url: `${base}/stall` }],
				signal: AbortSignal.timeout(100),
			}),
		).rejects.toMatchObject({
			code: "upstream_timeout",
			message: expect.stringContaining(one.name),
		});
		expect(await readdir(dir)).toEqual([]);
	});
});
