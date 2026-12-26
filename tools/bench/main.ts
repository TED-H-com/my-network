import { fork } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { AppError, badRequest } from "../../src/shared/errors.ts";
import { environment, type Results, type Suite, suites } from "./harness.ts";

function integer(value: string, flag: string) {
	const n = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < (flag === "warmup" ? 0 : 1)) {
		throw badRequest(`Invalid --${flag} value "${value}"`);
	}
	return n;
}

export function parseOptions(args: string[]) {
	const string = { type: "string" } as const;
	const { values } = parseArgs({
		args,
		options: {
			suite: string,
			runs: string,
			warmup: string,
			people: string,
			json: string,
			markdown: string,
			strict: { type: "boolean", default: false },
		},
	});
	const selected = values.suite?.split(",") ?? suites;
	for (const name of selected) {
		if (!suites.some((s) => s === name))
			throw badRequest(`Unknown suite "${name}". Choose from ${suites.join(", ")}`);
	}
	if (
		values.json === "" ||
		values.markdown === "" ||
		(values.json && values.markdown && resolve(values.json) === resolve(values.markdown))
	) {
		throw badRequest("Use distinct, non-empty output paths");
	}
	return {
		suites: suites.filter((s) => selected.includes(s)),
		people: [
			...new Set((values.people ?? "1000,5000").split(",").map((n) => integer(n, "people"))),
		],
		runs: values.runs === undefined ? undefined : integer(values.runs, "runs"),
		warmup: integer(values.warmup ?? "2", "warmup"),
		strict: values.strict,
		json: values.json,
		markdown: values.markdown,
	};
}
export type Options = ReturnType<typeof parseOptions>;

// The test runtime picks its schema lifecycle at module load. Give each dialect a clean
// module cache and explicitly ignore any database or random ordering set for Vitest.
function run(options: Options, postgres: string): Promise<Results> {
	return new Promise((accept, reject) => {
		const child = fork(new URL("./run.ts", import.meta.url), [], {
			env: { ...process.env, MYNETWORK_TEST_PG_URL: postgres, MYNETWORK_TEST_ANY_ORDER: "0" },
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		});
		let result: Results | undefined;
		child.once("message", (message: Results) => {
			result = message;
		});
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (code === 0 && result) accept(result);
			else reject(new AppError("internal", `Benchmark worker stopped (${signal ?? code})`));
		});
		child.send(options);
	});
}

function notesFor(selected: Suite[]) {
	const notes = [
		"Times in ms. W/R = warm-ups / timed runs. Nearest-rank p95. Bytes from the last timed output.",
	];
	if (selected.includes("api"))
		notes.push(
			"API times include in-process Hono handlers and response consumption, without network.",
		);
	if (selected.includes("pipeline"))
		notes.push(
			"Pipeline measures product overhead with an immediate loopback AI mock, excluding external provider latency.",
		);
	if (selected.includes("faces"))
		notes.push(
			"Process RSS in MiB before warm-up → after timed runs. The last engine stays open for inference.",
		);
	return notes;
}

function markdown(
	env: Awaited<ReturnType<typeof environment>>,
	notes: string[],
	{ rows, issues }: Results,
) {
	const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(1);
	const lines = [
		`${env.cpu} · ${env.logicalCpus} logical CPUs · ${(env.totalMemoryBytes / 2 ** 30).toFixed(1)} GiB RAM · ${env.platform}/${env.arch} · Node ${env.node} · HEAD ${env.commit ?? "unknown"}`,
		"",
		...notes,
		"",
		"| Suite | DB | Size | Measurement | W/R | Median | p95 | Min | Max | Bytes | RSS MiB |",
		"|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
	];
	for (const row of rows) {
		const times = [row.median, row.p95, row.min, row.max].map((n) => n.toFixed(2));
		const memory = row.suite === "faces" ? `${mib(row.rssBefore)} → ${mib(row.rssAfter)}` : "—";
		lines.push(
			`| ${[row.suite, row.dialect, row.size, row.name, `${row.warmup}/${row.runs}`, ...times, row.bytes ?? "—", memory].join(" | ")} |`,
		);
	}
	for (const issue of issues) {
		lines.push(
			"",
			`**${issue.status}** ${issue.suite} (${issue.dialect}, ${issue.size}) — ${issue.reason}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

async function main() {
	const options = parseOptions(process.argv.slice(2));
	const env = await environment();
	const notes = notesFor(options.suites);
	const results = await run(options, "");
	const postgres = process.env.MYNETWORK_BENCH_PG_URL?.trim();
	if (postgres && options.suites.some((s) => s !== "imaging" && s !== "faces")) {
		const additional = await run(options, postgres);
		results.rows.push(...additional.rows);
		results.issues.push(...additional.issues);
	}
	const table = markdown(env, notes, results);
	process.stdout.write(table);
	if (options.json)
		await writeFile(
			options.json,
			`${JSON.stringify({ environment: env, notes, ...results }, null, 2)}\n`,
		);
	if (options.markdown) await writeFile(options.markdown, table);
	if (results.issues.some((issue) => issue.status === "failed" || options.strict))
		process.exitCode = 1;
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
