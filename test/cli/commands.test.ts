import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntime } from "../../src/server/bootstrap.ts";
import { loadConfig } from "../../src/server/config.ts";
import { SEARCH_KEY_VERSION } from "../../src/server/db/search-fold.ts";
import { schemaVersion, writeInstallationBackup } from "../../src/server/domain/backup.ts";
import { latestDuplicateScan, startDuplicateScan } from "../../src/server/domain/duplicate-scan.ts";
import { addPersonPhoto } from "../../src/server/domain/faces.ts";
import { mergePeople } from "../../src/server/domain/merge.ts";
import { savePerson } from "../../src/server/domain/people.ts";
import { parseJsonExport } from "../../src/server/export/json.ts";
import { FACE_MODEL_FILES, FACE_MODEL_ID } from "../../src/server/face/models.ts";
import { faceCalibrationSchema } from "../../src/shared/api.ts";
import { emptyExtraction } from "../../src/shared/extraction.ts";
import { MOCK_API_KEY } from "../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../tools/mock-upstream/testkit.ts";
import { seedCalibration } from "../helpers/calibration.ts";
import { embedding, insertFace, insertPhoto } from "../helpers/faces.ts";
import { renderTestCard } from "../helpers/images.ts";
import { everyWord, person, wangDaming } from "../helpers/people.ts";
import { createTestRuntime, TEST_DIALECT, TEST_PG_URL, testSchema } from "../helpers/runtime.ts";
import { withSqliteWriter } from "../helpers/sqlite.ts";

// Each test starts the CLI several times as a child process. On a busy four-core CI runner one start
// can take seconds, so these tests get more time than the suite's default.
vi.setConfig({ testTimeout: 120_000 });

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "mn-cli-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

type Options = {
	env?: Record<string, string>;
	input?: string;
	dataDir?: string;
	preload?: string;
	/** Kill the child after this long. A one-shot command gets 25 s. */
	lifetime?: number;
};
// A server outlives the other commands its test runs, which on a busy CI runner took longer than
// 25 s together. Stop it just before the test's own timeout instead.
const SERVER_LIFETIME = 110_000;

function start(args: string[], options: Options = {}) {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("MYNETWORK_")),
	);
	const child = spawn(
		process.execPath,
		[
			...(options.preload ? ["--import", options.preload] : []),
			resolve("src/cli/main.ts"),
			...args,
			"-d",
			options.dataDir ?? dir,
		],
		{
			cwd: dir,
			env: { ...env, MYNETWORK_FACE_MODELS: "off", ...options.env },
			timeout: options.lifetime ?? 25000,
		},
	);
	const stdout: string[] = [];
	const stderr: string[] = [];
	child.stdout.setEncoding("utf8").on("data", (chunk) => stdout.push(chunk));
	child.stderr.setEncoding("utf8").on("data", (chunk) => stderr.push(chunk));
	const done = once(child, "close").then(([code]) => ({
		code,
		stdout: stdout.join(""),
		stderr: stderr.join(""),
	}));
	return { child, done };
}

async function cli(args: string[], options: Options = {}, expected = 0) {
	const { child, done } = start(args, options);
	child.stdin.end(options.input ?? "");
	const result = await done;
	expect(result.code, result.stderr + result.stdout).toBe(expected);
	if (expected === 1) expect(result.stderr).toContain("mynetwork: ");
	return result;
}

async function seed(photo = false) {
	const runtime = await createRuntime(loadConfig({}, { dataDir: dir, faceModels: "off" }));
	try {
		const saved = await savePerson(
			runtime.ctx,
			null,
			{ edit: wangDaming(), baseUpdatedAt: null },
			"owner",
		);
		if (photo)
			await addPersonPhoto(
				runtime.ctx,
				{ bytes: await renderTestCard(), personId: saved.id, cardId: null },
				"owner",
			);
	} finally {
		await runtime.close();
	}
}

function storageEnv() {
	const env: Record<string, string> = {};
	if (TEST_PG_URL !== null) {
		env.MYNETWORK_BACKEND = "supabase";
		env.MYNETWORK_SUPABASE_URL = "http://127.0.0.1";
		env.MYNETWORK_SUPABASE_SERVICE_KEY = "test";
		env.MYNETWORK_SUPABASE_DB_URL = TEST_PG_URL;
		env.MYNETWORK_SUPABASE_SCHEMA = testSchema(dir);
	}
	return env;
}

it.skipIf(TEST_DIALECT !== "sqlite")("asks the owner to retry a busy CLI write", async () => {
	await seed();
	await withSqliteWriter(join(dir, "my-network.db"), async () => {
		const result = await cli(["token", "create", "desk"], {}, 1);
		expect(result.stderr.trim()).toBe(
			"mynetwork: Another My Network process is writing to the database. Try again in a moment.",
		);
	});
});

