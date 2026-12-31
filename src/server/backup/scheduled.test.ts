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
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { insertPhoto } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { AppError } from "../../shared/errors.ts";
import { scheduledFailure, scheduledStatus } from "../../shared/scheduled-backups.ts";
import { createApiToken } from "../auth/tokens.ts";
import * as installation from "../domain/backup.ts";
import { configureSchedule, scheduledBackups } from "../domain/scheduled-backups.ts";
import { pair, readAttempt, takeLock } from "../domain/scheduled-files.ts";
import { statusCache } from "../domain/scheduled-status-cache.ts";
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

const replacement = (data: Buffer, includePhotos = false, period = "2026-01") => ({
	period,
	sha256: sha(data),
	enabled: true,
	includePhotos,
});
const confirmed = (replace: object) => ({ ...post, body: JSON.stringify({ replace }) });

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
		currentPeriod: "2026-01",
		damaged: [],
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

it("stops checking a saved month on shutdown without an uncaught error", async () => {
	await enable();
	await scheduler().run();
	const uncaught: unknown[] = [];
	const record = (error: unknown) => uncaught.push(error);
	process.on("uncaughtException", record);
	try {
		await expect(pair(runtime.ctx, dir, name, AbortSignal.abort())).rejects.toMatchObject({
			name: "AbortError",
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
	} finally {
		process.off("uncaughtException", record);
	}
	expect(uncaught).toEqual([]);
	expect(await pair(runtime.ctx, dir, name)).toMatchObject({ name, period: "2026-01" });
});

it("schedules a first check after ten minutes and then hourly by default", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const schedule = scheduler();
		await schedule.start();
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
	const pending = request(run, confirmed(replacement(first)));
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
		const pending = schedule.run(true, replacement(original));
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
	const response = await request(run, confirmed(replacement(zip)));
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
	await scheduler().run();
	const previous = await bytes(name);
	for (const period of ["01", "02", "03", "04"]) {
		const older = `my-network-2025-${period}.zip`;
		await writeFile(file(older), previous);
		await writeFile(file(`${older}.sha256`), `${sha(previous)}\n`);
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

it("requires confirmation of the exact month, digest and current settings only for replacement", async () => {
	const { request } = await signedInApp(runtime);
	await enable();
	expect((await request(run, post)).status).toBe(200);
	const original = await bytes(name);
	const before = await scheduler().status();
	const writer = vi.spyOn(installation, "writeInstallationBackup");
	async function refused(init: RequestInit) {
		const response = await request(run, init);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "scheduled_backup_changed" } },
		});
	}
	await refused(post);
	await refused(confirmed(replacement(original, false, "2025-01")));
	await refused(confirmed({ ...replacement(original), enabled: false }));
	expect((await request(run, confirmed({ sha256: sha(original) }))).status).toBe(400);
	expect(await scheduler().status()).toEqual(before);
	expect(before).toMatchObject({ currentPeriod: "2026-01", backups: [{ hasPhotos: false }] });
	const other = await signedInApp(runtime);
	await other.request(settings, put({ ...options, base: null, includePhotos: true }));
	await refused(confirmed(replacement(original)));
	expect(await bytes(name)).toEqual(original);
	expect(writer).not.toHaveBeenCalled();
	date = new Date(date.getTime() + 10);
	const reply = confirmed(replacement(original, true));
	expect((await other.request(run, reply)).status).toBe(200);
	const updated = await bytes(name);
	expect(sha(updated)).not.toBe(sha(original));
	await refused(reply);
	expect(await bytes(name)).toEqual(updated);
	await other.request(settings, put({ ...defaults, base: null }));
	await refused(confirmed(replacement(updated, true)));
	await refused(confirmed({ ...replacement(updated, true), enabled: false }));
	await enable();
	await other.request(base + name, remove);
	await refused(confirmed(replacement(updated)));
	expect(writer).toHaveBeenCalledTimes(1);
});

