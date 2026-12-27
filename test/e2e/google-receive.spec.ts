import { personDetailSchema } from "../../src/shared/model.ts";
import { person } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({ google: true });
test("receives linked changes in Settings and reviews them in both languages", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const first = personDetailSchema.parse(
		await (
			await api.post("/api/people", {
				data: { edit: person({ latin: "Taylor" }), baseUpdatedAt: null },
			})
		).json(),
	);
	await page.goto("/settings?section=google");
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await page.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await page.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await button("連結 Google").click();
	await button("立即傳送").click();
	await expect(page.getByText(/新增 1 · 更新 0/)).toBeVisible();
	const [resource] = mock.control.google.contacts.keys();
	if (!resource) throw new Error("Missing Google contact");
	const value = "taylor.long.address.for.mobile.layout@example.com";
	mock.control.google.edit(resource, {
		emailAddresses: [{ type: "home", value }],
		biographies: [{ value: "Remote notes" }],
	});
	mock.control.google.edit("people/c42", {});
	await button("立即接收").click();
	await expect(page.getByText("變更 1 · 刪除 0 · 失敗 0")).toBeVisible();
	await expect(page.getByText(/Google 中有 1 筆/)).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await page.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	await expect(page.getByRole("heading", { name: "Google 聯絡人有變更" })).toBeVisible();
	await expect(button("採用 Google 的變更")).toBeVisible();
	await expect(page.getByText("Remote notes", { exact: false })).toBeVisible();
	await expect(page.getByRole("link", { name: "手動編輯" })).toHaveAttribute(
		"href",
		`/people/${first.id}/edit`,
	);
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.goto("/settings?section=google");
	await expect(button("Receive now")).toBeVisible();
	await expect(page.getByText("Changed 1 · Deleted 0 · Failed 0")).toBeVisible();
	await page.getByRole("link", { name: /Review Google questions/ }).click();
	await expect(page.getByText(`Add ${value} to personal details.`)).toBeVisible();
	await expect(button("Keep mine")).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await button("Decide later").click();
	await expect(page.getByText("Kept in Review for later.")).toBeVisible();
	await button("Take Google’s changes").click();
	await expect(button("Keep mine")).toHaveCount(0);
	const after = personDetailSchema.parse(await (await api.get(`/api/people/${first.id}`)).json());
	expect(after.contacts).toMatchObject([{ value }]);
	expect(after.note).toBe("");
});
