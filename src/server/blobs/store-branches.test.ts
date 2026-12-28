import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { photoBytes } from "../../../test/helpers/faces.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { sha256Hex } from "./store.ts";

it("lists only complete hashes under two lowercase hexadecimal directory levels", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { blobs } = runtime.ctx;
	const bytes = await photoBytes();
	const key = sha256Hex(bytes);
	await blobs.put(key, bytes, "image/jpeg");
	const first = key.slice(0, 2),
		second = key.slice(2, 4);
	// Uppercase never names a shard. This name differs from the real one even on a case-insensitive disk.
	const upper = first === "ab" ? "CD" : "AB";
	for (const [a, b] of [
		["backup", second],
		[upper, second],
		[first, "FF"],
	] as const) {
		const dir = join(blobs.location, a, b);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, key), bytes);
	}
	await writeFile(join(blobs.location, first, second, ".tmp-copy"), bytes);
	expect(await collect(blobs.list())).toEqual([key]);
});

it("surfaces an unreadable shard instead of reporting a missing blob or empty store", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { blobs } = runtime.ctx;
	const key = sha256Hex(await photoBytes());
	await mkdir(blobs.location);
	const shard = join(blobs.location, key.slice(0, 2));
	await symlink(shard, shard);
	await expect(blobs.exists(key)).rejects.toMatchObject({ code: "ELOOP" });
	await expect(collect(blobs.list())).rejects.toMatchObject({ code: "ELOOP" });
});

async function collect(source: AsyncIterable<string>) {
	const keys: string[] = [];
	for await (const key of source) keys.push(key);
	return keys;
}
