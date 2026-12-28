import { createClient, StorageApiError, type SupabaseClient } from "@supabase/supabase-js";
import { AppError } from "../../shared/errors.ts";
import type { SupabaseConfig } from "../config.ts";
import { assertSha256, type BlobStore } from "./store.ts";

export interface SupabaseBlobStoreOptions {
	/**
	 * How long one request may take, its bytes included. Default 60 s, which the largest photo the
	 * server takes by default (25 MB) makes on a line of 4 Mbit/s or more.
	 */
	timeoutMs?: number;
	/** Keys asked for at a time when listing. Default 1000. */
	pageSize?: number;
	fetch?: typeof fetch;
}

/** `ab/cd/<sha256>`, the layout `FsBlobStore` uses on disk. */
function pathOf(sha256: string): string {
	assertSha256(sha256);
	return `${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
}

const STORED_PATH = /^[0-9a-f]{2}\/[0-9a-f]{2}\/([0-9a-f]{64})$/;

/**
 * The parts of a failure that say what it was. Storage answers most refusals with HTTP 400 and
 * puts the status it means into the body ("404", "409", "403"), next to a code of its own.
 */
function facts(error: unknown): { status?: number; code?: string; message: string } {
	if (error instanceof StorageApiError) {
		const meant = /^[1-5]\d\d$/.test(error.statusCode) ? Number(error.statusCode) : error.status;
		return {
			status: meant,
			message: error.message,
			...(error.code === undefined ? {} : { code: error.code }),
		};
	}
	return { message: error instanceof Error ? error.message : String(error) };
}

/** Storage has answered, and the answer is that the bucket is not there. */
function isMissingBucket(error: unknown): boolean {
	const { status, code, message } = facts(error);
	return code === "NoSuchBucket" || (status === 404 && /bucket not found/i.test(message));
}

/** Storage has answered, and the answer is that the bucket is there and the object is not. */
function isMissingObject(error: unknown): boolean {
	if (isMissingBucket(error)) return false;
	const { status, code } = facts(error);
	return status === 404 || code === "NoSuchKey";
}

/** Storage has answered, and the answer is that the thing is there already. */
function isDuplicate(error: unknown): boolean {
	const { status, code } = facts(error);
	return status === 409 || code === "KeyAlreadyExists" || code === "BucketAlreadyExists";
}

/**
 * What the request itself failed with, when it never got an answer: the client wraps that in an
 * error of its own, which says less.
 */
function reason(error: unknown): unknown {
	const wrapped =
		typeof error === "object" && error !== null && "originalError" in error
			? error.originalError
			: undefined;
	return wrapped instanceof Error ? wrapped : error;
}

function isTimeout(error: unknown): boolean {
	for (let at = reason(error), depth = 0; at instanceof Error && depth < 5; depth++) {
		if (at.name === "TimeoutError") return true;
		at = at.cause;
	}
	return false;
}

const REDACTED = "[service key]";

function needsRedaction(error: unknown, secret: string, depth: number): boolean {
	if (typeof error === "string") return error.includes(secret);
	if (!(error instanceof Error)) return false;
	// An uninspected tail cannot be handed to the logger, which follows every cause.
	if (depth > 5) return true;
	return (
		error.name.includes(secret) ||
		error.message.includes(secret) ||
		(error.stack?.includes(secret) ?? false) ||
		needsRedaction(error.cause, secret, depth + 1)
	);
}

/**
 * A failure as it may be kept and logged. Nothing here puts the key into an error, but the text of
 * one comes from elsewhere (a proxy that repeats the request it refused, a library that prints its
 * headers), so wherever the key appears it is cut out. Keep the original when the whole chain
 * is known to be safe.
 */
function withoutSecret(error: unknown, secret: string, depth = 0): unknown {
	if (secret === "" || !needsRedaction(error, secret, depth)) return error;
	if (typeof error === "string") return error.replaceAll(secret, REDACTED);
	if (!(error instanceof Error) || depth > 5)
		return new Error("Failure withheld: cause chain too deep");
	const copy = new Error(error.message.replaceAll(secret, REDACTED));
	copy.name = error.name.replaceAll(secret, REDACTED);
	if (error.stack !== undefined) copy.stack = error.stack.replaceAll(secret, REDACTED);
	if (error.cause !== undefined) copy.cause = withoutSecret(error.cause, secret, depth + 1);
	return copy;
}

/** Server-side Storage client with a time limit on every request, including its body. */
export function createStorageClient(
	supabase: Pick<SupabaseConfig, "url" | "serviceKey">,
	options: SupabaseBlobStoreOptions,
): SupabaseClient["storage"] {
	const timeoutMs = options.timeoutMs ?? 60_000;
	const send = options.fetch ?? fetch;
	return createClient(supabase.url, supabase.serviceKey, {
		// No user ever signs in through this client: it is the server, with the service key.
		auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
		global: {
			// The client sets no limit of its own, and a request that never ends would hold a
			// job, or a person in front of a spinner, for ever.
			fetch: (input, init) => {
				const limit = AbortSignal.timeout(timeoutMs);
				const signal = init?.signal == null ? limit : AbortSignal.any([init.signal, limit]);
				return send(input, { ...init, signal });
			},
		},
	}).storage;
}

/**
 * Blobs as objects of a private Supabase Storage bucket, under the same `ab/cd/<sha256>` names
 * `FsBlobStore` gives its files. The bucket is created when it is not there.
 *
 * Every request carries the service key, so this runs on the server only, and no failure it
 * reports ever contains the key. A key is the hash of its bytes: an object is written once and
 * never replaced, and two writers of the same key are both right.
 */
export class SupabaseBlobStore implements BlobStore {
	readonly kind = "supabase-storage";
	readonly location: string;
	readonly #storage: SupabaseClient["storage"];
	readonly #bucket: string;
	readonly #secret: string;
	readonly #pageSize: number;
	#prepared: Promise<void> | null = null;

	constructor(
		supabase: Pick<SupabaseConfig, "url" | "serviceKey" | "bucket">,
		options: SupabaseBlobStoreOptions = {},
	) {
		this.#bucket = supabase.bucket;
		this.#secret = supabase.serviceKey;
		this.#pageSize = options.pageSize ?? 1000;
		this.location = `${supabase.url.replace(/\/+$/, "")}/storage/v1 (bucket ${supabase.bucket})`;
		this.#storage = createStorageClient(supabase, options);
	}

	get #objects() {
		return this.#storage.from(this.#bucket);
	}

	/** What a failed request becomes for the callers, who know `AppError` only. */
	#failure(doing: string, error: unknown): AppError {
		if (error instanceof AppError) {
			if (!needsRedaction(error, this.#secret, 0)) return error;
			return new AppError(error.code, error.message.replaceAll(this.#secret, REDACTED), {
				cause: withoutSecret(error.cause, this.#secret, 1),
			});
		}
		// Removed under a running server: the next request makes it again.
		if (isMissingBucket(error)) this.#prepared = null;
		const { status, message } = facts(error);
		const said = message.replaceAll(this.#secret, REDACTED);
		const cause = withoutSecret(reason(error), this.#secret);
		if (isTimeout(error)) {
			return new AppError(
				"upstream_timeout",
				`Supabase Storage did not answer in time (${doing})`,
				{
					cause,
				},
			);
		}
		if (status === undefined) {
			return new AppError("upstream_failed", `Supabase Storage cannot be reached (${doing})`, {
				cause,
			});
		}
		return new AppError(
			"upstream_failed",
			`Supabase Storage answered ${status} (${doing}): ${said}`,
			{
				cause,
				// 401 and 403 mean the key or the policies: trying again will not help.
				details: { status, ...(status === 401 || status === 403 ? { reason: "auth" } : {}) },
			},
		);
	}

	/**
	 * Runs one request. The client reports most failures in its answer and throws the rest (a
	 * download that breaks off half way, for one); either way the caller gets the answer or an
	 * `AppError`.
	 */
	async #ask<T extends { error: unknown }>(
		doing: string,
		request: () => PromiseLike<T>,
	): Promise<T> {
		try {
			return await request();
		} catch (error) {
			throw this.#failure(doing, error);
		}
	}

	/** Makes sure the bucket is there and private, once per process (again after a failure). */
	#ready(): Promise<void> {
		this.#prepared ??= this.#prepare().catch((error: unknown) => {
			this.#prepared = null;
			throw error;
		});
		return this.#prepared;
	}

	async #prepare(): Promise<void> {
		const buckets = this.#storage;
		let found = await this.#ask("looking for the bucket", () => buckets.getBucket(this.#bucket));
		if (found.error !== null && isMissingBucket(found.error)) {
			const created = await this.#ask("creating the bucket", () =>
				buckets.createBucket(this.#bucket, { public: false }),
			);
			// Another process of the same installation may have created it a moment ago.
			if (created.error !== null && !isDuplicate(created.error)) {
				throw this.#failure("creating the bucket", created.error);
			}
			found = await this.#ask("looking for the bucket", () => buckets.getBucket(this.#bucket));
		}
		if (found.error !== null) throw this.#failure("looking for the bucket", found.error);
		if (found.data.public) {
			throw new AppError(
				"not_configured",
				`The Supabase bucket "${this.#bucket}" is public: anyone with a link could see the cards in it. Make it private, or name another bucket in MYNETWORK_SUPABASE_BUCKET`,
			);
		}
	}

	async put(sha256: string, bytes: Uint8Array, mime: string): Promise<void> {
		const path = pathOf(sha256);
		await this.#ready();
		const { error } = await this.#ask("storing a picture", () =>
			this.#objects.upload(path, bytes, { contentType: mime, upsert: false }),
		);
		// The key is the hash of the bytes: whoever stored them first, these are stored.
		if (error !== null && !isDuplicate(error)) throw this.#failure("storing a picture", error);
	}

	async get(sha256: string): Promise<Buffer> {
		const path = pathOf(sha256);
		await this.#ready();
		const { data, error } = await this.#ask("reading a picture", () =>
			this.#objects.download(path),
		);
		if (error !== null) {
			// Only an object missing from its bucket is a picture that is not there. A bucket that is
			// gone, which is also what Storage calls a key it has stopped taking, is a failure: a
			// backup has to stop on it, not be written without its pictures.
			if (isMissingObject(error)) {
				throw new AppError("not_found", `Blob ${sha256} is not in the store`);
			}
			throw this.#failure("reading a picture", error);
		}
		return Buffer.from(await data.arrayBuffer());
	}

	async exists(sha256: string): Promise<boolean> {
		const path = pathOf(sha256);
		await this.#ready();
		// Only "there is no such object" comes back as false; any other failure is thrown.
		const { data } = await this.#ask("looking for a picture", () => this.#objects.exists(path));
		return data;
	}

	async delete(sha256: string): Promise<void> {
		const path = pathOf(sha256);
		await this.#ready();
		// Removing what is not there is not an error, here as on disk.
		const { error } = await this.#ask("removing a picture", () => this.#objects.remove([path]));
		if (error !== null) throw this.#failure("removing a picture", error);
	}

	async *list(): AsyncIterable<string> {
		await this.#ready();
		let cursor: string | undefined;
		do {
			const from = cursor;
			const { data, error } = await this.#ask("listing the pictures", () =>
				this.#objects.listV2({
					limit: this.#pageSize,
					// Every object below the root in one sorted list, not one folder at a time.
					with_delimiter: false,
					sortBy: { column: "name", order: "asc" },
					...(from === undefined ? {} : { cursor: from }),
				}),
			);
			if (error !== null) throw this.#failure("listing the pictures", error);
			for (const object of data.objects) {
				const key = STORED_PATH.exec(object.key ?? object.name)?.[1];
				// Anything else in the bucket was not put there by us.
				if (key !== undefined && pathOf(key) === (object.key ?? object.name)) yield key;
			}
			cursor = data.hasNext ? data.nextCursor : undefined;
		} while (cursor !== undefined);
	}
}