it.each(["same length", "truncated", "mixed digest"])(
	"keeps and reports a damaged month (%s) across restart and repairs it automatically",
	async (mode) => {
		await enable();
		await scheduler().run();
		const original = await bytes(name);
		const damaged = Buffer.from(original.subarray(0, mode === "truncated" ? -10 : undefined));
		if (mode === "same length") damaged.writeUInt8(1, 0);
		const digest = mode === "mixed digest" ? sha(Buffer.from("new")) : sha(original);
		await writeFile(file(name), damaged);
		await writeFile(file(`${name}.sha256`), `${digest}\n`);
		for (const month of ["10", "11", "12"]) {
			const older = `my-network-2025-${month}.zip`;
			await writeFile(file(older), original);
			await writeFile(file(`${older}.sha256`), `${sha(original)}\n`);
		}
		runtime = await runtime.reopen();
		await scheduler().start();
		const status = await scheduler().status();
		expect(status.backups.map((b) => b.period)).toEqual(["2025-12", "2025-11", "2025-10"]);
		expect(status).toMatchObject({ damaged: ["2026-01"] });
		const { request } = await signedInApp(runtime);
		for (const init of [{}, remove]) expect((await request(base + name, init)).status).toBe(404);
		expect(await bytes(name)).toEqual(damaged);
		date = new Date(date.getTime() + 10);
		await scheduler().run();
		expect((await scheduler().status()).backups.map((b) => b.period)).toEqual([
			"2026-01",
			"2025-12",
			"2025-11",
		]);
		expect(await verifyBackup(file(name))).toMatchObject({ createdAt: date.toISOString() });
		const kept = (await readdir(dir)).find((key) => key.endsWith(".damaged"));
		assert.isDefined(kept);
		expect(await bytes(kept)).toEqual(damaged);
		expect((await bytes(`${kept}.sha256`)).toString()).toBe(`${digest}\n`);
		expect(await scheduler().status()).toMatchObject({ damaged: ["2026-01"] });
	},
);

it("excludes a newer damaged month from retention when writing a fourth month", async () => {
	await enable();
	for (const month of [1, 2, 3]) {
		date = new Date(Date.UTC(2026, month - 1, 5));
		await scheduler().run();
	}
	await writeFile(file("my-network-2026-03.zip"), "truncated");
	date = new Date(Date.UTC(2026, 3, 5));
	await scheduler().run();
	expect(existsSync(file(name))).toBe(true);
	expect(await scheduler().status()).toMatchObject({
		damaged: ["2026-03"],
		lastAttempt: { removed: [] },
	});
});

it.each(["start", "run"])(
	"rolls back a mixed publication with a matching old sidecar under lock at %s",
	async (when) => {
		await enable();
		await scheduler().run();
		const digest = `${name}.sha256`;
		const original = await bytes(digest);
		const old = `${digest}.00000000-0000-4000-8000-000000000000.old`;
		const partial = `.${name}.partial`;
		await writeFile(file(old), original);
		await writeFile(file(partial), "new");
		await writeFile(file(digest), `${sha(await bytes(partial))}\n`);
		runtime = await runtime.reopen();
		const writer = vi.spyOn(installation, "writeInstallationBackup");
		const lock = await takeLock(runtime.ctx, dir);
		try {
			if (when === "start") await scheduler().start();
			else await scheduler().run();
			expect(await bytes(digest)).not.toEqual(original);
		} finally {
			await lock?.release();
		}
		if (when === "start") {
			runtime = await runtime.reopen();
			await scheduler().start();
		} else await scheduler().run();
		expect(await bytes(digest)).toEqual(original);
		expect(existsSync(file(old))).toBe(false);
		expect(existsSync(file(partial))).toBe(false);
		expect(writer).not.toHaveBeenCalled();
	},
);

it.each(["includePhotos", "enabled"] as const)(
	"refuses a replacement when %s changes during the write",
	async (field) => {
		await enable();
		await scheduler().run();
		const original = await bytes(name);
		const writer = installation.writeInstallationBackup;
		vi.spyOn(installation, "writeInstallationBackup").mockImplementationOnce(async (...args) => {
			const result = await writer(...args);
			await configureSchedule(runtime.ctx, { ...options, base: null, [field]: !options[field] });
			return result;
		});
		date = new Date(date.getTime() + 10);
		await expect(scheduler().run(true, replacement(original))).rejects.toMatchObject({
			code: "conflict",
			details: { reason: "scheduled_backup_changed" },
		});
		expect(await bytes(name)).toEqual(original);
		expect((await scheduler().status()).lastAttempt?.outcome).toBe("ok");
	},
);

it("finishes a matching first publication but leaves a mismatched partial unpublished", async () => {
	await enable();
	await scheduler().run();
	const zip = await bytes(name);
	const partial = file(`.${name}.partial`);
	await rename(file(name), partial);
	const other = "my-network-2025-12.zip";
	await writeFile(file(`.${other}.partial`), "partial");
	await writeFile(file(`${other}.sha256`), `${sha(zip)}\n`);
	const writer = vi.spyOn(installation, "writeInstallationBackup");
	await scheduler().start();
	expect(existsSync(partial)).toBe(false);
	expect(await bytes(name)).toEqual(zip);
	expect(existsSync(file(other))).toBe(false);
	expect(await scheduler().status()).toMatchObject({ damaged: ["2025-12"] });
	await scheduler().run();
	expect(writer).not.toHaveBeenCalled();
});

