import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { scheduledFailure, scheduledStatus } from "../../shared/scheduled-backups.ts";
import { createApiToken } from "../auth/tokens.ts";
import * as installation from "../domain/backup.ts";
import { configureSchedule, scheduledBackups } from "../domain/scheduled-backups.ts";
import { readAttempt, takeLock } from "../domain/scheduled-files.ts";
import { readSetting } from "../domain/settings.ts";
import { startServer } from "../main.ts";
import { verifyBackup } from "./index.ts";

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return { ...fs, writeFile: vi.fn(fs.writeFile), rename: vi.fn(fs.rename) };
});

function diskError(code = "ENOSPC") {
	return Object.assign(new Error("/outside/secret-contact@example.org"), { code });
}

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

let runtime: TestRuntime;
let dir: string;
let date: Date;
const now = () => date;
const settings = "/api/settings/scheduled-backups";
const run = `${settings}/run`;
const base = "/api/backup/scheduled/";
const name = "my-network-2026-01.zip";
const defaults = { enabled: false, includePhotos: true };
const options = { base: defaults, enabled: true, includePhotos: false, retentionAccepted: true };
const put = (body: unknown) => ({ method: "PUT", body: JSON.stringify(body) });
const post = { method: "POST" };
const remove = { method: "DELETE" };
const scheduler = () => scheduledBackups(runtime.ctx);
const enable = () => configureSchedule(runtime.ctx, options);
const file = (key: string) => join(dir, key);
const bytes = (key: string) => readFile(file(key));
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

beforeEach(async () => {
	date = new Date("2026-02-01T04:59:59Z");
	runtime = await createTestRuntime({ MYNETWORK_TIME_ZONE: "America/New_York" }, { now });
	dir = join(runtime.dataDir, "backups", "scheduled");
});
afterEach(async () => {
	vi.restoreAllMocks();
	await runtime.dispose();
});

it("does no work on a disabled tick or run request and requires explicit consent", async () => {
	const { request } = await signedInApp(runtime);
	const writer = vi.spyOn(installation, "writeInstallationBackup");
	expect(await (await request(settings)).json()).toEqual({
		enabled: false,
		includePhotos: true,
		backups: [],
	});
	for (const retentionAccepted of [false, undefined, "true", null]) {
		const response = await request(settings, put({ ...options, retentionAccepted }));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: {
				code: "bad_request",
				message: "Accept the retention rule to turn on scheduled backups.",
			},
		});
	}
	await scheduler().run();
	expect((await request(run, post)).status).toBe(409);
	expect(writer).not.toHaveBeenCalled();
	expect(await readdir(runtime.dataDir)).not.toContain("backups");
});

it("checks consent before comparing the loaded settings and accepts an explicit null base", async () => {
	const { request } = await signedInApp(runtime);
	const saved = { enabled: true, includePhotos: false };
	expect((await request(settings, put(options))).status).toBe(200);
	expect((await request(settings, put({ ...options, retentionAccepted: false }))).status).toBe(400);
	for (const stale of [defaults, { ...saved, enabled: false }, { ...saved, includePhotos: true }]) {
		const response = await request(settings, put({ ...defaults, base: stale }));
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "scheduled_backups_changed", stored: saved } },
		});
		expect(await readSetting(runtime.ctx.db, "scheduledBackups")).toEqual(saved);
	}
	expect((await request(settings, put(defaults))).status).toBe(400);
	expect((await request(settings, put({ ...defaults, base: null }))).status).toBe(200);
	expect(await readSetting(runtime.ctx.db, "scheduledBackups")).toEqual(defaults);
});

it("uses both server timing overrides and stops the timer when closing", async () => {
	await enable();
	await runtime.close();
	const server = await startServer(
		runtime.config,
		{ ...runtime.storage, now },
		{ backupInitialDelayMs: 20, backupIntervalMs: 50 },
	);
	const schedule = scheduledBackups(server.runtime.ctx);
	try {
		await vi.waitFor(
			async () => expect((await schedule.status()).lastAttempt?.outcome).toBe("ok"),
			{ timeout: 10000 },
		);
		expect((await schedule.status()).nextCheckAt).toBe(new Date(date.getTime() + 50).toISOString());
		date = new Date("2026-02-01T05:00:00Z");
		await vi.waitFor(async () => expect((await schedule.status()).backups).toHaveLength(2), {
			timeout: 10000,
		});
	} finally {
		await server.close();
	}
	expect(existsSync(file(".lock"))).toBe(false);
});

