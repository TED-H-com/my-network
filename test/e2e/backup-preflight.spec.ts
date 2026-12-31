import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

for (const language of LANGUAGES) {
	const en = language === "en";
	test(`Export checks before downloading and focuses backup refusals in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await setUiLanguage(page, language);
		await page.goto("/export");
		const download = page.getByRole("button", {
			name: en ? "Download backup ZIP" : "下載備份 ZIP",
			exact: true,
		});
		const pictures = page.getByRole("checkbox", {
			name: en ? "Include pictures" : "包含圖片",
			exact: true,
		});
		const warning = page.getByText(en ? "archive itself is unencrypted" : "ZIP 本身未加密");
		await expect(warning).toBeVisible();
		await expect(warning).toContainText(en ? "Google credentials" : "Google 憑證");
		await expect(warning).toContainText(en ? "LINE channel secret" : "LINE 頻道密鑰");
		const requests: string[] = [];
		page.on("request", (request) => {
			const { pathname, search } = new URL(request.url());
			if (pathname === "/api/backup/preflight") requests.push(pathname + search);
		});
		// Native downloads can bypass Playwright's page request event.
		page.on("download", (file) => {
			const { pathname, search } = new URL(file.url());
			requests.push(pathname + search);
		});
		for (const [status, code, details, text] of [
			[
				400,
				"bad_request",
				{ reason: "backup_expanded_size", maxBytes: 4194304 },
				en ? "uncompressed backup size" : "備份解壓縮後",
			],
			[
				413,
				"payload_too_large",
				{ reason: "backup_picture_size", maxBytes: 268435456 },
				en ? "picture" : "圖片",
			],
			[
				413,
				"payload_too_large",
				{ reason: "backup_manifest_size", maxBytes: 150994944 },
				en ? "manifest" : "清單",
			],
			[
				413,
				"payload_too_large",
				{ reason: "backup_entry_count", limit: 2000000 },
				en ? "entries" : "項目",
			],
			[
				413,
				"payload_too_large",
				{ reason: "backup_row_size", maxBytes: 67108864 },
				en ? "record" : "一筆",
			],
			[500, "internal", {}, en ? "server" : "伺服器"],
			[200, "internal", {}, en ? "unexpected reply" : "資料格式有誤"],
		] as const) {
			await page.route(
				"**/api/backup/preflight?photos=1",
				(route) =>
					route.fulfill({ status, json: { error: { code, message: "Diagnostic", details } } }),
				{ times: 1 },
			);
			const response = page.waitForResponse((r) => r.url().includes("/api/backup"));
			await download.press("Enter");
			expect((await response).status()).toBe(status);
			expect(requests.splice(0)).toEqual(["/api/backup/preflight?photos=1"]);
			await expect(page).toHaveURL("/export");
			const alert = page.getByRole("alert");
			await expect(alert).toBeFocused();
			await expect(alert).toContainText(text);
			await expectNoHorizontalOverflow(page);
		}
		expect(requests).toEqual([]);
		await pictures.uncheck();
		await expect(page.getByRole("alert")).toHaveCount(0);
		const pending = "**/api/backup/preflight?photos=0";
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(pending, async (route) => {
			await held;
			await route.continue();
		});
		const checking = page.waitForRequest(pending);
		const started = page.waitForEvent("download");
		try {
			await download.press("Enter");
			await checking;
			await expect(download).toBeDisabled();
			await expect(pictures).toBeDisabled();
		} finally {
			release();
		}
		expect((await started).suggestedFilename()).toMatch(/\.zip$/);
		expect(requests).toEqual(["/api/backup/preflight?photos=0", "/api/backup?photos=0"]);
		await expect(page.getByRole("alert")).toHaveCount(0);
	});
}
