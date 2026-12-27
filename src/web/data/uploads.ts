import { type CardCapture, type CardSummary, cardSummarySchema } from "../../shared/api.ts";
import type { Relationship } from "../../shared/confirm.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { ApiError, request } from "./client.ts";

export type Capture = Pick<CardCapture, "front" | "back" | "portrait"> & {
	relationship: Relationship;
};
export interface Upload extends Capture {
	clientKey: string;
	createdAt: number;
	attempts: number;
	lastError: string;
	// null marks a permanent failure. Only an explicit retry can release it.
	nextAt: number | null;
}

interface Storage {
	list(): Promise<Upload[]>;
	put(item: Upload): Promise<void>;
	remove(key: string): Promise<void>;
}
type Sender = (item: Upload) => Promise<Pick<CardSummary, "id">>;

export class IndexedUploads implements Storage {
	private async transaction<T>(
		mode: IDBTransactionMode,
		action: (store: IDBObjectStore) => IDBRequest<T>,
	): Promise<T> {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const open = indexedDB.open("my-network-captures", 1);
			open.onupgradeneeded = () =>
				open.result.createObjectStore("uploads", { keyPath: "clientKey" });
			open.onsuccess = () => resolve(open.result);
			open.onerror = () => reject(open.error);
		});
		try {
			return await new Promise<T>((resolve, reject) => {
				const tx = db.transaction("uploads", mode);
				const request = action(tx.objectStore("uploads"));
				// A successful put may still be rolled back, for example when storage is full.
				tx.oncomplete = () => resolve(request.result);
				tx.onabort = () =>
					reject(tx.error ?? new AppError("internal", "IndexedDB transaction aborted"));
			});
		} finally {
			db.close();
		}
	}
	count(): Promise<number> {
		return this.transaction("readonly", (store) => store.count());
	}
	list(): Promise<Upload[]> {
		return this.transaction("readonly", (store) => store.getAll());
	}
	async put(item: Upload) {
		await this.transaction("readwrite", (store) => store.put(item));
	}
	async remove(key: string) {
		await this.transaction("readwrite", (store) => store.delete(key));
	}
}

