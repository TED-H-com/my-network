import { type CardCapture, type CardSummary, cardSummarySchema } from "../../shared/api.ts";
import type { Relationship } from "../../shared/confirm.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { ApiError, request } from "./client.ts";
import type { ApiFailure } from "./errors.ts";

export type Capture = Pick<CardCapture, "front" | "back" | "portrait"> & {
	relationship: Relationship;
};
export interface Upload extends Capture {
	clientKey: string;
	createdAt: number;
	attempts: number;
	// Older rows stored the server message. Never display it as an explanation.
	lastError: ApiFailure | string;
	// Older IndexedDB rows have only nextAt. Only local backoff can be cut short by reconnect.
	serverDelay?: boolean;
	failure?: "quota" | "oversize" | "other";
	// A refusal or monthly quota stop needs the owner's intervention.
	nextAt: number | null;
}

interface Storage {
	list(): Promise<Upload[]>;
	get(key: string): Promise<Upload | undefined>;
	put(item: Upload): Promise<void>;
	remove(key: string): Promise<void>;
}
type Sender = (item: Upload) => Promise<Pick<CardSummary, "id">>;

class IndexedUploads implements Storage {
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
	get(key: string): Promise<Upload | undefined> {
		return this.transaction("readonly", (store) => store.get(key));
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
	error: boolean;
}
const delays = [2000, 5000, 15000, 60000];
function byAge(a: Upload, b: Upload) {
	return a.createdAt - b.createdAt || a.clientKey.localeCompare(b.clientKey);
}

function failedUpload(item: Upload, error: unknown): Upload {
	const api = error instanceof ApiError ? error : undefined;
	const status = api?.status ?? 0;
	const quota = api?.code === "quota_exceeded";
	const paused = quota || (status >= 400 && status < 500 && status !== 408 && status !== 429);
	const seconds = api?.details.retryAfterSeconds;
	const delay =
		typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
			? seconds * 1000
			: undefined;
	return {
		...item,
		attempts: item.attempts + 1,
		lastError: {
			code: api?.code ?? "internal",
			reason: api?.reason ?? null,
			details: api?.details ?? {},
		},
		failure: quota ? "quota" : status === 413 ? "oversize" : "other",
		serverDelay: delay !== undefined,
		nextAt: paused ? null : Date.now() + (delay ?? delays[item.attempts] ?? 300000),
	};
}

export type Replacement = { side: "front" | "back" | "portrait"; file: File };

export class UploadQueue {
	private readonly storage: Storage;
	private readonly send: Sender;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running = false;
	private session: { stop: () => void; unauthorized: (() => void) | undefined } | undefined;
	private pending = false;
	private refresh = false;
	private changed = new Set<string>();
	private deleted = new Set<(key: string) => void>();
	private state: QueueState = { items: [], error: false };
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
	onDeleted = (listener: (key: string) => void) => {
		this.deleted.add(listener);
		return () => {
			this.deleted.delete(listener);
		};
	};
	private emit(state: QueueState) {
		this.state = state;
		for (const listener of this.listeners) listener();
	}
	private update(key: string, item?: Upload) {
		const items = this.state.items.slice();
		const index = items.findIndex((row) => row.clientKey === key);
		if (item && index >= 0) items[index] = item;
		else if (item) {
			const after = items.findLastIndex((other) => byAge(other, item) < 0);
			items.splice(after + 1, 0, item);
		} else if (index >= 0) items.splice(index, 1);
		else return;
		this.emit({ items, error: false });
	}
	private finish(key: string, id: string | null) {
		this.update(key);
		if (id === null) {
			for (const listener of this.deleted) listener(key);
		} else {
			for (const listener of this.completed) listener(key, id);
		}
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
					if (data?.key) {
						this.changed.add(data.key);
						if (data.id || data.deleted) this.finish(data.key, data.id ?? null);
					} else this.refresh = true;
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
		this.channel?.postMessage({ key: clientKey });
		this.update(clientKey, item);
		// An initial scan already in flight may have missed this commit.
		if (this.running) this.changed.add(clientKey);
		this.wake();
		return clientKey;
	}
	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		return typeof navigator !== "undefined" && navigator.locks
			? navigator.locks.request("my-network-upload", work)
			: work();
	}
	async resolve(key: string, discard: boolean, replacement?: Replacement) {
		await this.exclusive(async () => {
			const item = await this.storage.get(key);
			if (item?.nextAt !== null) return;
			if (discard) {
				await this.storage.remove(key);
				this.update(key);
			} else {
				const retry = { ...item, nextAt: 0, attempts: 0, lastError: "", serverDelay: false };
				if (replacement) retry[replacement.side] = replacement.file;
				delete retry.failure;
				await this.storage.put(retry);
				this.update(key, retry);
			}
			this.channel?.postMessage({ key });
		});
		this.wake();
	}
	resume = () => {
		this.refresh = true;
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
		} catch {
			this.emit({ ...this.state, error: true });
		} finally {
			this.running = false;
		}
	}
	private async step() {
		const session = this.session;
		if (!session) return;
		if (this.refresh) {
			this.refresh = false;
			this.changed.clear();
			const items = (await this.storage.list()).sort(byAge);
			if (typeof navigator === "undefined" || navigator.onLine !== false) {
				for (const item of items) {
					if (!item.serverDelay && item.nextAt !== null && item.nextAt > Date.now()) {
						item.nextAt = 0;
						await this.storage.put(item);
					}
				}
			}
			this.emit({ items, error: false });
		}
		// Reconcile individual commits from other tabs without rescanning all the photos.
		for (const key of this.changed) {
			this.changed.delete(key);
			this.update(key, await this.storage.get(key));
		}
		if (
			session !== this.session ||
			(typeof navigator !== "undefined" && navigator.onLine === false)
		)
			return;
		const now = Date.now();
		let earliest = Infinity;
		const candidate = this.state.items.find(({ nextAt }) => {
			if (nextAt === null) return false;
			earliest = Math.min(earliest, nextAt);
			return nextAt <= now;
		});
		if (!candidate) {
			if (Number.isFinite(earliest))
				this.timer = setTimeout(this.wake, Math.min(earliest - now, 2_147_483_647));
			return;
		}
		// Another tab may have held the upload lock while its broadcast was still in flight.
		const key = candidate.clientKey;
		const item = await this.storage.get(key);
		if (session !== this.session) return;
		if (!item || item.nextAt === null || item.nextAt > Date.now()) {
			this.update(key, item);
			this.pending = true;
			return;
		}
		let id: string | null;
		try {
			id = (await this.send(item)).id;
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
			if (
				error instanceof ApiError &&
				error.code === "conflict" &&
				error.reason === "capture_deleted"
			) {
				id = null;
			} else {
				const failed = failedUpload(item, error);
				await this.storage.put(failed);
				this.update(key, failed);
				this.channel?.postMessage({ key });
				this.pending = true;
				return;
			}
		}
		await this.storage.remove(key);
		this.finish(key, id);
		this.channel?.postMessage({ key, id, deleted: id === null });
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
