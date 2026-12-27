import type { Page } from "@playwright/test";
import { emptyExtraction } from "../../src/shared/extraction.ts";
import { renderTestCard } from "../helpers/images.ts";
import { person } from "../helpers/people.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const nameField = (page: Page) =>
	page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");

async function saveAndHoldReply(page: Page, path: string) {
	const { response, release } = await holdReply(page, path, button(page, "儲存"));
	return { href: `${path}/${(await response.json()).id}`, release };
}

async function startAnotherDraft(page: Page) {
	await page.locator('a[href="/people"]:visible').first().click();
	await button(page, "手動新增聯絡人").first().click();
	await nameField(page).fill("B");
}

async function checkDraft(page: Page, href: string) {
	const toast = page.getByRole("status").filter({ hasText: "已儲存" });
	const link = toast.getByRole("link");
	await expect(link).toHaveAttribute("href", href);
	await expect(page).toHaveURL("/people/new");
	await expect(nameField(page)).toHaveValue("B");
	return link;
}

test("a late create leaves the next contact draft and its history entry intact", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/people/new");
	await nameField(page).fill("A");
	const save = await saveAndHoldReply(page, "/people");
	await startAnotherDraft(page);
	const length = await page.evaluate(() => history.length);
	save.release();
	await checkDraft(page, save.href);
	expect(await page.evaluate(() => history.length)).toBe(length);
	expect((await (await api.get("/api/people")).json()).total).toBe(1);
	await page.goBack();
	await expect(page).toHaveURL("/people");
	await page.goForward();
	await expect(page).toHaveURL("/people/new");
});

test("a late organization save offers its detail without leaving the contact draft", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/organizations");
	await button(page, "新增組織").click();
	await page.getByRole("textbox", { name: "中文／原文" }).fill("First organization");
	const save = await saveAndHoldReply(page, "/organizations");
	await startAnotherDraft(page);
	save.release();
	const link = await checkDraft(page, save.href);
	await link.click();
	await expect(page).toHaveURL(save.href);
	await expect(page.getByText("First organization", { exact: true })).toBeVisible();
});

test("a late tag save links back in English and scrolls the new tag into view", async ({
	page,
	installation: { api },
}) => {
	for (let i = 0; i < 30; i++) {
		const tag = await api.post("/api/tags", { data: { name: `Group ${i}`, category: "industry" } });
		expect(tag.ok()).toBeTruthy();
	}
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	await page.goto("/tags");
	await button(page, "New tag").click();
	await page.getByLabel("Tag name").fill("Colleagues");
	const save = await holdReply(page, "/tags", button(page, "Save"));
	await page.locator('a[href="/people"]:visible').first().click();
	await expect(page).toHaveURL("/people");
	save.release();
	const toast = page.getByRole("status").filter({ hasText: "Saved" });
	const link = toast.getByRole("link", { name: "View saved changes" });
	await expect(link).toHaveAttribute("href", `/tags?id=${(await save.response.json()).id}`);
	await expect(page).toHaveURL("/people");
	await link.click();
	const row = page.locator('[aria-current="true"]');
	await expect(row).toContainText("Colleagues");
	await expect(row).toBeInViewport();
});

async function openCard(page: Page, { api, mock }: Installation) {
	const extraction = emptyExtraction();
	extraction.person.name.local = "方測試";
	mock.control.enqueue({ value: extraction });
	const upload = await api.post("/api/cards", {
		multipart: {
			front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
		},
	});
	const path = `/cards/${(await upload.json()).id}`;
	await page.goto(path);
	await expect(nameField(page)).toHaveValue("方測試");
	return path;
}

test("a late card draft save leaves the replacement screen in place", async ({
	page,
	installation,
}) => {
	const path = await openCard(page, installation);
	await nameField(page).fill("方明");
	await button(page, "返回").click();
	const save = await holdReply(page, `${path}/draft`, button(page, "儲存並離開"), "PUT");
	// The busy card guards pushes and Back. A route replacement can still leave the editor.
	await page.evaluate(() => history.replaceState(null, "", "/people"));
	await expect(page.getByRole("searchbox")).toBeVisible();
	save.release();
	const toast = page.getByRole("status").filter({ hasText: "已儲存" });
	await expect(toast).toBeVisible();
	await expect(page).toHaveURL("/people");
	await expect(toast.getByRole("link", { name: "查看儲存結果" })).toHaveAttribute("href", path);
});

test("a late confirmation links to the contact when live updates already closed the card preview", async ({
	page,
	installation,
}) => {
	const path = await openCard(page, installation);
	await button(page, "新聯絡人").click();
	await button(page, "確認名片").click();
	const save = await holdReply(page, `${path}/confirm`, button(page, "確認"));
	const { personId } = await save.response.json();
	await expect(button(page, "取消確認")).toBeVisible();
	save.release();
	const link = page.getByRole("status").getByRole("link", { name: "查看儲存結果" });
	await expect(link).toHaveAttribute("href", `/people/${personId}`);
	await expect(page).toHaveURL(path);
});

test.describe("Google authorization", () => {
	test.use({ google: true });

	test("leaving the section stops a late redirect even when the form stays mounted", async ({
		page,
		installation: _installation,
	}, info) => {
		test.skip(info.project.name !== "desktop");
		await page.goto("/settings?section=google");
		const section = page.getByRole("region", { name: "Google 聯絡人" });
		const id = section.getByLabel("OAuth 用戶端 ID");
		await id.fill("browser-client");
		await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
		const auth = await holdReply(page, "/google/start", button(page, "連結 Google"));
		await page.locator('a[href="/settings?section=ai"]').first().click();
		await expect(page).toHaveURL("/settings?section=ai");
		await expect(id).toBeDisabled();
		auth.release();
		await expect(id).toBeEnabled();
		await expect(id).toHaveValue("browser-client");
		await expect(page).toHaveURL("/settings?section=ai");
	});
});

test("a new first row keeps the desktop reminder and note until the contact leaves", async ({
	page,
	installation: { api },
}, info) => {
	test.skip(info.project.name !== "desktop");
	async function add(local: string) {
		const response = await api.post("/api/people", {
			data: { baseUpdatedAt: null, edit: person({ local, latin: "" }) },
		});
		expect(response.status()).toBe(201);
		return (await response.json()).id;
	}
	const beta = await add("Beta");
	await page.goto("/people");
	await button(page, "設定提醒").click();
	const dialog = page.getByRole("dialog");
	const note = dialog.getByLabel("下次聯絡事項");
	await note.fill("Personal note for Beta");
	await add("Alpha");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	await expect(list.getByRole("listitem").first()).toContainText("Alpha");
	await expect(dialog).toBeVisible();
	await expect(note).toHaveValue("Personal note for Beta");
	await expect(page.getByRole("heading", { name: "Beta" })).toBeVisible();
	await expect(list.locator('[aria-current="page"]')).toContainText("Beta");
	await expect(page).toHaveURL("/people");
	await page.keyboard.press("Escape");
	expect(
		(await api.delete(`/api/people/${beta}`, { data: { deleteCards: false } })).ok(),
	).toBeTruthy();
	await expect(page.getByRole("heading", { name: "Alpha" })).toBeVisible();
});