it("keeps a completed publication and leaves unrelated files and unmatched rollback evidence alone", async () => {
	await enable();
	await scheduler().run();
	const original = await bytes(name);
	const suffix = ".00000000-0000-4000-8000-000000000000.old";
	const other = "my-network-2025-12.zip";
	for (const key of [name, other, "notes.zip"]) {
		await writeFile(
			file(`${key}.sha256${suffix}`),
			`${sha(key === "notes.zip" ? original : Buffer.from("old"))}\n`,
		);
		await writeFile(file(`.${key}.partial`), "new");
		if (key !== name) {
			await writeFile(file(key), original);
			await writeFile(file(`${key}.sha256`), `${sha(Buffer.from("new"))}\n`);
		}
	}
	await scheduler().start();
	for (const key of [name, other, "notes.zip"]) {
		expect(await bytes(key)).toEqual(original);
		expect(existsSync(file(`${key}.sha256${suffix}`))).toBe(key !== name);
		expect(existsSync(file(`.${key}.partial`))).toBe(key !== name);
	}
	expect(await scheduler().status()).toMatchObject({ damaged: ["2025-12"], backups: [{ name }] });
});

it("refuses to replace a linked ZIP and keeps its target", async () => {
	await enable();
	await mkdir(dir, { recursive: true });
	await writeFile(file("outside"), "unrelated");
	await symlink(file("outside"), file(name));
	await scheduler().run();
	expect((await scheduler().status()).lastAttempt?.outcome).toBe("failed");
	expect((await bytes(name)).toString()).toBe("unrelated");
});

it("validates the digest exactly, including the last byte of a multi-chunk ZIP", async () => {
	await enable();
	await scheduler().run();
	const original = await bytes(name);
	const sidecar = file(`${name}.sha256`);
	for (const damage of [sha(original), `${sha(original)}X`, `${sha(original)}\nX`]) {
		await writeFile(sidecar, damage);
		await expect(scheduler().status()).resolves.toMatchObject({
			backups: [],
			damaged: ["2026-01"],
		});
	}
	const large = Buffer.concat([original, Buffer.alloc(256 * 1024)]);
	await writeFile(sidecar, `${sha(large)}\n`);
	large.writeUInt8(1, large.length - 1);
	await writeFile(file(name), large);
	await expect(scheduler().status()).resolves.toMatchObject({ backups: [], damaged: ["2026-01"] });
});

it("keeps an unreadable archive with a matching checksum out of the good set", async () => {
	await enable();
	await mkdir(dir, { recursive: true });
	const invalid = Buffer.from("incomplete ZIP");
	await writeFile(file(name), invalid);
	await writeFile(file(`${name}.sha256`), `${sha(invalid)}\n`);
	await expect(scheduler().status()).resolves.toMatchObject({ backups: [], damaged: ["2026-01"] });
	const { request } = await signedInApp(runtime);
	expect((await request(base + name)).status).toBe(404);
	await scheduler().run();
	expect(await scheduler().status()).toMatchObject({ backups: [{ name }], damaged: ["2026-01"] });
});

it("never treats a lower restore limit or disk error as permission to replace", async () => {
	await enable();
	await scheduler().run();
	const original = await bytes(name);
	const writer = vi.spyOn(installation, "writeInstallationBackup");
	const ctx = runtime.ctx;
	const smaller = scheduledBackups({ ...ctx, config: { ...ctx.config, maxRestoreBytes: 1 } });
	await smaller.run();
	expect((await scheduler().status()).backups).toHaveLength(1);
	const reader = await import("./index.ts");
	vi.spyOn(reader, "readBackupManifest").mockRejectedValueOnce(
		new AppError("bad_request", "Unreadable archive", { cause: diskError() }),
	);
	await expect(scheduler().run(true)).rejects.toMatchObject({ code: "internal" });
	expect(writer).not.toHaveBeenCalled();
	expect(await bytes(name)).toEqual(original);
});

it.each(["lock", "zip"])(
	"aborts deletion if the %s is replaced during inspection",
	async (resource) => {
		await enable();
		await scheduler().run();
		const original = await bytes(name);
		const reader = await import("./index.ts");
		const inspect = reader.readBackupManifest;
		vi.spyOn(reader, "readBackupManifest").mockImplementationOnce(async (...args) => {
			const manifest = await inspect(...args);
			const target = resource === "lock" ? ".lock" : name;
			await rename(file(target), file("prior"));
			await writeFile(file(target), resource === "lock" ? "successor" : original);
			return manifest;
		});
		await expect(scheduler().remove(name)).rejects.toMatchObject({
			code: resource === "lock" ? "internal" : "conflict",
		});
		expect(await bytes(name)).toEqual(original);
	},
);

