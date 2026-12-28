import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createImagingWorker } from "./worker.ts";

it.each([
	{
		failure: "an out-of-order reply",
		reply: "{id:id+1,result:42}",
		message: "Unexpected imaging worker response",
	},
	{
		failure: "a failed warm-up",
		reply: "{id,error:{code:'internal',message:'OpenCV could not be initialized'}}",
		message: "OpenCV could not be initialized",
	},
])("rejects the whole queue on $failure and starts a fresh worker", async ({ reply, message }) => {
	const threads: Worker[] = [];
	const client = createImagingWorker({
		spawn(entry) {
			const thread = threads.length
				? new Worker(entry)
				: new Worker(
						`
			const {parentPort}=require("node:worker_threads");
			parentPort.on("message",({id})=>parentPort.postMessage(${reply}));
		`,
						{ eval: true },
					);
			threads.push(thread);
			return thread;
		},
	});
	try {
		const results = await Promise.allSettled([client.warmUp(), client.warmUp()]);
		for (const result of results)
			expect(result).toMatchObject({
				status: "rejected",
				reason: { name: "AppError", message, code: "internal" },
			});
		await expect(client.warmUp()).resolves.toBeGreaterThan(0);
		expect(threads).toHaveLength(2);
	} finally {
		await client.close();
	}
});

it("ignores a timed-out thread's reply after its replacement starts", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let replacement: Promise<number> | undefined;
	let threads = 0;
	const client = createImagingWorker({
		timeoutMs: 1000,
		spawn(entry) {
			const thread = new Worker(entry);
			// Expire the first request exactly at delivery, before the client's listener sees it.
			if (++threads === 1)
				thread.once("message", () => {
					vi.advanceTimersByTime(1000);
					replacement = client.warmUp();
				});
			return thread;
		},
	});
	try {
		await expect(client.warmUp()).rejects.toMatchObject({
			code: "internal",
			message: "Imaging worker timed out",
		});
		await expect(replacement).resolves.toBeGreaterThan(0);
		expect(threads).toBe(2);
	} finally {
		vi.useRealTimers();
		await client.close();
	}
});
