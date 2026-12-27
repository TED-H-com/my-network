import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyRelationship } from "../../shared/confirm.ts";
import { HTTP_STATUS } from "../../shared/errors.ts";
import { ApiError, errorFromResponse } from "./client.ts";
import { inCaptureOrder, prepareUpload, type Upload, UploadQueue } from "./uploads.ts";

const capture = { front: new File(["original"], "front.png"), relationship: emptyRelationship() };
function store() {
	const data = new Map<string, Upload>();
	let enumerated = 0;
	return {
		enumerated: () => enumerated,
		list: async () => {
			enumerated += data.size;
			return [...data.values()].reverse().map((item) => ({ ...item }));
		},
		get: async (key: string) => {
			enumerated++;
			const item = data.get(key);
			return item && { ...item };
		},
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
	vi.unstubAllGlobals();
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
	expect([...queue.snapshot().items]).toEqual([]);
	unsubscribe();
	stop();
});

it.each([400, 413, 415])(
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
			expect(item).toMatchObject({
				lastError: { code: "bad_request", reason: null, details: {} },
				attempts: 1,
				nextAt: null,
			});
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
	expect([...resumed.snapshot().items][0]).toMatchObject({ clientKey: key, attempts: 2 });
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

it("shares one channel and online listener and notifies once per completed capture", async () => {
	const target = new EventTarget();
	const add = vi.spyOn(target, "addEventListener");
	const remove = vi.spyOn(target, "removeEventListener");
	const close = vi.fn();
	const channel = vi.fn(
		class {
			close = close;
			postMessage = vi.fn();
		},
	);
	vi.stubGlobal("window", target);
	vi.stubGlobal("BroadcastChannel", channel);
	const queue = new UploadQueue(store(), async ({ clientKey }) => ({ id: clientKey }));
	const success = vi.fn();
	queue.onSuccess(success);
	const first = await queue.add(capture);
	const second = await queue.add(capture);
	const stop = queue.start();
	const again = queue.start();
	await tick();
	expect(channel).toHaveBeenCalledTimes(1);
	expect(add).toHaveBeenCalledExactlyOnceWith("online", queue.resume);
	expect(success.mock.calls).toEqual([
		[first, first],
		[second, second],
	]);
	stop();
	again();
	expect(close).toHaveBeenCalledTimes(1);
	expect(remove).toHaveBeenCalledExactlyOnceWith("online", queue.resume);
	await queue.add(capture);
	target.dispatchEvent(new Event("online"));
	await tick();
	expect(success).toHaveBeenCalledTimes(2);
});

it("pauses the whole queue on 401 without spending retries and resumes on sign-in", async () => {
	const storage = store();
	const send = vi
		.fn()
		.mockRejectedValueOnce(new ApiError("unauthorized", "Expired", 401))
		.mockResolvedValue({ id: "ok" });
	const queue = new UploadQueue(storage, send);
	const expired = vi.fn();
	const success = vi.fn();
	queue.onSuccess(success);
	await queue.add(capture);
	await queue.add(capture);
	const before = await storage.list();
	const stop = queue.start(expired);
	await tick();
	queue.resume();
	await vi.advanceTimersByTimeAsync(600000);
	expect(send).toHaveBeenCalledTimes(1);
	expect(expired).toHaveBeenCalledTimes(1);
	expect(await storage.list()).toEqual(before);
	expect(success).not.toHaveBeenCalled();
	const finish = queue.start(expired);
	stop();
	await tick();
	expect(send).toHaveBeenCalledTimes(3);
	expect(success).toHaveBeenCalledTimes(2);
	expect(await storage.list()).toEqual([]);
	finish();
});

it("batch listing stays linear while draining 200 captures in order", async () => {
	const storage = store();
	const keys: string[] = [];
	const queue = new UploadQueue(storage, async ({ clientKey }) => {
		keys.push(clientKey);
		return { id: clientKey };
	});
	const expected = [];
	for (let i = 0; i < 200; i++) expected.push(await queue.add(capture));
	const stop = queue.start();
	await tick();
	stop();
	expect(keys).toEqual(expected);
	expect(storage.enumerated()).toBeLessThanOrEqual(400);
	expect([...queue.snapshot().items]).toEqual([]);
});

it.each(["rate_limited", "busy", "quota_exceeded"] as const)(
	"queue delay %s survives restart and reconnect",
	async (code) => {
		const storage = store();
		const now = Date.now();
		const times: number[] = [];
		const send = async () => {
			times.push(Date.now() - now);
			if (times.length === 1)
				throw errorFromResponse(
					HTTP_STATUS[code],
					{ error: { code, message: code } },
					new Headers({ "Retry-After": "30" }),
				);
			return { id: "sent" };
		};
		const first = new UploadQueue(storage, send);
		const key = await first.add(capture);
		const stop = first.start();
		await vi.advanceTimersByTimeAsync(6000);
		stop();
		const queue = new UploadQueue(storage, send);
		const finish = queue.start();
		await tick();
		queue.resume();
		await vi.advanceTimersByTimeAsync(23999);
		expect(times).toEqual([0]);
		if (code === "quota_exceeded") {
			await vi.advanceTimersByTimeAsync(600000);
			expect(times).toEqual([0]);
			expect([...queue.snapshot().items][0]).toMatchObject({ nextAt: null, failure: "quota" });
			await queue.resolve(key, false);
			await tick();
			expect(times).toEqual([0, 629999]);
		} else {
			await vi.advanceTimersByTimeAsync(1);
			expect(times).toEqual([0, 30000]);
		}
		expect(await storage.list()).toEqual([]);
		finish();
	},
);

it("uses per-item JSON and HTTP-date deadlines while later captures pass", async () => {
	vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
	const now = Date.now();
	const sent: [string, number][] = [];
	const queue = new UploadQueue(store(), async ({ clientKey, attempts }) => {
		sent.push([clientKey, Date.now() - now]);
		if (!attempts && clientKey === one)
			throw new ApiError("busy", "busy", 503, { retryAfterSeconds: 120 });
		if (!attempts && clientKey === two)
			throw errorFromResponse(
				429,
				null,
				new Headers({
					"Retry-After": new Date(now + 15000).toUTCString(),
				}),
			);
		return { id: clientKey };
	});
	const one = await queue.add(capture);
	const two = await queue.add(capture);
	const three = await queue.add(capture);
	const stop = queue.start();
	await vi.advanceTimersByTimeAsync(120000);
	stop();
	expect(sent).toEqual([
		[one, 0],
		[two, 0],
		[three, 0],
		[two, 15000],
		[one, 120000],
	]);
});

it("retires a deleted capture without reporting success or discarding other conflicts", async () => {
	const storage = store();
	const queue = new UploadQueue(storage, async ({ clientKey }) => {
		throw new ApiError("conflict", "conflict", 409, {
			reason: clientKey === gone ? "capture_deleted" : "other",
		});
	});
	const success = vi.fn();
	const deleted = vi.fn();
	queue.onSuccess(success);
	queue.onDeleted(deleted);
	const gone = await queue.add(capture);
	const kept = await queue.add(capture);
	const stop = queue.start();
	await vi.advanceTimersByTimeAsync(600000);
	stop();
	expect(success).not.toHaveBeenCalled();
	expect(deleted).toHaveBeenCalledExactlyOnceWith(gone);
	expect(await storage.list()).toMatchObject([{ clientKey: kept, nextAt: null }]);
});

it("replaces only the refused photo and retries with the original key", async () => {
	const storage = store();
	const sent: Upload[] = [];
	const queue = new UploadQueue(storage, async (item) => {
		sent.push(item);
		if (sent.length === 1) throw new ApiError("payload_too_large", "oversize", 413);
		return { id: "sent" };
	});
	const original = {
		...capture,
		relationship: { ...capture.relationship, occasion: "Coffee" },
		back: new File(["back"], "back.jpg"),
		portrait: new File(["face"], "face.jpg"),
	};
	const key = await queue.add(original);
	const stop = queue.start();
	await tick();
	const file = new File(["small"], "small.jpg");
	await queue.resolve(key, false, { side: "back", file });
	await tick();
	stop();
	expect(sent).toHaveLength(2);
	expect(sent[1]).toMatchObject({ ...original, back: file, clientKey: key, attempts: 0 });
	expect(sent[1]?.back).toBe(file);
	expect(await storage.list()).toEqual([]);
});

it("replays the same key, photos and relationship after an aborted put", async () => {
	const storage = store();
	const put = vi.fn(storage.put).mockRejectedValueOnce(new Error("aborted"));
	const queue = new UploadQueue({ ...storage, put }, async ({ clientKey }) => ({ id: clientKey }));
	const draft = {
		...capture,
		back: new File(["back"], "back.jpg"),
		portrait: new File(["portrait"], "portrait.jpg"),
		relationship: { ...emptyRelationship(), occasion: "Coffee" },
	};
	const submission = prepareUpload(draft);
	await expect(queue.add(submission)).rejects.toThrow("aborted");
	draft.relationship.occasion = "Edited";
	draft.back = new File(["changed"], "changed.jpg");
	await vi.advanceTimersByTimeAsync(100);
	const key = await queue.add(submission);
	const first = put.mock.calls[0]?.[0];
	const saved = await storage.get(key);
	expect(saved).toEqual(first);
	expect(saved?.back).toBe(first?.back);
	expect(saved?.portrait).toBe(draft.portrait);
	expect(saved?.front).toBe(draft.front);
	expect(saved?.relationship.occasion).toBe("Coffee");
	expect(saved?.back?.name).toBe("back.jpg");
});

it.each(["0", "Sat, 01 Jan 2000 00:00:00 GMT"])(
	"floors Retry-After %s across reconnect while another capture passes",
	async (header) => {
		const sent: string[] = [];
		const queue = new UploadQueue(store(), async ({ clientKey, attempts }) => {
			sent.push(clientKey);
			if (clientKey === first && attempts < 50)
				throw errorFromResponse(429, null, new Headers({ "Retry-After": header }));
			return { id: clientKey };
		});
		const first = await queue.add(capture);
		const second = await queue.add(capture);
		const stop = queue.start();
		await tick();
		queue.resume();
		await vi.advanceTimersByTimeAsync(999);
		expect(sent).toEqual([first, second]);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toEqual([first, second, first]);
		stop();
	},
);

it("rotates a refusal behind ready cards even when a slow send outlasts its delay", async () => {
	const sent: string[] = [];
	const queue = new UploadQueue(store(), async ({ clientKey, attempts }) => {
		sent.push(clientKey);
		if (clientKey === first && !attempts)
			throw new ApiError("busy", "busy", 503, { retryAfterSeconds: 1 });
		if (clientKey === second) await new Promise((resolve) => setTimeout(resolve, 1500));
		return { id: clientKey };
	});
	const first = await queue.add(capture);
	const second = await queue.add(capture);
	const third = await queue.add(capture);
	const stop = queue.start();
	await vi.advanceTimersByTimeAsync(1500);
	stop();
	expect(sent).toEqual([first, second, third, first]);
});

it("drains past a paused prefix with linear deadline reads and no per-send array copies", async () => {
	const storage = store();
	const size = 800;
	for (let i = 0; i < size; i++) {
		await storage.put({
			...capture,
			clientKey: String(i),
			createdAt: i,
			attempts: 0,
			lastError: "",
			nextAt: i < size / 2 ? null : 0,
		});
	}
	let inspected = 0;
	let shared = 0;
	const queue = new UploadQueue(
		{
			...storage,
			list: async () =>
				(await storage.list()).map((row) => ({
					...row,
					get nextAt() {
						inspected++;
						return row.nextAt;
					},
				})),
		},
		async ({ clientKey }) => ({ id: clientKey }),
	);
	let previous = queue.snapshot().items;
	queue.subscribe(() => {
		const { items } = queue.snapshot();
		if (
			previous.ready &&
			previous.ready.next === items.ready &&
			previous.deferred === items.deferred
		)
			shared++;
		previous = items;
	});
	const stop = queue.start();
	await tick();
	stop();
	expect(queue.snapshot().items).toHaveLength(size / 2);
	expect(storage.enumerated()).toBe(size + size / 2);
	expect(inspected).toBeLessThanOrEqual(6 * size);
	expect(shared).toBe(size / 2);
});

it("keeps only the matching receipt when another tab delivers during a pause", async () => {
	const close = vi.fn();
	let channel!: BroadcastChannel;
	vi.stubGlobal("window", new EventTarget());
	vi.stubGlobal(
		"BroadcastChannel",
		class {
			constructor() {
				channel = this as unknown as BroadcastChannel;
			}
			close = close;
			postMessage = vi.fn();
		},
	);
	const send = vi.fn();
	const queue = new UploadQueue(store(), send);
	const item = prepareUpload(capture);
	const receipt = { clientKey: item.clientKey, id: "" };
	await queue.add(item, receipt);
	const stop = queue.start();
	stop();
	const deliver = (key: string, id: string) =>
		channel.onmessage?.(new MessageEvent("message", { data: { key, id } }));
	expect(close).not.toHaveBeenCalled();
	deliver("other", "unrelated");
	expect(receipt.id).toBe("");
	deliver(item.clientKey, "delivered");
	await tick();
	expect(receipt).toEqual({ clientKey: item.clientKey, id: "delivered" });
	expect(queue.snapshot().items).toHaveLength(0);
	expect(close).toHaveBeenCalledOnce();
	expect(send).not.toHaveBeenCalled();
});

it("lists captures in the order taken while their delivery order rotates", async () => {
	const queue = new UploadQueue(store(), async () => {
		throw new ApiError("network", "down", 0);
	});
	const first = await queue.add(capture);
	await vi.advanceTimersByTimeAsync(1);
	const second = await queue.add(capture);
	const stop = queue.start();
	// Both fail; the second failure lands last and rotates ahead in the queue's own order.
	await vi.advanceTimersByTimeAsync(10);
	const rows = [...queue.snapshot().items].map((item) => item.clientKey);
	expect(rows).toEqual([second, first]);
	expect(inCaptureOrder(queue.snapshot().items).map((item) => item.clientKey)).toEqual([
		first,
		second,
	]);
	stop();
});
