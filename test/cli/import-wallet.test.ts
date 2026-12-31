import { execFile } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPerson } from "../../src/server/domain/people.ts";
import { startServer } from "../../src/server/main.ts";
import { cliDir, cliEnv, cliStorage } from "../helpers/cli.ts";
import { createTestRuntime, TEST_DIALECT, type TestRuntime } from "../helpers/runtime.ts";
import { mixedWalletFailures, refuseWalletContacts, walletZip } from "../helpers/wallet.ts";

vi.setConfig({ testTimeout: 120000 });
let runtime: TestRuntime;
let dir: string;
const fn = "Kite Fictional";
const note = "Private test text";
beforeEach(async () => {
	runtime = await createTestRuntime({ MYNETWORK_FACE_MODELS: "off" });
	dir = await cliDir();
});
afterEach(async () => {
	await runtime.dispose();
});
async function cli(file: string, args: string[] = [], code = 0) {
	const env = cliEnv({ ...cliStorage(runtime.dataDir), MYNETWORK_TIME_ZONE: "Asia/Taipei" });
	const result = await promisify(execFile)(
		process.execPath,
		[resolve("src/cli/main.ts"), "import-wallet", file, "--data", runtime.dataDir, ...args],
		{ env, cwd: dir, timeout: 30000 },
	).then(
		(output) => ({ ...output, code: 0 }),
		(error: { code: number; stdout: string; stderr: string }) => error,
	);
	const output = result.stdout + result.stderr;
	expect(result.code, output).toBe(code);
	expect(output).not.toContain(fn);
	expect(output).not.toContain(note);
	return output;
}

it("previews privately, requires the note choice and imports JSON with selected categories", async () => {
	const file = join(dir, "wallet.json");
	await writeFile(
		file,
		JSON.stringify([
			{ fn, note, categories: "Green、Blue、Red", background: "b".repeat(20001), custom: note },
			{ fn },
			{ fn: "a".repeat(501) },
		]),
	);
	const output = await cli(file);
	expect(output).toContain('Category "Green" (1)');
	expect(output).toContain('Field not imported "custom" (1)');
	expect(output).toContain("Blocked #3 wallet_field_limit");
	expect(output).toContain("--long-notes");
	expect(output.trim().endsWith("Preview only. Use --apply to import.")).toBe(true);
	expect(await cli(file, ["--apply"], 1)).toContain("--long-notes omit-background");
	const all = () => runtime.ctx.db.selectFrom("person").select("id").execute();
	expect(await all()).toEqual([]);
	const applied = await cli(file, [
		"--apply",
		"--category",
		"Green",
		"--category",
		"Red",
		"--long-notes",
		"omit-background",
	]);
	expect(applied).toContain('"contactsCreated":1');
	expect(applied).toContain("Undecided #2");
	const people = await all();
	expect(people).toHaveLength(1);
	const [saved] = people;
	expect.assert(saved);
	const detail = await getPerson(runtime.ctx.db, saved.id);
	expect(detail.note).toBe(note);
	expect(detail.tags.map((t) => t.name).sort()).toEqual(["Green", "Red"]);
	expect(await cli(file, ["--apply", "--long-notes", "skip"])).toContain('"long_note":1');
	expect(await all()).toEqual(people);
	expect(await readdir(runtime.dataDir)).not.toContain("wallet.json");
});

it("previews every row of a file longer than one page", async () => {
	const file = join(dir, "long.json");
	const rows = Array.from({ length: 101 }, (_, i) => ({ fn: `Row ${i + 1} Example` }));
	await writeFile(file, JSON.stringify([...rows, { fn: "a".repeat(501) }]));
	const output = await cli(file);
	expect(output).toContain('Suggested: {"new":101,"draft":0,"undecided":0}');
	expect(output).toContain("Blocked #102 wallet_field_limit");
});

it("names a blocked category and imports other rows without printing private fields", async () => {
	const file = join(dir, "blocked.json");
	await writeFile(file, JSON.stringify([{ fn, note, categories: "---" }, { fn }]));
	const preview = await cli(file, ["--all-categories"]);
	expect(preview).toContain("Blocked #1 wallet_tag_name");
	expect(preview).toContain('"name":"---"');
	const output = await cli(file, ["--apply", "--all-categories"]);
	expect(output).toContain('"blocked":1');
	expect(output).toContain('"contactsCreated":1');
	expect(output).toContain('"failed":0');
});