it("schedules a first check after ten minutes and then hourly by default", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const schedule = scheduler();
		schedule.start();
		expect((await schedule.status()).nextCheckAt).toBe("2026-02-01T05:09:59.000Z");
		date = new Date("2026-02-01T05:09:59Z");
		vi.advanceTimersByTime(600000);
		expect((await schedule.status()).nextCheckAt).toBe("2026-02-01T06:09:59.000Z");
		await schedule.stop();
		vi.advanceTimersByTime(3600000);
		expect((await schedule.status()).nextCheckAt).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});

it("writes one private verified pair, resumes after restart and skips a missed local month", async () => {
	await enable();
	const writer = vi.spyOn(installation, "writeInstallationBackup");
	await Promise.all([scheduler().run(), scheduler().run()]);
	expect(writer).toHaveBeenCalledTimes(1);
	expect(writer.mock.calls[0]?.[2]).toMatchObject({ includePhotos: false });
	const zip = await bytes(name);
	expect((await verifyBackup(file(name))).createdAt).toBe(date.toISOString());
	expect((await bytes(`${name}.sha256`)).toString()).toBe(`${sha(zip)}\n`);
	expect((await stat(dir)).mode & 0o777).toBe(0o700);
	for (const part of [name, `${name}.sha256`, "status.json"])
		expect((await stat(file(part))).mode & 0o777).toBe(0o600);
	const status = await scheduler().status();
	expect(status).toMatchObject({
		backups: [{ name, period: "2026-01", bytes: zip.length, sha256: sha(zip) }],
		lastAttempt: { at: date.toISOString(), outcome: "ok", removed: [] },
	});
	runtime = await runtime.reopen();
	await scheduler().run();
	expect(await scheduler().status()).toEqual(status);
	expect(writer).toHaveBeenCalledTimes(1);
	date = new Date("2026-02-01T05:00:00Z");
	await scheduler().run();
	date = new Date("2026-04-06T00:00:00Z");
	await scheduler().run();
	expect((await scheduler().status()).backups.map((b) => b.period)).toEqual([
		"2026-04",
		"2026-02",
		"2026-01",
	]);
});

it("skips a held lock through six hours, replaces it afterwards and fences the old owner", async () => {
	await enable();
	await mkdir(dir, { recursive: true, mode: 0o755 });
	const lock = await takeLock(runtime.ctx, dir);
	expect(JSON.parse((await bytes(".lock")).toString())).toEqual({
		pid: process.pid,
		startedAt: date.toISOString(),
	});
	const six = new Date(date.getTime() - 6 * 3600000);
	await utimes(file(".lock"), six, six);
	await scheduler().run();
	expect((await scheduler().status()).backups).toEqual([]);
	const { request } = await signedInApp(runtime);
	const conflict = await request(run, post);
	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toMatchObject({
		error: { code: "conflict", details: { reason: "scheduled_backup_busy" } },
	});
	date = new Date(date.getTime() + 10);
	const replacement = await takeLock(runtime.ctx, dir);
	await lock?.release();
	expect(await replacement?.owned()).toBe(true);
	await replacement?.release();
	await writeFile(file(".lock"), "interrupted");
	await utimes(file(".lock"), six, six);
	await scheduler().run();
	expect((await scheduler().status()).backups).toHaveLength(1);
	expect((await stat(dir)).mode & 0o777).toBe(0o700);
});

