import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

/**
 * On Postgres every test runtime creates a schema of its own and migrates it. Dozens of those at
 * once queue on the database's catalog locks, so a Postgres run uses at most 16 workers and gives
 * a runtime's set-up more time than the SQLite default. It never uses more workers than Vitest's
 * own default (one per CPU, minus one): on a 4-CPU CI runner 16 workers made CPU-bound tests such
 * as the face engine's pair comparison run four to eight times slower than their timeout allows.
 */
const onPostgres = (process.env.MYNETWORK_TEST_PG_URL?.trim() ?? "") !== "";
const postgresWorkers = Math.min(16, Math.max(availableParallelism() - 1, 1));

export default defineConfig({
	test: {
		include: [
			"src/**/*.test.ts",
			"site/src/**/*.test.ts",
			"tools/**/*.test.ts",
			"test/integration/**/*.test.ts",
			"test/cli/**/*.test.ts",
		],
		environment: "node",
		testTimeout: 30_000,
		hookTimeout: onPostgres ? 60_000 : 10_000,
		...(onPostgres ? { maxWorkers: postgresWorkers } : {}),
		// `npm run test:coverage`: what the unit and integration suites execute. The web screens are
		// exercised by Playwright instead, so they are left out here.
		coverage: {
			provider: "v8",
			include: ["src/server/**/*.ts", "src/shared/**/*.ts", "src/cli/**/*.ts"],
			exclude: ["**/*.test.ts", "**/*.bench.ts"],
			reporter: ["text-summary", "json-summary", "json"],
			reportsDirectory: onPostgres ? "coverage/postgres" : "coverage/sqlite",
		},
	},
});
