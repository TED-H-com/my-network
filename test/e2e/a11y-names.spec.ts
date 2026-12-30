import { contact, person } from "../helpers/people.ts";
import { axLines, LANGUAGES, setUiLanguage, structure } from "./support/a11y.ts";
import { addPerson, dashboard, settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { uncertainName } from "./support/review.ts";

/** Names, roles, titles, language and headings, read from the computed accessibility tree. */

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

for (const language of LANGUAGES) {
	const en = language === "en";

	test(`the capture drop zone's accessible name contains its visible text in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await setUiLanguage(page, language);
		await page.goto("/capture");
		const zone = page.getByRole("button", { name: en ? "Card front" : "名片正面" });
		await expect(zone).toBeVisible();
		const visible = (await zone.innerText()).trim();
		expect(visible.length).toBeGreaterThan(0);
		await expect(zone).toHaveAccessibleName(new RegExp(escapeRegExp(visible)));
	});

	test(`<html lang> follows the UI language and every screen has its own title in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		await addPerson(api, person({ local: "測試標題甲", latin: "Test Title" }));
		await setUiLanguage(page, language);
		const titles = new Map<string, string>();
		for (const path of [
			"/",
			"/people",
			"/capture",
			"/cards",
			"/review",
			"/settings",
			"/export?import=wallet",
			"/settings?section=line",
			"/settings?section=about",
		]) {
			await page.goto(path);
			await settle(page);
			const found = await structure(page);
			expect(found.lang).toBe(en ? "en" : "zh-Hant-TW");
			const h1 = found.headings.find((heading) => heading.level === 1)?.name ?? "";
			expect(found.title).toContain(h1);
			if (path.startsWith("/settings?section=")) expect(found.title).toBe(titles.get("/settings"));
			else titles.set(path, found.title);
		}
		expect(new Set(titles.values()).size).toBe(titles.size);
	});
}

test("sign-in and first-run setup have titles that say which page they are", async ({
	page,
	server,
}) => {
	await page.goto("/setup");
	await expect(page.getByRole("heading", { level: 1, name: "第一次使用" })).toBeVisible();
	const setupTitle = await page.title();
	await page.getByText("EN", { exact: true }).click();
	await expect(page).toHaveTitle("First run — My Network");
	await expect(page.getByRole("radio", { name: "EN", exact: true }).locator("..")).toHaveAttribute(
		"lang",
		"en",
	);
	await page.getByText("中", { exact: true }).click();
	const response = await page.request.post("/api/setup", {
		headers: { Origin: server.url },
		data: { code: server.setupCode, passphrase: PASSPHRASE },
	});
	expect(response.status()).toBe(200);
	await page.context().clearCookies();
	await page.goto("/login");
	await expect(page.getByRole("heading", { level: 1, name: "登入" })).toBeVisible();
	const loginTitle = await page.title();
	expect({ setupTitle, loginTitle }).toEqual({
		setupTitle: expect.stringContaining("第一次使用"),
		loginTitle: expect.stringContaining("登入"),
	});
	await page.getByText("EN", { exact: true }).click();
	await expect(page).toHaveTitle("Sign in — My Network");
	await expect(page.getByRole("radio", { name: "中", exact: true }).locator("..")).toHaveAttribute(
		"lang",
		"zh-Hant-TW",
	);
});

test("the title distinguishes session expiry from a signed-out deep link", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/capture");
	await settle(page);
	await page.context().clearCookies();
	await page.getByRole("navigation").getByRole("link", { name: "聯絡人", exact: true }).click();
	await expect(page).toHaveTitle("請重新登入 — 我的人脈");
	await page.getByRole("main").getByText("EN", { exact: true }).click();
	await expect(page).toHaveTitle("Sign in again — My Network");
	await page.reload();
	await expect(page).toHaveTitle("Sign in — My Network");
});

test("empty states do not skip from the page h1 to an h3", async ({
	page,
	installation: _installation,
}) => {
	const skipped: string[] = [];
	for (const path of [
		"/review",
		"/people",
		"/organizations",
		"/tags",
		"/me",
		"/export?import=wallet",
		"/settings?section=about",
		"/no-such-page",
	]) {
		await page.goto(path);
		await settle(page);
		for (const problem of (await structure(page)).problems)
			if (problem.startsWith("skipped")) skipped.push(`${path}: ${problem}`);
	}
	expect(skipped).toEqual([]);
	await expect(page.getByRole("heading", { name: "找不到這個頁面" })).toHaveCount(1);
});

