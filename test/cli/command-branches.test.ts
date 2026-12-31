import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import { cardsCommand } from "../../src/cli/commands/cards.ts";
import { hasPassphrase } from "../../src/server/auth/setup.ts";
import {
	cancelDuplicateScan,
	duplicateScanHandlers,
	startDuplicateScan,
} from "../../src/server/domain/duplicate-scan.ts";
import { savePerson } from "../../src/server/domain/people.ts";
import { parseJsonExport } from "../../src/server/export/json.ts";
import { queueReceive } from "../../src/server/google/jobs.ts";
import { claimJob, getJob } from "../../src/server/jobs/queue.ts";
import { createJobWorker } from "../../src/server/jobs/worker.ts";
import { cardListSchema } from "../../src/shared/api.ts";
import { lookupCards } from "../helpers/card-lookup.ts";
import { cliDir, cliEnv, cliStorage, localCliRuntime, runCli } from "../helpers/cli.ts";
import { googleFixture } from "../helpers/google.ts";
import { signedInApp } from "../helpers/http.ts";
import { wangDaming } from "../helpers/people.ts";
import { createTestRuntime } from "../helpers/runtime.ts";
import { Hold, writesColumn } from "../helpers/staging.ts";

const main = resolve("src/cli/main.ts");
function launch(dir: string, args: string[] | "terminal setup", env: Record<string, string> = {}) {
	const terminal = args === "terminal setup";
	// util-linux script gives readline a real terminal. Paths pass through the environment.
	const child = spawn(
		terminal ? "script" : process.execPath,
		terminal
			? ["-qefc", 'exec "$NODE_BIN" "$CLI_MAIN" setup -d "$PWD"', "/dev/null"]
			: [main, ...args, "-d", dir],
		{
			cwd: dir,
			env: cliEnv({ ...env, NODE_BIN: process.execPath, CLI_MAIN: main }),
			timeout: 25000,
		},
	);
	const done = Promise.all([once(child, "close"), text(child.stdout), text(child.stderr)]).then(
		([[code], stdout, stderr]) => ({ code, stdout, stderr }),
	);
	return { child, done };
}

it("cards CLI finds unlinked drafts in wall order and prints one line per card", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { dataDir, ctx } = runtime;
	const http = await signedInApp(runtime);
	const { query, older, newer, confirmed, archived, personId, unlinked } = await lookupCards(ctx);
	const run = async (...args: string[]) => {
		const { code, stdout, stderr } = await launch(dataDir, args, cliStorage(dataDir)).done;
		expect(code, stderr).toBe(0);
		return stdout;
	};
	const contacts = await run("export", "json", "--out", "-", "--query", query);
	expect(parseJsonExport(contacts).people).toEqual([]);
	const path = `/api/cards?q=${encodeURIComponent(query)}`;
	const output = await run("cards", "--query", query, "--json");
	expect(output.trimEnd()).toBe(await (await http.request(path)).text());
	const matches = cardListSchema.parse(JSON.parse(output));
	expect(matches.items.map((c) => c.id)).toEqual([newer, older]);
	const local = async (...args: string[]) =>
		(await runCli(cardsCommand, dataDir, ["cards", ...args], cliStorage(dataDir))).stdout;
	const page = async (args: string[], params: string) => {
		const response = await http.request(path + params);
		const result = JSON.parse((await local("--query", query, ...args, "--json")).join(""));
		expect(result).toEqual(await response.json());
		return cardListSchema.parse(result);
	};
	const drafts = ["--status", "draft", "--limit", "1"];
	const params = "&status=draft&limit=1";
	const first = await page(drafts, params);
	expect(first).toMatchObject({ items: [{ id: newer }], nextCursor: newer });
	expect(await page([...drafts, "--cursor", newer], `${params}&cursor=${newer}`)).toMatchObject({
		items: [{ id: older }],
		nextCursor: null,
	});
	expect((await page(["--status", "archived"], "&status=archived")).items).toMatchObject([
		{ id: archived },
	]);
	const linked = JSON.parse((await local("--contact", personId, "--json")).join(""));
	expect(linked).toEqual(await (await http.request(`/api/cards?personId=${personId}`)).json());
	expect(linked).toMatchObject({ items: [{ id: confirmed }] });
	const line = (id: string) => `${id}\tdraft\t雲小星 Kit Cloud\t雲海 Cloud Press\t2026-11-12`;
	expect(await local("--query", query, ...drafts)).toEqual([line(newer), `Next cursor: ${newer}`]);
	expect(await local("--query", query, "--status", "draft")).toEqual([line(newer), line(older)]);
	const other = await local("--query", "Other Draft");
	expect(other).toEqual([
		`${unlinked.id}\tdraft\tOther Draft\t—\t${unlinked.createdAt.slice(0, 10)}`,
	]);
});

it("cards CLI trims the query and refuses over-limit input", async () => {
	const dir = await cliDir();
	const query = "界".repeat(200);
	const run = (q: string, limit: string) =>
		launch(dir, ["cards", "--query", q, "--limit", limit, "--json"]).done;
	const tooLong = await run(`${query}界`, "1");
	expect(tooLong.code).toBe(1);
	expect(tooLong.stdout).toBe("");
	expect(tooLong.stderr).toMatch(/query.*200/i);
	expect((await run(` ${query} `, "200")).code).toBe(0);
	for (const limit of ["0", "201"]) {
		expect(await run(query, limit)).toMatchObject({
			code: 1,
			stdout: "",
			stderr: expect.stringContaining("limit"),
		});
	}
});

