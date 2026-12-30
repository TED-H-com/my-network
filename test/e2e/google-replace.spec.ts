import type { APIRequestContext, Page } from "@playwright/test";
import { personDetailSchema } from "../../src/shared/model.ts";
import { person } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({ google: true });
const words = [
	[
		"「{name}」在 Google 的聯絡人需要你決定",
		"「我的人脈」已沒有這位聯絡人上次與 Google 同步的紀錄（例如曾與它合併的聯絡人已被永久刪除）。在你決定之前，這位聯絡人不會與 Google 同步。",
		"以這裡的資料取代 Google 的內容",
		"Google 中這筆聯絡人由「我的人脈」管理的欄位（姓名、暱稱、公司與職稱、電話、電子郵件、網址、地址、備註、標籤）會改成這裡目前的內容；只在 Google 修改過的內容會被覆蓋。",
		"停止同步這位聯絡人",
		"Google 中的內容維持原狀，之後可在「設定 → Google 聯絡人」重新傳送。",
	],
	[
		"The Google contact for {name} needs your decision",
		"My Network no longer has a record of the last sync for this contact (for example, because a contact that was once merged with it was permanently deleted). This contact will not sync with Google until you decide.",
		"Replace Google’s copy with the details here",
		"The fields My Network manages in this Google contact (name, nickname, company and title, phones, emails, websites, addresses, note, labels) change to what is stored here now. Edits made only in Google are overwritten.",
		"Stop syncing this contact",
		"Google’s copy stays as it is. You can send it again later from Settings → Google Contacts.",
	],
] as const;

async function openReplacements(page: Page, api: APIRequestContext) {
	async function add(latin: string, nickname = "") {
		const response = await api.post("/api/people", {
			data: { edit: person({ latin }, { nickname }), baseUpdatedAt: null },
		});
		return personDetailSchema.parse(await response.json()).id;
	}
	const keepers = [await add("Alex"), await add("Taylor")];
	const merges = [];
	for (const keeper of keepers) {
		const source = await add(`Robin${keeper.slice(-4)}`, "OceanFinch");
		const result = await api.post(`/api/people/${keeper}/merge`, { data: { mergedId: source } });
		expect(result.ok()).toBe(true);
		merges.push({ source, mergeId: (await result.json()).mergeId });
	}
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await section.getByRole("button", { name: "連結 Google", exact: true }).click();
	await section.getByRole("button", { name: "立即傳送" }).click();
	await expect(section.getByText(/新增 2 · 更新 0/)).toBeVisible();
	for (const { source, mergeId } of merges) {
		expect((await api.post(`/api/people/${source}/unmerge`, { data: { mergeId } })).ok()).toBe(
			true,
		);
		expect((await api.delete(`/api/people/${source}`)).status()).toBe(204);
	}
	await page.goto("/review?kind=google_replace");
}

test("explains both choices in both languages and advances focus after Replace and Stop", async ({
	installation: { api, mock },
	page,
}) => {
	await openReplacements(page, api);
	const cards = page.getByRole("article");
	const marked = () =>
		[...mock.control.google.contacts.values()].filter((row) =>
			JSON.stringify(row).includes("OceanFinch"),
		).length;
	expect(marked()).toBe(2);
	for (const [title, body, replace, hint, stop, stopHint] of words) {
		await expect(cards).toHaveCount(2);
		for (const name of ["Alex", "Taylor"]) {
			const card = cards.filter({ hasText: title.replace("{name}", name) });
			await expect(card.getByRole("heading")).toHaveText(title.replace("{name}", name));
			for (const text of [body, hint, stopHint])
				await expect(card.getByText(text, { exact: true })).toBeVisible();
			await expect(card.getByRole("button")).toHaveText([replace, stop]);
		}
		await expectNoHorizontalOverflow(page);
		if (title.startsWith("「")) {
			await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
			await page.reload();
		}
	}
	await cards.first().getByRole("button", { name: words[1][2] }).press("Enter");
	await expect(cards).toHaveCount(1);
	await expect(cards.getByRole("heading")).toBeFocused();
	expect(marked()).toBe(1);
	await cards.getByRole("button", { name: words[1][4] }).press("Enter");
	await expect(page.getByRole("heading", { name: "Nothing to review" })).toBeFocused();
	expect(marked()).toBe(1);
});

test("Send again explains in both languages that Review must decide before sending", async ({
	installation: { api },
	page,
}) => {
	await openReplacements(page, api);
	const alex = page.getByRole("article").filter({ hasText: "Alex" });
	for (const [language, label, confirm, message, choice] of [
		[
			"zh-TW",
			"恢復傳送「Alex」",
			"恢復傳送",
			"Google 仍有這位聯絡人。恢復傳送後，「待確認」會再問一次：要以這裡的資料取代 Google 的內容，還是停止同步。在你決定之前不會傳送。",
			words[0],
		],
		[
			"en",
			"Send again for Alex",
			"Send again",
			"Google still has this contact. After sending resumes, Review asks again whether to replace Google’s copy with the details here or to stop syncing. Nothing is sent until you decide.",
			words[1],
		],
	] as const) {
		await page.evaluate((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.reload();
		await alex.getByRole("button", { name: choice[4] }).click();
		await expect(alex).toHaveCount(0);
		await page.goto("/settings?section=google");
		const again = page.getByRole("button", { name: label, exact: true });
		await again.click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByText(message, { exact: true })).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await dialog.getByRole("button", { name: confirm, exact: true }).click();
		await expect(again).toHaveCount(0);
		await page.goto("/review?kind=google_replace");
		await expect(alex.getByRole("button", { name: choice[2] })).toBeVisible();
		await expectNoHorizontalOverflow(page);
	}
});
