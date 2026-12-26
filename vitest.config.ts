import { defineConfig } from "vitest/config";

/**
 * On Postgres every test runtime creates a schema of its own and migrates it. Dozens of those at
 * once queue on the database's catalog locks, so a Postgres run uses fewer workers and gives a
 * runtime's set-up more time than the SQLite default.
 */
const onPostgres = (process.env.MYNETWORK_TEST_PG_URL?.trim() ?? "") !== "";

export default defineConfig({
	test: {
		include: [
			"src/**/*.test.ts",
			"tools/**/*.test.ts",
			"test/integration/**/*.test.ts",
			"test/cli/**/*.test.ts",
		],
		environment: "node",
		testTimeout: 30_000,
		hookTimeout: onPostgres ? 60_000 : 10_000,
		...(onPostgres ? { maxWorkers: 16 } : {}),
	},
});