it("does not prune or report success if a newly published ZIP fails verification", async () => {
	await enable();
	await scheduler().run();
	const original = await bytes(name);
	for (const month of ["08", "09", "10", "11"]) {
		const past = `my-network-2025-${month}.zip`;
		await writeFile(file(past), original);
		await writeFile(file(`${past}.sha256`), `${sha(original)}\n`);
	}
	await writeFile(file(name), "damaged");
	const realRename = vi.mocked(rename).getMockImplementation();
	assert.isDefined(realRename);
	vi.mocked(rename)
		.mockImplementationOnce(realRename)
		.mockImplementationOnce(async (from, to) => {
			await realRename(from, to);
			await writeFile(file(name), "damaged again");
		});
	await scheduler().run();
	const status = await scheduler().status();
	expect(status.backups).toHaveLength(4);
	expect(status).toMatchObject({
		lastAttempt: { outcome: "failed", removed: [] },
		damaged: ["2026-01"],
	});
});

it("keeps the rollback digest when both the ZIP rename and immediate rollback fail", async () => {
	await enable();
	await scheduler().run();
	const original = await bytes(name);
	const realRename = vi.mocked(rename).getMockImplementation();
	assert.isDefined(realRename);
	vi.mocked(rename)
		.mockImplementationOnce(realRename)
		.mockRejectedValueOnce(diskError())
		.mockRejectedValueOnce(diskError());
	date = new Date(date.getTime() + 10);
	await expect(scheduler().run(true, replacement(original))).rejects.toMatchObject({
		code: "internal",
	});
	expect(await bytes(name)).toEqual(original);
	runtime = await runtime.reopen();
	await scheduler().start();
	expect((await bytes(`${name}.sha256`)).toString()).toBe(`${sha(original)}\n`);
	expect(await scheduler().status()).toMatchObject({ backups: [{ name }], damaged: [] });
});

async function twoPhotos() {
	await configureSchedule(runtime.ctx, { ...options, includePhotos: true });
	await insertPhoto(runtime.ctx, { shade: 21 });
	await insertPhoto(runtime.ctx, { shade: 180 });
	const { sha256 } = await runtime.ctx.db
		.selectFrom("blob")
		.select("sha256")
		.executeTakeFirstOrThrow();
	const data = await runtime.ctx.blobs.get(sha256);
	return {
		drop: () => runtime.ctx.blobs.delete(sha256),
		restore: () => runtime.ctx.blobs.put(sha256, data, "image/jpeg"),
	};
}

it("keeps the last complete photo backup through missing pictures and releases it after recovery", async () => {
	const photo = await twoPhotos();
	async function month(n: number) {
		date = new Date(Date.UTC(2026, n - 1, 15));
		await scheduler().run();
		return scheduler().status();
	}
	for (const n of [1, 2, 3]) await month(n);
	const march = await bytes("my-network-2026-03.zip");
	expect((await verifyBackup(file("my-network-2026-03.zip"))).blobs.count).toBe(2);
	await photo.drop();
	const april = await month(4);
	const zip = "my-network-2026-04.zip";
	expect((await verifyBackup(file(zip))).missingBlobs).toHaveLength(1);
	expect
		.soft({
			removed: april.lastAttempt?.removed,
			months: april.backups.map(({ period, hasPhotos, missingPhotos }) => [
				period,
				hasPhotos,
				missingPhotos,
			]),
		})
		.toEqual({
			removed: ["2026-01"],
			months: [
				["2026-04", true, 1],
				["2026-03", true, 0],
				["2026-02", true, 0],
			],
		});
	runtime = await runtime.reopen();
	const cold = await scheduler().status();
	expect.soft(cold.backups[0]).toMatchObject({ missingPhotos: 1 });
	expect.soft(statusCache(runtime.ctx).get(zip)?.backup).toMatchObject({ missingPhotos: 1 });
	expect(await scheduler().status()).toEqual(cold);
	await month(5);
	for (const n of [6, 7]) {
		const status = await month(n);
		expect(status.backups.map((b) => b.period)).toEqual([
			`2026-0${n}`,
			`2026-0${n - 1}`,
			`2026-0${n - 2}`,
			"2026-03",
		]);
		expect(await bytes("my-network-2026-03.zip")).toEqual(march);
	}
	await photo.restore();
	const august = await month(8);
	expect(august.backups.map((b) => [b.period, b.missingPhotos])).toEqual([
		["2026-08", 0],
		["2026-07", 1],
		["2026-06", 1],
	]);
	expect(august.lastAttempt?.removed).toEqual(["2026-05", "2026-03"]);
});

