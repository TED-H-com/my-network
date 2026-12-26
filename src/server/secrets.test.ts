import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, loadOrCreateMasterKey } from "./secrets.ts";

describe("master key", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "mynetwork-key-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("is generated once, stored private, and reused", async () => {
		const first = loadOrCreateMasterKey({ masterKey: null, dataDir: dir });
		const second = loadOrCreateMasterKey({ masterKey: null, dataDir: dir });
		expect(first.equals(second)).toBe(true);
		expect(first.byteLength).toBe(32);
		const info = await stat(join(dir, "master.key"));
		expect(info.mode & 0o777).toBe(0o600);
		expect((await readFile(join(dir, "master.key"), "utf8")).trim()).toBe(first.toString("base64"));
	});

	it("prefers the environment and rejects a key of the wrong length", () => {
		const fromEnv = randomBytes(32);
		const key = loadOrCreateMasterKey({ masterKey: fromEnv.toString("base64"), dataDir: dir });
		expect(key.equals(fromEnv)).toBe(true);
		expect(() => loadOrCreateMasterKey({ masterKey: "c2hvcnQ=", dataDir: dir })).toThrow(
			/32 bytes/,
		);
	});
});

describe("secret encryption", () => {
	const key = randomBytes(32);

	it("round-trips and never repeats a ciphertext", () => {
		const a = encryptSecret(key, "sk-測試-key");
		const b = encryptSecret(key, "sk-測試-key");
		expect(a).not.toBe(b);
		expect(a).not.toContain("sk-");
		expect(decryptSecret(key, a)).toBe("sk-測試-key");
		expect(decryptSecret(key, b)).toBe("sk-測試-key");
	});

	it("refuses a tampered value and a wrong key", () => {
		const sealed = encryptSecret(key, "secret");
		const parts = sealed.split(".");
		const body = parts[2] ?? "";
		const flipped = [
			parts[0],
			parts[1],
			`${body.startsWith("A") ? "B" : "A"}${body.slice(1)}`,
			parts[3],
		].join(".");
		expect(() => decryptSecret(key, flipped)).toThrow(/cannot be decrypted/);
		expect(() => decryptSecret(randomBytes(32), sealed)).toThrow(/cannot be decrypted/);
		expect(() => decryptSecret(key, "plain")).toThrow(/unknown format/);
	});
});
