import type { Page } from "@playwright/test";
import { cardDetailSchema, cardListSchema } from "../../src/shared/api.ts";
import { bilingual } from "../../src/shared/bilingual.ts";
import { type CardExtraction, emptyExtraction } from "../../src/shared/extraction.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { renderTestCard } from "../helpers/images.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectImagesLoaded, expectNoHorizontalOverflow } from "./support/layout.ts";

const mobile = "+1 202 555 0137";
function reading(org: string, uncertain = false): CardExtraction {
	return {
		...emptyExtraction(),
		person: { name: bilingual(uncertain ? "林測式" : "林測試", "Test Lin"), reading: "" },
		identities: [
			{
				organization: bilingual(org),
				organizationKind: "company",
				department: bilingual(),
				titles: [bilingual("主任")],
				contacts: [{ kind: "mobile", label: "", value: mobile, valueLatin: "", extension: "" }],
			},
		],
		uncertain: uncertain ? [{ path: "person.name.local", reason: "字跡模糊" }] : [],
	};
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const nameField = (page: Page) =>
	page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");
async function layout(page: Page) {
	await expectNoHorizontalOverflow(page);
	await expectImagesLoaded(page);
}
async function start(page: Page, both = false) {
	await page.goto("/capture");
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeVisible();
	const file = {
		name: "front.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Test Lin", mobile] }),
	};
	await page.locator("input[capture]").setInputFiles(file);
	await expect(page.getByRole("img", { name: "名片正面" })).toBeVisible();
	await layout(page);
	await button(page, "下一步").click();
	if (both) {
		await page.locator("input[type=file]:not([capture])").setInputFiles({
			...file,
			name: "back.jpg",
			buffer: await renderTestCard({ lines: ["Test Studio"] }),
		});
		await button(page, "下一步").click();
		await page
			.locator("input[type=file]:not([capture])")
			.setInputFiles("test/fixtures/faces/amelia-earhart-1.jpg");
		await expect(page.getByRole("img", { name: "拍下這個人" })).toBeVisible();
		await layout(page);
		await button(page, "下一步").click();
	} else {
		await button(page, "略過").click();
		await button(page, "略過").click();
	}
	await page.getByLabel("場合").fill("測試交流會");
	await button(page, "儲存").click();
}
async function confirmCard(page: Page) {
	await expect(page.getByRole("heading", { name: "確認前預覽" })).toBeVisible();
	await button(page, "確認名片").click();
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
}
async function list(installation: Installation) {
	return cardListSchema.parse(await (await installation.api.get("/api/cards")).json()).items;
}
test("capture both sides and a face, review, then add a second role by mobile", async ({
	page,
	installation,
}) => {
	installation.mock.control.enqueue({ value: reading("紙鳶測試社", true) });
	await start(page, true);
	await expect(button(page, "查看這張名片")).toBeEnabled();
	await page.goto("/cards");
	const tile = page.getByRole("link", { name: /林測式/ });
	await expect(tile).toBeVisible({ timeout: 20000 });
	await layout(page);
	await tile.click();
	await expect(page.getByRole("tab", { name: "名片背面" })).toBeVisible();
	await expect(page.getByRole("img", { name: "拍下這個人" })).toBeVisible();
	await expect(page.locator("#main-content").getByText("待確認", { exact: true })).toBeVisible();
	await expect(nameField(page)).toHaveValue("林測式");
	await layout(page);
	await nameField(page).fill("林測試");
	await button(page, "確認無誤").click();
	await button(page, "儲存草稿").click();
	await expect(button(page, "儲存草稿")).toBeDisabled();
	const [summary] = await list(installation);
	const card = cardDetailSchema.parse(
		await (await installation.api.get(`/api/cards/${summary?.id}`)).json(),
	);
	expect(card.images).toHaveLength(2);
	expect(card.photos).toHaveLength(1);
	expect(card.relationship.occasion).toBe("測試交流會");
	await expect
		.poll(
			async () =>
				cardDetailSchema.parse(
					await (await installation.api.get(`/api/cards/${summary?.id}`)).json(),
				).draft.uncertain,
		)
		.toEqual([]);
	const face = page.getByRole("checkbox", { name: /照片中的臉孔/ }).first();
	if (await face.count()) await face.check();
	await button(page, "新聯絡人").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
	const path = new URL(page.url()).pathname;
	installation.mock.control.enqueue({ value: reading("藍星測試社") });
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(page.getByText(/手機相同/)).toBeVisible({ timeout: 20000 });
	await page.getByRole("button", { name: /是這位：林測試/ }).click();
	await expect(page.getByText(/新增職務 藍星測試社/)).toBeVisible();
	const changed = await installation.api.post(`/api${path}/contacted`, {
		data: { date: "2026-01-02" },
	});
	expect(changed.ok()).toBe(true);
	await confirmCard(page);
	await expect(page.getByText(/聯絡人已變更/)).toBeVisible();
	await confirmCard(page);
	await expect(page).toHaveURL(path);
	const person = personDetailSchema.parse(await (await installation.api.get(`/api${path}`)).json());
	expect(person.identities).toHaveLength(2);
	expect(person.name.local).toBe("林測試");
});
test("failed reading allows manual entry and saving before leaving", async ({
	page,
	installation,
}) => {
	installation.mock.control.enqueue(...Array.from({ length: 8 }, () => ({ status: 400 })));
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(page.getByText("辨識失敗", { exact: true }).first()).toBeVisible({ timeout: 20000 });
	await nameField(page).fill("方測試");
	await button(page, "新增職務").click();
	await page
		.getByRole("group", { name: "組織名稱", exact: true })
		.getByLabel("中文／原文")
		.fill("測試學會");
	await button(page, "返回").click();
	await button(page, "儲存並離開").click();
	await page.getByRole("link", { name: /方測試/ }).click();
	await button(page, "新聯絡人").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
});
test("an aborted upload survives reload and reconnects once", async ({ page, installation }) => {
	let attempts = 0;
	await page.route("**/api/cards", (route) => {
		attempts++;
		return route.abort();
	});
	await start(page);
	await expect(page.getByText(/稍後自動重試/)).toBeVisible();
	const before = attempts;
	await page.reload();
	await expect(page.getByText("1 張名片等待上傳")).toBeVisible();
	await expect.poll(() => attempts).toBeGreaterThan(before);
	await page.unroute("**/api/cards");
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(page.getByText("名片已上傳", { exact: true })).toBeVisible();
	expect(await list(installation)).toHaveLength(1);
});