it("rejects overlapping manual runs and deletion, then replaces only the checked month", async () => {
	await enable();
	await scheduler().run();
	const first = await bytes(name);
	const { request } = await signedInApp(runtime);
	date = new Date(date.getTime() + 100);
	const writer = installation.writeInstallationBackup;
	const held = gate();
	const ready = gate();
	vi.spyOn(installation, "writeInstallationBackup").mockImplementationOnce(async (...args) => {
		ready.resolve();
		await held.promise;
		return writer(...args);
	});
	const pending = request(run, post);
	await ready.promise;
	try {
		expect(await bytes(name)).toEqual(first);
		for (const response of [await request(run, post), await request(base + name, remove)]) {
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", details: { reason: "scheduled_backup_busy" } },
			});
		}
		date = new Date(date.getTime() + (6 * 60 + 1) * 60_000);
		await scheduler().run();
		expect((await scheduler().status()).backups.map((item) => item.name)).toEqual([name]);
	} finally {
		held.resolve();
	}
	expect((await pending).status).toBe(200);
	expect(installation.writeInstallationBackup).toHaveBeenCalledTimes(1);
	expect((await scheduler().status()).lastAttempt?.outcome).toBe("ok");
	expect((await bytes(`${name}.sha256`)).toString()).toBe(`${sha(await bytes(name))}\n`);
	expect(await bytes(name)).not.toEqual(first);
	expect((await verifyBackup(file(name))).createdAt).toBe(date.toISOString());
});

it.each([
	["ENOSPC", "no_space"],
	["producer", "no_space"],
	["readback", "no_space"],
	["digest", "no_space"],
	["rename", "no_space"],
	["checksum", "failed"],
	["reader", "failed"],
	["shutdown", "stopped"],
])(
	"cleans up after %s and preserves earlier pairs and the current pair",
	async (failure, reason) => {
		await enable();
		await scheduler().run();
		const original = await bytes(name);
		const digest = await bytes(`${name}.sha256`);
		const older = "my-network-2025-09.zip";
		await writeFile(file(older), original);
		await writeFile(file(`${older}.sha256`), digest);
		const real = installation.writeInstallationBackup;
		const schedule = scheduler();
		const reached = gate();
		const resume = gate();
		vi.spyOn(installation, "writeInstallationBackup").mockImplementationOnce(
			async (ctx, out, opts) => {
				if (failure === "ENOSPC") {
					(out as import("node:stream").Writable).destroy(diskError());
					throw new Error("/outside/secret-contact@example.org");
				}
				if (failure === "producer") {
					(out as import("node:stream").Writable).destroy(new Error("cancelled"));
					if (opts?.signal) await once(opts.signal, "abort");
					throw new Error("write failed", { cause: diskError() });
				}
				if (failure === "readback") {
					const reader = await import("./index.ts");
					vi.spyOn(reader, "openVerifiedBackup").mockRejectedValueOnce(
						new Error("read failed", { cause: diskError("EDQUOT") }),
					);
				}
				const result = await real(
					ctx,
					failure === "reader"
						? new (await import("node:stream")).Writable({
								write(_c, _e, cb) {
									cb();
								},
							})
						: out,
					opts,
				);
				if (failure === "reader") out.end("not a ZIP");
				if (failure === "checksum") await writeFile(file(`.${name}.partial`), original);
				if (failure === "digest") vi.mocked(writeFile).mockRejectedValueOnce(diskError());
				if (failure === "rename") vi.mocked(rename).mockRejectedValueOnce(diskError("EDQUOT"));
				reached.resolve();
				if (failure === "shutdown") await resume.promise;
				return result;
			},
		);
		date = new Date(date.getTime() + 100);
		const pending = schedule.run(true);
		if (failure === "shutdown") {
			await reached.promise;
			const stopped = schedule.stop();
			resume.resolve();
			await stopped;
		}
		await expect(pending).rejects.toMatchObject({ code: "internal" });
		expect(await bytes(name)).toEqual(original);
		expect(await bytes(`${name}.sha256`)).toEqual(digest);
		expect(await bytes(older)).toEqual(original);
		expect(await bytes(`${older}.sha256`)).toEqual(digest);
		expect((await readdir(dir)).sort()).toEqual([
			older,
			`${older}.sha256`,
			name,
			`${name}.sha256`,
			"status.json",
		]);
		const last = (await schedule.status()).lastAttempt;
		expect(last).toEqual({
			reason,
			message: scheduledFailure,
			at: date.toISOString(),
			outcome: "failed",
			code: "internal",
			removed: [],
		});
		expect(JSON.stringify(last)).not.toMatch(/outside|secret-contact/);
		const stored = (await bytes("status.json")).toString();
		expect(stored).not.toMatch(/outside|secret-contact/);
		expect(JSON.parse(stored)).toMatchObject({ reason });
		runtime = await runtime.reopen();
		const { request } = await signedInApp(runtime);
		expect(await (await request(settings)).json()).toMatchObject({ lastAttempt: last });
	},
);

