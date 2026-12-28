import fs, { symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cliDir, cliProvider, haveModels, installed, runCli } from "../../../test/helpers/cli.ts";
import { useMockUpstream as mockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { FsBlobStore } from "../../server/blobs/store.ts";
import { FACE_MODEL_FILES } from "../../server/face/models.ts";
import { doctorCommand } from "./doctor.ts";

const mock = mockUpstream();
afterEach(() => syncBuiltinESMExports());
const doctor = (dir: string, env: Record<string, string> = {}, failed?: string) =>
	runCli(
		doctorCommand,
		dir,
		["doctor"],
		env,
		failed ? { code: "internal", message: `Checks failed: ${failed}` } : undefined,
	);

it("reports a configured provider without billing, public URL, proxies and live or stale local locks", async () => {
	const dir = await cliDir();
	const lock = join(dir, "mynetwork.lock");
	await writeFile(lock, JSON.stringify({ pid: process.pid }));
	const { stdout, stderr } = await doctor(dir, {
		MYNETWORK_PUBLIC_URL: "https://cards.example.com/",
		...cliProvider(mock().url),
	});
	expect(stderr).toEqual([]);
	expect(mock().control.requests).toHaveLength(0);
	expect(stdout).toContain("ok  AI  openai-compatible (mock-gpt-small) configured");
	expect(stdout).toContain("ok  public URL  https://cards.example.com");
	expect(stdout).toContain("ok  trusted proxies  127.0.0.1, ::1 (default)");
	expect(stdout).toContain(`ok  lock  held by PID ${process.pid}`);
	// Linux reserves PID_MAX_LIMIT (2^22) and above.
	await writeFile(lock, JSON.stringify({ pid: 2147483647 }));
	const stale = await doctor(dir, { MYNETWORK_TRUSTED_PROXIES: "" });
	expect(stale.stdout).toContain("ok  trusted proxies  none (configured)");
	expect(stale.stdout).toContain(
		"warn  lock  Stale PID 2147483647. The next server start will replace it.",
	);
});

it("ignores the local lock on Supabase even when opening the database fails", async () => {
	const dir = await cliDir();
	await writeFile(join(dir, "mynetwork.lock"), "invalid");
	const { stdout } = await doctor(
		dir,
		{
			MYNETWORK_BACKEND: "supabase",
			MYNETWORK_SUPABASE_URL: "http://127.0.0.1",
			MYNETWORK_SUPABASE_DB_URL: "postgres://127.0.0.1",
			MYNETWORK_SUPABASE_SERVICE_KEY: "test",
			MYNETWORK_MASTER_KEY: "short",
		},
		"database",
	);
	expect(stdout).toContain("ok  lock  Supabase does not use a local lock");
});

it("preserves stat errors for a directory behind a regular file", async () => {
	const dir = await cliDir();
	await writeFile(join(dir, "file"), "data");
	const path = join(dir, "file", "data");
	const { stdout } = await doctor(path, {}, "data directory, free space, database, lock");
	expect(stdout).toContain(`fail  data directory  ENOTDIR: not a directory, stat '${path}'`);
});

it("warns about missing models but fails on damage even with another model missing", async () => {
	const dir = await cliDir();
	const env = { MYNETWORK_MODEL_DIR: dir, MYNETWORK_FACE_MODELS: "manual" };
	expect((await doctor(dir, env)).stdout).toContain(
		"warn  face models  manual mode, 2 missing. Run mynetwork models fetch.",
	);
	await writeFile(join(dir, FACE_MODEL_FILES[0].name), "damaged");
	expect((await doctor(dir, env, "face models")).stdout).toContain(
		`fail  face models  Damaged models in ${dir}. Run mynetwork models fetch.`,
	);
});

it.skipIf(!haveModels)("names the verified installation and face model mode", async () => {
	const { stdout } = await doctor(await cliDir(), {
		MYNETWORK_MODEL_DIR: installed,
		MYNETWORK_FACE_MODELS: "manual",
	});
	expect(stdout).toContain(`ok  face models  manual mode, SHA-256 verified in ${installed}`);
});

it("detects corruption after a real probe write and still deletes the damaged bytes", async () => {
	const dir = await cliDir();
	const put = FsBlobStore.prototype.put;
	using writing = vi.spyOn(FsBlobStore.prototype, "put");
	writing.mockImplementationOnce(async function (this: FsBlobStore, key, bytes, mime) {
		await put.call(this, key, bytes, mime);
		await writeFile(join(this.location, key.slice(0, 2), key.slice(2, 4), key), "corrupt");
	});
	const { stdout } = await doctor(dir, {}, "blob store");
	expect(stdout).toContain("fail  blob store  Probe content differs from what was written");
	const keys = [];
	for await (const key of new FsBlobStore(join(dir, "blobs")).list()) keys.push(key);
	expect(keys).toEqual([]);
});

it("fails the probe when the deleted object reappears before verification", async () => {
	const dir = await cliDir();
	const remove = FsBlobStore.prototype.delete;
	using deleting = vi.spyOn(FsBlobStore.prototype, "delete");
	deleting.mockImplementationOnce(async function (this: FsBlobStore, key) {
		const bytes = await this.get(key);
		await remove.call(this, key);
		await this.put(key, bytes, "application/octet-stream");
	});
	expect((await doctor(dir, {}, "blob store")).stdout).toContain(
		"fail  blob store  Probe was not deleted",
	);
});

it("warns below one GiB and rounds available space to two decimals", async () => {
	const dir = await cliDir();
	const info = await fs.statfs(dir);
	using space = vi.spyOn(fs, "statfs");
	space.mockResolvedValueOnce({ ...info, bavail: 131072, bsize: 4096 });
	syncBuiltinESMExports();
	expect((await doctor(dir)).stdout).toContain(
		"warn  free space  0.50 GiB free. Free up disk space.",
	);
	space.mockResolvedValueOnce({ ...info, bavail: 393216, bsize: 4096 });
	expect((await doctor(dir)).stdout).toContain("ok  free space  1.50 GiB free");
});

it("reports the minimum Node version independently of configuration errors", async () => {
	const dir = await cliDir();
	const node = process.versions.node;
	try {
		for (const version of ["21.7.3", "22.17.1"]) {
			Object.defineProperty(process.versions, "node", { value: version });
			const { stdout } = await doctor(dir, { MYNETWORK_PORT: "bad" }, "node, configuration");
			expect(stdout[0]).toBe("fail  node  Use Node 22.18 or newer");
		}
		for (const version of ["22.18.0", "23.0.0"]) {
			Object.defineProperty(process.versions, "node", { value: version });
			const { stdout } = await doctor(dir, { MYNETWORK_PORT: "bad" }, "configuration");
			expect(stdout[0]).toBe(`ok  node  ${process.version}`);
		}
	} finally {
		Object.defineProperty(process.versions, "node", { value: node });
	}
});

it("checks the fallback font file when fc-list cannot run and warns if neither is available", async () => {
	const dir = await cliDir();
	const path = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc";
	const font = join(dir, "NotoSansCJK-Regular.ttc");
	// Redirect just the system path to a real access check in this installation.
	const access = fs.access;
	using probe = vi.spyOn(fs, "access");
	probe.mockImplementation((file, mode) => access(file === path ? font : file, mode));
	syncBuiltinESMExports();
	const env = { PATH: dir };
	expect((await doctor(dir, env)).stdout).toContain(
		"warn  printing fonts  Noto CJK not found. Install fonts-noto-cjk for printing.",
	);
	await symlink(process.execPath, font);
	expect((await doctor(dir, env)).stdout).toContain(`ok  printing fonts  ${path}`);
});
