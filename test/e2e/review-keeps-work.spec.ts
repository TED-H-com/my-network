import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { editFromDetail } from "../../src/shared/edit.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { contact, person } from "../helpers/people.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";
import { uncertainName } from "./support/review.ts";

// Playwright must see the answer request even if the worker would claim the page mid-test.
test.use({ serviceWorkers: "block" });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const confirm = (page: Page, name: string) =>
	page.getByRole("dialog").getByRole("button", { name, exact: true }).click();

async function scanPair(api: APIRequestContext, names: string[], email: string) {
	for (const local of names) {
		const edit = person({ local }, { contacts: [contact("email", email)] });
		expect((await api.post("/api/people", { data: { edit, baseUpdatedAt: null } })).status()).toBe(
			201,
		);
	}
	expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
	await expect
		.poll(async () => (await (await api.get("/api/dashboard")).json()).review.total)
		.toBe(1);
}

for (const language of ["zh-TW", "en"]) {
	const en = language === "en";
	const empty = en ? "Nothing to review" : "沒有待確認的項目";
	const merge = en ? "Merge" : "合併";
	const different = en ? "Different people" : "不是同一人";
	const ok = en ? "Confirm" : "確認";
	const dismiss = en ? "Dismiss notice" : "關閉通知";
	const edit = en ? "Edit" : "修改內容";
	const save = en ? "Save" : "儲存";
	const checked = en ? "Looks right" : "內容正確";
	const conflict = en
		? "The data changed. Check the latest version before trying again."
		: "資料已有變更，請先核對最新版本再試。";
	const unsaved = en ? "Your correction hasn’t been saved." : "你輸入的更正尚未儲存。";
	const unnamed = en ? "Unnamed" : "未命名";
	const setLanguage = (context: BrowserContext) =>
		context.addInitScript((value) => localStorage.setItem("my-network.language", value), language);
	const fieldSelector = (page: Page) =>
		page.getByRole("combobox", { name: en ? "Field to update" : "要修改的欄位" });

	async function typeCorrection(page: Page, value: string) {
		await setLanguage(page.context());
		await page.goto("/review");
		await button(page, edit).click();
		const field = page.getByRole("textbox", { name: en ? /Corrected value/ : /更正後的值/ });
		await field.fill(value);
		return field;
	}

	async function answerElsewhere(page: Page) {
		const other = await page.context().newPage();
		await other.goto("/review");
		await button(other, checked).click();
		await expect(page.getByText(empty)).toBeVisible();
	}

	async function refuseFirstAnswer(page: Page) {
		await setLanguage(page.context());
		await page.goto("/review");
		await page.route(
			"**/api/review/*/answer",
			(route) => route.fulfill({ status: 409, json: { error: { code: "conflict" } } }),
			{ times: 1 },
		);
		await button(page, checked).click();
		await expect(page.getByRole("article").getByRole("alert")).toContainText(conflict);
	}

	test(`signing back in restores the correction without a notice in ${language}`, async ({
		page,
		context,
		installation,
	}) => {
		await uncertainName(installation);
		const value = "Corrected Name";
		const field = await typeCorrection(page, value);
		await context.clearCookies();
		await button(page, save).click();
		await expect(page).toHaveURL("/login?next=%2Freview");
		await expect(field).toBeHidden();
		await page
			.getByRole("main")
			.getByLabel(en ? /^Passphrase/ : /^通行密語/)
			.fill(PASSPHRASE);
		await button(page, en ? "Sign in" : "登入").click();
		await expect(page).toHaveURL("/review");
		await expect(field).toBeVisible();
		await expect(field).toHaveValue(value);
		await expect(page.getByText(unsaved)).toHaveCount(0);
	});

	test(`switching fields discards the abandoned correction in ${language}`, async ({
		page,
		installation,
	}) => {
		await uncertainName(installation);
		const field = await typeCorrection(page, "Abandoned name");
		await fieldSelector(page).selectOption("person.nickname");
		await expect(field).toHaveValue("");
		await answerElsewhere(page);
		await expect(page.getByRole("alert")).toHaveCount(0);
	});

	test(`reloading a conflicting correction closes the stale editor in ${language}`, async ({
		page,
		installation,
	}) => {
		const id = await uncertainName(installation);
		const field = await typeCorrection(page, "Corrected Name");
		const { api } = installation;
		const path = `/api/people/${id}`;
		const current = personDetailSchema.parse(await (await api.get(path)).json());
		const changed = await api.put(path, {
			data: {
				baseUpdatedAt: current.updatedAt,
				edit: { ...editFromDetail(current), nickname: "New nickname" },
			},
		});
		expect(changed.status(), await changed.text()).toBe(200);
		await button(page, save).click();
		await expect(page.getByRole("alert")).toContainText(conflict);
		const reload = en ? "Reload latest" : "重新載入最新資料";
		await button(page, reload).click();
		await confirm(page, reload);
		await expect(field).toHaveCount(0);
		await expect(button(page, edit)).toBeEnabled();
		await expect(page.getByRole("alert")).toHaveCount(0);
		await button(page, edit).click();
		await fieldSelector(page).selectOption("person.nickname");
		await expect(field).toHaveValue("New nickname");
	});

	test(`a successful retry clears the earlier refusal in ${language}`, async ({
		page,
		installation,
	}) => {
		await uncertainName(installation);
		await refuseFirstAnswer(page);
		await button(page, checked).click();
		await expect(page.getByText(empty)).toBeVisible();
		await expect(page.getByRole("alert")).toHaveCount(0);
	});

	test(`a refused answer identifies an unnamed contact in ${language}`, async ({
		page,
		installation,
	}) => {
		await uncertainName(installation, { local: "" });
		await refuseFirstAnswer(page);
		await answerElsewhere(page);
		const notice = page.getByRole("alert");
		await expect(notice).toContainText(
			en ? `Could not submit your answer for ${unnamed}` : `未能送出「${unnamed}」的回答`,
		);
		await expect(notice).toContainText(conflict);
	});

	for (const nickname of ["", "Sunny"]) {
		test(`a kept correction shows the ${nickname ? "nickname" : "unnamed label"} in ${language}`, async ({
			page,
			installation,
		}) => {
			await uncertainName(installation, { local: "", nickname });
			const value = "Corrected Name";
			await typeCorrection(page, value);
			await answerElsewhere(page);
			const notice = page.getByRole("alert");
			await expect(notice).toContainText(value);
			await expect(notice).toContainText(
				`${nickname || unnamed} · ${en ? "Name · Local" : "姓名 · 原文"}`,
			);
		});
	}

	test(`another tab answers while correcting in ${language}`, async ({
		page,
		context,
		installation,
	}) => {
		const personId = await uncertainName(installation);
		const value = "Corrected Name";
		const field = await typeCorrection(page, value);
		await answerElsewhere(page);
		await expect(field).toHaveCount(0);
		const notice = page.getByRole("alert");
		await expect(notice).toContainText(en ? "answered in another window" : "已在其他視窗回答");
		await expect(notice).toContainText(value);
		const open = notice.getByRole("link", { name: en ? "Open contact" : "開啟聯絡人" });
		await expect(open).toHaveAttribute("href", `/people/${personId}`);
		await expectNoHorizontalOverflow(page);
		await page.bringToFront();
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await button(page, en ? "Copy" : "複製").click();
		await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(value);
		const contactTab = context.waitForEvent("page");
		await open.click();
		const contactPage = await contactTab;
		await expect(contactPage).toHaveURL(`/people/${personId}`);
		await contactPage.close();
		await expect(notice).toContainText(value);
		await button(page, dismiss).click();
		await expect(notice).toHaveCount(0);
		expect((await (await installation.api.get(`/api/people/${personId}`)).json()).name.local).toBe(
			"測式甲",
		);
	});

	test(`two conflicting Review answers in ${language}`, async ({
		page,
		context,
		installation: { api },
	}) => {
		await scanPair(api, ["Beta", "Gamma"], "same@example.test");
		await setLanguage(context);
		const other = await context.newPage();
		const path = "**/api/review/*/answer";
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(path, async (route) => {
			await hold;
			await route.continue();
		});
		await Promise.all([other.goto("/review"), page.goto("/review")]);
		const pending = page.waitForRequest(path);
		const result = page.waitForResponse(path);
		await button(page, merge).click();
		await confirm(page, merge);
		await pending;
		try {
			const first = other.waitForResponse(path);
			await button(other, different).click();
			await confirm(other, ok);
			expect((await first).status()).toBe(200);
			await expect(page.getByText(empty)).toBeVisible();
		} finally {
			release();
		}
		expect((await result).status()).toBe(409);
		const notice = page.getByRole("alert");
		await expect(notice).toContainText(conflict);
		await expect(notice).toContainText("Beta");
		await expect(notice).toContainText("Gamma");
		expect((await (await api.get("/api/people")).json()).total).toBe(2);
		await expectNoHorizontalOverflow(page);

		await scanPair(api, ["Delta", "Epsilon"], "another@example.test");
		await button(page, different).click();
		await confirm(page, ok);
		await expect(page.getByText(empty)).toBeVisible();
		await expect(notice).toContainText("Beta");
		await button(page, dismiss).click();
		await expect(notice).toHaveCount(0);
	});
}

