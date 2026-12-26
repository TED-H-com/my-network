import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "../../shared/errors.ts";
import { FsBlobStore, sha256Hex } from "./store.ts";

describe("FsBlobStore", () => {
	let root: string;
	let store: FsBlobStore;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "mynetwork-blob-"));
		store = new FsBlobStore(root);
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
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
		const empty = new FsBlobStore(join(root, "missing"));
		const keys: string[] = [];
		for await (const found of empty.list()) keys.push(found);
		expect(keys).toEqual([]);
	});
});
