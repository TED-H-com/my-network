import type { Locator } from "@playwright/test";
import { loginRequestSchema, setupRequestSchema } from "../../src/shared/api.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

interface Entry {
	field: Locator;
	valid: string;
	trim?: boolean;
}

async function checkLimits(action: Locator, path: string, en: boolean, entries: Entry[]) {
	const page = action.page();
	let requests = 0;
	page.on("request", (r) => {
		if (new URL(r.url()).pathname === path && r.method() !== "GET") requests++;
	});
	for (const { field, valid, trim } of entries) {
		const length = Array.from(valid).length;
		const value = trim ? `  ${valid}x  ` : `${valid}x`;
		await field.fill(value);
		expect(await field.inputValue()).toBe(value);
		expect(await field.getAttribute("aria-invalid")).toBe("true");
		await expect(field).toHaveAccessibleDescription(
			new RegExp(en ? `${length + 1} characters.*${length}` : `${length + 1} 個字元.*${length}`),
		);
	}
	await expectNoHorizontalOverflow(page);
	await expect(page.locator("body")).not.toContainText("PrivateTest");
	for (const { field, valid, trim } of entries) {
		expect(await action.isEnabled()).toBe(true);
		if (path === "/api/setup" || path === "/api/login") {
			// A native requestSubmit bypasses the submit button's click handler.
			await action.focus();
			await action.evaluate((el) => el.closest("form")?.requestSubmit());
			expect(requests).toBe(0);
			expect(await field.evaluate((el) => el === document.activeElement)).toBe(true);
		}
		await action.click();
		expect(await field.evaluate((el) => el === document.activeElement)).toBe(true);
		await field.fill(trim ? `  ${valid}  ` : valid);
		expect(await field.getAttribute("aria-invalid")).toBeNull();
		expect(requests).toBe(0);
	}
	const response = page.waitForResponse(
		(r) => new URL(r.url()).pathname === path && r.request().method() !== "GET",
	);
	await action.click();
	const result = await response;
	expect(requests).toBe(1);
	return result;
}

const secret = (n: number) => `${"PrivateTest".padEnd(n - 1, "s")}𠮷`;
const passphrase = ` ${secret(1998)} `;
for (const language of ["zh-TW", "en"] as const) {
	const en = language === "en";
	test.describe(language, () => {
		test.beforeEach(async ({ page }) => setUiLanguage(page, language));
		test.describe("Google", () => {
			test.use({ google: true });
			test(`Connect checks both credentials in ${language}`, async ({
				page,
				installation: _installation,
			}) => {
				await page.goto("/settings?section=google");
				const action = page.getByRole("button", {
					name: en ? "Connect Google" : "連結 Google",
					exact: true,
				});
				const result = await checkLimits(action, "/api/google/start", en, [
					{
						field: page.getByLabel(en ? "OAuth client ID" : "OAuth 用戶端 ID"),
						valid: "𠮷".repeat(1024),
						trim: true,
					},
					{
						field: page.getByLabel(en ? "OAuth client secret" : "OAuth 用戶端密鑰"),
						valid: secret(4096),
						trim: true,
					},
				]);
				expect(result.ok()).toBe(true);
			});
		});
		test(`LINE checks all channel fields in ${language}`, async ({
			page,
			installation: _installation,
		}) => {
			await page.goto("/settings?section=line");
			const panel = page.getByRole("region", { name: "LINE", exact: true });
			const action = panel.getByRole("button", { name: en ? "Save" : "儲存", exact: true });
			const digits = "1".repeat(32);
			const result = await checkLimits(action, "/api/settings/line", en, [
				{
					field: panel.getByLabel(en ? "Messaging API channel ID" : "訊息頻道 ID", { exact: true }),
					valid: digits,
				},
				{
					field: panel.getByLabel(en ? "Channel secret" : "頻道密鑰", { exact: true }),
					valid: secret(1024),
					trim: true,
				},
				{
					field: panel.getByLabel(en ? "LINE Login channel ID" : "LINE 登入頻道 ID", {
						exact: true,
					}),
					valid: digits,
				},
				{ field: panel.getByLabel("LIFF ID", { exact: true }), valid: `${digits}-Abcd1234` },
			]);
			expect(result.ok()).toBe(true);
		});
		test(`setup checks code and both passphrase entries in ${language}`, async ({ page }) => {
			await page.goto("/setup");
			const action = page.getByRole("button", {
				name: en ? "Finish setup and sign in" : "完成設定並登入",
			});
			const passwords = page.locator('input[type="password"]');
			const code = "𠮷".repeat(64);
			const result = await checkLimits(action, "/api/setup", en, [
				{ field: page.getByLabel(en ? "Setup code" : "設定碼"), valid: code, trim: true },
				{ field: passwords.first(), valid: passphrase },
				{ field: passwords.last(), valid: passphrase },
			]);
			expect(setupRequestSchema.parse(result.request().postDataJSON())).toEqual({
				code,
				passphrase,
			});
		});
		for (const supabase of [false, true]) {
			test(`${supabase ? "Supabase" : "local"} sign-in checks credentials in ${language}`, async ({
				page,
				installation,
			}) => {
				await installation.api.post("/api/logout");
				if (supabase)
					await page.route("**/api/session", async (route) => {
						const response = await route.fetch();
						await route.fulfill({
							response,
							json: { ...(await response.json()), loginMethod: "supabase" },
						});
					});
				await page.goto("/login");
				const action = page.getByRole("button", { name: en ? "Sign in" : "登入", exact: true });
				const email = `𠮷${"a".repeat(306)}@example.test`;
				const fields: Entry[] = [];
				if (supabase)
					fields.push({ field: page.getByLabel(en ? "Email" : "電子郵件"), valid: email });
				fields.push({ field: page.locator('input[type="password"]'), valid: passphrase });
				const result = await checkLimits(action, "/api/login", en, fields);
				expect(loginRequestSchema.parse(result.request().postDataJSON())).toEqual(
					supabase ? { email, passphrase } : { passphrase },
				);
			});
		}
	});
}

test.describe("editable AI settings", () => {
	test.use({
		serverEnv: {
			MYNETWORK_AI_PROVIDER: "",
			MYNETWORK_AI_MODEL: "",
			MYNETWORK_AI_API_KEY: "",
			MYNETWORK_AI_BASE_URL: "",
		},
	});
	test("model ID and key allow supplementary code points up to their own limits", async ({
		page,
		installation: _installation,
	}) => {
		await page.goto("/settings?section=ai");
		const section = page.getByRole("region", { name: "AI 名片辨識" });
		await section.getByLabel("服務供應商").selectOption("gemini");
		const model = "𠮷".repeat(200);
		const result = await checkLimits(
			section.getByRole("button", { name: "儲存", exact: true }),
			"/api/settings/ai",
			false,
			[
				{ field: section.getByLabel("模型", { exact: true }), valid: model, trim: true },
				{ field: section.getByLabel("API 金鑰", { exact: true }), valid: secret(500) },
			],
		);
		expect(result.ok()).toBe(true);
		expect(await result.json()).toMatchObject({ model });
	});
});