it.skipIf(TEST_DIALECT !== "sqlite")(
	"exits nonzero and identifies failed positions without printing private fields",
	async () => {
		const file = join(dir, "failed.json");
		await writeFile(file, JSON.stringify([{ fn, note }]));
		refuseWalletContacts(runtime.dataDir);
		const output = await cli(file, ["--apply"], 1);
		expect(output).toContain("Failed #1 internal");
		expect(output).toContain('"failed":1');
	},
);

it.skipIf(TEST_DIALECT !== "sqlite")(
	"queues local pictures until startup and a running server picks up new CLI jobs",
	async () => {
		const file = join(dir, "wallet.zip");
		const originalImageFile = "images/card-1.png";
		const image = await sharp({
			create: { width: 160, height: 90, channels: 3, background: "blue" },
		})
			.png()
			.toBuffer();
		async function archive(day: number) {
			const card = { fn, note, originalImageFile, createdAt: `2026-08-0${day}T19:00:00Z` };
			await writeFile(
				file,
				await walletZip([
					[
						"data.json",
						JSON.stringify([card, { ...card, createdAt: `2026-09-0${day}T19:00:00Z` }, { fn }]),
					],
					[originalImageFile, image],
					["ignored.txt", note],
				]),
			);
		}
		await archive(1);
		const preview = await cli(file);
		expect(preview).toContain("Ignored entries: 1");
		expect(preview).toContain('"ignored.txt"');
		expect(preview).toContain('Suggested: {"new":1,"draft":1,"undecided":1}');
		const output = await cli(file, ["--apply", "--use-creation-date"]);
		expect(output).toContain('"cardsWithContact":1');
		expect(output).toContain("Waiting #2");
		expect(output).toContain("Undecided #3");
		const { db } = runtime.ctx;
		const jobs = () =>
			db.selectFrom("job").select("status").where("kind", "=", "card.prepare").execute();
		expect(await jobs()).toEqual([{ status: "queued" }, { status: "queued" }]);
		expect(
			(await db.selectFrom("card").select("received_date").execute())
				.map((r) => r.received_date)
				.sort(),
		).toEqual(["2026-08-02", "2026-09-02"]);
		expect(await cli(file)).toContain('"alreadyHere":2');
		expect((await readdir(runtime.dataDir)).filter((f) => f.includes("wallet"))).toEqual([]);
		const server = await startServer(runtime.config, runtime.storage);
		async function ready(count: number) {
			await vi.waitFor(
				async () => {
					expect(await jobs()).toEqual(Array(count).fill({ status: "done" }));
					expect(
						await db
							.selectFrom("card")
							.select("id")
							.where("process_status", "=", "ready")
							.execute(),
					).toHaveLength(count);
				},
				{ timeout: 25000, interval: 100 },
			);
		}
		try {
			await ready(2);
			await archive(2);
			expect(await cli(file, ["--apply"])).toContain('"cardsWaiting":2');
			await ready(4);
			expect(
				await db.selectFrom("job").select("id").where("kind", "=", "card.read").execute(),
			).toEqual([]);
		} finally {
			await server.close();
		}
	},
);

it.skipIf(TEST_DIALECT !== "sqlite")(
	"prints all 202 failed positions and steps through the CLI",
	async () => {
		const file = join(dir, "failures.zip");
		const rows = mixedWalletFailures(runtime.dataDir);
		const image = await sharp({
			create: { width: 160, height: 80, channels: 3, background: "blue" },
		})
			.png()
			.toBuffer();
		await writeFile(
			file,
			await walletZip([
				["data.json", JSON.stringify(rows)],
				["images/card-1.png", image],
			]),
		);
		const output = await cli(file, ["--apply"], 1);
		expect(output).toContain('"contactsCreated":1');
		expect(output).not.toContain("Refused");
		expect(output).not.toContain("Fictional");
		expect(output.split("\n").filter((line) => line.startsWith("Failed #"))).toEqual([
			...Array.from({ length: 200 }, (_, i) => `Failed #${i + 1} internal (unsaved) Nothing saved`),
			"Failed #201 internal (draft) Draft saved",
			"Failed #202 internal (confirmed) Contact confirmed",
		]);
	},
);
