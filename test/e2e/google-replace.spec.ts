import type { Page } from "@playwright/test";
import { personDetailSchema } from "../../src/shared/model.ts";
import { person } from "../helpers/people.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({ google: true });

async function prepare({ api }: Installation, count: number) {
	async function add(latin: string) {
		const result = await api.post("/api/people", {
			data: { edit: person({ latin }, { note: latin }), baseUpdatedAt: null },
		});
		return personDetailSchema.parse(await result.json()).id;
	}
	const source = await add("Lunar Reed");
	if (count > 0) {
		const start = await api.post("/api/google/start", {
			data: { clientId: "browser-client", clientSecret: "browser-secret" },
		});
		await expect(start).toBeOK();
		await expect(await api.get((await start.json()).url)).toBeOK();
	}
	for (const latin of ["River", "Willow"].slice(0, count)) {
		const keeper = await add(latin);
		await expect(
			await api.post(`/api/people/${keeper}/merge`, { data: { mergedId: source } }),
		).toBeOK();
		await expect(await api.post("/api/google/send")).toBeOK();
		await expect
			.poll(async () => (await (await api.get("/api/google/status")).json()).active)
			.toBe(false);
		await expect(await api.post(`/api/people/${source}/unmerge`)).toBeOK();
	}
	return source;
}

for (const language of LANGUAGES) {
	const zh = language === "zh-TW";
	const settings = zh ? "設定 → Google 聯絡人" : "Settings → Google Contacts";
	const reason = zh
		? /已停止傳送到 Google：這位聯絡人與 Google 的同步紀錄已清除/
		: /Sending to Google stopped: this contact’s sync record with Google was cleared/;
	async function erase(page: Page, installation: Installation, count: number) {
		const id = await prepare(installation, count);
		await setUiLanguage(page, language);
		await page.goto(`/people/${id}`);
		const entries = await page.evaluate(() => history.length);
		await page.getByRole("button", { name: zh ? "更多操作" : "More actions" }).click();
		const label = zh ? "永久刪除聯絡人" : "Delete contact permanently";
		await page.getByRole("menuitem", { name: label }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("button", { name: label }).click();
		await dialog.getByRole("button", { name: zh ? "確認" : "Confirm", exact: true }).click();
		await expect(page).toHaveURL("/people");
		await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
		return { notice: page.getByRole("status").filter({ hasText: settings }), entries };
	}

	test(`a deletion without stops gives no Google notice in ${language}`, async ({
		page,
		installation,
	}) => {
		const { notice } = await erase(page, installation, 0);
		await expect(page.getByText(zh ? "尚無聯絡人" : "No contacts yet")).toBeVisible();
		await expect(notice).toHaveCount(0);
		await expect(page.getByRole("link", { name: settings })).toHaveCount(0);
	});

	test(`two stops can be dismissed in ${language}`, async ({ page, installation }) => {
		const { notice, entries } = await erase(page, installation, 2);
		await expect(notice).toContainText(
			zh
				? "已停止將 2 位聯絡人傳送到 Google"
				: "Sending to Google stopped for 2 contacts, because their Google copies",
		);
		await expectNoHorizontalOverflow(page);
		await notice.getByRole("button", { name: zh ? "關閉通知" : "Dismiss notice" }).click();
		await expect(notice).toHaveCount(0);
		await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
		// The deletion replaced the person page's history entry and the notice added none: Back cannot show it again.
		expect(await page.evaluate(() => history.length)).toBe(entries);
	});

	test(`one stop leads by keyboard to the cleared record and Send again in ${language}`, async ({
		page,
		installation,
	}) => {
		const { notice } = await erase(page, installation, 1);
		await expect(notice).toContainText(
			zh
				? "已停止將 1 位聯絡人傳送到 Google"
				: "Sending to Google stopped for 1 contact, because its Google copy",
		);
		await expect(notice).toHaveAttribute("aria-live", "polite");
		await expectNoHorizontalOverflow(page);
		const link = notice.getByRole("link", { name: settings });
		for (let i = 0; i < 10 && !(await link.evaluate((el) => el === document.activeElement)); i++)
			await page.keyboard.press("Tab");
		await expect(link).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL("/settings?section=google");
		const stopped = page.getByRole("list", { name: zh ? "已停止傳送 1 人" : "Stopped 1" });
		await expect(stopped.getByText(reason)).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await stopped.getByRole("link", { name: "River" }).click();
		await expect(page.getByText(reason)).toBeVisible();
		const again = zh ? "恢復傳送「River」" : "Send again for River";
		await expect(page.getByRole("button", { name: again })).toBeEnabled();
		await expectNoHorizontalOverflow(page);
		await page.goBack();
		await stopped.getByRole("button", { name: again }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toHaveAccessibleDescription(
			zh
				? /下次傳送時會在 Google 新增一筆聯絡人.*原本的聯絡人維持原狀/
				: /the next send makes a new Google contact.*old Google contact stays as it is/,
		);
		await expectNoHorizontalOverflow(page);
		await dialog.getByRole("button", { name: zh ? "恢復傳送" : "Send again", exact: true }).click();
		await expect(stopped).toHaveCount(0);
		await expect(
			page.getByText(zh ? "已停止傳送 0 人" : "Stopped 0", { exact: true }),
		).toBeVisible();
		await page.goBack();
		await expect(page).toHaveURL("/people");
		await expect(notice).toHaveCount(0);
	});
}