async function accept(page: Page) {
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
}

test("edit the outline, add and remove a back, restore and delete", async ({
	page,
	installation,
}) => {
	installation.mock.control.defaultValue = reading("測試連線社");
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(page.getByText("辨識完成")).toBeVisible({ timeout: 20000 });
	await page.setViewportSize({ width: 320, height: 800 });
	await layout(page);
	await button(page, "放大檢視").click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await layout(page);
	await page.keyboard.press("Escape");
	await button(page, "調整外框").click();
	const corner = page.getByRole("button", { name: "角點 1" });
	await corner.press("Shift+ArrowRight");
	await button(page, "向右旋轉 90 度").click();
	const response = page.waitForResponse((r) => r.url().endsWith("/sides/front/adjust"));
	await button(page, "套用調整").click();
	const adjusted = cardDetailSchema.parse(await (await response).json());
	expect(adjusted.images[0]?.rotation).toBe(90);
	expect(adjusted.images[0]?.quad?.[0].x).toBeGreaterThan(0);
	await expect(page.getByText("辨識完成")).toBeVisible();
	await page.getByRole("tab", { name: "名片背面" }).click();
	await page.locator("input[type=file]").setInputFiles({
		name: "second.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Test Lab"] }),
	});
	await accept(page);
	await expect(button(page, "移除背面")).toBeVisible();
	await expect(page.getByText("辨識完成")).toBeVisible();
	await button(page, "移除背面").click();
	await accept(page);
	await expect(page.getByRole("tab", { name: "名片正面" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(page.getByText("辨識完成")).toBeVisible();
	await page.getByLabel("場合").fill("第二場");
	await button(page, "儲存關係紀錄").click();
	await button(page, "封存名片").click();
	await accept(page);
	await button(page, "還原名片").click();
	await expect(nameField(page)).toHaveValue("林測試");
	await expect(page.getByLabel("場合")).toHaveValue("第二場");
	await button(page, "永久刪除名片").click();
	await accept(page);
	await expect(page).toHaveURL("/cards");
	await expect(page.getByText("這裡還沒有名片")).toBeVisible();
	await layout(page);
});

test("permanent rejection stays queued until retry, with batch fields carried forward", async ({
	page,
	installation,
}) => {
	await page.route("**/api/cards", (route) =>
		route.fulfill({
			status: 415,
			json: { error: { code: "unsupported_media", message: "Image rejected" } },
		}),
	);
	await start(page);
	await expect(page.getByText("Image rejected")).toBeVisible();
	await button(page, "繼續新增下一張").click();
	await page.locator("input[capture]").setInputFiles({
		name: "batch.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Batch"] }),
	});
	await button(page, "下一步").click();
	await button(page, "略過").click();
	await button(page, "略過").click();
	await expect(page.getByLabel("場合")).toHaveValue("測試交流會");
	await page.unroute("**/api/cards");
	await button(page, "重試").click();
	await expect(page.getByText("名片已上傳", { exact: true })).toBeVisible();
	expect(await list(installation)).toHaveLength(1);
});

