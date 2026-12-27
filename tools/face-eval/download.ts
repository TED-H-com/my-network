import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { AppError, badRequest } from "../../src/shared/errors.ts";
import { type Manifest, readManifest } from "./manifest.ts";

const ALLOWED_HOSTS = ["upload.wikimedia.org"];
const MAX_BYTES = 30_000_000;

function requester(testServer?: URL) {
	let first = true;
	return async (url: URL) => {
		const allowed = testServer
			? url.protocol === "http:" && url.hostname === "127.0.0.1" && url.origin === testServer.origin
			: url.protocol === "https:" && ALLOWED_HOSTS.includes(url.host);
		if (!allowed || url.username || url.password) throw badRequest("Download URL is not allowed");
		if (!first) await pause(500);
		first = false;
		return fetch(url, {
			redirect: "manual",
			headers: { "User-Agent": "my-network-face-eval/1" },
			signal: AbortSignal.timeout(30_000),
		});
	};
}

type RequestFile = ReturnType<typeof requester>;

async function responseBody(url: URL, request: RequestFile) {
	for (let redirects = 0; redirects <= 5; redirects++) {
		const response = await request(url);
		if (response.status === 200 && response.body) {
			if (Number(response.headers.get("content-length")) > MAX_BYTES) {
				await response.body.cancel();
				throw new AppError("payload_too_large", "Download exceeds 30 MB");
			}
			return response.body;
		}
		await response.body?.cancel();
		const location = response.headers.get("location");
		if (!location || ![301, 302, 303, 307, 308].includes(response.status))
			throw new AppError("upstream_failed", `HTTP ${response.status}`);
		const next = new URL(location, url);
		if (next.origin !== url.origin) throw badRequest("Refused redirect to a different origin");
		url = next;
	}
	throw new AppError("upstream_failed", "Too many redirects");
}

async function save(handle: FileHandle, url: URL, sha256: string, request: RequestFile) {
	try {
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const chunk of await responseBody(url, request)) {
			bytes += chunk.byteLength;
			if (bytes > MAX_BYTES) throw new AppError("payload_too_large", "Download exceeds 30 MB");
			hash.update(chunk);
			await handle.writeFile(chunk);
		}
		if (hash.digest("hex") !== sha256) throw new AppError("upstream_failed", "SHA-256 mismatch");
	} finally {
		await handle.close();
	}
}

async function present(path: string, sha256: string) {
	const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!info) return false;
	if (!info.isFile()) throw new AppError("conflict", "Existing path is not a regular file");
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	if (hash.digest("hex") !== sha256)
		throw new AppError("conflict", "Existing file has the wrong SHA-256, left untouched");
	return true;
}

async function downloadOne(folder: string, item: Manifest[number], request: RequestFile) {
	const { file, downloadUrl, sha256 } = item;
	if (!downloadUrl || !sha256) throw badRequest("Both downloadUrl and sha256 are required");
	const path = join(folder, file);
	if (await present(path, sha256)) return "skipped";
	await mkdir(folder, { recursive: true });
	const temp = join(folder, `.${randomUUID()}.part`);
	const handle = await open(temp, "wx");
	try {
		await save(handle, new URL(downloadUrl), sha256, request);
		// A no-clobber rename: unlike rename(), link fails if another writer created the target.
		await link(temp, path);
		return "saved";
	} finally {
		await unlink(temp);
	}
}

export async function download(path: string, folder: string, testServer?: URL) {
	const manifest = await readManifest(path);
	const request = requester(testServer);
	const counts = { saved: 0, skipped: 0, failed: 0 };
	for (const item of manifest) {
		try {
			const outcome = await downloadOne(folder, item, request);
			counts[outcome]++;
			process.stderr.write(`${item.file} — ${outcome}\n`);
		} catch (error) {
			counts.failed++;
			process.stderr.write(
				`${item.file} — failed: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	}
	process.stdout.write(
		`${counts.saved} saved, ${counts.skipped} skipped, ${counts.failed} failed\n`,
	);
	return counts;
}

async function main() {
	const [path, folder] = process.argv.slice(2);
	if (!path || !folder || process.argv.length !== 4)
		throw badRequest("Usage: node tools/face-eval/download.ts <manifest.json> <folder>");
	if ((await download(path, folder)).failed) process.exitCode = 1;
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