const hour = 3_600_000;
it.each(["live", "restart", "legacy"])(
	"defers automatic retries until exactly 24 hours after failure (%s)",
	async (mode) => {
		await enable();
		const start = date.getTime();
		const writer = vi.spyOn(installation, "writeInstallationBackup");
		if (mode === "legacy") {
			await mkdir(dir, { recursive: true });
			await writeFile(
				file("status.json"),
				JSON.stringify({
					at: date.toISOString(),
					outcome: "failed",
					code: "internal",
					message: scheduledFailure,
					removed: [],
				}),
			);
		} else {
			writer.mockRejectedValueOnce(new Error("write failed", { cause: diskError("EDQUOT") }));
			await scheduler().run();
			expect((await scheduler().status()).lastAttempt).toMatchObject({ reason: "no_space" });
			writer.mockClear();
		}
		if (mode === "restart") runtime = await runtime.reopen();
		for (const elapsed of [hour, 24 * hour - 1]) {
			date = new Date(start + elapsed);
			await scheduler().run();
			expect(writer).not.toHaveBeenCalled();
			expect((await scheduler().status()).lastAttempt).toMatchObject({
				at: new Date(start).toISOString(),
				reason: mode === "legacy" ? "failed" : "no_space",
			});
		}
		date = new Date(start + 24 * hour);
		await scheduler().run();
		expect(writer).toHaveBeenCalledTimes(1);
		expect((await scheduler().status()).lastAttempt?.outcome).toBe("ok");
	},
);

it("does not delay the next automatic check after shutdown", async () => {
	await enable();
	const reached = gate();
	const resume = gate();
	vi.spyOn(installation, "writeInstallationBackup").mockImplementationOnce(async () => {
		reached.resolve();
		await resume.promise;
		throw new Error("interrupted");
	});
	const pending = scheduler().run();
	await reached.promise;
	const stopping = scheduler().stop();
	resume.resolve();
	await Promise.all([pending, stopping]);
	expect((await scheduler().status()).lastAttempt).toMatchObject({ reason: "stopped" });
	runtime = await runtime.reopen();
	date = new Date(date.getTime() + hour);
	await scheduler().run();
	expect((await scheduler().status()).lastAttempt?.outcome).toBe("ok");
});

it("runs immediately on demand and clears the wait on success", async () => {
	await enable();
	vi.spyOn(installation, "writeInstallationBackup").mockRejectedValueOnce(diskError());
	await scheduler().run();
	expect((await scheduler().status()).lastAttempt).toMatchObject({ reason: "no_space" });
	const { request } = await signedInApp(runtime);
	expect((await request(run, post)).status).toBe(200);
	expect((await scheduler().status()).backups).toHaveLength(1);
	date = new Date(date.getTime() + hour);
	await scheduler().run();
	expect((await scheduler().status()).backups).toHaveLength(2);
});