it.each([
	{
		args: ["setup"],
		input: "private passphrase\n",
		message: "Use --passphrase-stdin when reading from a pipe",
	},
	{ args: ["setup", "--passphrase-stdin"], input: "", message: "No passphrase received" },
])(
	"rejects piped $args without usable input or explicit consent",
	async ({ args, input, message }) => {
		const dir = await cliDir();
		const { child, done } = launch(dir, args);
		child.stdin.end(input);
		expect(await done).toEqual({ code: 1, stdout: "", stderr: `mynetwork: ${message}\n` });
		expect(await hasPassphrase((await localCliRuntime(dir)).db)).toBe(false);
	},
);

it.skipIf(process.platform !== "linux").each([
	{ action: "interrupt", message: "No passphrase received" },
	{ action: "mismatch", message: "Passphrases do not match" },
])("hides terminal input and leaves setup unset on $action", async ({ action, message }) => {
	const dir = await cliDir();
	const { child, done } = launch(dir, "terminal setup");
	const initial = "New passphrase (at least 10 characters): ";
	const repeat = "Repeat passphrase: ";
	let transcript = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		transcript += chunk;
		if (transcript === initial)
			child.stdin.write(action === "interrupt" ? "\x03" : "private passphrase\r");
		if (transcript.endsWith(repeat)) child.stdin.write("different passphrase\r");
	});
	const { code, stdout, stderr } = await done;
	expect(code, stderr + stdout).toBe(1);
	expect(stderr).toBe("");
	expect(stdout.replaceAll("\r\n", "\n")).toBe(
		`${initial}\n${action === "mismatch" ? `${repeat}\n` : ""}mynetwork: ${message}\n`,
	);
	expect(await hasPassphrase((await localCliRuntime(dir)).db)).toBe(false);
});

it("follows a scan held by another worker and reports cancellation without a completion line", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime({}, { now: () => new Date("2099-01-01T00:00:00Z") });
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	// Only the server's clock is far enough ahead to claim the queued job.
	await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	const { id } = await startDuplicateScan(ctx);
	const checkpoint = new Hold(writesColumn("job", "payload_json"));
	const worker = createJobWorker(
		ctx,
		duplicateScanHandlers({ ...ctx, db: ctx.db.withPlugin(checkpoint) }),
	);
	const { child, done } = launch(dataDir, ["scan-duplicates"], cliStorage(dataDir));
	child.stdin.end();
	const lines = createInterface({ input: child.stdout });
	const progress = lines[Symbol.asyncIterator]();
	try {
		expect((await progress.next()).value).toBe("Scanned 0/0 contacts · New questions: 0");
		const work = worker.idle();
		await checkpoint.reached;
		expect((await progress.next()).value).toBe("Scanned 0/1 contacts · New questions: 0");
		expect(await cancelDuplicateScan(ctx, id)).toMatchObject({ state: "cancelled" });
		checkpoint.release();
		await work;
	} finally {
		checkpoint.release();
		await worker.stop();
		lines.close();
	}
	expect(await done).toEqual({
		code: 1,
		stdout: "Scanned 0/0 contacts · New questions: 0\nScanned 0/1 contacts · New questions: 0\n",
		stderr: "mynetwork: Duplicate scan cancelled\n",
	});
});

describe("Google exit status", () => {
	const fixture = googleFixture();
	async function sync(direction: string) {
		const {
			runtime: { dataDir },
			url,
		} = fixture();
		const { child, done } = launch(dataDir, ["google", direction], {
			...cliStorage(dataDir),
			MYNETWORK_TEST_GOOGLE_ORIGIN: url,
			MYNETWORK_PUBLIC_URL: "http://localhost",
		});
		child.stdin.end();
		return done;
	}

	it("returns the expired worker error when a failed receive has no matching summary", async () => {
		const { ctx, connect } = fixture();
		await connect();
		const { id } = await queueReceive(ctx);
		await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
		await claimJob(ctx, ctx.now().toISOString(), { workerId: "previous", leaseMs: 60000 });
		expect(await sync("receive")).toEqual({
			code: 1,
			stdout: "",
			stderr: "mynetwork: The worker stopped before finishing this job, on every attempt\n",
		});
		expect(await getJob(ctx.db, id)).toMatchObject({ status: "failed", result: null });
	});

	it("exits one while preserving the JSON error of a completed send", async () => {
		const { ctx, connect, control } = fixture();
		await connect();
		await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
		control.enqueue({ status: 400 });
		const { code, stdout, stderr } = await sync("send");
		expect(code, stderr + stdout).toBe(1);
		expect(stderr).toBe("");
		const result = JSON.parse(stdout);
		expect(result).toMatchObject({ error: "not_configured", created: 0, failed: 1 });
		expect(await getJob(ctx.db, result.jobId)).toMatchObject({ status: "done", result });
	});
});
