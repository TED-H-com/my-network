import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests: every test starts the real server on a free port with a fresh data folder
 * (see test/e2e/support), drives the built web client in Chromium, and runs once on a phone-sized
 * screen and once on a desktop one.
 */
export default defineConfig({
	testDir: "test/e2e",
	testMatch: "**/*.spec.ts",
	globalSetup: "./test/e2e/support/global-setup.ts",
	outputDir: "test-results/e2e",
	fullyParallel: true,
	workers: process.env.CI === undefined ? 6 : 2,
	retries: 0,
	timeout: 60_000,
	expect: { timeout: 10_000 },
	reporter: process.env.CI === undefined ? "list" : [["list"], ["github"]],
	use: {
		browserName: "chromium",
		// A controlling worker can take requests away from page.route. Opt in only for worker tests.
		serviceWorkers: "block",
		locale: "zh-TW",
		timezoneId: "Asia/Taipei",
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
	},
	projects: [
		{
			name: "phone",
			use: {
				viewport: { width: 390, height: 844 },
				deviceScaleFactor: 3,
				isMobile: true,
				hasTouch: true,
			},
		},
		{ name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
	],
});
