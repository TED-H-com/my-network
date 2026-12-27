import type { APIRequestContext, Page } from "@playwright/test";
import { aiUsageSchema, tagListSchema } from "../../src/shared/api.ts";
import { personDetailSchema, tagSchema } from "../../src/shared/model.ts";
import { wangDaming } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function editTag(page: Page, api: APIRequestContext) {
	const tag = tagSchema.parse(
		await (
			await api.post("/api/tags", {
				data: { name: "Alpha", category: "custom" },
			})
		).json(),
	);
	await page.goto("/tags");
	await button(page, "編輯「Alpha」").click();
	const name = page.getByLabel("標籤名稱");
	await name.fill("Draft");
	return { tag, name, path: `/api/tags/${tag.id}` };
}

test("a tag draft survives a category move and deletion without locking other editors", async ({
	page,
	installation: { api },
}) => {
	await api.post("/api/tags", { data: { name: "Beta", category: "region" } });
	const { name, tag, path } = await editTag(page, api);
	expect(
		(await api.put(path, { data: { ...tag, base: tag, category: "industry" } })).ok(),
	).toBeTruthy();
	await expect(page.getByRole("alert")).toContainText("「Alpha」（產業）");
	await expect(name).toHaveValue("Draft");
	await expect(page.getByLabel("分類", { exact: true })).toHaveValue("custom");
	await name.fill("Second draft");
	expect((await api.delete(path)).ok()).toBeTruthy();
	await expect(page.getByRole("alert")).toContainText("已在別處刪除或合併");
	await expect(name).toHaveValue("Second draft");
	await expect(button(page, "新增標籤")).toBeEnabled();
	await button(page, "編輯「Beta」").click();
	await expect(page.getByLabel("標籤名稱").last()).toHaveValue("Second draft");
	await button(page, "取消").first().click();
	await button(page, "新增標籤").click();
	await button(page, "取消").first().click();
	await expect(name).toHaveValue("Second draft");
	await expectNoHorizontalOverflow(page);
	await button(page, "另存為新標籤").click();
	await expect(button(page, "編輯「Second draft」")).toBeEnabled();
	await expect(name).toHaveCount(0);
});

test("a live rename shows both versions until the owner explicitly loads the saved tag", async ({
	page,
	installation: { api },
}) => {
	const { name, tag, path } = await editTag(page, api);
	const remote = { name: "Remote", category: "industry" };
	expect((await api.put(path, { data: { ...remote, base: tag } })).ok()).toBeTruthy();
	await expect(button(page, "編輯「Remote」")).toBeVisible();
	await expect(page.getByRole("alert")).toContainText("「Remote」（產業）");
	await name.press("Enter");
	await expect(name).toHaveValue("Draft");
	await button(page, "載入已儲存的標籤").click();
	await expect(name).toHaveValue("Remote");
	await expect(page.getByLabel("分類", { exact: true })).toHaveValue("industry");
	await name.fill("Revised");
	await button(page, "儲存").click();
	await expect(button(page, "編輯「Revised」")).toBeEnabled();
});

test("a stale tag rename and a racing retry both require an explicit choice", async ({
	page,
	installation: { api },
}) => {
	// No live warning before the save. The refusal itself must recover the editor.
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	const { name, tag, path } = await editTag(page, api);
	const remote = { name: "Remote", category: "custom" };
	const moved = { ...remote, category: "industry" };
	const save = async (label: string, status: number) => {
		const result = page.waitForResponse(
			(r) => r.url().endsWith(path) && r.request().method() === "PUT",
		);
		await button(page, label).click();
		expect((await result).status()).toBe(status);
	};
	expect((await api.put(path, { data: { ...remote, base: tag } })).ok()).toBeTruthy();
	const refreshed = page.waitForResponse((r) => r.url().endsWith("/api/tags"));
	await save("儲存", 409);
	await refreshed;
	await expect(page.getByRole("alert")).toContainText("「Remote」（自訂）");
	await expect(name).toHaveValue("Draft");
	await expectNoHorizontalOverflow(page);
	// A second change since the warning must still be protected.
	expect((await api.put(path, { data: { ...moved, base: remote } })).ok()).toBeTruthy();
	await save("用草稿覆寫", 409);
	await expect(page.getByRole("alert")).toContainText("「Remote」（產業）");
	await expect(name).toHaveValue("Draft");
	const stored = tagListSchema.parse(await (await api.get("/api/tags")).json()).items;
	expect(stored.find((item) => item.id === tag.id)).toMatchObject(moved);
	await save("用草稿覆寫", 200);
	await expect(button(page, "編輯「Draft」")).toBeEnabled();
});

