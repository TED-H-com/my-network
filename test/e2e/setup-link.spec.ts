import type { Page } from "@playwright/test";
import { authEn, authZh } from "../../src/web/i18n/areas/auth.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

async function expectScrubbed(page: Page, code: string) {
	await expect(page).toHaveURL("/setup");
	await expect(page.locator("body")).not.toContainText(code);
	const stored = await page.evaluate(() =>
		JSON.stringify([history.state, localStorage, sessionStorage]),
	);
	expect(stored).not.toContain(code);
}

for (const language of LANGUAGES) {
	const auth = language === "en" ? authEn : authZh;
	const passwords = (page: Page) => page.locator('form input[type="password"]');
	const finish = (page: Page) => page.getByRole("button", { name: auth.finishSetup });

	async function openLink(page: Page, code: string) {
		await setUiLanguage(page, language);
		await page.goto(`/setup#code=${code}`);
		await expect(page.getByRole("heading", { name: auth.setupTitle })).toBeVisible();
		await expectScrubbed(page, code);
	}

	async function expectOnePassphrase(page: Page) {
		await expect(passwords(page)).toHaveCount(1);
		await expect(passwords(page)).toHaveAccessibleName(new RegExp(`^${auth.newPassphrase}`));
		await expect(passwords(page)).toHaveAttribute("autocomplete", "new-password");
	}

	async function expectLinked(page: Page) {
		await expect(page.getByLabel(auth.setupCode)).toHaveCount(0);
		await expectOnePassphrase(page);
	}

	async function expectManual(page: Page) {
		await expect(page.getByLabel(auth.setupCode)).toBeVisible();
		await expectOnePassphrase(page);
	}

	test(`the setup link lets the owner choose a passphrase once in ${language}`, async ({
		page,
		server,
	}) => {
		let firstSessionUrl: string | undefined;
		page.on("request", (request) => {
			if (new URL(request.url()).pathname === "/api/session") firstSessionUrl ??= page.url();
		});
		await openLink(page, server.setupCode);
		expect(firstSessionUrl).toBe(`${server.url}/setup`);
		await expectLinked(page);
		await expectNoHorizontalOverflow(page);
		await passwords(page).fill(PASSPHRASE);
		await finish(page).click();
		await expect(page.getByRole("navigation").first()).toBeVisible();
		expect(new URL(page.url()).hash).toBe("");
		expect(await (await page.request.get("/api/session")).json()).toMatchObject({
			authenticated: true,
			setupRequired: false,
		});
	});

	test(`a rejected setup link keeps the passphrase for manual setup in ${language}`, async ({
		page,
		server,
	}) => {
		const first = server.setupCode.startsWith("A") ? "B" : "A";
		const stale = first + server.setupCode.slice(1);
		await openLink(page, stale);
		await expectLinked(page);
		await passwords(page).fill(PASSPHRASE);
		const response = page.waitForResponse("**/api/setup");
		await finish(page).click();
		expect((await response).status()).toBe(401);
		await expect(page.getByText(auth.wrongSetupCode)).toBeVisible();
		await expectManual(page);
		await expectScrubbed(page, stale);
		await expect(passwords(page)).toHaveValue(PASSPHRASE);
		await page.getByLabel(auth.setupCode).fill(server.setupCode);
		await finish(page).click();
		await expect(page.getByRole("navigation").first()).toBeVisible();
	});

	test(`a malformed setup link opens manual setup in ${language}`, async ({ page, server }) => {
		await openLink(page, server.setupCode.slice(0, -1));
		await expectManual(page);
		await expect(page.getByLabel(auth.setupCode)).toHaveValue("");
	});

	test(`reloading an unused setup link requires manual setup in ${language}`, async ({
		page,
		server,
	}) => {
		await openLink(page, server.setupCode);
		await expectLinked(page);
		await page.reload();
		await expectManual(page);
		await expectScrubbed(page, server.setupCode);
		await expect(page.getByLabel(auth.setupCode)).toHaveValue("");
	});
}

test("opening a link in the current manual setup tab keeps the chosen password", async ({
	page,
	server,
}) => {
	await page.goto("/setup");
	const password = page.locator('input[type="password"]');
	await password.fill(PASSPHRASE);
	await page.evaluate((code) => {
		location.hash = `code=${code}`;
	}, server.setupCode);
	await expectScrubbed(page, server.setupCode);
	await expect(page.getByLabel(authZh.setupCode)).toHaveCount(0);
	await expect(password).toHaveValue(PASSPHRASE);
	await password.press("Enter");
	await expect(page.getByRole("navigation").first()).toBeVisible();
});
