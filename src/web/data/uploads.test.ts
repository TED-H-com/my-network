import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyRelationship } from "../../shared/confirm.ts";
import { ApiError } from "./client.ts";
import { type Upload, UploadQueue } from "./uploads.ts";

const capture = { front: new File(["original"], "front.png"), relationship: emptyRelationship() };
function store() {
	const data = new Map<string, Upload>();
	return {
		list: async () => [...data.values()].reverse().map((item) => ({ ...item })),
		put: async (item: Upload) => {
			data.set(item.clientKey, item);
		},
		remove: async (key: string) => {
			data.delete(key);
		},
	};
}
const tick = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

it("commits before sending, orders by age and never runs two sends", async () => {
	const storage = store();
	let active = 0;
	let peak = 0;
	const order: string[] = [];
	const queue = new UploadQueue(storage, async (item) => {
		active++;
		peak = Math.max(peak, active);
		order.push(item.clientKey);
		expect(await storage.list()).toContainEqual(item);
		await new Promise((resolve) => setTimeout(resolve, 20));
		active--;
		return { id: item.clientKey };
	});
	const one = await queue.add(capture);
	await vi.advanceTimersByTimeAsync(1);
	const two = await queue.add(capture);
	const stop = queue.start();
	await tick();
	const three = await queue.add(capture);
	queue.resume();
	await vi.advanceTimersByTimeAsync(80);
	expect(order).toEqual([one, two, three]);
	expect(peak).toBe(1);
	expect(await storage.list()).toEqual([]);
	stop();
});

it("retries network, server, rate limits and timeouts with one key at each deadline", async () => {
	const statuses = [0, 500, 408, 429, 503, 502];
	const times: number[] = [];
	const keys: string[] = [];
	const queue = new UploadQueue(store(), async (item) => {
		times.push(Date.now());
		keys.push(item.clientKey);
		const status = statuses.shift();
		if (status !== undefined) throw new ApiError(status ? "internal" : "network", "down", status);
		return { id: "server-id" };
	});
	const success = vi.fn();
	const unsubscribe = queue.onSuccess(success);
	const now = Date.now();
	const key = await queue.add(capture);
	const stop = queue.start();
	await vi.advanceTimersByTimeAsync(700000);
	expect(times.map((time) => time - now)).toEqual([0, 2000, 7000, 22000, 82000, 382000, 682000]);
	expect(new Set(keys)).toEqual(new Set([key]));
	expect(success).toHaveBeenCalledWith(key, "server-id");
	expect(queue.snapshot().items).toEqual([]);
	unsubscribe();
	stop();
});

it.each([400, 413, 415, 401])(
	"stops on %s, allows discard or explicit retry and does not block other cards",
	async (status) => {
		let fails = true;
		const queue = new UploadQueue(store(), async (item) => {
			if (fails && item.front.name === "front.png")
				throw new ApiError("bad_request", "invalid photo", status);
			return { id: "ok" };
		});
		const first = await queue.add(capture);
		const second = await queue.add(capture);
		await queue.add({ ...capture, front: new File(["next"], "next.jpg") });
		const stop = queue.start();
		await vi.advanceTimersByTimeAsync(600000);
		queue.resume();
		await tick();
		expect(queue.snapshot().items).toHaveLength(2);
		for (const item of queue.snapshot().items)
			expect(item).toMatchObject({ lastError: "invalid photo", attempts: 1, nextAt: null });
		await queue.resolve(first, true);
		fails = false;
		await queue.resolve(second, false);
		await tick();
		expect(queue.snapshot().items).toHaveLength(0);
		stop();
	},
);

it("resumes without waiting on restart and when the connection returns", async () => {
	const storage = store();
	const sender = vi
		.fn()
		.mockRejectedValueOnce(new TypeError("offline"))
		.mockRejectedValueOnce(new TypeError("offline"))
		.mockResolvedValue({ id: "done" });
	const initial = new UploadQueue(storage, sender);
	const key = await initial.add(capture);
	const stop = initial.start();
	await tick();
	stop();
	const resumed = new UploadQueue(storage, sender);
	const listener = vi.fn();
	const unsubscribe = resumed.subscribe(listener);
	const finish = resumed.start();
	await tick();
	expect(resumed.snapshot().items[0]).toMatchObject({ clientKey: key, attempts: 2 });
	resumed.resume();
	await tick();
	expect(sender).toHaveBeenCalledTimes(3);
	expect(resumed.snapshot().items).toHaveLength(0);
	expect(listener).toHaveBeenCalled();
	unsubscribe();
	finish();
});

it("never sends a capture when persistence fails", async () => {
	const send = vi.fn();
	const queue = new UploadQueue(
		{ ...store(), put: vi.fn().mockRejectedValue(new Error("quota")) },
		send,
	);
	const stop = queue.start();
	await expect(queue.add(capture)).rejects.toThrow("quota");
	await tick();
	expect(send).not.toHaveBeenCalled();
	stop();
});