test("the desktop sidebar exposes one navigation landmark with a unique name", async ({
	page,
	installation: _installation,
}, info) => {
	test.skip(info.project.name === "phone", "The sidebar is the desktop layout");
	await page.goto("/");
	await settle(page);
	const named = (await axLines(page.locator("body")))
		.filter((line) => ["navigation", "complementary"].includes(line.role))
		.map((line) => `${line.role} "${line.name}"`);
	expect(new Set(named).size, named.join(", ")).toBe(named.length);
});

test("the tablet rail's language button has its visible text in its name in English", async ({
	page,
	installation: _installation,
}, info) => {
	test.skip(info.project.name === "phone", "The rail shows from 768 to 1023 px");
	await setUiLanguage(page, "en");
	await page.setViewportSize({ width: 800, height: 900 });
	await page.goto("/");
	await settle(page);
	const toggle = page.getByRole("button", { name: "Switch to Traditional Chinese" });
	await expect(toggle).toHaveText("中");
	await expect(toggle).toHaveAccessibleName(/中/);
	await expect(toggle.getByText("中")).toHaveAttribute("lang", "zh-Hant-TW");
	await toggle.click();
	const english = page.getByRole("button", { name: /EN.*切換為/ });
	await expect(english.getByText("EN")).toHaveAttribute("lang", "en");
});

test("the Review count shown in the desktop sidebar is part of the link's name", async ({
	page,
	installation: { api },
}, info) => {
	test.skip(info.project.name === "phone", "The sidebar is the desktop layout");
	const contacts = [contact("email", "count@example.test")];
	await addPerson(api, person({ local: "測試計數甲" }, { contacts }));
	await addPerson(api, person({ local: "測試計數乙" }, { contacts }));
	expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
	await expect.poll(async () => (await dashboard(api)).review.total).toBe(1);
	await page.goto("/people");
	await settle(page);
	const link = page.getByRole("complementary").getByRole("link", { name: /待確認/ });
	await expect(link).toHaveText(/待確認\s*1/);
	await expect(link).toHaveAccessibleName(/1/);
});

test("pending reviews are announced on More and counted in English navigation", async ({
	page,
	installation,
}, info) => {
	const phone = info.project.name === "phone";
	await setUiLanguage(page, "en");
	const nav = page.getByRole("navigation");
	await page.goto("/people");
	const control = phone
		? nav.getByRole("button", { name: /^More/ })
		: nav.getByRole("link", { name: /^Review/ });
	await expect(control).toHaveAccessibleName(phone ? "More" : "Review");
	await uncertainName(installation);
	await page.reload();
	await expect(control).toHaveAccessibleName(
		phone ? "More Items waiting for review" : "Review, 1 item",
	);
	if (!phone) {
		await uncertainName(installation, { local: "測試乙" });
		await page.reload();
		await expect(control).toHaveAccessibleName("Review, 2 items");
	}
});

test("Settings marks the language of both the radio labels and native options", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/settings?section=regionTitle");
	const main = page.getByRole("main");
	for (const [name, lang] of [
		["繁體中文", "zh-Hant-TW"],
		["English", "en"],
	] as const) {
		await expect(main.getByRole("option", { name })).toHaveAttribute("lang", lang);
		await expect(main.getByRole("radio", { name }).locator("..")).toHaveAttribute("lang", lang);
	}
});

test("language names written in the other language carry their own lang", async ({
	page,
	installation: _installation,
}, info) => {
	const found: Record<string, string> = {};
	for (const [language, name] of [
		["en", "繁體中文"],
		["zh-TW", "English"],
	] as const) {
		await setUiLanguage(page, language);
		// The phone shows the language names in Settings; the desktop sidebar shows them too.
		const phone = info.project.name === "phone";
		await page.goto(phone ? "/settings?section=regionTitle" : "/people");
		await settle(page);
		const option = (phone ? page.getByRole("main") : page).getByText(name, { exact: true }).first();
		await expect(option).toBeVisible();
		found[name] = await option.evaluate(
			(element) => element.closest("[lang]")?.getAttribute("lang") ?? "",
		);
	}
	expect(found).toEqual({
		繁體中文: expect.stringMatching(/^zh/),
		English: expect.stringMatching(/^en/),
	});
});