test("read failed cards after checking the count, preserve concurrent edits, confirm self and detach", async ({
	page,
	installation,
}) => {
	installation.mock.control.enqueue(...Array.from({ length: 8 }, () => ({ status: 400 })));
	await start(page);
	await expect(button(page, "查看這張名片")).toBeEnabled();
	await page.goto("/cards");
	await page.getByRole("checkbox", { name: "包含先前辨識失敗的名片" }).check();
	installation.mock.control.reset();
	installation.mock.control.defaultValue = reading("測試社");
	await button(page, "辨識等待中的名片").click();
	await expect(page.getByRole("dialog")).toContainText("共 1 張名片");
	await accept(page);
	await page.getByRole("link", { name: /林測試/ }).click();
	await nameField(page).fill("本機修改");
	const path = new URL(page.url()).pathname;
	const card = cardDetailSchema.parse(await (await installation.api.get(`/api${path}`)).json());
	card.draft.person.name.local = "另一台修改";
	const res = await installation.api.put(`/api${path}/draft`, { data: { draft: card.draft } });
	expect(res.ok()).toBe(true);
	await expect(button(page, "載入最新版本")).toBeVisible();
	await expect(nameField(page)).toHaveValue("本機修改");
	await button(page, "載入最新版本").click();
	await accept(page);
	await expect(nameField(page)).toHaveValue("另一台修改");
	await button(page, "還原為辨識結果").click();
	await accept(page);
	await expect(nameField(page)).toHaveValue("林測試");
	await button(page, "這是我自己的名片").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
	const person = personDetailSchema.parse(
		await (await installation.api.get(`/api${new URL(page.url()).pathname}`)).json(),
	);
	expect(person.isSelf).toBe(true);
	await page.goto(path);
	await button(page, "取消確認").click();
	await accept(page);
	await expect(nameField(page)).toHaveValue("林測試");
});

test("search for an existing contact, edit the link and review title history", async ({
	page,
	installation,
}) => {
	const earlier = reading("測試學社");
	const newer = reading("測試學社");
	const title = newer.identities[0]?.titles[0];
	if (!title) throw new Error("Missing test title");
	title.local = "總監";
	installation.mock.control.enqueue({ value: earlier }, { value: newer });
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(nameField(page)).toHaveValue("林測試");
	await button(page, "新聯絡人").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
	const personPath = new URL(page.url()).pathname;
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(nameField(page)).toHaveValue("林測試");
	await button(page, "其他聯絡人…").click();
	const input = page.getByRole("searchbox");
	await input.fill("林測試");
	await input.press("Enter");
	await page
		.getByRole("button", { name: /是這位：林測試/ })
		.last()
		.click();
	const link = page.getByRole("combobox", { name: "連結至職務" });
	const initial = await link.inputValue();
	expect(initial).not.toBe("");
	await link.selectOption("");
	await expect(page.getByText(/新增職務 測試學社/)).toBeVisible();
	await link.selectOption(initial);
	await page.getByRole("combobox", { name: "職務歷程" }).selectOption({ label: "名片較新" });
	await expect(page.getByText(/改列為過去職稱/)).toBeVisible();
	await layout(page);
	await confirmCard(page);
	await expect(page).toHaveURL(personPath);
	const person = personDetailSchema.parse(
		await (await installation.api.get(`/api${personPath}`)).json(),
	);
	expect(person.identities).toHaveLength(1);
	expect(person.identities[0]?.titles.find((t) => t.title.local === "主任")?.isCurrent).toBe(false);
	expect(person.identities[0]?.titles.find((t) => t.title.local === "總監")?.isCurrent).toBe(true);
});
