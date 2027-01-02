// Exercise the packaged executable, with a separate profile and no real contacts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron } from "@playwright/test";

const binary = {
	linux: "linux-unpacked/my-network",
	win32: "win-unpacked/My Network.exe",
	darwin: "mac-arm64/My Network.app/Contents/MacOS/My Network",
}[process.platform];
const executablePath = join(import.meta.dirname, "dist", binary);
const dir = await mkdtemp(join(tmpdir(), "My Network Smoke "));
const profile = join(dir, "profile");
const lock = join(profile, "data", "mynetwork.lock");
try {
	const desktop = await electron.launch({
		executablePath,
		args: [`--user-data-dir=${profile}`],
		env: { ...process.env, XDG_CONFIG_HOME: dir, APPDATA: dir, HOME: dir },
		timeout: 60_000,
	});
	try {
		const page = await desktop.firstWindow();
		await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/setup$/, { timeout: 60_000 });
		assert.equal(existsSync(lock), true);
		assert.equal(await page.evaluate(() => typeof window.require), "undefined");
		// Change only Chromium's reported network adapter state. The local HTTP
		// service remains available and the UI must still allow setup.
		const cdp = await page.context().newCDPSession(page);
		await cdp.send("Network.overrideNetworkState", {
			offline: true,
			latency: 0,
			downloadThroughput: -1,
			uploadThroughput: -1,
		});
		await page.waitForFunction(() => {
			const state = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
			return state.get.call(navigator) === false;
		});
		assert.equal(await page.evaluate(() => navigator.onLine), true);
		const pass = page.locator('form input[type="password"]');
		await pass.fill("example-passphrase-for-automation");
		assert.equal(await page.locator("form input:visible").count(), 1);
		await pass.press("Enter");
		await page.getByRole("navigation").first().waitFor();
	} finally {
		await desktop.close();
	}
	assert.equal(existsSync(lock), false);
	process.stdout.write("Packaged My Network started, accepted setup and closed normally.\n");
} finally {
	await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
