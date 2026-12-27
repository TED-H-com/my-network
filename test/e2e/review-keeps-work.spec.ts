import type { APIRequestContext, Page } from "@playwright/test";
import { contact, person } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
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

	test(`another tab answers while correcting in ${language}`, async ({
		page,
		context,
		installation,
	}) => {
		const personId = await uncertainName(installation);
		await context.addInitScript(
			(value) => localStorage.setItem("my-network.language", value),
			language,
		);
		const other = await context.newPage();
		await Promise.all([page.goto("/review"), other.goto("/review")]);
		await button(page, en ? "Edit" : "修改內容").click();
		const field = page.getByRole("textbox", { name: en ? /Corrected value/ : /更正後的值/ });
		const value = "Corrected Name";
		await field.fill(value);
		await button(other, en ? "Looks right" : "內容正確").click();
		await expect(page.getByText(empty)).toBeVisible();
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
		await context.addInitScript(
			(value) => localStorage.setItem("my-network.language", value),
			language,
		);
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
		await expect(notice).toContainText(
			en
				? "The data changed. Check the latest version before trying again."
				: "資料已有變更，請先核對最新版本再試。",
		);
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
