import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../server/config.ts";
import { importPreviewSchema } from "../shared/api.ts";
import { formatCreated, formatPreview } from "./commands/import.ts";
import { parsePort } from "./commands/serve.ts";
import { appUrl } from "./common.ts";
import { lockState, withLock } from "./lock.ts";
import { writeOutput } from "./output.ts";

it("parses listening ports and formats public or loopback URLs", () => {
	expect(parsePort("0")).toBe(0);
	expect(parsePort("65535")).toBe(65535);
	for (const value of ["-1", "65536", "0.5", "bad"]) expect(() => parsePort(value)).toThrow("port");
	expect(appUrl(loadConfig({ MYNETWORK_PORT: "9100" }))).toBe("http://127.0.0.1:9100");
	expect(appUrl(loadConfig({ MYNETWORK_PUBLIC_URL: "https://host.test/cards/" }))).toBe(
		"https://host.test/cards",
	);
});

it("prints the position of a contact deleted during file import", () => {
	expect(formatCreated({ position: 1, personId: null, reason: "deleted" })).toBe(
		"  #1 created deleted later",
	);
	expect(formatCreated({ position: 2, personId: "live" })).toBe("  #2 created live");
});
it("shows skipped items, file duplicates and both scripts in a preview", () => {
	const preview = importPreviewSchema.parse({
		format: "vcard",
		encoding: "utf-8",
		fileSha256: "a".repeat(64),
		unmappedColumns: ["Title 2"],
		contacts: [
			{
				position: 1,
				duplicatePosition: 2,
				candidates: [],
				skipped: ["photo"],
				extras: [],
				summary: { name: { local: "林小美", latin: "Ada Lin" }, roles: [], phone: "", email: "" },
				counts: { roles: 0, contacts: 0, tags: 0, photo: false, note: false },
			},
		],
	});
	expect(formatPreview(preview)).toContain(
		"林小美 / Ada Lin\n  Skipped: photo\n  Possible duplicate of #2",
	);
});

