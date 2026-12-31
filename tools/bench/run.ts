import pg from "pg";
import { AppError } from "../../src/shared/errors.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	TEST_PG_URL,
	type TestRuntime,
} from "../../test/helpers/runtime.ts";
import { api, backup, exportsFor, imports, seedPeople } from "./data.ts";
import { Bench, type Results, type Suite } from "./harness.ts";
import type { Options } from "./main.ts";
import { cards, faces, imaging, pipeline } from "./media.ts";

// Import creates contacts in batches. Backup serializes the entire installation
// and replays it on restore. Use three timed samples for each unless --runs is explicit.
const defaults: Record<Suite, number> = {
	api: 10,
	import: 3,
	export: 10,
	backup: 3,
	cards: 10,
	imaging: 10,
	faces: 10,
	pipeline: 10,
};

// Check connectivity before allocating temporary directories. The runtime needs a
// working connection even during teardown to drop a partially migrated schema.
async function postgresAvailable() {
	if (TEST_PG_URL === null) return true;
	const client = new pg.Client({ connectionString: TEST_PG_URL, connectionTimeoutMillis: 10000 });
	try {
		await client.connect();
		return true;
	} catch {
		return false;
	} finally {
		await client.end();
	}
}

async function run(options: Options) {
	const available = await postgresAvailable();
	const results: Results = { rows: [], issues: [] };
	const selected = (suite: Suite) => options.suites.includes(suite);
	async function attempt(suite: Suite, size: string, fn: (bench: Bench) => Promise<void>) {
		if (!selected(suite)) return;
		const dbFree = suite === "faces" || suite === "imaging";
		if (dbFree && TEST_DIALECT === "postgres") return;
		const bench = new Bench(
			{ suite, size, dialect: dbFree ? "none" : TEST_DIALECT },
			{ warmup: options.warmup, runs: options.runs ?? defaults[suite] },
			results.rows,
		);
		try {
			if (!available)
				throw new AppError("not_configured", "Cannot connect using MYNETWORK_BENCH_PG_URL");
			await fn(bench);
		} catch (error) {
			const status =
				error instanceof AppError && error.code === "not_configured" ? "skipped" : "failed";
			const reason = error instanceof Error ? error.message : String(error);
			results.issues.push({ ...bench.subject, status, reason });
			process.stderr.write(`${suite} ${status} — ${reason}\n`);
		}
	}

	// Measure RSS before the other suites fill native image and database caches.
	await attempt("faces", "1 portrait", faces);
	for (const count of options.people) {
		const size = `${count} people`;
		await attempt("import", `${count} contacts`, (bench) => imports(bench, count));
		if (!selected("api") && !selected("export") && !selected("backup")) continue;
		let runtime: TestRuntime | undefined;
		try {
			// Lazy, shared setup so a seed failure is visible for each dependent suite.
			const setup = async () => {
				runtime = await createTestRuntime();
				process.stderr.write(`[setup · ${TEST_DIALECT} · ${size}] Seeding contacts (untimed)\n`);
				return { runtime, first: await seedPeople(runtime, count) };
			};
			let pending: ReturnType<typeof setup> | undefined;
			const seeded = () => (pending ??= setup());
			await attempt("api", size, async (bench) => {
				const { runtime, first } = await seeded();
				await api(bench, runtime, first);
			});
			await attempt("export", size, async (bench) => exportsFor(bench, (await seeded()).runtime));
			await attempt("backup", size, async (bench) =>
				backup(bench, (await seeded()).runtime, count),
			);
		} finally {
			await runtime?.dispose();
		}
	}
	await attempt("cards", "1 role", cards);
	await attempt("imaging", "3000×2250 JPEG", imaging);
	await attempt("pipeline", "1 card", pipeline);
	return results;
}

process.once("message", async (options: Options) => {
	process.send?.(await run(options));
});