interface QueueState {
	items: Upload[];
	error: string;
}
const delays = [2000, 5000, 15000, 60000];
export class UploadQueue {
	private readonly storage: Storage;
	private readonly send: Sender;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running = false;
	private session: { stop: () => void; unauthorized: (() => void) | undefined } | undefined;
	private pending = false;
	private force = false;
	private state: QueueState = { items: [], error: "" };
	private listeners = new Set<() => void>();
	private completed = new Set<(key: string, id: string) => void>();
	private channel: BroadcastChannel | undefined;
	constructor(storage: Storage, send: Sender) {
		this.storage = storage;
		this.send = send;
	}
	snapshot = () => this.state;
	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};
	onSuccess = (listener: (key: string, id: string) => void) => {
		this.completed.add(listener);
		return () => {
			this.completed.delete(listener);
		};
	};
	private emit(state: QueueState) {
		this.state = state;
		for (const listener of this.listeners) listener();
	}
	private success(key: string, id: string) {
		for (const listener of this.completed) listener(key, id);
	}
	start(unauthorized?: () => void) {
		if (this.session) return this.session.stop;
		const stop = () => {
			if (this.session?.stop !== stop) return;
			this.session = undefined;
			clearTimeout(this.timer);
			this.channel?.close();
			this.channel = undefined;
			if (typeof window !== "undefined") window.removeEventListener("online", this.resume);
		};
		this.session = { stop, unauthorized };
		if (typeof window !== "undefined") {
			window.addEventListener("online", this.resume);
			if (typeof BroadcastChannel !== "undefined") {
				this.channel = new BroadcastChannel("my-network-uploads");
				this.channel.onmessage = ({ data }) => {
					if (data?.id) this.success(data.key, data.id);
					this.wake();
				};
			}
		}
		this.resume();
		return stop;
	}
	async add(capture: Capture) {
		const clientKey = newId();
		const item = {
			...capture,
			clientKey,
			createdAt: Date.now(),
			attempts: 0,
			lastError: "",
			nextAt: 0,
		};
		await this.storage.put(item);
		this.channel?.postMessage(null);
		this.emit({
			...this.state,
			items: [...this.state.items.filter((row) => row.clientKey !== clientKey), item],
		});
		this.wake();
		return clientKey;
	}
	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		return typeof navigator !== "undefined" && navigator.locks
			? navigator.locks.request("my-network-upload", work)
			: work();
	}
	async resolve(key: string, discard: boolean) {
		await this.exclusive(async () => {
			const item = (await this.storage.list()).find((row) => row.clientKey === key);
			if (item?.nextAt !== null) return;
			if (discard) await this.storage.remove(key);
			else await this.storage.put({ ...item, nextAt: 0, attempts: 0, lastError: "" });
		});
		this.channel?.postMessage(null);
		this.wake();
	}
	resume = () => {
		this.force = true;
		this.wake();
	};
	private wake = () => {
		clearTimeout(this.timer);
		this.pending = true;
		if (this.session && !this.running) void this.run();
	};
	private async run() {
		this.running = true;
		try {
			while (this.session && this.pending) {
				this.pending = false;
				await this.exclusive(() => this.step());
			}
		} catch (error) {
			this.emit({ ...this.state, error: String(error) });
		} finally {
			this.running = false;
		}
	}
	private async step() {
		const items = (await this.storage.list()).sort(
			(a, b) => a.createdAt - b.createdAt || a.clientKey.localeCompare(b.clientKey),
		);
		const session = this.session;
		if (!session) return;
		this.emit({ items, error: "" });
		if (typeof navigator !== "undefined" && navigator.onLine === false) return;
		// On restart or reconnect, release every transient failure once, including later rows.
		if (this.force) {
			this.force = false;
			for (const item of items) {
				if (item.nextAt !== null && item.nextAt > Date.now()) {
					item.nextAt = 0;
					await this.storage.put(item);
				}
			}
		}
		if (session !== this.session) return;
		const waiting = items.filter((item) => item.nextAt !== null);
		const item = waiting.find((item) => Number(item.nextAt) <= Date.now());
		if (!item) {
			if (waiting.length)
				this.timer = setTimeout(
					this.wake,
					Math.max(0, Math.min(...waiting.map((row) => Number(row.nextAt))) - Date.now()),
				);
			return;
		}
		let result: Pick<CardSummary, "id">;
		try {
			result = await this.send(item);
		} catch (error) {
			const status = error instanceof ApiError ? error.status : 0;
			// A lost session affects every capture. Only a new sign-in may restart delivery.
			if (status === 401) {
				if (session === this.session) {
					session.stop();
					session.unauthorized?.();
				}
				return;
			}
			const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
			await this.storage.put({
				...item,
				attempts: item.attempts + 1,
				lastError: error instanceof Error ? error.message : String(error),
				nextAt: permanent ? null : Date.now() + (delays[item.attempts] ?? 300000),
			});
			this.channel?.postMessage(null);
			this.pending = true;
			return;
		}
		await this.storage.remove(item.clientKey);
		this.success(item.clientKey, result.id);
		this.channel?.postMessage({ key: item.clientKey, id: result.id });
		this.pending = true;
	}
}

export function uploadCard(item: Upload) {
	const body = new FormData();
	for (const key of ["front", "back", "portrait"] as const) {
		const image = item[key];
		if (image) body.append(key, image);
	}
	body.append("clientKey", item.clientKey);
	body.append("relationship", JSON.stringify(item.relationship));
	return request("/api/cards", cardSummarySchema, {
		method: "POST",
		body,
		signal: AbortSignal.timeout(120000),
	});
}

const storage = new IndexedUploads();
export const uploads = new UploadQueue(storage, uploadCard);

/** Another tab may be uploading, or the first queue scan may still be waiting on its lock. */
export function unsentCount(): Promise<number> {
	return storage.count().catch(() => uploads.snapshot().items.length);
}
