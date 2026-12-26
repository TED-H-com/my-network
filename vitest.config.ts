import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts", "tools/**/*.test.ts", "test/integration/**/*.test.ts"],
		environment: "node",
		testTimeout: 30_000,
	},
});
