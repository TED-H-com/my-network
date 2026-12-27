import { fork } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { detectCardQuad } from "../../src/server/imaging/detect.ts";
import { normalizePhoto } from "../../src/server/imaging/normalize.ts";
import { generateScene } from "../../src/server/imaging/synthetic.ts";
import { warpCard } from "../../src/server/imaging/warp.ts";
import { AppError } from "../../src/shared/errors.ts";
import { environment, statistics } from "./harness.ts";

export function imagingScene() {
	return generateScene({ width: 3000, height: 2250, seed: 42, background: "wood", shadow: false });
}

export async function processPhoto(image: Buffer) {
	const { bytes } = await normalizePhoto(image);
	const { quad, method } = await detectCardQuad(bytes);
	if (method === "full-frame") throw new AppError("internal", "No card outline detected");
	return warpCard(bytes, quad);
}

async function probe(image: Buffer, count: number) {
	const interval = 10;
	let maxDelayMs = 0;
	const start = performance.now();
	let last = start;
	const timer = setInterval(() => {
		const now = performance.now();
		maxDelayMs = Math.max(maxDelayMs, now - last - interval);
		last = now;
	}, interval);
	try {
		for (let i = 0; i < count; i++) await processPhoto(image);
		const totalMs = performance.now() - start;
		// Allow a tick delayed by the last operation to arrive outside the wall timer.
		await sleep(interval);
		return { maxDelayMs, totalMs };
	} finally {
		clearInterval(timer);
	}
}

async function sample(image: Buffer) {
	const cold = await probe(image, 1);
	const batch = await probe(image, 10);
	return { coldDelayMs: cold.maxDelayMs, batchDelayMs: batch.maxDelayMs, batchMs: batch.totalMs };
}

type Sample = Awaited<ReturnType<typeof sample>>;

function coldRun(image: Buffer): Promise<Sample> {
	return new Promise((resolve, reject) => {
		const child = fork(new URL(import.meta.url), [], { serialization: "advanced" });
		let result: Sample | undefined;
		child.once("message", (value: Sample) => {
			result = value;
		});
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (code === 0 && result) resolve(result);
			else reject(new AppError("internal", `Imaging benchmark stopped (${signal ?? code})`));
		});
		child.send(image);
	});
}

if (import.meta.main) {
	if (process.send) {
		process.once("message", async (image: Buffer) => process.send?.(await sample(image)));
	} else {
		// Scene projection itself uses OpenCV. Only the parent may do it before timing.
		const { image } = await imagingScene();
		const samples: Sample[] = [];
		for (let i = 0; i < 5; i++) samples.push(await coldRun(image));
		const median = (key: keyof Sample) => statistics(samples.map((s) => s[key])).median;
		const medians = {
			coldDelayMs: median("coldDelayMs"),
			batchDelayMs: median("batchDelayMs"),
			batchMs: median("batchMs"),
		};
		process.stdout.write(
			`${JSON.stringify({ environment: await environment(), samples, medians }, null, 2)}\n`,
		);
	}
}
