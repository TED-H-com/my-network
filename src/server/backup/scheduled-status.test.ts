import { createHash, Hash } from "node:crypto";
import { chmodSync } from "node:fs";
import { copyFile, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { configureSchedule, scheduledBackups } from "../domain/scheduled-backups.ts";
import { archiveKey, statusCache } from "../domain/scheduled-status-cache.ts";
import * as reader from "./index.ts";

let runtime: TestRuntime;
let date: Date;
const name = "my-network-2026-01.zip";
const file = (key = name) => join(runtime.dataDir, "backups", "scheduled", key);
const schedule = () => scheduledBackups(runtime.ctx);

beforeEach(async () => {
	date = new Date("2026-01-15T12:00:00Z");
	runtime = await createTestRuntime({}, { now: () => date });
	await configureSchedule(runtime.ctx, {
		base: null,
		enabled: true,
		includePhotos: false,
		retentionAccepted: true,
	});
	await schedule().run();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await runtime?.dispose();
});

function countBytes() {
	const updates = vi.spyOn(Hash.prototype, "update");
	return () => {
		const bytes = updates.mock.calls.reduce(
			(total, [chunk]) => total + (Buffer.isBuffer(chunk) ? chunk.length : 0),
			0,
		);
		updates.mockClear();
		return bytes;
	};
}

it("hashes each archive and reads its manifest only once across two cold-start status reads", async () => {
	const older = "my-network-2025-12.zip";
	for (const suffix of ["", ".sha256"]) await copyFile(file(name + suffix), file(older + suffix));
	const size = (await readFile(file())).length;
	runtime = await runtime.reopen();
	const hashed = countBytes();
	const manifests = vi.spyOn(reader, "readBackupManifest");
	const first = await schedule().status();
	expect(first.backups.map((item) => item.name)).toEqual([name, older]);
	expect(hashed()).toBe(2 * size);
	expect(statusCache(runtime.ctx).size).toBe(2);
	expect(await schedule().status()).toEqual(first);
	expect(hashed()).toBe(0);
	expect(manifests).toHaveBeenCalledTimes(2);
});

async function prime(key = name) {
	// A whole second survives the round trip through utimes without losing nanoseconds.
	await utimes(file(key), date, date);
	const status = await schedule().status();
	expect(status.backups.map((item) => item.name)).toContain(key);
	return readFile(file(key));
}

async function corrupt(key: string, original: Buffer) {
	const before = await stat(file(key), { bigint: true });
	const damaged = Buffer.from(original);
	damaged.writeUInt8(1, 0);
	await writeFile(file(key), damaged);
	await utimes(file(key), before.mtime, before.mtime);
	const after = await stat(file(key), { bigint: true });
	expect(after).toMatchObject({ size: before.size, ino: before.ino, mtimeNs: before.mtimeNs });
	expect(after.ctimeNs).not.toBe(before.ctimeNs);
}

it.each(["restored mtime", "changed digest", "rename"])(
	"rechecks a changed archive (%s) and reuses the damage verdict",
	async (change) => {
		const original = await prime();
		const hashed = countBytes();
		if (change === "restored mtime") await corrupt(name, original);
		else if (change === "changed digest")
			await writeFile(file(`${name}.sha256`), `${"0".repeat(64)}\n`);
		else {
			const other = file("other");
			await writeFile(other, Buffer.alloc(original.length));
			await utimes(other, date, date);
			await rename(other, file());
		}
		const status = await schedule().status();
		expect(status).toMatchObject({ backups: [], damaged: ["2026-01"] });
		expect(hashed()).toBe(original.length);
		expect(await schedule().status()).toEqual(status);
		expect(statusCache(runtime.ctx).size).toBe(1);
		expect(hashed()).toBe(0);
	},
);

it("drops a deleted archive and reports only the orphan digest as damaged", async () => {
	await prime();
	await unlink(file());
	expect(await schedule().status()).toMatchObject({ backups: [], damaged: ["2026-01"] });
	expect(statusCache(runtime.ctx).size).toBe(0);
	await unlink(file(`${name}.sha256`));
	expect(await schedule().status()).toMatchObject({ backups: [], damaged: [] });
});

it("hashes every download through the serving handle and refuses same-size damage", async () => {
	const { request } = await signedInApp(runtime);
	const path = `/api/backup/scheduled/${name}`;
	const original = await prime();
	const hashed = countBytes();
	const response = await request(path);
	expect(Buffer.from(await response.arrayBuffer())).toEqual(original);
	expect(hashed()).toBe(original.length);
	await corrupt(name, original);
	expect((await request(path)).status).toBe(404);
	expect(hashed()).toBe(original.length);
	expect(await schedule().status()).toMatchObject({ backups: [], damaged: ["2026-01"] });
	expect(hashed()).toBe(0);
});

it("fully checks the current month for automatic runs, manual runs and removal", async () => {
	const original = await prime();
	const hashed = countBytes();
	await schedule().run();
	expect(hashed()).toBe(original.length);
	await expect(schedule().run(true)).rejects.toMatchObject({ code: "conflict" });
	expect(hashed()).toBe(original.length);
	await schedule().remove(name);
	expect(statusCache(runtime.ctx).size).toBe(0);
	expect(hashed()).toBe(original.length);
	expect(await schedule().status()).toMatchObject({ backups: [], damaged: [] });
});

it("checks every retention candidate again and keeps a good older month over a damaged one", async () => {
	for (const month of [2, 3]) {
		date = new Date(Date.UTC(2026, month - 1, 15));
		await schedule().run();
	}
	const march = "my-network-2026-03.zip";
	const original = await prime(march);
	await corrupt(march, original);
	const manifests = vi.spyOn(reader, "readBackupManifest");
	date = new Date("2026-04-15T12:00:00Z");
	await schedule().run();
	expect(manifests.mock.calls.map(([path]) => path).sort()).toEqual([
		file(),
		file("my-network-2026-02.zip"),
		file("my-network-2026-04.zip"),
	]);
	const hashed = countBytes();
	const status = await schedule().status();
	expect(status.backups.map((item) => item.period)).toEqual(["2026-04", "2026-02", "2026-01"]);
	expect(status).toMatchObject({
		damaged: ["2026-03"],
		lastAttempt: { outcome: "ok", removed: [] },
	});
	expect(hashed()).toBe(0);
});

it("distinguishes each stat field down to one nanosecond", async () => {
	const info = await stat(file(), { bigint: true });
	const digest = (await readFile(file(`${name}.sha256`), "utf8")).trim();
	const key = archiveKey(info, digest);
	for (const field of ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const) {
		info[field] += 1n;
		expect(archiveKey(info, digest), field).not.toBe(key);
		info[field] -= 1n;
	}
});

it("clears the cache when the scheduled directory disappears", async () => {
	await prime();
	await rename(file(""), join(runtime.dataDir, "moved"));
	expect(await schedule().status()).toMatchObject({ backups: [], damaged: [] });
	expect(statusCache(runtime.ctx).size).toBe(0);
});

it("forgets a missing digest and rechecks even if the original text comes back", async () => {
	const original = await prime();
	const digest = file(`${name}.sha256`);
	await rename(digest, file("saved"));
	expect(await schedule().status()).toMatchObject({ backups: [], damaged: ["2026-01"] });
	await rename(file("saved"), digest);
	const hashed = countBytes();
	expect(await schedule().status()).toMatchObject({ backups: [{ name }], damaged: [] });
	expect(hashed()).toBe(original.length);
});

it("remembers an invalid manifest even when the digest matches", async () => {
	const data = Buffer.from("incomplete archive");
	await writeFile(file(), data);
	await writeFile(file(`${name}.sha256`), `${createHash("sha256").update(data).digest("hex")}\n`);
	const hashed = countBytes();
	const first = await schedule().status();
	expect(first).toMatchObject({ backups: [], damaged: ["2026-01"] });
	expect(hashed()).toBe(data.length);
	expect(await schedule().status()).toEqual(first);
	expect(hashed()).toBe(0);
});

it.each(["partial", "rollback"])(
	"checks publication bytes and invalidates status on %s recovery",
	async (kind) => {
		const original = await prime();
		if (kind === "partial") await rename(file(), file(`.${name}.partial`));
		else {
			const digest = file(`${name}.sha256`);
			await rename(digest, `${digest}.00000000-0000-4000-8000-000000000000.old`);
			await writeFile(digest, `${"0".repeat(64)}\n`);
		}
		const hashed = countBytes();
		await schedule().start();
		expect(hashed()).toBe(original.length * (kind === "partial" ? 1 : 2));
		expect(statusCache(runtime.ctx).size).toBe(0);
		expect(await schedule().status()).toMatchObject({ backups: [{ name }], damaged: [] });
		expect(hashed()).toBe(original.length);
	},
);

it.each(["repair", "replacement"])(
	"invalidates status before verifying a published %s",
	async (kind) => {
		const original = await prime();
		const repair = kind === "repair";
		if (repair) await corrupt(name, original);
		const cache = statusCache(runtime.ctx);
		const inspect = reader.readBackupManifest;
		const cachedDuringInspection: boolean[] = [];
		vi.spyOn(reader, "readBackupManifest").mockImplementation(async (...args) => {
			cachedDuringInspection.push(cache.has(name));
			return inspect(...args);
		});
		date = new Date(date.getTime() + 1000);
		await schedule().run(
			true,
			repair
				? undefined
				: {
						period: "2026-01",
						sha256: createHash("sha256").update(original).digest("hex"),
						enabled: true,
						includePhotos: false,
					},
		);
		expect(cachedDuringInspection).toEqual(repair ? [false] : [true, false]);
		expect(cache.size).toBe(1);
		const hashed = countBytes();
		expect(await schedule().status()).toMatchObject({
			backups: [{ name }],
			damaged: repair ? ["2026-01"] : [],
		});
		expect(hashed()).toBe(0);
	},
);

it("rejects in-place changes during manifest inspection and retries the next status", async () => {
	const original = await prime();
	const inspect = reader.readBackupManifest;
	vi.spyOn(reader, "readBackupManifest").mockImplementationOnce(async (...args) => {
		const manifest = await inspect(...args);
		await corrupt(name, original);
		return manifest;
	});
	await expect(schedule().remove(name)).rejects.toMatchObject({ code: "conflict" });
	const hashed = countBytes();
	expect(await schedule().status()).toMatchObject({ backups: [], damaged: ["2026-01"] });
	expect(hashed()).toBe(original.length);
});

it("never remembers an archive whose inode changed while it was being hashed", async () => {
	const original = await prime();
	statusCache(runtime.ctx).clear();
	const update = Hash.prototype.update;
	let touched = false;
	vi.spyOn(Hash.prototype, "update").mockImplementation(function (this: Hash, ...args: unknown[]) {
		if (!touched && Buffer.isBuffer(args[0]) && args[0].length === original.length) {
			touched = true;
			// The same mode again: only the change time moves, the bytes stay as they are.
			chmodSync(file(), 0o600);
		}
		return Reflect.apply(update, this, args) as Hash;
	} as Hash["update"]);
	await expect(schedule().status()).rejects.toMatchObject({ code: "conflict" });
	expect(touched).toBe(true);
	expect(statusCache(runtime.ctx).has(name)).toBe(false);
	vi.restoreAllMocks();
	const hashed = countBytes();
	expect((await schedule().status()).backups.map((item) => item.name)).toEqual([name]);
	expect(hashed()).toBe(original.length);
});

it("reuses the run verification in POST, GET and PUT status responses", async () => {
	date = new Date("2026-02-15T12:00:00Z");
	const { request } = await signedInApp(runtime);
	const path = "/api/settings/scheduled-backups";
	const manifests = vi.spyOn(reader, "readBackupManifest");
	const run = await request(`${path}/run`, { method: "POST" });
	expect(run.status).toBe(200);
	expect(manifests).toHaveBeenCalledTimes(2);
	const hashed = countBytes();
	const read = await request(path);
	expect(await read.json()).toEqual(await run.json());
	const saved = await request(path, {
		method: "PUT",
		body: JSON.stringify({ base: null, enabled: false, includePhotos: true }),
	});
	expect(saved.status).toBe(200);
	expect(await saved.json()).toMatchObject({
		enabled: false,
		backups: [{ period: "2026-02" }, { name }],
	});
	expect(hashed()).toBe(0);
	expect(manifests).toHaveBeenCalledTimes(2);
});
