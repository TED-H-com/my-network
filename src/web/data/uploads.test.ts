import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyRelationship } from "../../shared/confirm.ts";
import { HTTP_STATUS } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { ApiError, errorFromResponse } from "./client.ts";
import {
	inCaptureOrder,
	prepareUpload,
	QueueFull,
	type Upload,
	UploadQueue,
	uploadBody,
} from "./uploads.ts";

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
		put: async (item: Upload, limit?: number) => {
			if (limit !== undefined && data.size >= limit) throw new QueueFull(data.size);
			data.set(item.clientKey, item);
		},
		remove: async (key: string) => {
			data.delete(key);
		},
	};
}
const tick = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function connectTabs() {
	const open = new Set<Channel>();
	class Channel {
		readonly name: string;
		onmessage?: (event: MessageEvent) => void;
		constructor(name: string) {
			this.name = name;
			open.add(this);
		}
		postMessage(data: unknown) {
			for (const peer of open) {
				if (peer === this || peer.name !== this.name) continue;
				queueMicrotask(() => {
					if (open.has(peer)) peer.onmessage?.(new MessageEvent("message", { data }));
				});
			}
		}
		close() {
			open.delete(this);
		}
	}
	vi.stubGlobal("window", new EventTarget());
	vi.stubGlobal("BroadcastChannel", Channel);
	return open;
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("keeps the selected introducer in the queued item and multipart relationship", async () => {
	const storage = store();
	const queue = new UploadQueue(storage, vi.fn());
	const relationship = {
		...emptyRelationship(),
		introducerPersonId: newId(),
		introducerText: "Example Guide",
	};
	const key = await queue.add({ ...capture, relationship });
	const saved = await storage.get(key);
	expect.assert(saved);
	expect(saved.relationship).toEqual(relationship);
	expect(uploadBody(saved).get("relationship")).toBe(JSON.stringify(relationship));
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
		await wait(20);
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

it("delivers a capture committed during the initial scan", async () => {
	const storage = store();
	const send = vi.fn().mockResolvedValue({ id: "sent" });
	const queue = new UploadQueue(
		{
			...storage,
			list: async () => {
				const rows = await storage.list();
				await wait(20);
				return rows;
			},
		},
		send,
	);
	const stop = queue.start();
	await tick();
	const key = await queue.add(capture);
	expect(send).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(20);
	stop();
	expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientKey: key }));
	expect(await storage.list()).toEqual([]);
});

