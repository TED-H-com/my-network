import type { Page } from "@playwright/test";
import { cardCaptureResultSchema, cardDetailSchema } from "../../src/shared/api.ts";
import { emptyRelationship } from "../../src/shared/confirm.ts";
import { draft } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { person } from "../helpers/people.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { addPerson, draftCard } from "./support/a11y-seed.ts";
import { selectBatch } from "./support/capture.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow, expectTouchTarget } from "./support/layout.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const guide = "Test Guide";

async function meeting(page: Page, en = false) {
	await page.goto("/capture");
	await page.locator("input[capture]").setInputFiles({
		name: "front.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard(),
	});
	await button(page, en ? "Next" : "下一步").click();
	await button(page, en ? "Skip" : "略過").click();
	await button(page, en ? "Skip" : "略過").click();
}

for (const language of ["zh-TW", "en"] as const) {
	const en = language === "en";
	const link = en ? "Link a contact" : "連結聯絡人";
	const unlink = en ? "Unlink Test Guide" : "取消連結 Test Guide";
	const pick = en ? "Choose Test Guide" : "是這位：Test Guide";
	const label = en ? "Introduced by" : "介紹人";
	const empty = en ? "No contacts found" : "找不到聯絡人";
	const save = en ? "Save how you met" : "儲存認識經過";

	test(`keyboard links and unlinks during capture and opens the linked card in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const { id } = await addPerson(api, person({ latin: guide }));
		await setUiLanguage(page, language);
		const detailRequests: string[] = [];
		page.on("request", (request) => {
			if (request.url().endsWith(`/api/people/${id}`)) detailRequests.push(request.url());
		});
		await meeting(page, en);
		const opener = button(page, link);
		const field = page.getByRole("textbox", { name: label, exact: true });
		const search = page.getByRole("searchbox");
		const contact = page.getByRole("link", { name: guide, exact: true });
		const key = (value: string) => page.keyboard.press(value);
		await field.focus();
		await key("Tab");
		await expect(opener).toBeFocused();
		await expect(opener).toHaveAttribute("aria-expanded", "false");
		await key("Enter");
		await expect(opener).toHaveAttribute("aria-expanded", "true");
		await key("Enter");
		await expect(search).toHaveCount(0);
		await expect(opener).toBeFocused();
		await key("Enter");
		await key("Tab");
		await expect(search).toBeFocused();
		await page.keyboard.type("Missing");
		await expect(page.getByText(empty)).toBeVisible();
		await expect(button(page, en ? "New contact" : "新聯絡人")).toHaveCount(0);
		await key("Escape");
		await expect(search).toHaveCount(0);
		await expect(opener).toBeFocused();
		for (let attempt = 0; attempt < 2; attempt++) {
			await key("Enter");
			await expect(button(page, pick)).toBeVisible();
			await expectNoHorizontalOverflow(page);
			await key("Tab");
			await key("Tab");
			await expect(button(page, pick)).toBeFocused();
			await key("Enter");
			await expect(search).toHaveCount(0);
			await expect(button(page, unlink)).toBeFocused();
			await expect(button(page, unlink)).toHaveText(en ? "Unlink" : "取消連結");
			await expect(field).toHaveValue(guide);
			await expect(contact).toHaveAttribute("href", `/people/${id}`);
			await expect(contact.locator("..")).toHaveText(
				en ? "Introduced by Test Guide" : "介紹人：Test Guide",
			);
			if (attempt === 0) {
				await key("Enter");
				await expect(opener).toBeFocused();
				await expect(field).toHaveValue(guide);
				await expect(contact).toHaveCount(0);
			}
		}
		await field.fill("My guide");
		await button(page, en ? "Previous" : "上一步").click();
		await button(page, en ? "Skip" : "略過").click();
		await expect(contact).toBeVisible();
		expect(detailRequests).toEqual([]);
		await button(page, en ? "Save" : "儲存").click();
		await button(page, en ? "View this card" : "查看這張名片").click();
		await expect(page).toHaveURL(/\/cards\//);
		await expect(contact).toHaveAttribute("href", `/people/${id}`);
		await expect(field).toHaveValue("My guide");
		await expectNoHorizontalOverflow(page);
	});

	test(`a short introducer name has a full touch target in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		await addPerson(api, person({ local: "甲" }));
		await setUiLanguage(page, language);
		await meeting(page, en);
		await button(page, link).click();
		await button(page, en ? "Choose 甲" : "是這位：甲").click();
		await expectTouchTarget(page.getByRole("link", { name: "甲", exact: true }));
	});

	test(`a pick replaces an introducer text of only spaces in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		await addPerson(api, person({ latin: guide }));
		await setUiLanguage(page, language);
		await meeting(page, en);
		const field = page.getByRole("textbox", { name: label, exact: true });
		await field.focus();
		await page.keyboard.type("   ");
		await page.keyboard.press("Tab");
		await expect(button(page, link)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(button(page, pick)).toBeVisible();
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await expect(button(page, pick)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(button(page, unlink)).toBeFocused();
		await expect(field).toHaveValue(guide);
	});

	test(`detail excludes the holder and saves both link and unlink in ${language}`, async ({
		page,
		installation,
	}) => {
		const { api } = installation;
		const holder = await addPerson(api, person({ latin: "First Holder" }));
		const { id } = await addPerson(api, person({ latin: guide }));
		const path = `/cards/${await draftCard(installation)}`;
		const confirmed = await api.post(`/api${path}/confirm`, {
			data: {
				draft: draft(holder.name, []),
				personId: holder.id,
				baseUpdatedAt: holder.updatedAt,
				isSelf: false,
				relationship: emptyRelationship(),
				faceIds: [],
			},
		});
		expect(confirmed.status(), await confirmed.text()).toBe(200);
		await setUiLanguage(page, language);
		await page.goto(path);
		const field = page.getByRole("textbox", { name: label, exact: true });
		const contact = page.getByRole("link", { name: guide, exact: true });
		await field.fill("Workshop host");
		// Ask the real list endpoint for one result per page so the holder fills page one.
		await page.route(/\/api\/people(?:\?.*)?$/, (route) => {
			const url = new URL(route.request().url());
			url.searchParams.set("limit", "1");
			return route.continue({ url: url.href });
		});
		await button(page, link).click();
		const more = button(page, en ? "Load more" : "載入更多");
		await expect(more).toBeVisible();
		await expect(page.getByText(empty)).toHaveCount(0);
		await expect(button(page, pick)).toHaveCount(0);
		await more.click();
		await expect(button(page, pick)).toBeVisible();
		await expect(button(page, en ? "Choose First Holder" : "是這位：First Holder")).toHaveCount(0);
		const search = page.getByRole("searchbox");
		await search.fill("Holder");
		await expect(page.getByText(empty)).toBeVisible();
		await search.fill("Guide");
		await button(page, pick).click();
		await expect(button(page, unlink)).toBeFocused();
		await expect(contact).toHaveAttribute("href", `/people/${id}`);
		await expect(field).toHaveValue("Workshop host");
		const endpoint = `**/api${path}/relationship`;
		await page.route(
			endpoint,
			(route) =>
				route.continue({
					postData: JSON.stringify({
						...route.request().postDataJSON(),
						introducerPersonId: holder.id,
					}),
				}),
			{ times: 1 },
		);
		const refused = page.waitForResponse(endpoint);
		await button(page, save).click();
		expect((await refused).status()).toBe(400);
		await expect(
			page.getByText(en ? /Some of the submitted data is invalid/ : /送出的資料有誤/).first(),
		).toBeVisible();
		async function saveAndReload() {
			const response = page.waitForResponse(endpoint);
			await button(page, save).click();
			expect((await response).status()).toBe(200);
			await expect(button(page, save)).toBeDisabled();
			await page.reload();
		}
		await saveAndReload();
		await expect(contact).toHaveAttribute("href", `/people/${id}`);
		await expect(field).toHaveValue("Workshop host");
		await expectNoHorizontalOverflow(page);
		await button(page, unlink).click();
		await expect(button(page, link)).toBeFocused();
		await expect(contact).toHaveCount(0);
		await expect(field).toHaveValue("Workshop host");
		await saveAndReload();
		await expect(field).toHaveValue("Workshop host");
		await expect(button(page, link)).toBeVisible();
		await expect(contact).toHaveCount(0);
	});
}

test("offline capture drains the queue after permanent deletion of the introducer", async ({
	page,
	context,
	installation: { api },
}) => {
	const { id } = await addPerson(api, person({ latin: guide }));
	await meeting(page);
	await button(page, "連結聯絡人").click();
	await button(page, "是這位：Test Guide").click();
	await context.setOffline(true);
	await button(page, "儲存").click();
	const queue = page.getByRole("list", { name: "上傳佇列" });
	await expect(queue.getByRole("listitem")).toHaveText("front.jpg · 等待上傳");
	expect((await api.delete(`/api/people/${id}`, { data: { deleteCards: false } })).status()).toBe(
		204,
	);
	const response = page.waitForResponse(
		(r) => r.request().method() === "POST" && r.url().endsWith("/api/cards"),
	);
	await context.setOffline(false);
	const uploaded = await response;
	expect(uploaded.status()).toBe(201);
	const card = cardCaptureResultSchema.parse(await uploaded.json());
	expect(card.introducerCleared).toBe(true);
	await expect(queue).toHaveCount(0);
	expect(
		cardDetailSchema.parse(await (await api.get(`/api/cards/${card.id}`)).json()),
	).toMatchObject({
		introducer: null,
		relationship: { introducerText: guide, introducerPersonId: null },
	});
	await button(page, "查看這張名片").click();
	await expect(page.getByLabel("介紹人", { exact: true })).toHaveValue(guide);
	await expect(button(page, "連結聯絡人")).toBeVisible();
});

test("long names wrap and stay editable at and over the introducer limit", async ({
	page,
	installation: { api },
}) => {
	const name = "A".repeat(201);
	await addPerson(api, person({ latin: name }));
	await meeting(page);
	await button(page, "連結聯絡人").click();
	const pick = button(page, `是這位：${name}`);
	await expect(pick).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await pick.click();
	const field = page.getByLabel("介紹人", { exact: true });
	await expect(field).toHaveValue(name);
	await expect(field).toHaveAccessibleDescription("已輸入 201 個字元，最多 200 個字元。");
	await button(page, "儲存").click();
	await expect(field).toBeFocused();
	await expectNoHorizontalOverflow(page);
	await field.fill(name.slice(1));
	await expect(field).not.toHaveAttribute("aria-invalid", "true");
	await expect(button(page, "儲存")).toBeEnabled();
});

test("batch review omits the introducer control", async ({ page, installation: _installation }) => {
	await page.goto("/capture");
	await button(page, "連續拍攝").click();
	await expect(page.getByLabel("場合")).toBeVisible();
	await expect(button(page, "連結聯絡人")).toHaveCount(0);
	await expect(page.getByLabel("介紹人")).toHaveCount(0);
	await page.reload();
	await selectBatch(page, 2);
	await expect(button(page, "新增 2 張名片")).toBeVisible();
	await expect(page.getByLabel("場合")).toBeVisible();
	await expect(button(page, "連結聯絡人")).toHaveCount(0);
	await expect(page.getByLabel("介紹人")).toHaveCount(0);
});

test("Match search keeps the new contact action and previews a chosen contact", async ({
	page,
	installation,
}) => {
	await addPerson(installation.api, person({ latin: guide }));
	await page.goto(`/cards/${await draftCard(installation)}`);
	await button(page, "其他聯絡人…").click();
	const input = page.getByRole("searchbox");
	await input.fill("Missing");
	await expect(page.getByText("找不到聯絡人")).toBeVisible();
	await expect(button(page, "新聯絡人")).toHaveCount(2);
	await input.fill("Guide");
	await button(page, "是這位：Test Guide").click();
	await expect(page.getByRole("heading", { name: "確認前預覽" })).toBeVisible();
	await expect(input).toHaveCount(0);
});
