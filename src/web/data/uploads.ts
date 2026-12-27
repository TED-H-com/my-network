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

/** Allocate the key once, before the first IndexedDB attempt. */
export function prepareUpload(capture: Capture): Upload {
	return {
		...capture,
		relationship: { ...capture.relationship },
		clientKey: newId(),
		createdAt: Date.now(),
		attempts: 0,
		lastError: "",
		nextAt: 0,
	};
}

/** The capture screen owns the receipt across Activity hides. The queue releases
 * it on completion, so no result or photo history survives a new owner tree. */
export interface UploadReceipt {
	readonly clientKey: string;
	id: string;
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

interface Row {
	readonly item: Upload;
	readonly next: Row | undefined;
}

/** Immutable snapshots share the unprocessed tail. Deferred rows are in reverse
 * insertion order so the next pass can put them back in FIFO order in one walk. */
class UploadRows {
	readonly ready: Row | undefined;
	readonly deferred: Row | undefined;
	readonly length: number;

	constructor(ready?: Row, deferred?: Row, length = 0) {
		this.ready = ready;
		this.deferred = deferred;
		this.length = length;
	}
	*[Symbol.iterator]() {
		for (let row = this.ready; row; row = row.next) yield row.item;
		for (let row = this.deferred; row; row = row.next) yield row.item;
	}
	some(matches: (item: Upload) => boolean) {
		for (const item of this) if (matches(item)) return true;
		return false;
	}
	map<T>(render: (item: Upload) => T) {
		return Array.from(this, render);
	}
	defer(item: Upload) {
		return new UploadRows(this.ready, { item, next: this.deferred }, this.length + 1);
	}
	without(key: string) {
		const ready = removeRow(this.ready, key);
		const deferred = ready === this.ready ? removeRow(this.deferred, key) : this.deferred;
		if (ready === this.ready && deferred === this.deferred) return this;
		return new UploadRows(ready, deferred, this.length - 1);
	}
	// A refusal joins the deferred list and cannot overtake a ready card,
	// even if its deadline passes while another request is in flight.
	nextPass(now: number) {
		let earliest = Infinity;
		let ready: Row | undefined;
		const waiting: Upload[] = [];
		for (const item of this) {
			const { nextAt } = item;
			if (nextAt !== null && nextAt <= now) ready = { item, next: ready };
			else {
				waiting.push(item);
				if (nextAt !== null) earliest = Math.min(earliest, nextAt);
			}
		}
		if (!ready) return { items: this, earliest };
		let deferred: Row | undefined;
		for (const item of waiting.reverse()) deferred = { item, next: deferred };
		return { items: new UploadRows(ready, deferred, this.length), earliest };
	}
}

// A delivery drops the head in constant time. Only owner edits and cross-tab
// reconciliation can need to replace a row in the middle.
function removeRow(head: Row | undefined, key: string): Row | undefined {
	if (!head || head.item.clientKey === key) return head?.next;
	const before: Upload[] = [];
	let row: Row | undefined = head;
	while (row && row.item.clientKey !== key) {
		before.push(row.item);
		row = row.next;
	}
	if (!row) return head;
	let tail = row.next;
	for (const item of before.reverse()) tail = { item, next: tail };
	return tail;
}

interface QueueState {
	items: UploadRows;
	error: boolean;
}
const delays = [2000, 5000, 15000, 60000];
function byAge(a: Upload, b: Upload) {
	return a.createdAt - b.createdAt || a.clientKey.localeCompare(b.clientKey);
}

/** The delivery order rotates after every attempt. The owner sees captures in the order taken. */
export function inCaptureOrder(items: Iterable<Upload>): Upload[] {
	return Array.from(items).sort(byAge);
}

function failedUpload(item: Upload, error: unknown): Upload {
	const api = error instanceof ApiError ? error : undefined;
	const status = api?.status ?? 0;
	const quota = api?.code === "quota_exceeded";
	const paused = quota || (status >= 400 && status < 500 && status !== 408 && status !== 429);
	const seconds = api?.details.retryAfterSeconds;
	// Even a zero or expired deadline allows at most one retry per second per card.
	const delay =
		typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
			? Math.max(1000, seconds * 1000)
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
	private listing = false;
	private changed = new Set<string>();
	private deleted = new Set<(key: string) => void>();
	private readonly receipts = new Map<string, UploadReceipt>();
	private state: QueueState = { items: new UploadRows(), error: false };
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
		const rest = this.state.items.without(key);
		if (item || rest !== this.state.items)
			this.emit({ items: item ? rest.defer(item) : rest, error: false });
	}
	private finish(key: string, id: string | null) {
		const receipt = this.receipts.get(key);
		if (receipt && id !== null) receipt.id = id;
		this.receipts.delete(key);
		// A lock recheck may already have removed the row before the sending
		// tab's broadcast arrives. Publish the receipt even in that case.
		this.emit({ items: this.state.items.without(key), error: false });
		if (id === null) {
			for (const listener of this.deleted) listener(key);
		} else {
			for (const listener of this.completed) listener(key, id);
		}
	}
	// Another tab may own the upload lock when this screen is hidden. Keep
	// listening for its receipt without starting any work in the paused tab.
	private closeIfIdle() {
		if (this.session || this.running || this.receipts.size) return;
		this.channel?.close();
		this.channel = undefined;
	}
	private receive = ({ data }: MessageEvent) => {
		if (data?.key && (data.id || data.deleted || data.discard)) {
			if (!this.session && !this.receipts.has(data.key)) return;
			if (data.discard) {
				this.receipts.delete(data.key);
				this.update(data.key);
			} else this.finish(data.key, data.id ?? null);
			this.closeIfIdle();
			if (!this.listing) {
				this.changed.delete(data.key);
				return;
			}
		}
		if (!this.session) return;
		if (data?.key) this.changed.add(data.key);
		else this.refresh = true;
		this.wake();
	};
	start(unauthorized?: () => void) {
		if (this.session) return this.session.stop;
		const stop = () => {
			if (this.session?.stop !== stop) return;
			this.session = undefined;
			clearTimeout(this.timer);
			this.closeIfIdle();
			if (typeof window !== "undefined") window.removeEventListener("online", this.resume);
		};
		this.session = { stop, unauthorized };
		if (typeof window !== "undefined") {
			window.addEventListener("online", this.resume);
			if (!this.channel && typeof BroadcastChannel !== "undefined") {
				this.channel = new BroadcastChannel("my-network-uploads");
				this.channel.onmessage = this.receive;
			}
		}
		this.resume();
		return stop;
	}
	async add(capture: Capture | Upload, receipt?: UploadReceipt) {
		const item = "clientKey" in capture ? capture : prepareUpload(capture);
		const { clientKey } = item;
		await this.storage.put(item);
		if (receipt) this.receipts.set(clientKey, receipt);
		this.channel?.postMessage({ key: clientKey });
		this.emit({ items: this.state.items.defer(item), error: false });
		// An initial scan already in flight may have missed this commit.
		if (this.listing) this.changed.add(clientKey);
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
				this.receipts.delete(key);
				this.update(key);
			} else {
				const retry = { ...item, nextAt: 0, attempts: 0, lastError: "", serverDelay: false };
				if (replacement) retry[replacement.side] = replacement.file;
				delete retry.failure;
				await this.storage.put(retry);
				this.update(key, retry);
			}
			this.channel?.postMessage({ key, discard });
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
			this.listing = false;
			this.running = false;
			this.closeIfIdle();
		}
	}
	private async step() {
		const session = this.session;
		if (!session) return;
		if (this.refresh) {
			this.refresh = false;
			this.changed.clear();
			this.listing = true;
			const items = (await this.storage.list()).sort(byAge);
			if (typeof navigator === "undefined" || navigator.onLine !== false) {
				for (const item of items) {
					if (!item.serverDelay && item.nextAt !== null && item.nextAt > Date.now()) {
						item.nextAt = 0;
						await this.storage.put(item);
					}
				}
			}
			this.listing = false;
			if (session !== this.session) return;
			let rows = new UploadRows();
			for (const item of items) rows = rows.defer(item);
			this.emit({ items: rows, error: false });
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
		if (!this.state.items.ready) {
			const now = Date.now();
			const { items, earliest } = this.state.items.nextPass(now);
			if (!items.ready) {
				if (Number.isFinite(earliest))
					this.timer = setTimeout(this.wake, Math.min(earliest - now, 2_147_483_647));
				return;
			}
			this.emit({ items, error: false });
		}
		const key = this.state.items.ready?.item.clientKey;
		if (key === undefined) return;
		// Another tab may have held the upload lock while its broadcast was still in flight.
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
