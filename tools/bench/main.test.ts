import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { type Results, suites } from "./harness.ts";
import { parseOptions } from "./main.ts";

it("uses all suites and both sizes by default, leaving the run count to each suite", () => {
	expect(parseOptions([])).toMatchObject({
		suites,
		people: [1000, 5000],
		runs: undefined,
		warmup: 2,
		strict: false,
	});
});

it("selects suites, counts, sizes, strict mode and output paths", () => {
	expect(
		parseOptions([
			"--suite",
			"api,backup",
			"--people",
			"20,40",
			"--runs",
			"1",
			"--warmup",
			"0",
			"--json",
			"out.json",
			"--markdown",
			"out.md",
			"--strict",
		]),
	).toEqual({
		suites: ["api", "backup"],
		people: [20, 40],
		runs: 1,
		warmup: 0,
		json: "out.json",
		markdown: "out.md",
		strict: true,
	});
});

it.each([
	"--runs 0",
	"--runs -1",
	"--runs 1.5",
	"--warmup -1",
	"--people 0",
	"--people 2,",
	"--people abc",
	"--suite bogus",
	"--suite api,",
	"--json",
	"--json file --markdown ./file",
	"--unknown",
	"foo",
])("rejects %s", (input) => {
	expect(() => parseOptions(input.split(" "))).toThrow();
});

function cli(args: string[], dir: string) {
	return promisify(execFile)(process.execPath, [join(import.meta.dirname, "main.ts"), ...args], {
		env: {
			...process.env,
			TMPDIR: dir,
			MYNETWORK_BENCH_PG_URL: "",
			MYNETWORK_MODEL_DIR: join(dir, "missing"),
		},
	});
}

it("announces shared setup once per size and never for imports alone", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mn-seed-"));
	try {
		const args = ["--people", "2,3", "--runs", "1", "--warmup", "0", "--strict", "--suite"];
		const { stderr, stdout } = await cli([...args, "import,api,export"], dir);
		const setup = stderr.split("\n").filter((line) => line.startsWith("[setup"));
		expect(setup).toEqual([
			"[setup · sqlite · 2 people] Seeding contacts (untimed)",
			"[setup · sqlite · 3 people] Seeding contacts (untimed)",
		]);
		for (const [index, line] of setup.entries()) {
			const count = [2, 3][index];
			const apply = stderr.indexOf(`[sqlite · ${count} contacts] import · vCard 3.0 apply`);
			const api = stderr.indexOf(`[sqlite · ${count} people] api · GET /api/people`);
			expect(apply).toBeGreaterThanOrEqual(0);
			expect(stderr.indexOf(line)).toBeGreaterThan(apply);
			expect(stderr.indexOf(line)).toBeLessThan(api);
		}
		expect(stdout).not.toContain("[setup");
		const imports = await cli([...args, "import"], dir);
		expect(imports.stderr).toContain("vCard 3.0 apply");
		expect(imports.stderr).not.toContain("[setup");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 120_000);

it("runs each database suite once on SQLite and cleans up its installations", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mn-bench-"));
	try {
		const json = join(dir, "results.json");
		const md = join(dir, "results.md");
		const { stdout, stderr } = await cli(
			[
				"--suite",
				"api,import,export,backup,cards,pipeline",
				"--people",
				"20",
				"--runs",
				"1",
				"--warmup",
				"0",
				"--strict",
				"--json",
				json,
				"--markdown",
				md,
			],
			dir,
		);
		expect(await readFile(md, "utf8")).toBe(stdout);
		expect(stdout).toContain("without network");
		expect(stdout).toContain("loopback AI mock");
		const { rows, issues }: Results = JSON.parse(await readFile(json, "utf8"));
		expect(issues).toEqual([]);
		expect(rows).toHaveLength(26);
		for (const [suite, n] of Object.entries({
			api: 9,
			import: 3,
			export: 5,
			backup: 3,
			cards: 5,
			pipeline: 1,
		})) {
			expect(rows.filter((r) => r.suite === suite)).toHaveLength(n);
		}
		for (const row of rows) {
			expect(row).toMatchObject({
				dialect: "sqlite",
				runs: 1,
				warmup: 0,
				samplesMs: [row.median],
				min: row.median,
				max: row.median,
				p95: row.median,
			});
			expect(stderr).toContain(row.name);
			expect(stdout).toContain(row.name);
			if (row.suite === "export" || row.suite === "cards") expect(row.bytes).toBeGreaterThan(0);
		}
		expect((await readdir(dir)).filter((name) => name.startsWith("mynetwork-test-"))).toEqual([]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 60000);

it("reports missing models and makes a skip fatal only in strict mode", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mn-skip-"));
	try {
		const args = ["--suite", "faces"];
		const { stdout } = await cli(args, dir);
		expect(stdout).toContain("**skipped** faces");
		expect(stdout).toContain("Missing or damaged face models");
		await expect(cli([...args, "--strict"], dir)).rejects.toMatchObject({ code: 1, stdout });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	// Two child processes: about 2 s each alone, together over 30 s while three other suites ran.
}, 120_000);