it("refuses an incomplete replacement before touching either file or pruning", async () => {
	const photo = await twoPhotos();
	await scheduler().run();
	const original = await bytes(name);
	const digest = await bytes(`${name}.sha256`);
	await photo.drop();
	const { request } = await signedInApp(runtime);
	const response = await request(run, confirmed(replacement(original, true)));
	expect(response.status).toBe(409);
	const details = { reason: "scheduled_backup_incomplete", missingPhotos: 1 };
	expect(await response.json()).toMatchObject({ error: { code: "conflict", details } });
	expect(await bytes(name)).toEqual(original);
	expect(await bytes(`${name}.sha256`)).toEqual(digest);
	expect((await readdir(dir)).sort()).toEqual([name, `${name}.sha256`, "status.json"]);
	runtime = await runtime.reopen();
	expect((await scheduler().status()).lastAttempt).toMatchObject({
		...details,
		outcome: "failed",
		removed: [],
	});
});

it("leaves an incomplete month for manual replacement, including after pictures return", async () => {
	date = new Date("2026-01-12T12:00:00Z");
	const photo = await twoPhotos();
	await photo.drop();
	await scheduler().run();
	const incomplete = await bytes(name);
	const writer = vi.spyOn(installation, "writeInstallationBackup");
	date = new Date(date.getTime() + 24 * hour);
	await scheduler().run();
	expect(writer).not.toHaveBeenCalled();
	await expect(scheduler().run(true, replacement(incomplete, true))).resolves.toBeUndefined();
	expect((await scheduler().status()).backups[0]).toMatchObject({
		missingPhotos: 1,
		hasPhotos: true,
	});
	const next = await bytes(name);
	expect(next).not.toEqual(incomplete);
	await photo.restore();
	date = new Date(date.getTime() + 24 * hour);
	await scheduler().run();
	expect(writer).toHaveBeenCalledTimes(1);
	expect(await bytes(name)).toEqual(next);
	await scheduler().run(true, replacement(next, true));
	expect((await scheduler().status()).backups[0]).toMatchObject({
		missingPhotos: 0,
		hasPhotos: true,
	});
	expect((await verifyBackup(file(name))).blobs.count).toBe(2);
});

it("distinguishes every picture missing from pictures omitted on purpose and protects the latest photo copy", async () => {
	await twoPhotos();
	await scheduler().run();
	for (const row of await runtime.ctx.db.selectFrom("blob").select("sha256").execute()) {
		await runtime.ctx.blobs.delete(row.sha256);
	}
	date = new Date("2026-02-15T12:00:00Z");
	await scheduler().run();
	expect((await scheduler().status()).backups[0]).toMatchObject({
		missingPhotos: 2,
		hasPhotos: false,
	});
	await configureSchedule(runtime.ctx, { ...options, base: null });
	for (const month of [3, 4, 5]) {
		date = new Date(Date.UTC(2026, month - 1, 15));
		await scheduler().run();
	}
	const { backups } = await scheduler().status();
	expect(backups.map((b) => [b.period, b.hasPhotos, b.missingPhotos])).toEqual([
		["2026-05", false, 0],
		["2026-04", false, 0],
		["2026-03", false, 0],
		["2026-01", true, 0],
	]);
	const original = await bytes("my-network-2026-05.zip");
	await configureSchedule(runtime.ctx, { ...options, includePhotos: true, base: null });
	await expect(scheduler().run(true, replacement(original, true, "2026-05"))).rejects.toMatchObject(
		{
			code: "conflict",
			details: { reason: "scheduled_backup_incomplete", missingPhotos: 2 },
		},
	);
	expect(await bytes("my-network-2026-05.zip")).toEqual(original);
});

it("keeps unrecognized writer details and invalid bounds out of status and manual errors", async () => {
	await enable();
	for (const details of [
		{ reason: "contact@example.org", limit: 1 },
		{ reason: "backup_row_size", maxBytes: -1 },
		{ reason: "backup_entry_count", maxBytes: 1 },
	]) {
		vi.spyOn(installation, "writeInstallationBackup").mockRejectedValueOnce(
			new AppError("payload_too_large", "contact@example.org", { details }),
		);
		await expect(scheduler().run(true)).rejects.toMatchObject({
			code: "internal",
			details: { reason: "scheduled_backup_failed" },
		});
		expect((await scheduler().status()).lastAttempt).toMatchObject({ reason: "failed" });
		expect((await bytes("status.json")).toString()).not.toContain("contact@example.org");
	}
});
