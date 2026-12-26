import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { AppError } from "../../shared/errors.ts";

export const FACE_MODEL_ID = "yunet-2023mar+sface-2021dec";
/** Says nothing about the installation that asks. */
export const DOWNLOAD_USER_AGENT = "model-fetch/1.0";
const base =
	"https://github.com/opencv/opencv_zoo/raw/48b10fa505aeb51fbd127fc60a5c660040e823b7/models";

export interface ModelFile {
	name: string;
	url: string;
	sha256: string;
	bytes: number;
	licence: string;
}

export const FACE_MODEL_FILES = [
	{
		name: "face_detection_yunet_2023mar.onnx",
		url: `${base}/face_detection_yunet/face_detection_yunet_2023mar.onnx`,
		sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
		bytes: 232589,
		licence: "MIT",
	},
	{
		name: "face_recognition_sface_2021dec.onnx",
		url: `${base}/face_recognition_sface/face_recognition_sface_2021dec.onnx`,
		sha256: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
		bytes: 38696353,
		licence: "Apache-2.0",
	},
] as const satisfies readonly ModelFile[];

interface ModelStatus {
	present: ModelFile[];
	missing: ModelFile[];
	damaged: ModelFile[];
}

async function digest(path: string) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

export async function checkModels(
	dir: string,
	files: readonly ModelFile[] = FACE_MODEL_FILES,
	verify = true,
): Promise<ModelStatus> {
	const status: ModelStatus = { present: [], missing: [], damaged: [] };
	for (const file of files) {
		if (
			!file.name ||
			basename(file.name) !== file.name ||
			file.name === "." ||
			file.name === ".."
		) {
			throw new AppError("bad_request", "A model file name must be a single path component");
		}
		const path = join(dir, file.name);
		try {
			const info = await stat(path);
			const valid =
				info.isFile() &&
				info.size === file.bytes &&
				(!verify || (await digest(path)) === file.sha256);
			status[valid ? "present" : "damaged"].push(file);
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new AppError("not_configured", `Cannot read model at ${path}`, { cause });
			}
			status.missing.push(file);
		}
	}
	return status;
}

interface DownloadOptions {
	files?: readonly ModelFile[];
	fetch?: typeof fetch;
	signal?: AbortSignal;
	onProgress?: (file: ModelFile, received: number) => void;
}

async function streamModel(
	handle: FileHandle,
	dir: string,
	file: ModelFile,
	options: DownloadOptions,
) {
	const { signal, onProgress } = options;
	const response = await (options.fetch ?? fetch)(file.url, {
		headers: { "User-Agent": DOWNLOAD_USER_AGENT },
		signal: signal ?? null,
	});
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel();
		throw new AppError("upstream_failed", `${file.name} returned HTTP ${response.status}`);
	}
	const hash = createHash("sha256");
	let received = 0;
	for await (const chunk of response.body) {
		signal?.throwIfAborted();
		received += chunk.byteLength;
		if (received > file.bytes) {
			throw new AppError("upstream_failed", `${file.name} exceeds ${file.bytes} bytes`);
		}
		hash.update(chunk);
		await handle.writeFile(chunk).catch((cause: unknown) => {
			throw cannotWrite(dir, cause);
		});
		onProgress?.(file, received);
	}
	if (received !== file.bytes || hash.digest("hex") !== file.sha256) {
		throw new AppError("upstream_failed", `Size or SHA-256 mismatch for ${file.name}`);
	}
}

/** A full disk or a folder that cannot be written is not the download site's fault. */
function cannotWrite(dir: string, cause: unknown): AppError {
	return new AppError("internal", `Cannot write face models into ${dir}`, { cause });
}

async function download(dir: string, file: ModelFile, options: DownloadOptions) {
	const target = join(dir, file.name);
	const temp = `${target}.${randomUUID()}.part`;
	const handle = await open(temp, "wx").catch((cause: unknown) => {
		throw cannotWrite(dir, cause);
	});
	try {
		try {
			await streamModel(handle, dir, file, options);
		} finally {
			await handle.close();
		}
		options.signal?.throwIfAborted();
		await rename(temp, target).catch((cause: unknown) => {
			throw cannotWrite(dir, cause);
		});
	} catch (error) {
		// The failure above is the one worth reporting, not a leftover that would not go away.
		await unlink(temp).catch(() => undefined);
		throw error;
	}
}

export async function downloadModels(dir: string, options: DownloadOptions = {}): Promise<void> {
	const files = options.files ?? FACE_MODEL_FILES;
	const { present } = await checkModels(dir, files);
	for (const file of files) {
		if (present.includes(file)) continue;
		await mkdir(dir, { recursive: true }).catch((cause: unknown) => {
			throw cannotWrite(dir, cause);
		});
		try {
			await download(dir, file, options);
		} catch (cause) {
			if (cause instanceof AppError) throw cause;
			const timeout = options.signal?.aborted && options.signal.reason?.name === "TimeoutError";
			throw new AppError(
				timeout ? "upstream_timeout" : "upstream_failed",
				`Could not download ${file.name} to ${dir}`,
				{ cause },
			);
		}
	}
}
