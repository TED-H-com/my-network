import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { AppError } from "../../shared/errors.ts";
import { openSqlite } from "../db/connect.ts";
import { createLogger } from "../log.ts";
import { type BlobStore, FsBlobStore, sha256Hex } from "./store.ts";
import { SupabaseBlobStore } from "./supabase.ts";

/**
 * `MYNETWORK_TEST_SUPABASE_URL` and `MYNETWORK_TEST_SUPABASE_SERVICE_KEY`: a Supabase project to
 * run the store on, the local one of `supabase start` for instance. Every test that needs it makes
 * buckets of its own and removes them. Without the two, only the files on disk are tested, and how
 * the Supabase store fails when there is nothing behind its address.
 */
const SUPABASE_URL = process.env.MYNETWORK_TEST_SUPABASE_URL?.trim() || null;
const SUPABASE_KEY = process.env.MYNETWORK_TEST_SUPABASE_SERVICE_KEY?.trim() || null;
const supabase =
	SUPABASE_URL === null || SUPABASE_KEY === null
		? null
		: { url: SUPABASE_URL, serviceKey: SUPABASE_KEY };

async function keysOf(store: BlobStore): Promise<string[]> {
	const keys: string[] = [];
	for await (const found of store.list()) keys.push(found);
	return keys;
}

/** Somewhere to keep blobs that nobody has used yet, and the means to clear it away again. */
interface Place {
	/** A store on a root that exists and is empty. */
	store(): Promise<BlobStore>;
	/** A store on a root (a folder, a bucket) that does not exist yet. */
	unused(): BlobStore;
	remove(): Promise<void>;
}

async function onDisk(): Promise<Place> {
	const root = await mkdtemp(join(tmpdir(), "mynetwork-blob-"));
	return {
		store: async () => new FsBlobStore(root),
		unused: () => new FsBlobStore(join(root, "missing")),
		remove: () => rm(root, { recursive: true, force: true }),
	};
}

const bucketName = (): string => `mn-test-${randomBytes(6).toString("hex")}`;

/** Removes test buckets with everything in them. One that was never created is not an error. */
async function removeBuckets(
	project: { url: string; serviceKey: string },
	buckets: readonly string[],
): Promise<void> {
	const { storage } = createClient(project.url, project.serviceKey, {
		auth: { persistSession: false, autoRefreshToken: false },
	});
	for (const bucket of buckets) {
		for (;;) {
			const { data } = await storage.from(bucket).listV2({ limit: 500, with_delimiter: false });
			const paths = (data?.objects ?? []).map((object) => object.key ?? object.name);
			if (paths.length === 0) break;
			await storage.from(bucket).remove(paths);
		}
		await storage.deleteBucket(bucket);
	}
}

function inSupabase(project: { url: string; serviceKey: string }): Place {
	const buckets: string[] = [];
	const unused = (): BlobStore => {
		const bucket = bucketName();
		buckets.push(bucket);
		return new SupabaseBlobStore({ ...project, bucket });
	};
	return {
		store: async () => {
			const store = unused();
			// Looking creates the bucket.
			await store.exists("0".repeat(64));
			return store;
		},
		unused,
		remove: () => removeBuckets(project, buckets),
	};
}

const places: Array<{ name: string; open: (() => Promise<Place>) | null }> = [
	{ name: "FsBlobStore", open: onDisk },
	{
		name: "SupabaseBlobStore",
		open: supabase === null ? null : async () => inSupabase(supabase),
	},
];

