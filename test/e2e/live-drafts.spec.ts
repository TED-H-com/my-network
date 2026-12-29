import type { APIRequestContext, Page } from "@playwright/test";
import { aiUsageSchema, tagListSchema } from "../../src/shared/api.ts";
import { personDetailSchema, tagSchema } from "../../src/shared/model.ts";
import { wangDaming } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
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

const limitsPath = "/api/settings/ai/limits";
const usagePath = "/api/settings/ai/usage";
const initialLimits = { monthlyCalls: null, monthlyTokens: null, warningPercent: 80 };

async function submitLimits(page: Page, label: string, status: number) {
	const result = page.waitForResponse(
		(r) => r.url().endsWith(limitsPath) && r.request().method() === "PUT",
	);
	await button(page, label).click();
	const response = await result;
	expect(response.status()).toBe(status);
	return response.request().postDataJSON();
}

test("a stale first usage read cannot undo a pause when only the warning changes", async ({
	page,
	installation: { api },
}) => {
	const paused = { ...initialLimits, monthlyCalls: 0 };
	// A second client pauses after the GET but before the form sees it. No event can help.
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.route(
		`**${usagePath}`,
		async (route) => {
			const response = await route.fetch();
			expect(
				(await api.put(limitsPath, { data: { ...paused, base: initialLimits } })).ok(),
			).toBeTruthy();
			await route.fulfill({ response });
		},
		{ times: 1 },
	);
	await page.goto("/settings?section=ai&panel=usage");
	const calls = page.getByLabel("每月次數上限");
	const warning = page.getByLabel("提醒比例（%）");
	await expect(calls).toHaveValue("");
	await warning.fill("90");
	expect(await submitLimits(page, "套用額度", 409)).toEqual({
		...initialLimits,
		warningPercent: 90,
		base: initialLimits,
	});
	await expect(page.getByRole("alert")).toContainText("額度已在別處變更");
	await expect(calls).toHaveValue("0");
	await expect(calls).toHaveAccessibleDescription(/目前儲存的值為「0」/);
	await expect(warning).toHaveValue("90");
	await expect(warning).toHaveAccessibleDescription(/目前儲存的值為「80」/);
	await expectNoHorizontalOverflow(page);
	const read = async () => aiUsageSchema.parse(await (await api.get(usagePath)).json()).limits;
	expect(await read()).toEqual(paused);
	expect(await submitLimits(page, "套用我的變更", 200)).toEqual({
		...paused,
		warningPercent: 90,
		base: paused,
	});
	await expect(button(page, "套用額度")).toBeDisabled();
	await expect(calls).toHaveValue("0");
	expect(await read()).toEqual({ ...paused, warningPercent: 90 });
});

test("a second limits conflict keeps the draft until the owner chooses the saved values", async ({
	page,
	installation: { api },
}) => {
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.goto("/settings?section=ai&panel=usage");
	const calls = page.getByLabel("每月次數上限");
	const tokens = page.getByLabel("每月 Token 上限");
	const warning = page.getByLabel("提醒比例（%）");
	await calls.fill("12");
	await warning.fill("95");
	// The refusal must be enough to recover even if the usage refresh fails.
	await page.route(`**${usagePath}`, (route) => route.abort());
	const first = { monthlyCalls: 0, monthlyTokens: 200, warningPercent: 75 };
	expect(
		(await api.put(limitsPath, { data: { ...first, base: initialLimits } })).ok(),
	).toBeTruthy();
	await submitLimits(page, "套用額度", 409);
	await expect(calls).toHaveAccessibleDescription(/目前儲存的值為「0」/);
	await expect(tokens).toHaveValue("200");
	const second = { ...first, monthlyTokens: null, warningPercent: 70 };
	expect((await api.put(limitsPath, { data: { ...second, base: first } })).ok()).toBeTruthy();
	expect(await submitLimits(page, "套用我的變更", 409)).toEqual({
		monthlyCalls: 12,
		monthlyTokens: 200,
		warningPercent: 95,
		base: first,
	});
	await expect(tokens).toHaveValue("");
	await expect(tokens).toHaveAccessibleDescription(/無上限/);
	await expect(calls).toHaveValue("12");
	await expect(warning).toHaveValue("95");
	await expect(warning).toHaveAccessibleDescription(/目前儲存的值為「70」/);
	await button(page, "使用已儲存的值").click();
	await expect(calls).toHaveValue("0");
	await expect(warning).toHaveValue("70");
	await expect(button(page, "套用額度")).toBeDisabled();
	await expect(page.getByText(/額度已在別處變更/)).toHaveCount(0);
	expect(aiUsageSchema.parse(await (await api.get(usagePath)).json()).limits).toEqual(second);
});

