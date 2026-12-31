import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bytes, formatMonth } from "../../src/web/i18n/format.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { draftCard } from "./support/a11y-seed.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

for (const language of ["en", "zh-TW"] as const) {
	const en = language === "en";
	const path = "/api/settings/scheduled-backups";
	test(`confirms replacing photos and reports damage in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		await draftCard(installation);
		const { api, dataDir } = installation;
		const settings = { enabled: true, includePhotos: true, retentionAccepted: true, base: null };
		expect((await api.put(path, { data: settings })).status()).toBe(200);
		const {
			backups: [backup],
		} = await (await api.post(`${path}/run`)).json();
		const file = join(dataDir, "backups", "scheduled", backup.name);
		const original = await readFile(file);
		expect((await api.put(path, { data: { ...settings, includePhotos: false } })).status()).toBe(
			200,
		);
		await page.goto("/settings?section=storage");
		const panel = page.getByRole("region", {
			name: en ? "Scheduled backups" : "定期備份",
			exact: true,
		});
		const run = panel.getByRole("button", { name: en ? "Back up now" : "立即備份" });
		const month = formatMonth(backup.period, language);
		await run.press("Enter");
		const dialog = page.getByRole("dialog");
		await expect(dialog).toContainText(month);
		await expect(dialog).toContainText(bytes(original.length));
		await expect(dialog).toContainText(en ? "contains photos" : "包含照片");
		await expect(dialog).toContainText(en ? "without photos" : "不含照片");
		await expectNoHorizontalOverflow(page);
		await dialog.getByRole("button", { name: en ? "Cancel" : "取消" }).click();
		await expect(run).toBeFocused();
		expect(await readFile(file)).toEqual(original);
		await run.press("Enter");
		const replace = dialog.getByRole("button", { name: en ? "Replace" : "取代", exact: true });
		const response = page.waitForResponse((r) => r.url().endsWith(`${path}/run`));
		await replace.press("Enter");
		expect((await response).status()).toBe(200);
		const {
			backups: [updated],
		} = await (await response).json();
		expect(updated.hasPhotos).toBe(false);
		await expect(
			panel.getByRole("heading", { name: en ? "Backups on this server" : "伺服器上的備份" }),
		).toBeFocused();
		const withoutPhotos = await readFile(file);
		expect(withoutPhotos).not.toEqual(original);
		await expect(panel.getByRole("figure")).toHaveAttribute(
			"aria-label",
			`SHA-256 ${updated.sha256}`,
		);
		await run.press("Enter");
		await expect(dialog).toContainText(en ? "contains no photos" : "不含照片");
		// A different session replaces the file while this dialog is open.
		const other = await api.post(`${path}/run`, {
			data: {
				replace: {
					period: updated.period,
					sha256: updated.sha256,
					enabled: true,
					includePhotos: false,
				},
			},
		});
		expect(other.status()).toBe(200);
		const {
			backups: [newest],
		} = await other.json();
		expect(newest.sha256).not.toBe(updated.sha256);
		const stale = page.waitForResponse((r) => r.url().endsWith(`${path}/run`));
		await replace.press("Enter");
		expect((await stale).status()).toBe(409);
		await expect(panel.getByRole("alert")).toContainText(
			en ? "backup or settings changed" : "備份或設定已變更",
		);
		await expect(panel.getByRole("figure")).toHaveAttribute(
			"aria-label",
			`SHA-256 ${newest.sha256}`,
		);
		await writeFile(file, original);
		await page.reload();
		await expect(panel).toContainText(en ? `Damaged backup for ${month}` : `${month} 的備份已損毀`);
		await expect(panel.getByRole("link")).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
	});
	test(`reviews a stale schedule, applies mine and reports a failed run in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		await page.goto("/settings?section=storage");
		const panel = page.getByRole("region", {
			name: en ? "Scheduled backups" : "定期備份",
			exact: true,
		});
		await panel.getByRole("switch").press("Space");
		await panel.getByRole("checkbox", { name: en ? /Keep one complete/ : /每個月在這台/ }).check();
		const loaded = { enabled: false, includePhotos: true };
		const stored = { enabled: false, includePhotos: false };
		const api = installation.api;
		expect((await api.put(path, { data: { ...stored, base: loaded } })).status()).toBe(200);
		// Even an intervening live refresh must leave the loaded base and both choices intact.
		await expect(panel).toContainText(en ? "The saved value is now No." : "目前儲存的值為「否」。");
		const saving = () =>
			page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === "PUT");
		const refused = saving();
		await panel.getByRole("button", { name: en ? "Save" : "儲存", exact: true }).click();
		expect((await refused).status()).toBe(409);
		expect((await refused).request().postDataJSON().base).toEqual(loaded);
		const notice = panel.getByRole("alert");
		await expect(notice).toContainText(en ? "Settings changed elsewhere" : "設定已在別處變更");
		await expect(panel).toContainText(
			en ? "The saved value is now Off." : "目前儲存的值為「已關閉」。",
		);
		await expect(panel).toContainText(en ? "The saved value is now No." : "目前儲存的值為「否」。");
		await expect(
			panel.getByRole("button", { name: en ? "Use the saved values" : "使用已儲存的值" }),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
		const retry = saving();
		await panel
			.getByRole("button", { name: en ? "Apply mine over these" : "套用我的變更" })
			.press("Enter");
		expect((await retry).request().postDataJSON().base).toEqual(stored);
		expect((await retry).status()).toBe(200);
		await expect(notice).toHaveCount(0);
		expect(await (await api.get(path)).json()).toMatchObject({
			enabled: true,
			includePhotos: true,
		});

		// A new edit in the same form starts from the successful reply.
		await panel.getByRole("checkbox", { name: en ? /Include photos/ : /包含照片/ }).uncheck();
		const next = saving();
		await panel.getByRole("button", { name: en ? "Save" : "儲存", exact: true }).click();
		expect((await next).request().postDataJSON().base).toEqual({
			enabled: true,
			includePhotos: true,
		});
		expect((await next).status()).toBe(200);

		// A file where the server needs a directory makes the real write fail on any account.
		await writeFile(join(installation.dataDir, "backups"), "occupied", { flag: "wx" });
		await panel.getByRole("button", { name: en ? "Back up now" : "立即備份" }).click();
		await expect(panel.getByRole("status")).toHaveText(
			en
				? /^Last backup failed at .+: the backup could not be written or checked\.$/
				: /^上次備份失敗（.+）：備份沒有寫入或檢查成功。$/,
		);
		await expectNoHorizontalOverflow(page);
	});

	test(`consent, create, download and delete a monthly backup in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		await page.goto("/settings?section=storage");
		const panel = page.getByRole("region", {
			name: en ? "Scheduled backups" : "定期備份",
			exact: true,
		});
		const toggle = panel.getByRole("switch");
		const photos = panel.getByRole("checkbox", {
			name: en ? "Include photos (larger files)" : "包含照片（檔案較大）",
		});
		const consent = panel.getByRole("checkbox", {
			name: en ? /Keep one complete backup per month/ : /每個月在這台伺服器上保留一份完整備份/,
		});
		const save = panel.getByRole("button", { name: en ? "Save" : "儲存", exact: true });
		const run = panel.getByRole("button", { name: en ? "Back up now" : "立即備份" });
		await expect(toggle).not.toBeChecked();
		await expect(photos).toBeChecked();
		await expect(run).toBeDisabled();
		await toggle.press("Space");
		await expect(save).toBeDisabled();
		await photos.uncheck();
		await consent.check();
		await save.click();
		await expect(run).toBeEnabled();
		await page.reload();
		await expect(photos).not.toBeChecked();
		await run.press("Enter");
		const row = panel.getByRole("listitem");
		await expect(row).toBeVisible();
		await expect(panel.getByRole("status")).toContainText(
			en ? "Last backup succeeded" : "上次備份成功",
		);
		await expect(panel).toContainText(
			en
				? "To restore, download a backup, then use Restore under Export & backup."
				: "要還原時，先下載備份，再到「匯出與備份」使用還原。",
		);
		await expectNoHorizontalOverflow(page);
		for (const control of [row.getByRole("link"), row.getByRole("button")]) {
			const rect = await control.boundingBox();
			expect(rect?.width).toBeGreaterThanOrEqual(44);
			expect(rect?.height).toBeGreaterThanOrEqual(44);
		}
		const pending = page.waitForEvent("download");
		await row.getByRole("link", { name: en ? /Download/ : /下載/ }).click();
		const download = await pending;
		const match = /^my-network-(\d{4}-\d{2})\.zip$/.exec(download.suggestedFilename());
		expect(match).toBeTruthy();
		const period = match?.[1];
		const date = new Date(`${period}-01T00:00:00Z`);
		const month = en
			? date.toLocaleDateString("en-US", { year: "numeric", month: "long", timeZone: "UTC" })
			: `${date.getUTCFullYear()} 年 ${date.getUTCMonth() + 1} 月`;
		await expect(row.locator("strong")).toContainText(month);
		await expect(row.getByRole("link")).toHaveAccessibleName(
			`${en ? "Download" : "下載"} ${month}`,
		);
		const data = await readFile(await download.path());
		expect(data.subarray(0, 4)).toEqual(Buffer.from([80, 75, 3, 4]));
		const digest = createHash("sha256").update(data).digest("hex");
		await expect(row.getByRole("figure")).toHaveAttribute("aria-label", `SHA-256 ${digest}`);
		await expect(row.getByRole("figure")).toHaveText(`SHA-256 ${digest.slice(0, 12)}`);
		const opener = row.getByRole("button");
		await opener.press("Enter");
		const dialog = page.getByRole("dialog");
		await expect(dialog).toContainText(
			en
				? `Delete the scheduled backup for ${month}? The file cannot be recovered.`
				: `刪除 ${month} 的定期備份？這個檔案無法復原。`,
		);
		await page.keyboard.press("Escape");
		await expect(opener).toBeFocused();
		await opener.press("Enter");
		await dialog.getByRole("button", { name: en ? "Delete" : "刪除", exact: true }).click();
		await expect(row).toHaveCount(0);
		await expect(
			panel.getByRole("heading", { name: en ? "Backups on this server" : "伺服器上的備份" }),
		).toBeFocused();

		// Reuse the verified download to exercise the list of months removed by retention.
		for (const period of ["2000-01", "2000-02", "2000-03", "2000-04"]) {
			const path = join(installation.dataDir, "backups", "scheduled", `my-network-${period}.zip`);
			await writeFile(path, data, { flag: "wx" });
			await writeFile(`${path}.sha256`, `${digest}\n`, { flag: "wx" });
		}
		await run.click();
		await expect(panel.getByRole("status")).toContainText(
			en
				? "Months removed: February 2000, January 2000"
				: "已刪除的月份：2000 年 2 月、2000 年 1 月",
		);
		await expect(row).toHaveCount(3);
		await expectNoHorizontalOverflow(page);
	});
}