it("scans contacts from the CLI, prints progress and counts only new questions", async () => {
	const runtime = await createTestRuntime({}, {}, dir);
	try {
		for (let i = 0; i < 2; i++)
			await savePerson(runtime.ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
		const env = storageEnv();
		const first = await cli(["scan-duplicates"], { env });
		expect(first.stdout).toContain("Scanned 0/2 contacts");
		expect(first.stdout).toContain("Scanned 2/2 contacts · New questions: 1");
		const scan = await latestDuplicateScan(runtime.ctx.db);
		expect(scan?.finishedAt).toBeTypeOf("string");
		expect(first.stdout.trimEnd().split("\n").at(-1)).toBe(
			`Duplicate scan complete. Finished at ${scan?.finishedAt}`,
		);
		expect((await cli(["scan-duplicates"], { env })).stdout).toContain(
			"Scanned 2/2 contacts · New questions: 0",
		);
	} finally {
		await runtime.dispose();
	}
});

it("exits promptly with the master key error when listing tokens", async () => {
	const env = { ...storageEnv(), MYNETWORK_MASTER_KEY: "short" };
	// The helper kills the child before the Postgres pool's idle timeout. A leaked pool
	// would therefore give us a signal instead of the expected exit code.
	const result = await cli(["token", "list"], { env }, 1);
	expect(result.stderr.trim()).toBe(
		"mynetwork: MYNETWORK_MASTER_KEY must be 32 bytes encoded as base64",
	);
	expect(existsSync(join(dir, "my-network.db"))).toBe(false);
});

it("sets a passphrase from stdin once and refuses short or replacement passphrases", async () => {
	const args = ["setup", "--passphrase-stdin"];
	expect((await cli(args, { input: "short\n" }, 1)).stderr).toContain("at least 10");
	const input = "開發環境 test phrase";
	const setup = await cli(args, { input });
	expect(setup.stdout).toContain("Passphrase set");
	expect(setup.stdout + setup.stderr).not.toContain(input);
	expect((await cli(args, { input }, 1)).stderr).toContain("passphrase reset");
	expect((await cli(["passphrase", "reset"], { input: "no\n" }, 1)).stderr).toContain("Cancelled");
});

it("explains account sign-in before opening Supabase storage", async () => {
	const env = {
		MYNETWORK_BACKEND: "supabase",
		MYNETWORK_SUPABASE_URL: "http://127.0.0.1",
		MYNETWORK_SUPABASE_DB_URL: "postgres://127.0.0.1",
		MYNETWORK_SUPABASE_SERVICE_KEY: "test",
		MYNETWORK_SUPABASE_OWNER_EMAIL: "me@example.com",
	};
	expect((await cli(["setup"], { env }, 1)).stderr).toContain("Supabase account");
	expect((await cli(["passphrase", "reset", "--yes"], { env }, 1)).stderr).toContain(
		"Supabase account",
	);
});

it("locks a running local server, accepts a reset code over HTTP and releases on shutdown", async () => {
	const lock = join(dir, "mynetwork.lock");
	const { child, done } = start(["serve", "--port", "0"], { lifetime: SERVER_LIFETIME });
	const lines = createInterface({ input: child.stdout });
	try {
		const first = await lines[Symbol.asyncIterator]().next();
		const url = first.value?.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
		if (!url) throw new Error((await done).stderr);
		expect(JSON.parse(await readFile(lock, "utf8"))).toMatchObject({
			pid: child.pid,
			startedAt: expect.any(String),
		});
		expect((await cli(["serve", "--port", "0"], {}, 1)).stderr).toContain(`PID ${child.pid}`);
		expect((await cli(["restore", "anything.zip", "--yes"], {}, 1)).stderr).toContain(
			`PID ${child.pid}`,
		);
		await cli(["setup", "--passphrase-stdin"], { input: "initial passphrase\n" });
		const reset = await cli(["passphrase", "reset", "--yes"], {
			env: { MYNETWORK_PUBLIC_URL: url },
		});
		expect(reset.stdout).toContain(url);
		const code = reset.stdout.match(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0];
		expect(code).toBeDefined();
		const response = await fetch(`${url}/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: url },
			body: JSON.stringify({ code, passphrase: "new owner passphrase" }),
		});
		expect(await response.json()).toMatchObject({ authenticated: true, setupRequired: false });
	} finally {
		lines.close();
		child.kill("SIGTERM");
		const result = await done;
		expect(result.code, result.stderr).toBe(0);
		const startup = result.stderr.split("\n").filter((line) => line.includes('"trustedProxies"'));
		expect(startup).toHaveLength(1);
		expect(JSON.parse(startup[0] ?? "")).toMatchObject({
			trustedProxies: ["127.0.0.1", "::1"],
			trustedProxiesSource: "default",
		});
	}
	expect(existsSync(lock)).toBe(false);
});

it("shows a token once in MCP settings, lists metadata and revokes by name and ID", async () => {
	const issued = await cli(["token", "create", "小幫手", "--scope", "write"], {
		env: { MYNETWORK_PUBLIC_URL: "https://cards.example/" },
	});
	expect(issued.stdout).toContain("https://cards.example/api/mcp");
	expect(issued.stdout).toContain("will not be shown again");
	expect(issued.stdout).toContain(dir);
	expect(issued.stdout.match(/mn_[a-f0-9]{8}_[\w-]{43}/g)).toHaveLength(1);
	const list = await cli(["token", "list"]);
	expect(list.stdout).toContain("小幫手\twrite");
	expect(list.stdout + list.stderr).not.toContain("mn_");
	const id = list.stdout.split("\n")[1]?.split("\t")[0];
	if (!id) throw new Error("Missing token ID");
	expect((await cli(["token", "revoke", "小幫手"])).stdout).toContain(id);
	expect((await cli(["token", "revoke", id])).stdout).toContain("Revoked");
	expect((await cli(["token", "revoke", "unknown"], {}, 1)).stderr).toContain("not found");
	await cli(["token", "create", "test", "--scope", "admin"], {}, 1);
	await cli(["token", "list"], { env: { MYNETWORK_PORT: "invalid" } }, 1);
});

it("keeps MCP stdout exclusively for JSON-RPC through initialize and tools/list", async () => {
	const { child, done } = start(["mcp"], {
		env: { MYNETWORK_LOG_LEVEL: "debug" },
		lifetime: SERVER_LIFETIME,
	});
	const lines = createInterface({ input: child.stdout });
	const replies = lines[Symbol.asyncIterator]();
	function send(method: string, params: unknown, id?: number) {
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
	}
	try {
		send(
			"initialize",
			{
				protocolVersion: LATEST_PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "cli-test", version: "1" },
			},
			1,
		);
		expect(JSON.parse((await replies.next()).value)).toMatchObject({
			id: 1,
			result: { serverInfo: { name: "mynetwork" } },
		});
		send("notifications/initialized", {});
		send("tools/list", {}, 2);
		expect(JSON.parse((await replies.next()).value)).toMatchObject({
			id: 2,
			result: {
				tools: expect.arrayContaining([expect.objectContaining({ name: "search_contacts" })]),
			},
		});
	} finally {
		child.stdin.end();
		lines.close();
	}
	const result = await done;
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout.trim().split("\n")).toHaveLength(2);
	expect((await cli(["mcp", "--scope", "admin"], {}, 1)).stdout).toBe("");
});

it("lists all supported formats in export help", async () => {
	const help = await cli(["export", "--help"]);
	for (const format of ["vcf", "csv", "google-csv", "json"]) expect(help.stdout).toContain(format);
	expect(help.stderr).toBe("");
});

it.each(["vcf", "csv", "google-csv", "json"])(
	"streams a filtered UTF-8 %s export",
	async (format) => {
		await seed();
		const result = await cli([
			"export",
			format,
			"--out",
			"-",
			"--tag",
			"半导体",
			"--tag",
			"客戶",
			"--query",
			"王大明 范例科技",
			...(format === "vcf" ? ["--vcard", "4.0", "--photos"] : []),
		]);
		expect(result.stderr).toBe("");
		expect(result.stdout.toLowerCase()).toContain("david.wang@example.com");
		if (format === "vcf") expect(result.stdout).toContain("VERSION:4.0");
		if (format === "json") expect(JSON.parse(result.stdout).people).toHaveLength(1);
	},
);

it("requires the thirteenth word in CLI export --query", async () => {
	const runtime = await createTestRuntime({}, {}, dir);
	try {
		const add = (local: string) =>
			savePerson(runtime.ctx, null, { edit: person({ local }), baseUpdatedAt: null }, "owner");
		const wanted = await add(everyWord.query);
		await add(everyWord.other);
		const result = await cli(["export", "json", "--out", "-", "--query", everyWord.query], {
			env: storageEnv(),
		});
		expect(parseJsonExport(result.stdout).people.map((p) => p.id)).toEqual([wanted.id]);
	} finally {
		await runtime.dispose();
	}
});

it("protects exports, refuses unknown tags and applies the query schema", async () => {
	const file = join(dir, "private.json");
	const args = ["export", "json", "--out", file];
	await writeFile(file, "original", { mode: 0o644 });
	expect((await cli(args, {}, 1)).stderr).toContain("--force");
	expect(await readFile(file, "utf8")).toBe("original");
	await cli([...args, "--force"]);
	expect((await stat(file)).mode & 0o777).toBe(0o600);
	expect(JSON.parse(await readFile(file, "utf8")).people).toEqual([]);
	expect((await cli([...args, "--tag", "absent"], {}, 1)).stderr).toContain("not found");
	expect((await cli([...args, "--received-from", "bad-date"], {}, 1)).stderr).toContain(
		"mynetwork: receivedFrom: must be a date",
	);
});

it("skips both file duplicates by default and creates both with --duplicates new", async () => {
	const runtime = await createTestRuntime({}, {}, dir);
	try {
		const file = join(dir, "peers.csv");
		await writeFile(
			file,
			"Name,Email,Company,Title\nAda Kite,desk@example.org,Paper Moon,Pilot\nBo Kite,desk@example.org,Paper Moon,Designer\n",
		);
		const env = storageEnv();
		const args = ["import", file, "--apply"];
		const skipped = await cli(args, { env });
		expect(skipped.stdout).not.toContain("Possible match:");
		expect(skipped.stdout).toContain("#1 Ada Kite\n  Pilot — Paper Moon → new organization");
		expect(skipped.stdout).toContain("#2 Bo Kite\n  Designer — Paper Moon → new organization");
		expect(skipped.stdout).toContain("Created: 0, merged: 0, skipped: 2, failed: 0");
		expect(skipped.stdout).toContain(
			"Skipped positions: 1, 2. Open the file in the web app to review matches.",
		);
		const people = runtime.ctx.db.selectFrom("person").select("id");
		expect(await people.execute()).toHaveLength(0);
		const created = await cli([...args, "--duplicates", "new"], { env });
		expect(created.stdout).toContain("Created: 2, merged: 0, skipped: 0, failed: 0");
		expect(await people.execute()).toHaveLength(2);
	} finally {
		await runtime.dispose();
	}
});

it("explains the first skipped row and the scope of the release check in command help", async () => {
	const imports = await cli(["import", "--help"]);
	expect(imports.stdout.replace(/\s+/g, " ")).toContain(
		"every row in a duplicate group, including the first",
	);
	const release = await cli(["release-check", "--help"]);
	expect(release.stdout).toContain("api.github.com");
	expect(release.stdout).toContain("server IP");
	expect(release.stdout).toContain("no contacts");
});

it("previews a candidate and imports only new people unless explicitly asked", async () => {
	await seed();
	const file = join(dir, "contacts.csv");
	await writeFile(
		file,
		"Name,Email,Company,Unmapped\n王大明,david.wang@example.com,Paper Moon,123\nAda Lin,ada@example.com,Cloud Kite,456\n",
	);
	const preview = await cli(["import", file, "--encoding", "utf-8"]);
	expect(preview.stdout).toContain("Contacts: 2");
	expect(preview.stdout).toContain("Unmapped");
	expect(preview.stdout).toMatch(/Possible match: 王大明.*範例科技.*email/);
	expect(preview.stdout).toContain("Paper Moon → new organization");
	expect(preview.stdout).not.toContain("Ada Lin");
	const applied = await cli(["import", file, "--apply", "--roles"]);
	expect(applied.stdout).toContain("#2 Ada Lin\n  Cloud Kite → new organization");
	expect(applied.stdout).toContain("Created: 1, merged: 0, skipped: 1");
	expect(applied.stdout).toContain("Skipped positions: 1.");
	const saved = JSON.parse((await cli(["export", "json", "--out", "-"])).stdout);
	expect(saved.people).toHaveLength(2);
	expect(saved.people).toContainEqual(
		expect.objectContaining({ name: { local: "王大明", latin: "David Wang" } }),
	);
	expect((await cli(["import", file, "--apply", "--duplicates", "new"])).stdout).toContain(
		"Created: 2, merged: 0",
	);
	await writeFile(file, "");
	expect((await cli(["import", file], {}, 1)).stderr).toContain("No contacts");
});

it("names pending work before opening the restore ZIP or prompting", async () => {
	const runtime = await createTestRuntime({}, {}, dir);
	try {
		await startDuplicateScan(runtime.ctx);
		const result = await cli(["restore", "missing.zip"], { env: storageEnv() }, 1);
		expect(result.stderr).toContain(
			"Duplicate scan is pending. Wait for it to finish or cancel it, then try again.",
		);
		expect(result.stdout).toBe("");
	} finally {
		await runtime.dispose();
	}
});

it("checks the configured expansion limit before the CLI restore prompt", async () => {
	const runtime = await createTestRuntime({}, {}, dir);
	try {
		const file = join(dir, "settings.zip");
		await runtime.ctx.db
			.insertInto("setting")
			.values({
				key: "long",
				value_json: JSON.stringify("x".repeat(4 * 1024 ** 2)),
				updated_at: runtime.ctx.now().toISOString(),
			})
			.execute();
		await writeInstallationBackup(runtime.ctx, createWriteStream(file));
		const result = await cli(
			["restore", file],
			{ env: { ...storageEnv(), MYNETWORK_MAX_RESTORE_MB: "1" } },
			1,
		);
		expect(result.stderr).toContain("uncompressed backup size exceeds 4194304 bytes");
		expect(result.stderr).toContain("解壓縮");
		expect(result.stdout).not.toContain("Backup from");
		const options = { env: { ...storageEnv(), MYNETWORK_MAX_RESTORE_MB: "1" } };
		const before = await readFile(file);
		for (const path of [file, "-"]) {
			const refused = await cli(["backup", "--out", path, "--force"], options, 1);
			expect(refused.stderr).toContain("uncompressed backup size exceeds 4194304 bytes");
			expect(refused.stdout).toBe("");
		}
		expect((await readFile(file)).equals(before)).toBe(true);
	} finally {
		await runtime.dispose();
	}
});

it("prints the v0.1.0 upgrade before asking for restore confirmation", async () => {
	const file = resolve("test/fixtures/backups/v0.1.0.zip");
	const preview = await cli(["restore", file], { input: "no\n" }, 1);
	expect(preview.stdout).toContain(`0001_initial → ${schemaVersion("sqlite")}`);
	expect(preview.stderr).toContain("Cancelled");
	const result = await cli(["restore", file, "--yes"]);
	expect(result.stdout).toContain("Restored 13 people");
});

it("backs up privately, restores to a fresh installation and refuses to replace contacts", async () => {
	await seed(true);
	const file = join(dir, "archive.zip");
	const dataDir = await mkdtemp(join(dir, "restore-"));
	await cli(["backup", "--out", file]);
	expect((await stat(file)).mode & 0o777).toBe(0o600);
	expect((await cli(["backup", "--out", file], {}, 1)).stderr).toContain("--force");
	const preview = await cli(["restore", file], { dataDir, input: "no\n" }, 1);
	expect(preview.stdout).toMatch(/Image files: [1-9]/);
	await cli(["backup", "--no-photos", "--force", "--out", file]);
	const result = await cli(["restore", file], { dataDir, input: "yes\n" });
	expect(result.stdout).toContain("person 1");
	expect(result.stdout).toContain("images were excluded");
	expect(result.stdout).toContain("Restored 1");
	expect((await cli(["export", "json", "--out", "-"], { dataDir })).stdout).toContain("王大明");
	expect((await cli(["restore", file, "--yes"], { dataDir }, 1)).stderr).toContain(
		"Contact data already exists. Restore into a new installation.",
	);
});

it("shows, sets and clears AI limits and validates usage months", async () => {
	const limits = ["ai", "limits"];
	expect((await cli(limits)).stdout).toContain("unlimited");
	await cli([...limits, "--calls", "7", "--tokens", "1200", "--warning", "70"]);
	await cli([...limits, "--calls", "clear"]);
	const result = JSON.parse((await cli(["ai", "usage", "--month", "2026-01", "--json"])).stdout);
	expect(result).toMatchObject({
		month: "2026-01",
		limits: { monthlyCalls: null, monthlyTokens: 1200, warningPercent: 70 },
	});
	expect(result.byPurpose).toContainEqual(expect.objectContaining({ purpose: "letter", calls: 0 }));
	const usage = (await cli(["ai", "usage"])).stdout;
	expect(usage).toContain("0 calls");
	expect(usage).toContain("  letter");
	expect((await cli(["ai", "usage", "--month", "2026-14"], {}, 1)).stderr).toContain("YYYY-MM");
	await cli([...limits, "--warning", "0"], {}, 1);
	expect(JSON.parse((await cli([...limits, "--clear", "--json"])).stdout)).toEqual({
		monthlyCalls: null,
		monthlyTokens: null,
		warningPercent: 80,
	});
});

it("reports the trusted proxies and their source in doctor text and JSON", async () => {
	const { stdout } = await cli(["doctor"]);
	expect(stdout).toContain("ok  trusted proxies  127.0.0.1, ::1 (default)");
	const configured = await cli(["doctor", "--json"], {
		env: { MYNETWORK_CONTAINER: "1", MYNETWORK_TRUSTED_PROXIES: "" },
	});
	expect(JSON.parse(configured.stdout)).toContainEqual({
		name: "trusted proxies",
		status: "ok",
		hint: "none (configured)",
	});
});

it("creates a missing data directory before doctor checks free space", async () => {
	const dataDir = join(dir, "new", "data");
	const { stdout } = await cli(["doctor"], { dataDir });
	expect(stdout).toContain(`ok  data directory  ${dataDir} created, writable`);
	expect(stdout).toContain("ok  free space");
	const info = await stat(dataDir);
	expect(info.isDirectory()).toBe(true);
	expect(info.mode & 0o777).toBe(0o700);
});

it("reports pending search keys until a normal startup makes them current", async () => {
	for (let i = 0; i < 2; i++) {
		expect((await cli(["doctor"])).stdout).toContain(
			"warn  search keys  will be rebuilt at next start",
		);
	}
	await seed();
	expect((await cli(["doctor"])).stdout).toContain(
		`ok  search keys  current (version ${SEARCH_KEY_VERSION})`,
	);
});

it("fails doctor when the data path is a regular file", async () => {
	const dataDir = join(dir, "data");
	await writeFile(dataDir, "file");
	const { stdout } = await cli(["doctor"], { dataDir }, 1);
	expect(stdout).toContain(`fail  data directory  ${dataDir} is not a directory`);
});

describe("Google commands", () => {
	const mock = useMockUpstream();
	async function connectGoogle() {
		const env = {
			MYNETWORK_TEST_GOOGLE_ORIGIN: mock().url,
			MYNETWORK_PUBLIC_URL: "http://localhost",
		};
		await seed();
		const runtime = await createRuntime(loadConfig(env, { dataDir: dir, faceModels: "off" }));
		try {
			const { startGoogle, authorizeGoogle, finishGoogle } = await import(
				"../../src/server/google/oauth.ts"
			);
			const { url } = await startGoogle(runtime.ctx, "session", {
				clientId: "test-client",
				clientSecret: "secret-client",
			});
			const state = new URL(url, env.MYNETWORK_PUBLIC_URL).searchParams.get("state") ?? "";
			const approved = await fetch(await authorizeGoogle(runtime.ctx, "session", state), {
				redirect: "manual",
			});
			const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";
			await finishGoogle(runtime.ctx, "session", state, code);
		} finally {
			await runtime.close();
		}
		return env;
	}
	it.each(["send", "receive"] as const)(
		"explains the Google lease in %s and status output",
		async (direction) => {
			const env = await connectGoogle();
			const runtime = await createRuntime(loadConfig(env, { dataDir: dir, faceModels: "off" }));
			try {
				const { ctx } = runtime;
				const { queueSend, queueReceive } = await import("../../src/server/google/jobs.ts");
				const { id } = await (direction === "send" ? queueSend(ctx) : queueReceive(ctx));
				await ctx.db.updateTable("job").set({ attempts: 3 }).where("id", "=", id).execute();
				await ctx.db
					.insertInto("auth_secret")
					.values({ key: "google_busy", value_json: "review", updated_at: ctx.now().toISOString() })
					.execute();
			} finally {
				await runtime.close();
			}
			const message = "Google Contacts sync is running. Try again when it finishes.";
			const command = start(["google", direction], { env });
			command.child.stdin.end();
			const output = await command.done;
			expect(output.code).toBe(1);
			if (direction === "send") expect(output.stderr).toContain(`mynetwork: ${message}`);
			else expect(output.stdout).toContain(message);
			expect(
				JSON.parse((await cli(["google", "status", "--json"], { env })).stdout)[
					direction === "send" ? "last" : "lastReceive"
				],
			).toMatchObject({
				error: "busy",
				reason: "google_busy",
				message,
			});
		},
	);
	it("shows only count and time for a pending Google import in status", async () => {
		const env = await connectGoogle();
		const runtime = await createRuntime(loadConfig(env, { dataDir: dir, faceModels: "off" }));
		try {
			const { ctx } = runtime;
			mock().control.google.edit("people/private", { names: [{ familyName: "PrivatePreview" }] });
			const { queueGoogleImport, googleWorker } = await import("../../src/server/google/jobs.ts");
			await queueGoogleImport(ctx, null);
			await googleWorker(ctx).idle();
		} finally {
			await runtime.close();
		}
		const { stdout } = await cli(["google", "status", "--json"], { env });
		const { importPreview } = JSON.parse(stdout);
		expect(importPreview).toEqual({ count: 1, at: expect.any(String) });
		expect(stdout).not.toContain("PrivatePreview");
		expect((await cli(["google", "status"], { env })).stdout).toContain(
			`Pending Google import preview: 1 · ${importPreview.at}`,
		);
		mock().control.enqueue({ status: 400 });
		const receive = start(["google", "receive", "--json"], { env });
		receive.child.stdin.end();
		const failed = await receive.done;
		expect(failed.code).toBe(1);
		expect(JSON.parse(failed.stdout)).toMatchObject({ error: "not_configured" });
		expect((await cli(["google", "status"], { env })).stdout).not.toContain(
			"Pending Google import preview",
		);
		expect(
			JSON.parse((await cli(["google", "status", "--json"], { env })).stdout),
		).not.toHaveProperty("importPreview");
	});
	it("counts open merged contacts in Google status text and JSON", async () => {
		const env = await connectGoogle();
		await seed();
		await cli(["google", "send"], { env });
		const runtime = await createRuntime(loadConfig(env, { dataDir: dir, faceModels: "off" }));
		try {
			const [kept, merged] = await runtime.ctx.db
				.selectFrom("google_link")
				.select("person_id")
				.execute();
			if (!kept || !merged) throw new Error("Expected two linked people");
			await mergePeople(runtime.ctx, kept.person_id, merged.person_id, "owner");
		} finally {
			await runtime.close();
		}
		await cli(["google", "send"], { env });
		expect((await cli(["google", "status"], { env })).stdout).toContain("Pending: 0  Conflicts: 1");
		expect(JSON.parse((await cli(["google", "status", "--json"], { env })).stdout)).toMatchObject({
			conflicts: 1,
		});
	});
	it("counts stopped contacts and reports both send-again outcomes in text and JSON", async () => {
		const env = await connectGoogle();
		await cli(["google", "send"], { env });
		const { google } = mock().control;
		const [resource] = google.contacts.keys();
		if (!resource) throw new Error("Expected a Google contact");
		const saved = google.contacts.get(resource);
		async function stop() {
			const runtime = await createRuntime(loadConfig(env, { dataDir: dir, faceModels: "off" }));
			try {
				const link = await runtime.ctx.db
					.updateTable("google_link")
					.set({ deleted_in_google: 1 })
					.returning("person_id")
					.executeTakeFirstOrThrow();
				return link.person_id;
			} finally {
				await runtime.close();
			}
		}
		const id = await stop();
		google.deleteContact(resource);
		expect((await cli(["google", "status"], { env })).stdout).toContain("Stopped: 1");
		expect(JSON.parse((await cli(["google", "status", "--json"], { env })).stdout)).toMatchObject({
			stopped: 1,
		});
		google.edit(resource, { ...saved });
		const command = ["google", "send-again", id];
		expect((await cli(command, { env })).stdout).toContain("Sending resumed");
		expect((await cli(["google", "status"], { env })).stdout).toContain("Stopped: 0");
		await stop();
		google.deleteContact(resource);
		expect(JSON.parse((await cli([...command, "--json"], { env })).stdout)).toEqual({
			personId: id,
			outcome: "create",
		});
		expect(google.contacts.size).toBe(0);
	});
	it("prints credential-free status and sends through the worker without a running server", async () => {
		const env = await connectGoogle();
		const { stdout } = await cli(["google", "status", "--json"], { env });
		expect(JSON.parse(stdout)).toMatchObject({
			connected: true,
			email: mock().control.google.email,
			linkEmail: null,
			accountMismatch: false,
		});
		expect(stdout).not.toContain("secret-client");
		expect(JSON.parse((await cli(["google", "send"], { env })).stdout)).toMatchObject({
			created: 1,
			failed: 0,
		});
		expect(mock().control.google.contacts.size).toBe(1);
	});
});

describe("AI commands", () => {
	const mock = useMockUpstream();
	function providerEnv() {
		return {
			MYNETWORK_AI_PROVIDER: "openai-compatible",
			MYNETWORK_AI_MODEL: "mock-gpt-small",
			MYNETWORK_AI_API_KEY: MOCK_API_KEY,
			MYNETWORK_AI_BASE_URL: mock().url,
		};
	}

	it("runs the labelled cases against a local provider and separates billing warnings from JSON", async () => {
		const folder = await mkdtemp(join(dir, "cases-"));
		for (const name of ["demo", "example", "sample"]) {
			await copyFile(
				`test/fixtures/eval/${name}.expected.json`,
				join(folder, `${name}.expected.json`),
			);
			await writeFile(join(folder, `${name}.jpg`), await renderTestCard({ lines: [name] }));
			mock().control.enqueue({ value: emptyExtraction() });
		}
		const args = ["eval", folder, "--concurrency", "2", "--json"];
		expect((await cli(args, {}, 1)).stderr).toContain("No AI provider");
		const result = await cli(args, { env: providerEnv() });
		expect(result.stderr).toMatch(/billed call.*openai-compatible.*mock-gpt-small/);
		expect(JSON.parse(result.stdout).totals).toMatchObject({ cases: 3, read: 3, failed: 0 });
		expect(mock().control.requests).toHaveLength(3);
		expect(JSON.parse((await cli(["ai", "usage", "--json"])).stdout).byPurpose).toContainEqual(
			expect.objectContaining({ purpose: "eval", calls: 3 }),
		);
	});

	it("checks a fresh installation and probes AI only when requested", async () => {
		const normal = await cli(["doctor"]);
		expect(normal.stdout).toContain("ok  face models  off");
		expect(normal.stdout).toContain("migrations current");
		expect(normal.stdout).toContain("warn  AI");
		const args = ["doctor", "--json", "--check-ai"];
		const probe = await cli(args, { env: providerEnv() });
		expect(JSON.parse(probe.stdout)).toContainEqual(
			expect.objectContaining({ name: "AI", status: "ok" }),
		);
		expect(probe.stderr).toContain("billed");
		expect(mock().control.requests).toHaveLength(1);
		expect(JSON.parse((await cli(["ai", "usage", "--json"])).stdout).byPurpose).toContainEqual(
			expect.objectContaining({ purpose: "probe", calls: 1 }),
		);
		const failed = await cli(args, { env: { MYNETWORK_PORT: "invalid" } }, 1);
		expect(JSON.parse(failed.stdout)).toContainEqual(
			expect.objectContaining({ name: "configuration", status: "fail" }),
		);
	});
});
it("reports missing and damaged models and fails on an unreadable directory", async () => {
	const modelDir = await mkdtemp(join(dir, "models-"));
	const first = join(modelDir, FACE_MODEL_FILES[0].name);
	await writeFile(first, "bad");
	const status = await cli(["models", "status"], { env: { MYNETWORK_MODEL_DIR: modelDir } });
	expect(status.stdout).toContain("present, 3 bytes, SHA-256 mismatch");
	expect(status.stdout).toContain("missing, expected");
	await cli(["models", "status"], { env: { MYNETWORK_MODEL_DIR: first } }, 1);
});

const installed = resolve(process.env.MYNETWORK_MODEL_DIR ?? "models");
it.skipIf(!FACE_MODEL_FILES.every((f) => existsSync(join(installed, f.name))))(
	"prints calibration requirements and the measured report without fetching models",
	async () => {
		const runtime = await createTestRuntime();
		const { dataDir, ctx } = runtime;
		const env: Record<string, string> = {
			MYNETWORK_MODEL_DIR: installed,
			MYNETWORK_FACE_MODELS: "manual",
		};
		if (TEST_PG_URL !== null) {
			env.MYNETWORK_BACKEND = "supabase";
			env.MYNETWORK_SUPABASE_URL = "http://127.0.0.1";
			env.MYNETWORK_SUPABASE_SERVICE_KEY = "test";
			env.MYNETWORK_SUPABASE_DB_URL = TEST_PG_URL;
			env.MYNETWORK_SUPABASE_SCHEMA = testSchema(dataDir);
		}
		try {
			const args = ["models", "calibrate"];
			expect((await cli(args, { env, dataDir })).stdout).toContain("Need at least 5 people");
			await seedCalibration(ctx, FACE_MODEL_ID);
			const output = await cli([...args, "--json"], { env, dataDir });
			const report = faceCalibrationSchema.parse(JSON.parse(output.stdout));
			expect(report.suggestion).toEqual({ suggestThreshold: 0.5, strongThreshold: 0.56 });
			expect(report.rows[20]).toEqual({ threshold: 0.5, missed: 0, falseMatches: 1 });
		} finally {
			await runtime.dispose();
		}
	},
);
it.skipIf(!FACE_MODEL_FILES.every((f) => existsSync(join(installed, f.name))))(
	"reports current, pending and unmatched confirmations in models status",
	async () => {
		const runtime = await createRuntime(loadConfig({}, { dataDir: dir }));
		try {
			const { ctx } = runtime;
			const { id: personId } = await savePerson(
				ctx,
				null,
				{ edit: wangDaming(), baseUpdatedAt: null },
				"owner",
			);
			const vector = embedding({ 0: 1 });
			await insertFace(ctx, vector, {
				personId,
				model: FACE_MODEL_ID,
				photoId: await insertPhoto(ctx, { facesModel: FACE_MODEL_ID }),
			});
			await insertFace(ctx, vector, { personId });
			await insertFace(ctx, vector, {
				personId,
				photoId: await insertPhoto(ctx, { facesModel: FACE_MODEL_ID }),
			});
		} finally {
			await runtime.close();
		}
		const result = await cli(["models", "status"], {
			env: { MYNETWORK_MODEL_DIR: installed, MYNETWORK_FACE_MODELS: "manual" },
		});
		expect(result.stdout).toContain("Confirmed faces: 1 current, 1 pending, 1 unmatched");
	},
);
it.skipIf(!FACE_MODEL_FILES.every((f) => existsSync(join(installed, f.name))))(
	"fetches missing models from loopback, verifies files and refuses HTTP redirects",
	async () => {
		const requests: string[] = [];
		let downgrade = true;
		const server = createServer((req, res) => {
			const path = req.url ?? "";
			requests.push(path);
			const file = FACE_MODEL_FILES.find((f) => path.endsWith(`/${f.name}`));
			if (!file) return res.writeHead(404).end();
			if (downgrade) return res.writeHead(302, { location: "http://127.0.0.1/blocked" }).end();
			createReadStream(join(installed, file.name)).pipe(res);
			return res;
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("No loopback port");
			// Route the pinned URLs to local test data without a production URL override.
			const script = `const request = globalThis.fetch;
			globalThis.fetch = (url, init) => request("http://127.0.0.1:${address.port}" + url.pathname, init);`;
			const preload = `data:text/javascript,${encodeURIComponent(script)}`;
			const args = ["models", "fetch"];
			expect((await cli(args, { preload }, 1)).stderr).toContain("require HTTPS");
			downgrade = false;
			const fetched = await cli(args, { preload });
			expect(fetched.stdout.match(/SHA-256 matches/g)).toHaveLength(2);
			await cli(args, { preload });
			expect(requests).toHaveLength(3);
		} finally {
			server.close();
			await once(server, "close");
		}
	},
);

it.each([
	["backup_entry_count", "MAX_ENTRIES", "entries"],
	["backup_picture_size", "MAX_BLOB", "256 MiB"],
	["backup_manifest_size", "MAX_MANIFEST", "144 MiB"],
	["backup_row_size", "MAX_LINE", "64 MiB"],
])("CLI prints the writer reason %s beside its message", async (reason, bound, message) => {
	const runtime = await createTestRuntime({}, {}, dir);
	try {
		await insertPhoto(runtime.ctx, { shade: 42 });
		// Lower just one format limit in the CLI child, before the writer opens a picture.
		const script = `
			import { registerHooks } from "node:module";
			registerHooks({load(url,context,next){
				if (!url.endsWith("/backup/format.ts")) return next(url,context);
				return {shortCircuit:true,format:"module",source:
					'export * from "' + url + '?original"; export const ${bound} = 1;'};
			}});
		`;
		const preload = `data:text/javascript,${encodeURIComponent(script)}`;
		const refused = await cli(["backup"], { env: storageEnv(), preload }, 1);
		expect(refused.stderr).toContain(message);
		expect(refused.stderr).toContain(reason);
		expect(refused.stdout).toBe("");
	} finally {
		await runtime.dispose();
	}
});