describe("local data directory lock", () => {
	let dataDir: string;
	let path: string;
	const locked = (work: () => Promise<void>) => withLock(loadConfig({}, { dataDir }), work);
	const refused = async () => {
		throw new Error("Entered a locked directory");
	};
	const live = JSON.stringify({ pid: process.pid });
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "mn-lock-"));
		path = join(dataDir, "mynetwork.lock");
	});
	afterEach(async () => {
		// Restore named fs imports after the one-shot interleavings below.
		syncBuiltinESMExports();
		await rm(dataDir, { recursive: true, force: true });
	});

	async function staleLock() {
		const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
		const [code] = await once(child, "close");
		expect(code).toBe(0);
		expect.assert(child.pid);
		await writeFile(path, JSON.stringify({ pid: child.pid }));
		return child.pid;
	}

	it("reclaims a dead PID, releases after failure and leaves Supabase unlocked", async () => {
		const pid = await staleLock();
		expect(lockState(dataDir)).toMatchObject({ pid, live: false });
		await expect(
			locked(async () => {
				expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: true });
				throw new Error("startup failure");
			}),
		).rejects.toThrow("startup failure");
		expect(lockState(dataDir)).toBeNull();
		expect(await readdir(dataDir)).toEqual([]);
		await withLock({ ...loadConfig({}, { dataDir }), backend: "supabase" }, async () => {
			expect(lockState(dataDir)).toBeNull();
		});
	});

	it("reclaims a lock whose PID now belongs to a newer process, and refuses a live one", async () => {
		// What a container restarted after an unclean stop sees: its own PID in an old lock.
		await writeFile(path, JSON.stringify({ pid: process.pid, processStart: "1", startedAt: "x" }));
		expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: false });
		await locked(async () => {
			const held = JSON.parse(await readFile(path, "utf8"));
			expect(held.pid).toBe(process.pid);
			expect(typeof held.processStart).toBe("string");
			expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: true });
			await expect(locked(refused)).rejects.toThrow(/locked by PID/);
		});
		expect(lockState(dataDir)).toBeNull();
	});

	it("preserves malformed locks for the owner to inspect", async () => {
		for (const raw of ["{", "{}", JSON.stringify({ pid: 0 }), JSON.stringify({ pid: "1" })]) {
			await writeFile(path, raw);
			await expect(locked(refused)).rejects.toMatchObject({
				code: "conflict",
				message: expect.stringContaining("Invalid lock"),
			});
			expect(await readFile(path, "utf8")).toBe(raw);
		}
	});

	it("does not treat an unreadable lock as an empty directory", async () => {
		await mkdir(path);
		await expect(locked(refused)).rejects.toMatchObject({ code: "EISDIR" });
		expect(await readdir(dataDir)).toEqual(["mynetwork.lock"]);
	});

	it.skipIf(process.getuid?.() === 0)(
		"refuses to work without permission to create the lock",
		async () => {
			await chmod(dataDir, 0o500);
			try {
				await expect(locked(refused)).rejects.toMatchObject({ code: "EACCES" });
				expect(await readdir(dataDir)).toEqual([]);
			} finally {
				await chmod(dataDir, 0o700);
			}
		},
	);

	it.each([
		["EPERM", "conflict"],
		["EACCES", "EACCES"],
	])("preserves the live lock when a process probe reports %s", async (code, expected) => {
		await writeFile(path, live);
		// Inject only the OS error. EPERM means the PID exists, other errors propagate.
		using probe = vi.spyOn(process, "kill");
		probe.mockImplementationOnce(() => {
			throw Object.assign(new Error("Process probe denied"), { code });
		});
		await expect(locked(refused)).rejects.toMatchObject({ code: expected });
		expect(await readFile(path, "utf8")).toBe(live);
	});

	it("leaves another contender's stale claim alone", async () => {
		const pid = await staleLock();
		const claim = `${path}.stale-${pid}`;
		await link(path, claim);
		await expect(locked(refused)).rejects.toMatchObject({ code: "EEXIST" });
		expect(await readFile(claim, "utf8")).toBe(JSON.stringify({ pid }));
		expect(lockState(dataDir)).toMatchObject({ pid, live: false });
	});

	it("retries when the holder releases just after exclusive creation failed", async () => {
		await writeFile(path, live);
		const write = fs.writeFileSync;
		using create = vi.spyOn(fs, "writeFileSync");
		create.mockImplementationOnce((...args) => {
			try {
				write(...args);
			} finally {
				fs.unlinkSync(path);
			}
		});
		syncBuiltinESMExports();
		await locked(async () => {
			expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: true });
		});
		expect(await readdir(dataDir)).toEqual([]);
	});

	it("retries when another process retires the stale lock before the claim", async () => {
		await staleLock();
		const link = fs.linkSync;
		using claim = vi.spyOn(fs, "linkSync");
		claim.mockImplementationOnce((from, to) => {
			fs.unlinkSync(from);
			link(from, to);
		});
		syncBuiltinESMExports();
		await locked(async () => {
			expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: true });
		});
		expect(await readdir(dataDir)).toEqual([]);
	});

	it("protects a replacement that appears before the stale claim is checked", async () => {
		await staleLock();
		const link = fs.linkSync;
		using claim = vi.spyOn(fs, "linkSync");
		claim.mockImplementationOnce((from, to) => {
			link(from, to);
			fs.unlinkSync(from);
			fs.writeFileSync(from, live);
		});
		syncBuiltinESMExports();
		await expect(locked(refused)).rejects.toMatchObject({ code: "conflict" });
		expect(await readFile(path, "utf8")).toBe(live);
		expect(await readdir(dataDir)).toEqual(["mynetwork.lock"]);
	});

	it("leaves a replacement lock in place on release", async () => {
		await locked(async () => {
			await rm(path);
			await writeFile(path, live);
		});
		expect(lockState(dataDir)).toEqual({ pid: process.pid, raw: live, live: true });
	});
});

it("preserves the original file and removes a partial forced export on error", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mn-write-"));
	const file = join(dir, "contacts.csv");
	try {
		await writeFile(file, "original");
		await expect(
			writeOutput({ out: file, force: true }, file, async (stream) => {
				await new Promise<void>((resolve) => stream.write("partial", () => resolve()));
				throw new Error("write failed");
			}),
		).rejects.toThrow("write failed");
		expect(await readFile(file, "utf8")).toBe("original");
		expect(await readdir(dir)).toEqual(["contacts.csv"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
