import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../server/config.ts";
import { importPreviewSchema } from "../shared/api.ts";
import { formatPreview } from "./commands/import.ts";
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

it("reclaims a dead PID, releases after failure and leaves Supabase unlocked", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "mn-lock-"));
	const config = loadConfig({}, { dataDir });
	try {
		await writeFile(
			join(dataDir, "mynetwork.lock"),
			JSON.stringify({ pid: 2147483647, startedAt: "2000-01-01T00:00:00Z" }),
		);
		await expect(
			withLock(config, async () => {
				expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: true });
				throw new Error("startup failure");
			}),
		).rejects.toThrow("startup failure");
		expect(lockState(dataDir)).toBeNull();
		await withLock({ ...config, backend: "supabase" }, async () => {
			expect(lockState(dataDir)).toBeNull();
		});
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});

it("reclaims a lock whose PID now belongs to a newer process, and refuses a live one", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "mn-lock-"));
	const config = loadConfig({}, { dataDir });
	const path = join(dataDir, "mynetwork.lock");
	try {
		// What a container restarted after an unclean stop sees: its own PID in an old lock.
		await writeFile(path, JSON.stringify({ pid: process.pid, processStart: "1", startedAt: "x" }));
		expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: false });
		await withLock(config, async () => {
			const held = JSON.parse(await readFile(path, "utf8"));
			expect(held.pid).toBe(process.pid);
			expect(typeof held.processStart).toBe("string");
			expect(lockState(dataDir)).toMatchObject({ pid: process.pid, live: true });
			await expect(withLock(config, async () => {})).rejects.toThrow(/locked by PID/);
		});
		expect(lockState(dataDir)).toBeNull();
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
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
