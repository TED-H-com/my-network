import { contact, person } from "../helpers/people.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { addPerson } from "./support/a11y-seed.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

for (const language of LANGUAGES) {
	test(`an open import report replaces a deleted contact link in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const en = language === "en";
		await setUiLanguage(page, language);
		await page.goto("/export");
		const chooser = page.waitForEvent("filechooser");
		await page.getByLabel(en ? "Choose vCard or CSV" : "選擇 vCard 或 CSV").press("Enter");
		await (await chooser).setFiles({
			name: "orbits.csv",
			mimeType: "text/csv",
			buffer: Buffer.from(
				"Name,Email\r\nOrchid Fiction,orchid@example.test\r\nFern Fiction,fern@example.test\r\n",
			),
		});
		const press = (name: string) => page.getByRole("button", { name, exact: true }).press("Enter");
		await press(en ? "Preview import" : "預覽匯入");
		await press(en ? "Apply import" : "確認匯入");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		const heading = page.getByRole("heading", {
			name: en ? "Import report" : "匯入結果",
			exact: true,
		});
		await expect(heading).toBeFocused();
		const first = page.getByRole("link", { name: /Orchid Fiction/ });
		const second = page.getByRole("link", { name: /Fern Fiction/ });
		await page.keyboard.press("Tab");
		await expect(first).toBeFocused();
		const href = await first.getAttribute("href");
		expect(href).toMatch(/^\/people\//);
		await heading.focus();
		expect((await api.delete(`/api${href}`)).status()).toBe(200);
		const deleted = en ? "Deleted later" : "之後已刪除";
		await expect(
			page.getByText(en ? "Created · #1 · Deleted later" : "已新增 · 第 1 筆 · 之後已刪除", {
				exact: true,
			}),
		).toBeVisible();
		await expect(first).toHaveCount(0);
		await expect(page.getByRole("link", { name: new RegExp(deleted) })).toHaveCount(0);
		await expect(page.locator(`a[href="${href}"],a[href="/people/null"]`)).toHaveCount(0);
		await page.keyboard.press("Tab");
		await expect(second).toBeFocused();
		expect((await second.boundingBox())?.height).toBeGreaterThanOrEqual(44);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(/\/people\//);
	});
}

test.describe("Google merge reports", () => {
	test.use({ google: true });
	for (const language of LANGUAGES) {
		test(`reads the saved report after a later deletion in ${language}`, async ({
			page,
			installation: { api, mock },
		}) => {
			const en = language === "en";
			await setUiLanguage(page, language);
			const email = "comet@example.test";
			const target = await addPerson(
				api,
				person({ latin: "Comet Fiction" }, { contacts: [contact("email", email)] }),
			);
			mock.control.google.edit("people/comet", {
				names: [{ givenName: "Comet", familyName: "Fiction" }],
				emailAddresses: [{ value: email }],
			});
			await page.goto("/settings?section=google");
			const panel = page.getByRole("region", {
				name: en ? "Google Contacts" : "Google 聯絡人",
				exact: true,
			});
			await panel.getByLabel(en ? "OAuth client ID" : "OAuth 用戶端 ID").fill("fictional-client");
			await panel
				.getByLabel(en ? "OAuth client secret" : "OAuth 用戶端密鑰")
				.fill("fictional-secret");
			const press = (name: string) =>
				page.getByRole("button", { name, exact: true }).press("Enter");
			await press(en ? "Connect Google" : "連結 Google");
			await press(en ? "Preview import" : "預覽匯入");
			await panel.locator('a[href="/export?import=google"]').press("Enter");
			const choice = page.getByRole("combobox", { name: /Comet/ });
			await expect(choice).toHaveValue("skip");
			await choice.press("End");
			await expect(choice).toHaveValue(target.id);
			// Let the worker finish, then delete before the tab reads its report.
			await page.route("**/api/google/import/jobs/*", async (route) => {
				const response = await route.fetch();
				if ((await response.json()).report) {
					expect((await api.delete(`/api/people/${target.id}`)).status()).toBe(200);
					await route.continue();
				} else await route.fulfill({ response });
			});
			await press(en ? "Apply import" : "確認匯入");
			await page
				.getByRole("dialog")
				.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
				.press("Enter");
			await expect(
				page.getByRole("heading", { name: en ? "Import report" : "匯入結果", exact: true }),
			).toBeFocused();
			await expect(
				page.getByText(en ? "Updated · #1 · Deleted later" : "已更新 · 第 1 筆 · 之後已刪除", {
					exact: true,
				}),
			).toBeVisible();
			await expect(page.locator('main a[href^="/people/"]')).toHaveCount(0);
			await expectNoHorizontalOverflow(page);
		});
	}
});