it("takes a newer attempt that another process recorded over its own older failure", async () => {
	date = new Date("2026-01-31T12:00:00Z");
	await enable();
	vi.spyOn(installation, "writeInstallationBackup").mockRejectedValueOnce(diskError());
	await scheduler().run();
	expect((await scheduler().status()).lastAttempt).toMatchObject({ reason: "no_space" });
	date = new Date("2026-01-31T13:00:00Z");
	// A second server process on the same data directory shares the lock and the status file.
	const second = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "America/New_York" },
		{ now },
		runtime.dataDir,
	);
	try {
		await scheduledBackups(second.ctx).run(true);
	} finally {
		await second.close();
	}
	expect((await scheduler().status()).lastAttempt).toEqual({
		at: date.toISOString(),
		outcome: "ok",
		removed: [],
	});
	// The failure 17 hours ago was superseded, so the new month's check does not wait for it.
	date = new Date("2026-02-01T05:00:00Z");
	await scheduler().run();
	expect((await scheduler().status()).backups.map((b) => b.period)).toEqual(["2026-02", "2026-01"]);
});

it.each([false, true])(
	"a manual failure neither starts nor extends a wait (prior wait %s)",
	async (prior) => {
		await enable();
		const start = date.getTime();
		const writer = vi.spyOn(installation, "writeInstallationBackup");
		if (prior) {
			writer.mockRejectedValueOnce(diskError());
			await scheduler().run();
		}
		date = new Date(start + hour);
		writer.mockRejectedValueOnce(diskError());
		await expect(scheduler().run(true)).rejects.toMatchObject({ code: "internal" });
		runtime = await runtime.reopen();
		date = new Date(start + 2 * hour);
		await scheduler().run();
		expect((await scheduler().status()).backups).toHaveLength(prior ? 0 : 1);
		date = new Date(start + 24 * hour);
		await scheduler().run();
		expect((await scheduler().status()).backups).toHaveLength(1);
	},
);

it("keeps three months after the fourth and fifth checks and ignores foreign and incomplete files", async () => {
	await enable();
	await scheduler().run();
	const foreign = [
		"notes",
		"my-network-backup-20260131-0900.zip",
		"my-network-2001-03.zip",
		"my-network-2001-04.zip.sha256",
		"my-network-2002-00.zip",
		"my-network-2002-13.zip",
		"my-network-2002-10.zip.bak",
	];
	for (const other of foreign) await writeFile(file(other), "foreign");
	for (const month of ["00", "13"])
		await writeFile(file(`my-network-2002-${month}.zip.sha256`), `${"0".repeat(64)}\n`);
	for (let month = 2; month <= 5; month++) {
		date = new Date(Date.UTC(2026, month - 1, 2));
		await scheduler().run();
		const { backups, lastAttempt } = await scheduler().status();
		expect(backups).toHaveLength(Math.min(month, 3));
		expect(lastAttempt?.removed).toEqual(month > 3 ? [`2026-0${month - 3}`] : []);
	}
	for (const other of foreign) expect((await bytes(other)).toString()).toBe("foreign");
	for (const month of ["01", "02"])
		for (const end of ["", ".sha256"])
			expect(existsSync(file(`my-network-2026-${month}.zip${end}`))).toBe(false);
	expect((await scheduler().status()).backups.map((b) => b.period)).toEqual([
		"2026-05",
		"2026-04",
		"2026-03",
	]);
});

