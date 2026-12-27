import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import sharp from "sharp";
import { afterEach, expect, it, vi } from "vitest";
import { AppError } from "../../shared/errors.ts";
import { fullFrameQuad } from "../../shared/geometry.ts";
import { detectCardQuad } from "./detect.ts";
import { warpCard } from "./warp.ts";
import { createImagingWorker, type ImagingWorker } from "./worker.ts";

let worker: ImagingWorker | undefined;
afterEach(async () => {
	vi.useRealTimers();
	await worker?.close();
	worker = undefined;
});

it("restricts the OpenCV runtime dependency to the worker entry", async () => {
	const references: string[] = [];
	const dependency = ["@techstark", "opencv-js"].join("/");
	for (const dir of ["src", "tools", "test", "scripts", "site/src"]) {
		for (const file of await readdir(dir, { recursive: true })) {
			if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
			const source = await readFile(join(dir, file), "utf8");
			const runtime = source.replace(`import type * as cv from "${dependency}";`, "");
			if (runtime.includes(dependency)) references.push(join(dir, file));
		}
	}
	expect(references).toEqual([join("src", "server", "imaging", "opencv-worker.ts")]);
});

// Recorded before moving the detector and warp into a worker. These scenes have
// no text, so the exact JPEG is independent of the host's installed fonts.
it.each([
	{
		method: "flood",
		shape: '<rect x="100" y="120" width="600" height="360" fill="#008200"/>',
		points: [
			[97, 115],
			[704, 117],
			[702, 484],
			[95, 482],
		],
		confidence: 0.8266893319676293,
		jpeg: "f3d76deb978edb003234d08995cd054edf9da86a1dea98f80281cd18c88e6944",
	},
	{
		method: "min-area-rect",
		shape: '<path d="M150 120H650L700 170V430L650 480H150L100 430V170Z" fill="#008200"/>',
		points: [
			[93, 113],
			[706, 113],
			[706, 486],
			[93, 486],
		],
		confidence: 0.5884261910915525,
		jpeg: "3397a9da1bb7760c8811ec7938fa6e7f75605e4fd5494e1d9690f3362c09ecfb",
	},
	{
		method: "contour",
		shape: '<rect x="100" y="80" width="500" height="300" fill="white"/>',
		points: [
			[99, 79],
			[600, 79],
			[600, 380],
			[99, 380],
		],
		confidence: 0.9479648241761227,
		jpeg: "241f9057f140c1715bb1fcbab0e5dddfae8019d76b51d09f7c75819cb8ac54df",
	},
])(
	"matches the original $method detection and JPEG",
	async ({ shape, method, points, confidence, jpeg }) => {
		const image = await sharp(
			Buffer.from(`<svg width="800" height="600" xmlns="http://www.w3.org/2000/svg">
	<rect width="800" height="600" fill="#ff0000"/>${shape}</svg>`),
		)
			.png()
			.toBuffer();
		const result = await detectCardQuad(image);
		expect(result).toEqual({ method, confidence, quad: points.map(([x, y]) => ({ x, y })) });
		const crop = await warpCard(image, result.quad);
		expect(createHash("sha256").update(crop.bytes).digest("hex")).toBe(jpeg);
	},
);

it("rebuilds a worker AppError with its HTTP status and details", async () => {
	worker = createImagingWorker();
	const invalid = worker.run({ kind: "detect", width: 40, height: 30, data: new Uint8Array(1) });
	await expect(invalid).rejects.toBeInstanceOf(AppError);
	await expect(invalid).rejects.toMatchObject({
		code: "bad_request",
		status: 400,
		message: "Invalid pixel buffer",
		details: { width: 40, height: 30, channels: 3 },
	});
	await expect(worker.warmUp()).resolves.toBeGreaterThan(0);
});

it("transfers pixels and answers concurrent calls in order on one worker", async () => {
	const spawn = vi.fn((entry: URL) => new Worker(entry));
	worker = createImagingWorker({ spawn });
	expect(spawn).not.toHaveBeenCalled();
	const client = worker;
	const size = { width: 80, height: 48 };
	const completed: number[] = [];
	const ids = Array.from({ length: 64 }, (_, i) => i);
	const calls = ids.map(async (id) => {
		const data = new Uint8Array(size.width * size.height * 3).fill(id);
		const result = await client.run({
			kind: "warp",
			data,
			...size,
			quad: fullFrameQuad(size.width, size.height),
			output: size,
		});
		completed.push(id);
		expect(data.byteLength).toBe(0);
		expect(result.every((value) => value === id)).toBe(true);
		expect(result.length).toBe(size.width * size.height * 3);
	});
	await Promise.all(calls);
	expect(completed).toEqual(ids);
	expect(spawn).toHaveBeenCalledTimes(1);
});

function failOnce(script: string, timeoutMs = 60_000) {
	const threads: Worker[] = [];
	worker = createImagingWorker({
		timeoutMs,
		spawn(entry) {
			const thread = threads.length === 0 ? new Worker(script, { eval: true }) : new Worker(entry);
			threads.push(thread);
			return thread;
		},
	});
	return { client: worker, threads };
}

it.each(["throw new Error('crash')", "process.exit(0)"])(
	"rejects all pending calls on %s and restarts",
	async (script) => {
		const { client, threads } = failOnce(script);
		const calls = await Promise.allSettled([client.warmUp(), client.warmUp(), client.warmUp()]);
		for (const call of calls) {
			expect(call).toMatchObject({
				status: "rejected",
				reason: { name: "AppError", code: "internal", status: 500 },
			});
		}
		await expect(client.warmUp()).resolves.toBeGreaterThan(0);
		expect(threads).toHaveLength(2);
	},
);

it("terminates a timed-out worker and recovers on the next call", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const { client, threads } = failOnce("setInterval(() => {}, 1000)", 5000);
	const calls = Promise.allSettled([client.warmUp(), client.warmUp()]);
	vi.advanceTimersByTime(5000);
	vi.useRealTimers();
	for (const call of await calls) {
		expect(call).toMatchObject({
			status: "rejected",
			reason: { code: "internal", status: 500, message: "Imaging worker timed out" },
		});
	}
	await expect(client.warmUp()).resolves.toBeGreaterThan(0);
	expect(threads[0]?.threadId).toBe(-1);
	expect(threads).toHaveLength(2);
});

it("closes with active and queued work and leaves no thread running", async () => {
	const { client, threads } = failOnce("setInterval(() => {}, 1000)");
	const calls = Promise.allSettled([client.warmUp(), client.warmUp()]);
	await client.close();
	for (const call of await calls) {
		expect(call).toMatchObject({
			status: "rejected",
			reason: { code: "internal", message: "Imaging worker closed" },
		});
	}
	await expect(client.warmUp()).rejects.toBeInstanceOf(AppError);
	expect(threads).toHaveLength(1);
	expect(threads[0]?.threadId).toBe(-1);
});