// The same store, whatever is behind it. The second runs when a Supabase project is given.
describe.each(places)("$name", ({ open }) => {
	let place: Place;
	let store: BlobStore;

	beforeEach(async (context) => {
		if (open === null) return context.skip();
		place = await open();
		store = await place.store();
	});
	afterEach(async () => {
		await place?.remove();
	});

	it("stores, reads back, lists and deletes by content hash", async () => {
		const bytes = Buffer.from("名片 bytes");
		const key = sha256Hex(bytes);
		expect(await store.exists(key)).toBe(false);
		await store.put(key, bytes, "text/plain");
		await store.put(key, bytes, "text/plain");
		expect(await store.exists(key)).toBe(true);
		expect((await store.get(key)).equals(bytes)).toBe(true);

		const keys: string[] = [];
		for await (const found of store.list()) keys.push(found);
		expect(keys).toEqual([key]);

		await store.delete(key);
		expect(await store.exists(key)).toBe(false);
		await expect(store.get(key)).rejects.toMatchObject({ code: "not_found" });
	});

	it("refuses keys that are not SHA-256 hex, so a key can never escape the root", async () => {
		await expect(store.get("../../etc/passwd")).rejects.toBeInstanceOf(AppError);
		await expect(store.put("abc", Buffer.from("x"), "text/plain")).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("lists nothing when the root does not exist yet", async () => {
		const empty = place.unused();
		const keys: string[] = [];
		for await (const found of empty.list()) keys.push(found);
		expect(keys).toEqual([]);
	});

	it("stores bytes of any kind unchanged, and takes the removal of a missing key as done", async () => {
		const bytes = randomBytes(300_000);
		const key = sha256Hex(bytes);
		await store.put(key, bytes, "application/octet-stream");
		expect((await store.get(key)).equals(bytes)).toBe(true);
		const never = sha256Hex(Buffer.from("never stored"));
		await store.delete(never);
		expect(await store.exists(never)).toBe(false);
		expect(await keysOf(store)).toEqual([key]);
	});

	it("keeps one copy when the same bytes are stored many times at once", async () => {
		const bytes = randomBytes(50_000);
		const key = sha256Hex(bytes);
		await Promise.all(Array.from({ length: 8 }, () => store.put(key, bytes, "image/jpeg")));
		expect((await store.get(key)).equals(bytes)).toBe(true);
		expect(await keysOf(store)).toEqual([key]);
	});

	it("lists every key, sorted, however many there are", async () => {
		const stored: string[] = [];
		for (let index = 0; index < 7; index++) {
			const bytes = Buffer.from(`picture ${index}`);
			stored.push(sha256Hex(bytes));
			await store.put(sha256Hex(bytes), bytes, "text/plain");
		}
		expect(await keysOf(store)).toEqual(stored.toSorted());
	});
});

describe.skipIf(supabase === null)("SupabaseBlobStore and its bucket", () => {
	// Skipped as a whole without a project, so there is one inside every test.
	const project = supabase ?? { url: "", serviceKey: "" };
	const admin = () =>
		createClient(project.url, project.serviceKey, {
			auth: { persistSession: false, autoRefreshToken: false },
		}).storage;
	let buckets: string[];

	beforeEach(() => {
		buckets = [];
	});
	afterEach(async () => {
		await removeBuckets(project, buckets);
	});

	const bucket = (): string => {
		const name = bucketName();
		buckets.push(name);
		return name;
	};

	it("creates the bucket when it is not there, and creates it private", async () => {
		const name = bucket();
		expect((await admin().getBucket(name)).data).toBeNull();
		const store = new SupabaseBlobStore({ ...project, bucket: name });
		const bytes = Buffer.from("first picture");
		await store.put(sha256Hex(bytes), bytes, "image/png");
		expect((await admin().getBucket(name)).data).toMatchObject({ name, public: false });
		expect(store.kind).toBe("supabase-storage");
		expect(store.location).toContain(name);
		expect(store.location).not.toContain(project.serviceKey);

		// Without the key, the stored object is not to be had.
		const path = `${sha256Hex(bytes).slice(0, 2)}/${sha256Hex(bytes).slice(2, 4)}/${sha256Hex(bytes)}`;
		const open = await fetch(`${project.url}/storage/v1/object/public/${name}/${path}`);
		expect(open.ok).toBe(false);
		// And it is stored under the name the files on disk have, with its type.
		const info = await admin().from(name).info(path);
		expect(info.data).toMatchObject({ size: bytes.length, contentType: "image/png" });
	});

	it("uses a bucket that is there, when several stores start on it at once", async () => {
		const name = bucket();
		const stores = Array.from(
			{ length: 6 },
			() => new SupabaseBlobStore({ ...project, bucket: name }),
		);
		const bytes = Buffer.from("one picture, six processes");
		const key = sha256Hex(bytes);
		await Promise.all(stores.map((store) => store.put(key, bytes, "image/jpeg")));
		for (const store of stores) expect(await keysOf(store)).toEqual([key]);
	});

	it("refuses to keep cards in a bucket that is public", async () => {
		const name = bucket();
		await admin().createBucket(name, { public: true });
		const store = new SupabaseBlobStore({ ...project, bucket: name });
		const bytes = Buffer.from("not for everyone");
		await expect(store.put(sha256Hex(bytes), bytes, "image/png")).rejects.toMatchObject({
			code: "not_configured",
		});
		await expect(store.get(sha256Hex(bytes))).rejects.toMatchObject({ code: "not_configured" });
		expect((await admin().from(name).list()).data).toEqual([]);
	});

	it("never replaces what a key holds", async () => {
		const store = new SupabaseBlobStore({ ...project, bucket: bucket() });
		const bytes = Buffer.from("the picture");
		const key = sha256Hex(bytes);
		await store.put(key, bytes, "image/png");
		// A caller that is wrong about its hash changes nothing.
		await store.put(key, Buffer.from("something else"), "image/png");
		expect((await store.get(key)).equals(bytes)).toBe(true);
	});

	it("pages through a listing longer than one answer, and passes over what is not its own", async () => {
		const name = bucket();
		const store = new SupabaseBlobStore({ ...project, bucket: name }, { pageSize: 3 });
		const stored: string[] = [];
		for (let index = 0; index < 11; index++) {
			const bytes = Buffer.from(`page ${index}`);
			stored.push(sha256Hex(bytes));
			await store.put(sha256Hex(bytes), bytes, "text/plain");
		}
		// Somebody else's files in the same bucket: at the top, and under a name like ours.
		const other = admin().from(name);
		await other.upload("notes.txt", Buffer.from("not a blob"), { contentType: "text/plain" });
		await other.upload(`ab/cd/${"0".repeat(64)}`, Buffer.from("misfiled"), {
			contentType: "text/plain",
		});
		expect(await keysOf(store)).toEqual(stored.toSorted());
	});

	it("fails when its bucket was removed under it, and makes it again for the next request", async () => {
		const name = bucket();
		const store = new SupabaseBlobStore({ ...project, bucket: name });
		const bytes = Buffer.from("here a moment ago");
		const key = sha256Hex(bytes);
		await store.put(key, bytes, "image/png");
		await removeBuckets(project, [name]);
		// Not "there is no such picture": a backup would be written without its pictures.
		await expect(store.get(key)).rejects.toMatchObject({
			code: "upstream_failed",
			details: { status: 404 },
		});
		expect(await store.exists(key)).toBe(false);
		expect((await admin().getBucket(name)).data).toMatchObject({ name, public: false });
		await store.put(key, bytes, "image/png");
		expect((await store.get(key)).equals(bytes)).toBe(true);
	});

	it("says so when the key is not the project's", async () => {
		const store = new SupabaseBlobStore({
			url: project.url,
			serviceKey: "not-the-service-key",
			bucket: bucket(),
		});
		const failure = await store.exists("0".repeat(64)).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AppError);
		expect(failure).toMatchObject({ code: "upstream_failed" });
	});
});

describe("the store of a runtime", () => {
	const onSupabase = {
		MYNETWORK_BACKEND: "supabase",
		MYNETWORK_SUPABASE_URL: "http://127.0.0.1:9/",
		MYNETWORK_SUPABASE_SERVICE_KEY: "a-service-key",
		MYNETWORK_SUPABASE_DB_URL: "postgres://nobody@127.0.0.1:9/none",
		MYNETWORK_SUPABASE_BUCKET: "cards",
	};
	// Which records these runtimes have is beside the point: an empty database in memory.
	const database = async () => openSqlite(":memory:");
	let runtime: TestRuntime | null = null;

	afterEach(async () => {
		await runtime?.dispose();
		runtime = null;
	});

	it("is the folder in the data directory for a local installation", async () => {
		runtime = await createTestRuntime();
		expect(runtime.ctx.blobs).toBeInstanceOf(FsBlobStore);
		expect(runtime.ctx.blobs.location).toBe(join(runtime.dataDir, "blobs"));
	});

	it("is the bucket of the project on the Supabase backend", async () => {
		runtime = await createTestRuntime(onSupabase, { database });
		expect(runtime.ctx.blobs).toBeInstanceOf(SupabaseBlobStore);
		expect(runtime.ctx.blobs.kind).toBe("supabase-storage");
		expect(runtime.ctx.blobs.location).toBe("http://127.0.0.1:9/storage/v1 (bucket cards)");
	});

	it("is the one the caller brings, on either backend", async () => {
		const place = await onDisk();
		try {
			const brought = await place.store();
			runtime = await createTestRuntime(onSupabase, { database, blobs: brought });
			expect(runtime.ctx.blobs).toBe(brought);
			await runtime.dispose();
			runtime = await createTestRuntime({}, { blobs: brought });
			expect(runtime.ctx.blobs).toBe(brought);
		} finally {
			await place.remove();
		}
	});
});

describe("SupabaseBlobStore, when Storage does not answer as it should", () => {
	const SECRET = "service-key-that-must-stay-here-9f2d7c";
	const KEY = sha256Hex(Buffer.from("a picture"));
	let server: Server | null = null;

	afterEach(async () => {
		const running = server;
		server = null;
		if (running === null) return;
		running.closeAllConnections();
		await new Promise((resolve) => running.close(resolve));
	});

	/** Something that listens where Storage should be, and answers as told. */
	async function listen(
		answer: (request: IncomingMessage, response: ServerResponse) => void,
	): Promise<string> {
		const started = createServer(answer);
		server = started;
		await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
		return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
	}

	/** Everything a failure would put into the log, as the log writes it. */
	function logged(error: unknown): string {
		let line = "";
		createLogger("error", (text) => {
			line += text;
		}).error("blob store", { error });
		return line;
	}

	const everyCall = (store: SupabaseBlobStore): Array<() => Promise<unknown>> => [
		() => store.put(KEY, Buffer.from("a picture"), "image/png"),
		() => store.get(KEY),
		() => store.exists(KEY),
		() => store.delete(KEY),
		() => keysOf(store),
	];

	it("reports an address where nothing listens as upstream_failed, with the reason attached", async () => {
		const url = await listen(() => {});
		const running = server;
		server = null;
		await new Promise((resolve) => running?.close(resolve));

		const store = new SupabaseBlobStore({ url, serviceKey: SECRET, bucket: "cards" });
		for (const call of everyCall(store)) {
			const failure: unknown = await call().catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(AppError);
			expect(failure).toMatchObject({ code: "upstream_failed" });
			expect((failure as AppError).cause).toBeInstanceOf(Error);
			expect(logged(failure)).toContain("ECONNREFUSED");
			expect(logged(failure)).not.toContain(SECRET);
		}
	});

	it("gives up on a Storage that accepts the request and never answers, as upstream_timeout", async () => {
		const url = await listen(() => {});
		const store = new SupabaseBlobStore(
			{ url, serviceKey: SECRET, bucket: "cards" },
			{ timeoutMs: 150 },
		);
		for (const call of everyCall(store)) {
			const started = Date.now();
			const failure: unknown = await call().catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(AppError);
			expect(failure).toMatchObject({ code: "upstream_timeout" });
			expect((failure as AppError).cause).toBeInstanceOf(Error);
			expect(Date.now() - started).toBeLessThan(5_000);
			expect(logged(failure)).not.toContain(SECRET);
		}
	});

	it("never repeats the service key, even when the other side does", async () => {
		const seen: string[] = [];
		// A proxy that turns the request down and quotes it, key and all.
		const url = await listen((request, response) => {
			seen.push(String(request.headers.apikey), String(request.headers.authorization));
			response.writeHead(500, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					statusCode: "500",
					error: "Internal",
					message: `upstream refused: apikey=${request.headers.apikey} ${request.headers.authorization}`,
				}),
			);
		});
		const store = new SupabaseBlobStore({ url, serviceKey: SECRET, bucket: "cards" });
		for (const call of everyCall(store)) {
			const failure: unknown = await call().catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(AppError);
			expect(failure).toMatchObject({ code: "upstream_failed", details: { status: 500 } });
			expect((failure as AppError).message).toContain("upstream refused");
			expect((failure as AppError).message).not.toContain(SECRET);
			expect(logged(failure)).not.toContain(SECRET);
			expect(JSON.stringify((failure as AppError).details)).not.toContain(SECRET);
		}
		// The key did travel, in the headers where it belongs: the test would prove nothing otherwise.
		expect(seen).toContain(SECRET);
		expect(seen).toContain(`Bearer ${SECRET}`);
	});

	it("tells a picture that is not there from a bucket that is not there", async () => {
		let bucketGone = false;
		// As Storage answers: 400 for both, and what it means in the body. A bucket it denies is
		// what a key it has stopped taking looks like, too.
		const url = await listen((request, response) => {
			if (request.url === "/storage/v1/bucket/cards") {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ id: "cards", name: "cards", public: false }));
				return;
			}
			response.writeHead(400, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify(
					bucketGone
						? {
								statusCode: "404",
								error: "Bucket not found",
								message: "Bucket not found",
								code: "NoSuchBucket",
							}
						: {
								statusCode: "404",
								error: "not_found",
								message: "Object not found",
								code: "NoSuchKey",
							},
				),
			);
		});
		const store = new SupabaseBlobStore({ url, serviceKey: SECRET, bucket: "cards" });
		await expect(store.get(KEY)).rejects.toMatchObject({ code: "not_found" });
		bucketGone = true;
		await expect(store.get(KEY)).rejects.toMatchObject({
			code: "upstream_failed",
			details: { status: 404 },
		});
	});

	it("marks a refused key as a failure that trying again will not mend", async () => {
		const url = await listen((_request, response) => {
			response.writeHead(403, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ statusCode: "403", error: "Unauthorized", message: "no" }));
		});
		const store = new SupabaseBlobStore({ url, serviceKey: SECRET, bucket: "cards" });
		await expect(store.get(KEY)).rejects.toMatchObject({
			code: "upstream_failed",
			details: { status: 403, reason: "auth" },
		});
	});
});