it("denies both token scopes on all five routes and blocks cross-site reads", async () => {
	const { request, anonymous } = await signedInApp(runtime);
	for (const scope of ["read", "write"] as const) {
		const { token } = await createApiToken(runtime.ctx.db, date.toISOString(), {
			name: scope,
			scope,
		});
		for (const [method, path] of [
			["GET", settings],
			["PUT", settings],
			["POST", run],
			["GET", base + name],
			["DELETE", base + name],
		] as const) {
			expect(
				(await anonymous(path, { method, headers: { Authorization: `Bearer ${token}` } })).status,
			).toBe(403);
		}
	}
	for (const path of [settings, base + name])
		expect((await request(path, { headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
});

it("downloads, restores preferences without changing the list, disables without deleting, then deletes", async () => {
	const { request } = await signedInApp(runtime);
	const status = async () => scheduledStatus.parse(await (await request(settings)).json());
	expect((await request(settings, put(options))).status).toBe(200);
	const result = await request(run, post);
	expect(result.status).toBe(200);
	const before = await status();
	expect(await result.json()).toEqual(before);
	const response = await request(base + name);
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(response.headers.get("Content-Disposition")).toBe(`attachment; filename="${name}"`);
	expect(response.headers.get("Content-Type")).toBe("application/zip");
	const zip = Buffer.from(await response.arrayBuffer());
	expect(sha(zip)).toBe(before.backups[0]?.sha256);
	expect((await request(base + name, { method: "HEAD" })).status).toBe(200);
	const disable = () => request(settings, put({ ...defaults, base: null }));
	await disable();
	expect((await status()).backups).toEqual(before.backups);
	const restored = await request("/api/backup/restore", {
		method: "POST",
		headers: { "Content-Type": "application/zip" },
		body: zip,
	});
	expect(restored.status).toBe(200);
	expect(await readSetting(runtime.ctx.db, "scheduledBackups")).toEqual({
		enabled: true,
		includePhotos: false,
	});
	expect(await status()).toEqual(before);
	await disable();
	expect((await request(base + name, remove)).status).toBe(204);
	expect((await status()).backups).toEqual([]);
	expect(await readdir(dir)).toEqual(["status.json"]);
	expect((await request(base + name, remove)).status).toBe(404);
});

it("rejects invalid names, encoded separators, links and incomplete pairs on both file routes", async () => {
	const { request } = await signedInApp(runtime);
	await enable();
	await scheduler().run();
	const linked = "my-network-2024-01.zip";
	await symlink(file(name), file(linked));
	await writeFile(file(`${linked}.sha256`), await bytes(`${name}.sha256`));
	const invalid = "my-network-2024-02.zip";
	await writeFile(file(invalid), "foreign");
	await writeFile(file(`${invalid}.sha256`), `${"0".repeat(64)}\nX`);
	for (const other of [
		"..",
		"%2e%2e",
		"/",
		"%2F",
		`%2e%2e%2f${name}`,
		`%252e%252e%252f${name}`,
		"a/b",
		`%5c${name}`,
		`${name}%00`,
		`${name}.sha256`,
		`${name}.old`,
		"status.json",
		"my-network-2024-13.zip",
		invalid,
		linked,
	]) {
		for (const method of ["GET", "DELETE"])
			expect((await request(base + other, { method })).status, other).toBe(404);
	}
	expect((await scheduler().status()).backups.map((b) => b.name)).toEqual([name]);
});

it("lets only one process acquire a new or abandoned lock", async () => {
	await mkdir(dir, { recursive: true });
	for (const stale of [false, true]) {
		if (stale) {
			await writeFile(file(".lock"), "interrupted");
			await utimes(file(".lock"), 0, 0);
		}
		const locks = await Promise.all([takeLock(runtime.ctx, dir), takeLock(runtime.ctx, dir)]);
		try {
			expect(locks.filter(Boolean)).toHaveLength(1);
		} finally {
			await Promise.all(locks.map((lock) => lock?.release()));
		}
		expect(await readdir(dir)).toEqual([]);
	}
});

it("keeps bounded status metadata, ignores untrusted messages and never follows a directory link", async () => {
	await mkdir(dir, { recursive: true });
	const attempt = { at: date.toISOString(), outcome: "ok", removed: [] };
	const status = file("status.json");
	const max = JSON.stringify(attempt).padEnd(1200256);
	await writeFile(status, max);
	expect(await readAttempt(dir)).toEqual(attempt);
	await writeFile(status, `${max} `);
	expect(await readAttempt(dir)).toBeUndefined();
	await writeFile(status, JSON.stringify({ ...attempt, message: "contact@example.org" }));
	expect(await readAttempt(dir)).toBeUndefined();
	await writeFile(
		status,
		JSON.stringify({
			...attempt,
			outcome: "failed",
			code: "internal",
			message: scheduledFailure,
			reason: "contact@example.org",
		}),
	);
	expect(await readAttempt(dir)).toBeUndefined();
	const other = join(runtime.dataDir, "other");
	await rename(dir, other);
	await symlink(other, dir);
	await enable();
	await scheduler().run();
	expect((await scheduler().status()).lastAttempt?.outcome).toBe("failed");
	expect(await readdir(other)).toEqual(["status.json"]);
});

it("rolls back the sidecar if the final rename fails and sanitizes the failed run response", async () => {
	await enable();
	await scheduler().run();
	const digest = await bytes(`${name}.sha256`);
	const zip = await bytes(name);
	const { request } = await signedInApp(runtime);
	const reader = await import("./index.ts");
	const verify = reader.openVerifiedBackup;
	vi.spyOn(reader, "openVerifiedBackup").mockImplementationOnce(async (...args) => {
		const archive = await verify(...args);
		const { unlink } = await import("node:fs/promises");
		await unlink(args[0]);
		return archive;
	});
	date = new Date(date.getTime() + 1);
	const response = await request(run, post);
	expect(response.status).toBe(500);
	expect(await response.json()).toEqual({
		error: {
			code: "internal",
			message: "The scheduled backup could not be completed.",
			details: { reason: "scheduled_backup_failed" },
		},
	});
	expect(await bytes(name)).toEqual(zip);
	expect(await bytes(`${name}.sha256`)).toEqual(digest);
	expect((await readdir(dir)).sort()).toEqual([name, `${name}.sha256`, "status.json"]);
	expect((await scheduler().status()).lastAttempt?.outcome).toBe("failed");
});

it("retries an interrupted month and removes every surplus pair in one check", async () => {
	await enable();
	await mkdir(dir, { recursive: true });
	for (const period of ["01", "02", "03", "04"]) {
		const older = `my-network-2025-${period}.zip`;
		await writeFile(file(older), "old");
		await writeFile(file(`${older}.sha256`), `${"a".repeat(64)}\n`);
	}
	await writeFile(file(`.${name}.partial`), "interrupted");
	await writeFile(file(name), "missing digest");
	await scheduler().run();
	expect(await verifyBackup(file(name))).toMatchObject({ createdAt: date.toISOString() });
	expect((await scheduler().status()).lastAttempt?.removed).toEqual(["2025-02", "2025-01"]);
	expect((await scheduler().status()).backups.map((b) => b.period)).toEqual([
		"2026-01",
		"2025-04",
		"2025-03",
	]);
});

it("does not publish or clean up a successor's files after losing the lock", async () => {
	await enable();
	const reader = await import("./index.ts");
	const verify = reader.openVerifiedBackup;
	vi.spyOn(reader, "openVerifiedBackup").mockImplementationOnce(async (...args) => {
		const archive = await verify(...args);
		const { unlink } = await import("node:fs/promises");
		await unlink(file(".lock"));
		await writeFile(file(".lock"), "successor");
		await writeFile(args[0], "owned by successor");
		return archive;
	});
	await scheduler().run();
	expect((await bytes(".lock")).toString()).toBe("successor");
	expect((await bytes(`.${name}.partial`)).toString()).toBe("owned by successor");
	expect((await scheduler().status()).backups).toEqual([]);
	expect((await scheduler().status()).lastAttempt?.outcome).toBe("failed");
	expect(existsSync(file("status.json"))).toBe(false);
});

it("requires a complete pair for the current month and preserves ordinary downloads when off", async () => {
	const { request } = await signedInApp(runtime);
	const manual = await request("/api/backup?photos=1");
	expect(manual.status).toBe(200);
	expect((await manual.arrayBuffer()).byteLength).toBeGreaterThan(0);
	expect(existsSync(dir)).toBe(false);
	await enable();
	await scheduler().run();
	await writeFile(file(`${name}.sha256`), `${"z".repeat(64)}\n`);
	expect((await scheduler().status()).backups).toEqual([]);
	await scheduler().run();
	const stored = await bytes(name);
	expect((await bytes(`${name}.sha256`)).toString()).toBe(`${sha(stored)}\n`);
	const lock = await takeLock(runtime.ctx, dir);
	try {
		expect((await request(base + name, remove)).status).toBe(409);
		expect(await bytes(name)).toEqual(stored);
	} finally {
		await lock?.release();
	}
});