test("filtering keeps a changed correction available for manual copy without claiming an answer", async ({
	page,
	installation,
}) => {
	await uncertainName(installation);
	await page.goto("/review");
	const filter = page.getByRole("combobox", { name: "問題類別" });
	const field = page.getByRole("textbox", { name: /更正後的值/ });
	await button(page, "修改內容").click();
	await field.fill("取消的更正");
	await button(page, "取消").click();
	await button(page, "修改內容").click();
	await field.fill("改過的內容");
	await field.fill("測式甲");
	await filter.selectOption("duplicate_person");
	await expect(page.getByText("沒有待確認的項目")).toBeVisible();
	const notice = page.getByRole("alert");
	await expect(notice).toHaveCount(0);

	await filter.selectOption("field_uncertain");
	await button(page, "修改內容").click();
	const value = "長".repeat(120);
	await field.fill(value);
	await filter.selectOption("duplicate_person");
	await expect(notice).toContainText(value);
	await filter.selectOption("field_uncertain");
	await expect(button(page, "修改內容")).toBeVisible();
	await expect(notice).not.toContainText("已在其他視窗回答");
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => {
		Object.defineProperty(navigator, "clipboard", { value: undefined });
	});
	await button(page, "複製").click();
	await expect(page.getByText("瀏覽器無法自動複製，請複製已選取的文字。")).toBeVisible();
	expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(value);
});
