import { personDetailSchema } from "../../src/shared/model.ts";
import { person } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({ google: true });
test("reviews just the conflicting Google field and a deleted contact in both languages", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const edit = person({ latin: "Local Contact", local: "測試聯絡人" });
	const first = personDetailSchema.parse(
		await (await api.post("/api/people", { data: { edit, baseUpdatedAt: null } })).json(),
	);
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await expect(section.getByLabel("授權重新導向 URI", { exact: true })).toHaveValue(
		`${installation.url}/api/google/callback`,
	);
	await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await expectNoHorizontalOverflow(page);
	await button("連結 Google").click();
	await expect(section.getByText("已連結", { exact: true })).toBeVisible();
	await button("立即傳送").click();
	await expect(section.getByText(/新增 1 · 更新 0/)).toBeVisible();
	const resource = [...mock.control.google.contacts.keys()][0];
	if (!resource) throw new Error("Expected a Google contact");
	mock.control.google.edit(resource, {
		biographies: [{ value: "Google edit" }],
		phoneNumbers: [{ value: "555-0111" }],
	});
	const response = await api.put(`/api/people/${first.id}`, {
		data: { edit: { ...edit, note: "My edit" }, baseUpdatedAt: first.updatedAt },
	});
	expect(response.status(), await response.text()).toBe(200);
	await button("立即傳送").click();
	await section.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	await expect(page.getByText("My edit", { exact: true })).toBeVisible();
	await expect(page.getByText("Google edit", { exact: true })).toBeVisible();
	await expect(page.locator("fieldset dt")).toHaveText(["備註", "備註"]);
	await expect(page.getByText("555-0111")).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(page.locator("fieldset dt")).toHaveText(["Notes", "Notes"]);
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "zh-TW"));
	await page.reload();
	await button("稍後決定").click();
	await expect(page.getByText("已保留在待確認清單中。")).toBeVisible();
	await button("傳送我的版本").click();
	await expect(button("傳送我的版本")).toHaveCount(0);
	expect(mock.control.google.contacts.get(resource)).toMatchObject({
		biographies: [{ value: "My edit" }],
		phoneNumbers: [{ value: "555-0111" }],
	});
	mock.control.google.deleteContact(resource);
	await page.goto("/settings?section=google");
	await button("立即傳送").click();
	await section.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	await expect(page.getByRole("heading", { name: "Google 聯絡人已刪除" })).toBeVisible();
	await expect(button("保留在這裡並停止傳送")).toBeVisible();
	await expect(button("下次傳送時重新建立")).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(page.getByRole("heading", { name: "Contact deleted in Google" })).toBeVisible();
	await expect(button("Keep here and stop sending")).toBeVisible();
	await expect(button("Create again at the next send")).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await button("Keep here and stop sending").click();
	await expect(button("Keep here and stop sending")).toHaveCount(0);
});

test("explains missing email access and confirms starting over with another account", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const google = mock.control.google;
	google.emailVerified = false;
	await api.post("/api/people", {
		data: { edit: person({ latin: "Selected" }), baseUpdatedAt: null },
	});
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	const button = (name: string) => section.getByRole("button", { name, exact: true });
	const connect = async () => {
		await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
		await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
		await button("連結 Google").click();
	};
	await connect();
	await expect(section.getByText(/資料存取權.*email/)).toBeVisible();
	google.emailVerified = true;
	await connect();
	await expect(section.getByText(google.email, { exact: true })).toBeVisible();
	await button("立即傳送").click();
	await expect(section.getByText(/新增 1 · 更新 0/)).toBeVisible();
	await button("中斷連結").click();
	google.email = "another-google-account-for-contacts@example.com";
	await button("連結 Google").click();
	await expect(section.getByText(google.email, { exact: true })).toBeVisible();
	await expect(section.getByText(/原本的聯絡人連結屬於 me@example.com/)).toBeVisible();
	await expect(button("立即傳送")).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
	const reset = "使用新帳戶重新開始";
	await button(reset).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText(/原帳戶的 Google 聯絡人會保留/)).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await dialog.getByRole("button", { name: "取消", exact: true }).click();
	await button(reset).click();
	await dialog.getByRole("button", { name: reset }).click();
	await button("立即傳送").click();
	await expect(section.getByText(/新增 1 · 更新 0/)).toBeVisible();
	expect(google.contacts.size).toBe(2);
});
