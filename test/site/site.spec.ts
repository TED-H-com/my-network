import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";

import { serve } from "./server.ts";

// Server typechecking includes test/site but has no DOM library. Keep browser expressions in the page.
async function expectNoHorizontalOverflow(page: Page) {
	expect(
		await page.evaluate(
			"document.documentElement.scrollWidth - document.documentElement.clientWidth",
		),
	).toBeLessThanOrEqual(0);
}
async function expectImagesLoaded(page: Page) {
	await page.waitForFunction(
		"Array.from(document.images).every(img => img.complete && img.naturalWidth > 0)",
	);
}

let server: Awaited<ReturnType<typeof serve>>;
test.beforeAll(async () => {
	server = await serve();
});
test.afterAll(async () => {
	await server?.close();
});

for (const language of ["zh-TW", "en"]) {
	test(`${language} install deep link shows main setup and distinguishes the published release`, async ({
		page,
	}) => {
		const zh = language === "zh-TW";
		await page.goto(`${server.url}?lang=${language}#install`);
		await expect(page.locator("html")).toHaveAttribute("lang", language);
		const install = page.locator("#install");
		await expect(install.locator("h2")).toBeInViewport({ ratio: 1 });
		const steps = install.locator(".snippet code");
		await expect(steps).toHaveCount(3);
		await expect(steps.first()).toBeInViewport({ ratio: 1 });
		await expect(steps.first()).toHaveText(
			"git clone --branch main https://github.com/TED-H-com/my-network.git && cd my-network",
		);
		await expect(steps.nth(1)).toContainText("scripts/install.sh");
		await expect(steps.last()).toContainText(zh ? "私人設定連結" : "private setup link");
		const tips = install.locator(".notes");
		await expect(tips).toContainText(zh ? "手機掃描" : "scan the QR code");
		await expect(tips).toContainText("--setup-origin https://cards.example.net");
		await expect(tips).toContainText(zh ? "手動輸入設定碼" : "enter the setup code manually");
		await expect(tips).toContainText(zh ? "一次性設定碼" : "one-time setup code");
		await expect(install).toContainText(
			zh
				? "v0.2.0 已支援 Google 聯絡人同步與 AI 每月額度"
				: "v0.2.0 release includes Google Contacts sync and monthly AI limits",
		);
		await expect(page.locator('#home a[href*="/releases/tag/"]')).toHaveAttribute(
			"href",
			"https://github.com/TED-H-com/my-network/releases/tag/v0.2.0",
		);
		await expectNoHorizontalOverflow(page);
	});

	test(`${language} designer deep link opens at the card controls`, async ({ page }) => {
		await page.goto(`${server.url}?lang=${language}#designer`);
		await expect(page.locator("html")).toHaveAttribute("lang", language);
		const designer = page.locator("#designer");
		await expect(designer.locator("h2")).toBeInViewport({ ratio: 1 });
		await expect(
			designer.getByLabel(language === "en" ? "Person" : "聯絡人", { exact: true }),
		).toBeInViewport({ ratio: 1 });
	});

	test(`${language} navigation, screens and local card designer`, async ({
		page,
		context,
		isMobile,
	}) => {
		const zh = language === "zh-TW";
		const errors: string[] = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") errors.push(msg.text());
		});
		page.on("pageerror", (error) => errors.push(error.message));
		page.on("request", (req) => {
			if (!req.url().startsWith(server.url) && !req.url().startsWith("blob:"))
				errors.push(req.url());
		});
		await page.goto(`${server.url}?lang=${language}`);
		const html = page.locator("html");
		await expect(html).toHaveAttribute("lang", language);
		const heading = page.getByRole("heading", { level: 1 });
		await expect(heading).toContainText(zh ? "多重身分" : "Many roles");
		const title = await page.title();
		expect(
			await page.evaluate(
				"Array.from(document.links).filter(a => a.origin === location.origin && a.pathname === location.pathname && a.hash && !document.getElementById(a.hash.slice(1))).map(a => a.href)",
			),
		).toEqual([]);
		await expect(page.locator('a:not([href]), a[href=""]')).toHaveCount(0);
		const guide = zh ? "README.md#命令列" : "README.en.md#command-line";
		const readme = `https://github.com/TED-H-com/my-network/blob/main/${zh ? "README.md" : "README.en.md"}#`;
		const sections = zh
			? ["功能", "資料放在哪裡", "匯出與互通", "三步驟開始使用", "安全性"]
			: [
					"features",
					"where-your-data-lives",
					"exports-and-interoperability",
					"quickstart",
					"security",
				];
		for (const section of sections) {
			await expect(page.locator(`#screens a[href="${readme}${section}"]`)).toBeVisible();
		}
		const inputs = page.getByRole("link", {
			name: zh ? "匯入步驟與 LINE 設定" : "Import steps and LINE setup",
		});
		await expect(inputs).toBeVisible();
		await expect(inputs).toHaveAttribute(
			"href",
			readme +
				(zh ? "選用的輸入來源名片快手備份與-line" : "optional-inputs-名片快手-backups-and-line"),
		);
		const paragraph = page.locator("#exports p").filter({ has: inputs });
		await expect(paragraph).toContainText("名片快手");
		await expect(page.locator("#exports dt").filter({ hasText: "search_cards" })).toBeVisible();
		const privacy = page.locator("#privacy");
		await expect(privacy).toContainText(zh ? "ZIP 檔本身未加密" : "archive itself is unencrypted");
		await expect(privacy).toContainText(zh ? "清除署名紀錄" : "Clear saved signatures");
		await expect(privacy).toContainText(zh ? "超過約 500 字" : "more than about 500 characters");
		await expect(paragraph).toContainText(
			zh
				? "LINE 預設關閉，目前只用本機模擬器測試過"
				: "LINE is off by default and has been tested only with a local emulator",
		);
		await expect(page.locator('#exports .api a[href*="README"]')).toHaveAttribute(
			"href",
			readme + (zh ? "api-與-mcp" : "api-and-mcp"),
		);
		const install = page.locator("#install");
		const upgrade = install.getByRole("link", {
			name: zh ? "升級前的準備" : "Before upgrading",
		});
		expect(await upgrade.count()).toBe(1);
		await expect(upgrade).toBeVisible();
		await expect(upgrade).toHaveAttribute(
			"href",
			readme + (zh ? "升級前的準備" : "before-upgrading"),
		);
		await expect(
			install.getByRole("link", { name: zh ? "命令列指令與選項" : "Command-line guide" }),
		).toHaveAttribute("href", `https://github.com/TED-H-com/my-network/blob/main/${guide}`);
		if (isMobile) {
			const menu = page.getByRole("button", { name: zh ? "選單" : "Menu" });
			await menu.click();
			await expect(page.getByRole("navigation")).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(page.getByRole("navigation")).toBeHidden();
			await menu.click();
			await page
				.getByRole("navigation")
				.getByRole("link", { name: zh ? "畫面" : "Screens" })
				.click();
			await expect(page).toHaveURL(/#screens$/);
			await expect(page.getByRole("navigation")).toBeHidden();
		}
		await expect(page.getByText("get_ai_usage", { exact: true })).toBeVisible();
		await expect(page.locator("#performance tbody tr")).toHaveCount(19);
		const height = await page.evaluate<number>("document.documentElement.scrollHeight");
		for (let y = 0; y < height; y += (page.viewportSize()?.height ?? 844) * 0.75) {
			await page.evaluate(`window.scrollTo(0,${y})`);
			await expectNoHorizontalOverflow(page);
		}
		await expectImagesLoaded(page);
		const tabs = page.getByRole("tab");
		await expect(tabs).toHaveCount(10);
		await tabs.first().focus();
		for (let i = 0; i < 10; i++) {
			if (i) await page.keyboard.press("ArrowRight");
			await expect(tabs.nth(i)).toHaveAttribute("aria-selected", "true");
			const image = page.getByRole("tabpanel").getByRole("img");
			await image.scrollIntoViewIfNeeded();
			await expect(image).toHaveAttribute("src", new RegExp(`-${language}.webp$`));
			await expectImagesLoaded(page);
			await expectNoHorizontalOverflow(page);
		}
		await page.keyboard.press("Home");
		await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
		const preview = page.locator(".preview svg");
		const before = await preview.innerHTML();
		await page.getByText(zh ? "現代" : "Modern", { exact: true }).click();
		await expect.poll(() => preview.innerHTML()).not.toBe(before);
		const latin = page.getByLabel(zh ? "姓名 · 拉丁字母" : "Name · Latin", { exact: true });
		const payload = page.locator("#designer pre");
		await latin.fill("Nova Reefwind");
		await expect(payload).toContainText("Nova Reefwind");
		await expect(preview.locator('path[shape-rendering="crispEdges"]')).toHaveAttribute(
			"d",
			/^M.+Z$/,
		);
		for (const format of ["SVG", ".vcf"]) {
			const next = page.waitForEvent("download");
			await page.getByRole("button", { name: new RegExp(format) }).click();
			const data = await readFile(await (await next).path(), "utf8");
			expect(data).toContain(format === "SVG" ? "<svg" : "BEGIN:VCARD");
			if (format === ".vcf") expect(data).toBe(await payload.textContent());
		}
		await page.getByLabel(zh ? "身分" : "Role", { exact: true }).selectOption("2");
		await expect(payload).toContainText("mira.board@example.org");
		const person = page.getByLabel(zh ? "聯絡人" : "Person", { exact: true });
		await person.selectOption("1");
		await expect(payload).toContainText("Elio Fennwick");
		await person.selectOption("0");
		await expect(latin).toHaveValue("Nova Reefwind");
		await page.getByLabel(zh ? "尺寸" : "Card size", { exact: true }).selectOption("85x55");
		await expect(preview).toHaveAttribute("viewBox", "0 0 850 550");
		await page.getByRole("button", { name: /#11645f/ }).click();
		await expect(preview.locator('[fill="#11645f"]').first()).toBeVisible();
		await page.getByLabel(zh ? "自訂顏色" : "Custom color").fill("#224466");
		await expect(preview.locator('[fill="#224466"]').first()).toBeVisible();
		await page
			.getByLabel(zh ? "名片語言" : "Card language", { exact: true })
			.selectOption(zh ? "en" : "zh-TW");
		await expect(preview).toContainText(zh ? "Mobile" : "手機");
		await page.getByText(zh ? "拉丁字母" : "Latin", { exact: true }).click();
		await expect(preview).not.toContainText("沐知嶼");
		await expect(payload).toContainText("沐知嶼");
		await page.getByLabel(zh ? "地址 · 原文" : "Address · Local").fill("潮".repeat(600));
		await expect(page.locator("[data-qr]")).toHaveAttribute("data-qr", /reduced:.*address/);
		await expect(payload).not.toContainText("ADR;");
		await expectNoHorizontalOverflow(page);
		await page.getByLabel(zh ? "電子郵件" : "Email", { exact: true }).fill("x".repeat(1800));
		await expect(page.locator("[data-qr]")).toHaveAttribute("data-qr", "none");
		await expect(preview.locator("path")).toHaveCount(0);
		await expect(payload).toContainText("ADR;");
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		for (const snippet of await page.locator(".snippet").all()) {
			await snippet.getByRole("button").click();
			expect(await page.evaluate("navigator.clipboard.readText()")).toBe(
				await snippet.locator("code").textContent(),
			);
		}
		await context.setOffline(true);
		await page.getByRole("button", { name: zh ? "English" : "繁體中文", exact: true }).click();
		await expect(html).toHaveAttribute("lang", zh ? "en" : "zh-TW");
		await expect(heading).toContainText(zh ? "Many roles" : "多重身分");
		await expect(page).not.toHaveTitle(title);
		await expectImagesLoaded(page);
		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
	});
}