test("the refusal alone shows the saved tag when the tag list cannot refresh", async ({
	page,
	installation: { api },
}) => {
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	const { name, tag, path } = await editTag(page, api);
	const remote = { name: "Remote", category: "industry" };
	expect((await api.put(path, { data: { ...remote, base: tag } })).ok()).toBeTruthy();
	// Only the 409 body can tell the editor what is stored now.
	await page.route("**/api/tags", (route) =>
		route.request().method() === "GET" ? route.abort() : route.continue(),
	);
	const refusal = page.waitForResponse(
		(r) => r.url().endsWith(path) && r.request().method() === "PUT",
	);
	await button(page, "儲存").click();
	expect((await refusal).status()).toBe(409);
	await expect(page.getByRole("alert")).toContainText("「Remote」（產業）");
	await expect(name).toHaveValue("Draft");
	await expect(button(page, "用草稿覆寫")).toBeVisible();
});

test("a deletion discovered on save leaves the tag draft available to cancel", async ({
	page,
	installation: { api },
}) => {
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	const { name, path } = await editTag(page, api);
	expect((await api.delete(path)).ok()).toBeTruthy();
	await button(page, "儲存").click();
	await expect(page.getByRole("alert")).toContainText("已在別處刪除或合併");
	await expect(name).toHaveValue("Draft");
	await expect(button(page, "新增標籤")).toBeEnabled();
	await button(page, "取消").click();
	await expect(name).toHaveCount(0);
});

test("AI limits refresh untouched fields, show conflicting values and save the displayed limits", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/settings?section=ai&panel=usage");
	const calls = page.getByLabel("每月次數上限");
	const tokens = page.getByLabel("每月 Token 上限");
	const warning = page.getByLabel("提醒比例（%）");
	const path = "/api/settings/ai/limits";
	const update = async (monthlyCalls: number | null, warningPercent: number) => {
		expect(
			(await api.put(path, { data: { monthlyCalls, monthlyTokens: 456, warningPercent } })).ok(),
		).toBeTruthy();
	};
	await calls.fill("123");
	await update(null, 80);
	await expect(tokens).toHaveValue("456");
	await expect(calls).toHaveValue("123");
	await expect(calls).toBeFocused();
	await update(77, 90);
	await expect(warning).toHaveValue("90");
	await expect(calls).toHaveAccessibleDescription(/目前儲存的值為「77」/);
	await expect(calls).toHaveValue("123");
	await expectNoHorizontalOverflow(page);
	// The PUT reply must keep the saved input visible even if the next usage GET is slow.
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/settings/ai/usage", async (route) => {
		await gate;
		await route.continue();
	});
	const result = page.waitForResponse(
		(r) => r.url().endsWith(path) && r.request().method() === "PUT",
	);
	await button(page, "套用額度").click();
	expect((await result).ok()).toBeTruthy();
	const usage = aiUsageSchema.parse(await (await api.get("/api/settings/ai/usage")).json());
	expect(usage.limits).toEqual({ monthlyCalls: 123, monthlyTokens: 456, warningPercent: 90 });
	try {
		await expect(calls).toBeEnabled();
		await expect(button(page, "套用額度")).toBeDisabled();
		await expect(calls).toHaveValue("123");
	} finally {
		release();
	}
	await update(321, 50);
	await expect(calls).toHaveValue("321");
});

test("Review refreshes the headline after an organization rename", async ({
	page,
	installation: { api, mock },
}) => {
	const entry = personDetailSchema.parse(
		await (
			await api.post("/api/people", { data: { baseUpdatedAt: null, edit: wangDaming() } })
		).json(),
	);
	const org = entry.identities[0]?.organization;
	if (!org) throw new Error("seed");
	mock.control.enqueue({ value: { tags: [{ category: "industry", name: "光電" }] } });
	expect((await api.post(`/api/people/${entry.id}/tag-suggestions`)).ok()).toBeTruthy();
	await page.goto("/review");
	await expect(page.locator("main")).toContainText(org.name.local);
	expect(
		(
			await api.put(`/api/organizations/${org.id}`, {
				data: {
					name: { local: "新組織", latin: "" },
					kind: org.kind,
					note: "",
					website: "",
					baseUpdatedAt: null,
				},
			})
		).ok(),
	).toBeTruthy();
	await expect(page.locator("main")).toContainText("新組織");
});