test("AI limits refresh untouched fields, show conflicting values and save the displayed limits", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/settings?section=ai&panel=usage");
	const calls = page.getByLabel("每月次數上限");
	const tokens = page.getByLabel("每月 Token 上限");
	const warning = page.getByLabel("提醒比例（%）");
	const update = async (monthlyCalls: number | null, warningPercent: number) => {
		expect(
			(
				await api.put(limitsPath, {
					data: { monthlyCalls, monthlyTokens: 456, warningPercent, base: null },
				})
			).ok(),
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
	await submitLimits(page, "套用額度", 200);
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

test("Region reviews a newer language before applying or discarding a phone edit", async ({
	page,
	installation: { api },
}) => {
	const path = "/api/settings/preferences";
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.goto("/settings?section=regionTitle");
	const section = page.getByRole("region", { name: "語言與地區" });
	const region = section.getByLabel("預設電話地區");
	const language = section.getByLabel("匯出與日曆語言");
	const click = async (label: string, status: number) => {
		const reply = page.waitForResponse(
			(r) => r.url().endsWith(path) && r.request().method() === "PUT",
		);
		await section.getByRole("button", { name: label, exact: true }).click();
		const response = await reply;
		expect(response.status()).toBe(status);
		return response.request().postDataJSON();
	};
	await expect(region).toHaveValue("TW");
	const initial = { defaultRegion: "TW", language: "zh-TW", showLocalNumbers: false };
	const first = { ...initial, language: "en" };
	expect((await api.put(path, { data: { ...first, base: initial } })).ok()).toBeTruthy();
	await region.fill("US");
	expect(await click("儲存", 409)).toEqual({ ...initial, defaultRegion: "US", base: initial });
	await expect(section.getByRole("alert")).toContainText("設定已在別處變更");
	await expect(region).toHaveValue("US");
	await expect(region).toHaveAccessibleDescription(/目前儲存的值為「TW」/);
	await expect(language).toHaveValue("en");
	await expect(language).toHaveAccessibleDescription(/目前儲存的值為「English」/);
	await expectNoHorizontalOverflow(page);
	const applied = { ...first, defaultRegion: "US" };
	expect(await click("套用我的變更", 200)).toEqual({ ...applied, base: first });
	await expect(section.getByRole("button", { name: "儲存", exact: true })).toBeDisabled();
	const second = { ...applied, language: "zh-TW" };
	expect((await api.put(path, { data: { ...second, base: applied } })).ok()).toBeTruthy();
	await region.fill("JP");
	await click("儲存", 409);
	await section.getByRole("button", { name: "使用已儲存的值" }).click();
	await expect(region).toHaveValue("US");
	await expect(language).toHaveValue("zh-TW");
	await expect(section.getByRole("alert")).toHaveCount(0);
	expect((await (await api.get("/api/settings")).json()).preferences).toEqual(second);
});

test("a live Region refresh follows the language while keeping a partial phone edit", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/settings?section=regionTitle");
	const region = page.getByLabel("預設電話地區");
	await region.fill("U");
	expect(
		(
			await api.put("/api/settings/preferences", {
				data: { language: "en", defaultRegion: "JP", base: null },
			})
		).ok(),
	).toBeTruthy();
	await expect(page.getByLabel("匯出與日曆語言")).toHaveValue("en");
	await expect(region).toHaveValue("U");
	await region.fill("US");
	await expect(region).toHaveAccessibleDescription(/目前儲存的值為「JP」/);
});

test("a late Region reply preserves newer live preferences when the refresh fails", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/settings?section=regionTitle");
	const section = page.getByRole("region", { name: "語言與地區" });
	const region = section.getByLabel("預設電話地區");
	const language = section.getByLabel("匯出與日曆語言");
	await region.fill("US");
	const save = section.getByRole("button", { name: "儲存", exact: true });
	const path = "/settings/preferences";
	const { response, release } = await holdReply(page, path, save, "PUT");
	try {
		const data = { language: "en", defaultRegion: "JP", base: await response.json() };
		expect((await api.put(`/api${path}`, { data })).ok()).toBeTruthy();
		// The draft shadows the region until success, but the untouched language follows live data.
		await expect(language).toHaveValue("en");
		await page.route("**/api/settings", (route) => route.abort());
	} finally {
		release();
	}
	await expect(region).toBeEnabled();
	await expect(section.getByText(/無法連上伺服器/)).toBeVisible();
	await expect(language).toHaveValue("en");
	await expect(region).toHaveValue("JP");
});

test("a manual face edit reviews a newer prompt threshold even if the refresh fails", async ({
	page,
	installation: { api },
}) => {
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.goto("/settings?section=face");
	const section = page.getByRole("region", { name: "人臉辨識" });
	const candidate = section.getByLabel("列為候選的相似度");
	const prompt = section.getByLabel("主動詢問的相似度");
	await candidate.fill("0.40");
	await page.route("**/api/settings", (route) => route.abort());
	const base = { suggestThreshold: 0.363, strongThreshold: 0.5 };
	const stored = { ...base, strongThreshold: 0.65 };
	const path = "/api/settings/face";
	expect((await api.put(path, { data: { ...stored, base } })).ok()).toBeTruthy();
	await section.getByRole("button", { name: "儲存", exact: true }).click();
	await expect(section.getByText(/設定已在別處變更/)).toBeVisible();
	await expect(candidate).toHaveValue("0.40");
	await expect(candidate).toHaveAccessibleDescription(/0.363/);
	await expect(prompt).toHaveValue("0.65");
	await expect(prompt).toHaveAccessibleDescription(/0.65/);
	const retry = page.waitForResponse((r) => r.url().endsWith(path));
	await section.getByRole("button", { name: "套用我的變更" }).click();
	const response = await retry;
	expect(response.status()).toBe(200);
	expect(response.request().postDataJSON()).toEqual({
		...stored,
		suggestThreshold: 0.4,
		base: stored,
	});
	await expect(section.getByText(/設定已在別處變更/)).toHaveCount(0);
	await expect(prompt).toHaveValue("0.65");
});