it("sends two captures added mid-send in order before retrying the first", async () => {
	const storage = store();
	const sent: string[] = [];
	const queue = new UploadQueue(
		{
			...storage,
			put: async (item) => {
				// The retry deadline passes while the failed attempt is being persisted.
				if (item.attempts) await wait(1500);
				await storage.put(item);
			},
		},
		async ({ clientKey }) => {
			sent.push(clientKey);
			if (sent.length === 1) {
				await wait(20);
				throw new ApiError("busy", "busy", 503, { retryAfterSeconds: 1 });
			}
			return { id: clientKey };
		},
	);
	const first = await queue.add(capture);
	const stop = queue.start();
	await tick();
	expect(sent).toEqual([first]);
	const second = await queue.add(capture);
	const third = await queue.add(capture);
	await vi.advanceTimersByTimeAsync(1520);
	stop();
	expect(sent).toEqual([first, second, third, first]);
	expect(storage.enumerated()).toBe(1 + sent.length);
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
		const reads = storage.enumerated();
		const finish = queue.start();
		await tick();
		queue.resume();
		await vi.advanceTimersByTimeAsync(23999);
		// Server deadlines survive each snapshot without an extra retry lookup.
		expect(storage.enumerated() - reads).toBe(2);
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
		if (clientKey === second) await wait(1500);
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

it("keeps waiting captures in order when a later retry becomes ready first", async () => {
	const sent: string[] = [];
	const queue = new UploadQueue(store(), async ({ clientKey, attempts }) => {
		sent.push(clientKey);
		if (!attempts)
			throw new ApiError("busy", "busy", 503, { retryAfterSeconds: clientKey === third ? 1 : 2 });
		return { id: clientKey };
	});
	const first = await queue.add(capture);
	const second = await queue.add(capture);
	const third = await queue.add(capture);
	const stop = queue.start();
	await vi.advanceTimersByTimeAsync(1000);
	expect(sent).toEqual([first, second, third, third]);
	await vi.advanceTimersByTimeAsync(1000);
	stop();
	expect(sent.slice(4)).toEqual([first, second]);
});

it("keeps row and send order when another tab delivers a middle capture", async () => {
	connectTabs();
	const peer = new BroadcastChannel("my-network-uploads");
	const storage = store();
	const retries: string[] = [];
	const queue = new UploadQueue(storage, async ({ clientKey, attempts }) => {
		if (!attempts) throw new ApiError("busy", "busy", 503, { retryAfterSeconds: 1 });
		retries.push(clientKey);
		return { id: clientKey };
	});
	const first = await queue.add(capture);
	const second = await queue.add(capture);
	const third = await queue.add(capture);
	const fourth = await queue.add(capture);
	const stop = queue.start();
	await tick();
	// Deferred rows are newest first. Removing the second leaves two rows before it.
	await storage.remove(second);
	peer.postMessage({ key: second, id: "sent" });
	await tick();
	const remaining = queue.snapshot().items.map((row) => row.clientKey);
	await vi.advanceTimersByTimeAsync(1000);
	stop();
	peer.close();
	expect.soft(remaining).toEqual([fourth, third, first]);
	expect(retries).toEqual([first, third, fourth]);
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

it("accepts only matching delivery receipts after the worker has paused", async () => {
	const open = connectTabs();
	const storage = store();
	vi.stubGlobal("navigator", { onLine: false });
	const send = vi.fn();
	const queue = new UploadQueue(storage, send);
	const success = vi.fn();
	const deleted = vi.fn();
	queue.onSuccess(success);
	queue.onDeleted(deleted);
	const foreign = await queue.add(capture);
	const gone = await queue.add(capture);
	const item = prepareUpload(capture);
	const receipt = { clientKey: item.clientKey, id: "" };
	await queue.add(item, receipt);
	const stop = queue.start();
	await tick();
	stop();
	vi.stubGlobal("navigator", { onLine: true });
	const other = new UploadQueue(storage, async ({ clientKey }) => {
		if (clientKey === gone)
			throw new ApiError("conflict", "deleted", 409, { reason: "capture_deleted" });
		if (clientKey === item.clientKey) await wait(20);
		return { id: clientKey === foreign ? "unrelated" : "delivered" };
	});
	const finish = other.start();
	await tick();
	expect(success).not.toHaveBeenCalled();
	expect(deleted).not.toHaveBeenCalled();
	expect(receipt.id).toBe("");
	expect(queue.snapshot().items).toHaveLength(3);
	expect(queue.snapshot().sending).toBeUndefined();
	await vi.advanceTimersByTimeAsync(20);
	finish();
	expect(success).toHaveBeenCalledExactlyOnceWith(item.clientKey, "delivered");
	expect(deleted).not.toHaveBeenCalled();
	expect(queue.snapshot().items.map((row) => row.clientKey)).toEqual([gone, foreign]);
	expect(receipt).toEqual({ clientKey: item.clientKey, id: "delivered" });
	expect(open.size).toBe(0);
	expect(send).not.toHaveBeenCalled();
});

it.each(["this tab", "another tab"] as const)(
	"releases the receipt without completion when discarded in %s",
	async (where) => {
		const open = connectTabs();
		const storage = store();
		const refuse = async () => {
			throw new ApiError("payload_too_large", "oversize", 413);
		};
		const queue = new UploadQueue(storage, refuse);
		const success = vi.fn();
		const deleted = vi.fn();
		queue.onSuccess(success);
		queue.onDeleted(deleted);
		const item = prepareUpload(capture);
		const receipt = { clientKey: item.clientKey, id: "" };
		await queue.add(item, receipt);
		const stop = queue.start();
		await tick();
		const discarder = where === "this tab" ? queue : new UploadQueue(storage, refuse);
		let finish = stop;
		if (discarder !== queue) {
			stop();
			finish = discarder.start();
			await tick();
		}
		await discarder.resolve(item.clientKey, true);
		await tick();
		finish();
		expect(queue.snapshot().items).toHaveLength(0);
		expect(receipt.id).toBe("");
		expect(success).not.toHaveBeenCalled();
		expect(deleted).not.toHaveBeenCalled();
		expect(open.size).toBe(0);
	},
);

it("handles delivery and discard broadcasts without rereading storage outside a scan", async () => {
	connectTabs();
	const peer = new BroadcastChannel("my-network-uploads");
	const storage = store();
	const queue = new UploadQueue(storage, async () => {
		throw new ApiError("payload_too_large", "oversize", 413);
	});
	const delivered = await queue.add(capture);
	const discarded = await queue.add(capture);
	const stop = queue.start();
	await tick();
	const reads = storage.enumerated();
	await storage.remove(delivered);
	peer.postMessage({ key: delivered, id: "sent" });
	await storage.remove(discarded);
	peer.postMessage({ key: discarded, discard: true });
	await tick();
	stop();
	peer.close();
	expect(queue.snapshot().items).toHaveLength(0);
	expect(storage.enumerated()).toBe(reads);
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

it("two tabs competing for slot 200 admit one capture and refuse the next", async () => {
	const storage = store();
	const first = new UploadQueue(storage, vi.fn());
	const second = new UploadQueue(storage, vi.fn());
	for (let i = 0; i < 199; i++) await first.add(capture);
	const results = await Promise.allSettled([first.add(capture), second.add(capture)]);
	expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	expect(results).toContainEqual({
		status: "rejected",
		reason: expect.objectContaining({ waiting: 200 }),
	});
	await expect(first.add(capture)).rejects.toMatchObject({ waiting: 200 });
	expect(await storage.list()).toHaveLength(200);
});

it("distinguishes the current send from waiting captures", async () => {
	const queue = new UploadQueue(store(), async ({ clientKey }) => {
		await wait(10);
		return { id: clientKey };
	});
	const first = await queue.add(capture);
	const second = await queue.add(capture);
	const stop = queue.start();
	await tick();
	expect(queue.snapshot().sending).toBe(first);
	await vi.advanceTimersByTimeAsync(10);
	expect(queue.snapshot().sending).toBe(second);
	await vi.advanceTimersByTimeAsync(10);
	expect(queue.snapshot().sending).toBeUndefined();
	stop();
});

it("rechecks local retry deadlines after waiting for another tab's delivery lock", async () => {
	const storage = store();
	const now = Date.now();
	vi.stubGlobal("navigator", {
		onLine: true,
		locks: {
			request: async (_: string, send: () => Promise<void>) => {
				await wait(10);
				await send();
			},
		},
	});
	const retry = async () => {
		const row = { ...prepareUpload(capture), attempts: 1, nextAt: now + 2000 };
		await storage.put(row);
		return row;
	};
	const removed = await retry();
	const deferred = await retry();
	const rescheduled = await retry();
	const paused = await retry();
	const local = await retry();
	const send = vi.fn().mockResolvedValue({ id: "ok" });
	const queue = new UploadQueue(storage, send);
	const stop = queue.start();
	await tick();
	expect(queue.snapshot().items).toHaveLength(5);
	await storage.remove(removed.clientKey);
	await storage.put({ ...deferred, serverDelay: true });
	await storage.put({ ...rescheduled, nextAt: now + 5000 });
	await storage.put({ ...paused, nextAt: null });
	await vi.advanceTimersByTimeAsync(30);
	expect(send).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ clientKey: local.clientKey }),
	);
	expect(inCaptureOrder(queue.snapshot().items).map((row) => [row.clientKey, row.nextAt])).toEqual([
		[deferred.clientKey, now + 2000],
		[rescheduled.clientKey, now + 5000],
		[paused.clientKey, null],
	]);
	expect(await storage.list()).toHaveLength(3);
	stop();
});

it("coalesces overlapping scans and picks up a reconnect during the first read", async () => {
	const storage = store();
	const list = vi.fn(async () => {
		const rows = await storage.list();
		await wait(10);
		return rows;
	});
	const send = vi.fn().mockResolvedValue({ id: "saved" });
	const queue = new UploadQueue({ ...storage, list }, send);
	const stop = queue.start();
	await tick();
	const added = prepareUpload(capture);
	await storage.put(added);
	queue.resume();
	queue.resume();
	expect(list).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(20);
	expect(list).toHaveBeenCalledTimes(2);
	expect(send).toHaveBeenCalledExactlyOnceWith(added);
	stop();
	queue.resume();
	expect(list).toHaveBeenCalledTimes(2);
});

it("retries a failed queue scan before sending anything", async () => {
	const storage = store();
	const list = vi.fn(storage.list).mockRejectedValueOnce(new Error("read failed"));
	const send = vi.fn().mockResolvedValue({ id: "saved" });
	const queue = new UploadQueue({ ...storage, list }, send);
	await queue.add(capture);
	const stop = queue.start();
	await tick();
	expect(queue.snapshot().error).toBe(true);
	expect(send).not.toHaveBeenCalled();
	queue.resume();
	await tick();
	expect(queue.snapshot().error).toBe(false);
	expect(send).toHaveBeenCalledTimes(1);
	stop();
});

it("only the active sender answers a late tab and its key survives a slow snapshot", async () => {
	connectTabs();
	const storage = store();
	const sender = new UploadQueue(storage, async () => {
		await wait(100);
		return { id: "saved" };
	});
	const first = await sender.add(capture);
	const stop = sender.start();
	await tick();
	vi.stubGlobal("navigator", { onLine: false });
	const other = new UploadQueue(storage, vi.fn());
	const leave = other.start();
	await tick();
	const channel = new BroadcastChannel("my-network-uploads");
	const replies: string[] = [];
	channel.onmessage = ({ data }) => {
		if ("sending" in data) replies.push(data.sending);
	};
	const late = new UploadQueue(
		{
			...storage,
			list: async () => {
				await wait(10);
				return storage.list();
			},
		},
		vi.fn(),
	);
	const close = late.start();
	await vi.advanceTimersByTimeAsync(10);
	expect(replies).toEqual([first]);
	expect(late.snapshot().sending).toBe(first);
	expect(late.snapshot().items).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(90);
	expect(late.snapshot().sending).toBeUndefined();
	expect(late.snapshot().items).toHaveLength(0);
	channel.close();
	close();
	leave();
	stop();
});

it("counts delivered captures once per drain and excludes deleted captures", async () => {
	const queue = new UploadQueue(store(), async ({ clientKey }) => {
		if (clientKey === deleted)
			throw new ApiError("conflict", "gone", 409, { reason: "capture_deleted" });
		return { id: "ok" };
	});
	await queue.add(capture);
	const deleted = await queue.add(capture);
	await queue.add(capture);
	const stop = queue.start();
	await tick();
	expect(queue.snapshot().completed).toBe(2);
	await queue.add(capture);
	expect(queue.snapshot().completed).toBe(0);
	await tick();
	expect(queue.snapshot().completed).toBe(1);
	stop();
});

it("clears a final upload count in one new snapshot", async () => {
	const queue = new UploadQueue(store(), async () => ({ id: "saved" }));
	await queue.add(capture);
	await queue.add(capture);
	const stop = queue.start();
	await tick();
	const final = queue.snapshot();
	expect(final.completed).toBe(2);
	const listener = vi.fn();
	queue.subscribe(listener);
	queue.clearFinalCount();
	expect(listener).toHaveBeenCalledTimes(1);
	expect(queue.snapshot()).toEqual({ ...final, completed: 0 });
	expect(final.completed).toBe(2);
	stop();
});

it("keeps the running upload count while another capture is sending", async () => {
	const queue = new UploadQueue(store(), async ({ clientKey }) => {
		if (clientKey === second) await wait(10);
		return { id: clientKey };
	});
	await queue.add(capture);
	const second = await queue.add(capture);
	const stop = queue.start();
	await tick();
	const running = queue.snapshot();
	expect(running).toMatchObject({ completed: 1, sending: second });
	const listener = vi.fn();
	queue.subscribe(listener);
	queue.clearFinalCount();
	expect(queue.snapshot()).toBe(running);
	expect(listener).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(10);
	expect(queue.snapshot().completed).toBe(2);
	stop();
});

it("publishes nothing when clearing an empty queue with no upload count", () => {
	const queue = new UploadQueue(store(), vi.fn());
	const empty = queue.snapshot();
	const listener = vi.fn();
	queue.subscribe(listener);
	queue.clearFinalCount();
	expect(queue.snapshot()).toBe(empty);
	expect(listener).not.toHaveBeenCalled();
});

it("breaks equal enqueue times by key across a reload", async () => {
	const queue = new UploadQueue(store(), vi.fn());
	const earlierKey = prepareUpload(capture);
	const laterKey = prepareUpload(capture);
	await queue.add(laterKey);
	await queue.add(earlierKey);
	vi.stubGlobal("navigator", { onLine: false });
	const stop = queue.start();
	await tick();
	expect(inCaptureOrder(queue.snapshot().items)).toEqual([earlierKey, laterKey]);
	stop();
});

it("uses incremental reads for new arrivals while another tab owns the lock", async () => {
	connectTabs();
	vi.stubGlobal("navigator", { onLine: false });
	const storage = store();
	const sender = new UploadQueue(storage, vi.fn());
	const listener = new UploadQueue(storage, vi.fn());
	await sender.add(capture);
	const stop = sender.start();
	const close = listener.start();
	await tick();
	const before = storage.enumerated();
	const second = await sender.add(capture);
	await tick();
	expect(listener.snapshot().items.map((item) => item.clientKey)).toContain(second);
	expect(storage.enumerated() - before).toBe(1);
	close();
	stop();
});

it("starts only one pass on reconnect and does not shorten a subsequent failure", async () => {
	connectTabs();
	const storage = store();
	const scans = vi.spyOn(storage, "list");
	const send = vi
		.fn()
		.mockRejectedValueOnce(new TypeError("offline"))
		.mockRejectedValueOnce(new TypeError("still offline"))
		.mockResolvedValue({ id: "saved" });
	const queue = new UploadQueue(storage, send);
	await queue.add(capture);
	const stop = queue.start();
	await tick();
	expect(send).toHaveBeenCalledTimes(1);
	scans.mockClear();
	window.dispatchEvent(new Event("online"));
	await tick();
	expect(scans).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(4999);
	expect(send).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(1);
	expect(send).toHaveBeenCalledTimes(3);
	expect(queue.snapshot().items).toHaveLength(0);
	stop();
});
