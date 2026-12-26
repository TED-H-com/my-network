import { defineConfig } from "@playwright/test";

export default defineConfig({
	testDir: "test/site",
	testMatch: "**/*.spec.ts",
	outputDir: "test-results/site",
	use: { browserName: "chromium", screenshot: "only-on-failure" },
	projects: [
		{
			name: "phone",
			use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
		},
		{ name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
	],
});
