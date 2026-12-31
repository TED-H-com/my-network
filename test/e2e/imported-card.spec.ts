import { join } from "node:path";
import { openSqlite } from "../../src/server/db/connect.ts";
import { emptyDraft, emptyExtraction } from "../../src/shared/extraction.ts";
import { MOCK_API_KEY } from "../../tools/mock-upstream/server.ts";
import { renderTestCard } from "../helpers/images.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";
import { startE2EServer } from "./support/server.ts";

for (const language of ["en", "zh-TW"] as const) {
	const en = language === "en";
	test(`switches to the stored reading and back without another request in ${language}`, async ({
		page,
		context,
		installation,
	}) => {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const draft = emptyDraft();
		draft.person.name.local = "紙測試";
		const result = await installation.api.post("/api/cards", {
			multipart: {
				front: {
					name: "test.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard({ lines: ["Amber Example"] }),
				},
				draft: JSON.stringify(draft),
			},
		});
		expect(result.status()).toBe(201);
		const { id } = await result.json();
		await page.goto(`/cards/${id}`);
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		const name = page
			.getByRole("group", { name: en ? "Name" : "姓名", exact: true })
			.getByLabel(en ? "Local script" : "中文／原文", { exact: true });
		const useLabel = en ? "Use the AI reading" : "改用 AI 辨識結果";
		const resetLabel = en ? "Reset to imported fields" : "還原為匯入的欄位資料";
		const use = button(useLabel);
		const reset = button(resetLabel);
		const dialog = page.getByRole("dialog");
		const confirm = dialog.getByRole("button", { name: en ? "Confirm" : "確認", exact: true });
		await expect(name).toHaveValue("紙測試");
		await expect(use).toHaveCount(0);
		const value = emptyExtraction();
		value.person.name.local = "辨識測試";
		installation.mock.control.enqueue({ value });
		await button(en ? "Read with AI" : "用 AI 辨識").press("Enter");
		await expect(dialog).toContainText(useLabel);
		await confirm.click();
		await expect(page.getByText(en ? "Card read" : "辨識完成", { exact: true })).toBeVisible({
			timeout: 20000,
		});
		await expect(name).toHaveValue("紙測試");
		await expect(use).toBeEnabled();
		const replace = page.getByRole("checkbox", {
			name: en ? "Replace the edited draft with the new reading" : "以新結果取代編輯過的草稿",
			exact: true,
			includeHidden: true,
		});
		await expect(button(en ? "Read again" : "重新辨識")).toBeEnabled();
		await expect(replace).toHaveCount(0);
		await name.fill("修改測試");
		await button(en ? "Save draft" : "儲存草稿").click();
		await expect(replace).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await context.setOffline(true);
		await expect(reset).toBeDisabled();
		await expect(use).toBeDisabled();
		await context.setOffline(false);
		await name.fill("未儲存");
		await use.press("Enter");
		await expect(dialog).toContainText(en ? "replace your current draft" : "取代目前的草稿");
		await expect(dialog).toContainText(
			en ? "Nothing will be sent or charged" : "不會傳送資料，也不會產生費用",
		);
		await expect(dialog).toContainText(resetLabel);
		await expect(confirm).toHaveClass(/bg-danger-/);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Escape");
		await expect(use).toBeFocused();
		await expect(name).toHaveValue("未儲存");
		const { cardBase } = await (await installation.api.get(`/api/cards/${id}`)).json();
		await use.press("Enter");
		const restoring = page.waitForRequest((r) => r.method() === "DELETE");
		await confirm.click();
		const params = new URL((await restoring).url()).searchParams;
		expect(params.get("to")).toBe("reading");
		expect(params.get("cardBase")).toBe(cardBase);
		await expect(name).toHaveValue("辨識測試");
		await expect(use).toBeFocused();
		await expect(button(en ? "Read again" : "重新辨識")).toBeEnabled();
		await expect(replace).toHaveCount(0);
		await reset.press("Enter");
		await confirm.click();
		await expect(name).toHaveValue("紙測試");
		await expect(reset).toBeFocused();
		await expectNoHorizontalOverflow(page);
		expect(installation.mock.control.requests).toHaveLength(1);

		// A stale dialog can outlive the stored reading. A refusal must keep unsaved edits.
		await name.fill("保留測試");
		await use.press("Enter");
		await expect(dialog).toBeVisible();
		const store = openSqlite(join(installation.dataDir, "my-network.db"));
		try {
			await store.db
				.updateTable("card")
				.set({ extraction_json: null })
				.where("id", "=", id)
				.execute();
		} finally {
			await store.close();
		}
		await confirm.click();
		await expect(
			page.getByText(en ? /no stored AI reading/ : /沒有已儲存的 AI 辨識結果/).first(),
		).toBeVisible();
		await expect(name).toHaveValue("保留測試");
		expect(installation.mock.control.requests).toHaveLength(1);
	});

	test(`offers only the original reset for an ordinary card with a reading in ${language}`, async ({
		page,
		installation,
	}) => {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		installation.mock.control.enqueue({ value: emptyExtraction() });
		const result = await installation.api.post("/api/cards", {
			multipart: {
				front: {
					name: "test.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard({ lines: ["Quartz Example"] }),
				},
			},
		});
		expect(result.status()).toBe(201);
		const { id } = await result.json();
		await page.goto(`/cards/${id}`);
		await expect(page.getByText(en ? "Card read" : "辨識完成", { exact: true })).toBeVisible({
			timeout: 20000,
		});
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		await expect(button(en ? "Restore original reading" : "還原為辨識結果")).toBeVisible();
		await expect(button(en ? "Use the AI reading" : "改用 AI 辨識結果")).toHaveCount(0);
	});

	test(`first read waits for the owner to confirm a changed destination in ${language}`, async ({
		page,
		context,
		server,
	}) => {
		const fresh = await startE2EServer({
			env: {
				MYNETWORK_AI_PROVIDER: "",
				MYNETWORK_AI_MODEL: "",
				MYNETWORK_AI_API_KEY: "",
				MYNETWORK_AI_BASE_URL: "",
			},
		});
		try {
			const api = context.request;
			const headers = { Origin: fresh.url };
			expect(
				(
					await api.post(`${fresh.url}/api/setup`, {
						headers,
						data: { code: fresh.setupCode, passphrase: PASSPHRASE },
					})
				).status(),
			).toBe(200);
			async function choose(provider: string, baseUrl: string, model: string) {
				const response = await api.put(`${fresh.url}/api/settings/ai`, {
					headers,
					data: { base: null, provider, model, baseUrl, apiKey: MOCK_API_KEY },
				});
				expect(response.status(), await response.text()).toBe(200);
			}
			await choose("gemini", fresh.mock.url, "mock-gemini-large");
			const result = await api.post(`${fresh.url}/api/cards`, {
				headers,
				multipart: {
					front: {
						name: "test.jpg",
						mimeType: "image/jpeg",
						buffer: await renderTestCard({ lines: ["Quartz Example"] }),
					},
					draft: JSON.stringify(emptyDraft()),
				},
			});
			expect(result.status()).toBe(201);
			const { id } = await result.json();
			await page.addInitScript(
				(lang) => localStorage.setItem("my-network.language", lang),
				language,
			);
			await page.goto(`${fresh.url}/cards/${id}`);
			const button = (name: string) => page.getByRole("button", { name, exact: true });
			const read = button(en ? "Read with AI" : "用 AI 辨識");
			await read.press("Enter");
			const dialog = page.getByRole("dialog");
			const confirm = dialog.getByRole("button", { name: en ? "Confirm" : "確認", exact: true });
			await expect(
				page.getByRole("checkbox", {
					name: /Replace the edited draft|以新結果取代編輯過的草稿/,
					includeHidden: true,
				}),
			).toHaveCount(0);
			await expect(dialog).toContainText(en ? "sent to Gemini" : "傳送至 Gemini");
			await expect(dialog).toContainText(fresh.mock.url);
			await choose("openai-compatible", server.mock.url, "mock-gpt-small");
			await expect(dialog).toContainText("Gemini");
			server.mock.control.enqueue({ value: emptyExtraction() });
			await confirm.click();
			await expect(dialog).toContainText(en ? "provider or URL changed" : "辨識服務或網址已變更");
			await expect(dialog).toContainText(en ? "OpenAI-compatible" : "OpenAI 相容服務");
			await expect(dialog).toContainText(server.mock.url);
			await expectNoHorizontalOverflow(page);
			expect(server.mock.control.requests).toHaveLength(0);
			expect(fresh.mock.control.requests).toHaveLength(0);
			await page.keyboard.press("Escape");
			await expect(read).toBeFocused();
			await read.press("Enter");
			await expect(dialog).toContainText(server.mock.url);
			await confirm.click();
			const again = button(en ? "Read again" : "重新辨識");
			await expect(page.getByText(en ? "Card read" : "辨識完成", { exact: true })).toBeVisible({
				timeout: 20000,
			});
			await expect(again).toBeFocused();
			expect(server.mock.control.requests.map((r) => r.provider)).toEqual(["openai-compatible"]);
			expect(fresh.mock.control.requests).toHaveLength(0);
			await again.press("Enter");
			await expect(dialog).toContainText(server.mock.url);
			await choose("openai-compatible", fresh.mock.url, "mock-gpt-small");
			await confirm.click();
			await expect(dialog).toContainText(fresh.mock.url);
			expect(fresh.mock.control.requests).toHaveLength(0);
			await page.keyboard.press("Escape");
			await expect(again).toBeFocused();
			await again.press("Enter");
			await expect(dialog).toContainText(en ? "OpenAI-compatible" : "OpenAI 相容服務");
			await choose("gemini", fresh.mock.url, "mock-gemini-large");
			await confirm.click();
			await expect(dialog).toContainText("Gemini");
			fresh.mock.control.enqueue({ value: emptyExtraction() });
			await confirm.click();
			await expect
				.poll(() => fresh.mock.control.requests.map((r) => r.provider))
				.toEqual(["gemini"]);
			await expect(page.getByText(en ? "Card read" : "辨識完成", { exact: true })).toBeVisible({
				timeout: 20000,
			});
			await again.press("Enter");
			await expect(dialog).toContainText(fresh.mock.url);
			// A failed settings refresh must not ask for approval of the cached URL again.
			await page.route("**/api/settings", (route) =>
				route.fulfill({ status: 400, json: { error: { code: "bad_request", message: "Failed" } } }),
			);
			await choose("gemini", server.mock.url, "mock-gemini-large");
			await confirm.click();
			await expect(dialog).toHaveCount(0);
			await expect(again).toBeFocused();
			await page.unroute("**/api/settings");
			await page.reload();
			await again.press("Enter");
			await expect(dialog).toContainText(server.mock.url);
			await choose("gemini", `${fresh.mock.url}?test=1`, "mock-gemini-large");
			await confirm.click();
			await expect(dialog).toHaveCount(0);
			await expect(page.getByText(en ? /provider URL without/ : /不含帳密/)).toBeVisible();
			await expect(again).toBeDisabled();
			expect(fresh.mock.control.requests).toHaveLength(1);
			await expectNoHorizontalOverflow(page);
		} finally {
			await fresh.stop();
		}
	});

	test(`reloads a changed draft and limits other printed text in ${language}`, async ({
		page,
		installation,
	}) => {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const draft = emptyDraft();
		draft.person.name.local = "紙測試";
		draft.otherText = Array<string>(99).fill("紙");
		const result = await installation.api.post("/api/cards", {
			multipart: {
				front: {
					name: "test.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard({ lines: ["Quartz Example"] }),
				},
				draft: JSON.stringify(draft),
			},
		});
		expect(result.status()).toBe(201);
		const { id } = await result.json();
		await page.goto(`/cards/${id}`);
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		const dialog = page.getByRole("dialog");
		const confirm = dialog.getByRole("button", { name: en ? "Confirm" : "確認", exact: true });
		installation.mock.control.enqueue({ value: emptyExtraction() });
		await button(en ? "Read with AI" : "用 AI 辨識").click();
		await confirm.click();
		await expect(page.getByText(en ? "Card read" : "辨識完成", { exact: true })).toBeVisible({
			timeout: 20000,
		});
		const add = button(en ? "Add other printed text" : "新增其他印刷文字");
		await add.click();
		await expect(add).toBeDisabled();
		const text = page
			.getByRole("textbox", { name: en ? "Other printed text" : "其他印刷文字", exact: true })
			.last();
		await expect(text).not.toHaveAttribute("maxlength");
		await text.fill("紙".repeat(4000));
		const name = page
			.getByRole("group", { name: en ? "Name" : "姓名", exact: true })
			.getByLabel(en ? "Local script" : "中文／原文");
		await name.fill("舊草稿");
		const save = button(en ? "Save draft" : "儲存草稿");
		await save.click();
		await expect(save).toBeDisabled();
		const replace = page.getByRole("checkbox", {
			name: en ? "Replace the edited draft with the new reading" : "以新結果取代編輯過的草稿",
		});
		await expect(replace).toBeVisible();
		await replace.check();
		const again = button(en ? "Read again" : "重新辨識");
		await again.press("Enter");
		await expect(dialog).toContainText(installation.mock.url);
		await expect(dialog).toContainText(en ? "will be replaced" : "以新結果取代");
		const path = `/api/cards/${id}`;
		const current = await (await installation.api.get(path)).json();
		const newer = structuredClone(current.draft);
		newer.person.name.local = "較新草稿";
		expect(
			(
				await installation.api.put(`${path}/draft`, { data: { draft: newer, base: current.draft } })
			).status(),
		).toBe(200);
		const response = page.waitForResponse((r) => r.url().endsWith("/reprocess"));
		await confirm.click();
		const rejected = await response;
		expect(rejected.request().postDataJSON()).toMatchObject({
			base: current.draft,
			replaceDraft: true,
			destination: { provider: "gemini", baseUrl: installation.mock.url },
		});
		expect(rejected.status()).toBe(409);
		await expect(page.getByText(en ? /The card changed/ : /名片已有變更/).first()).toBeVisible();
		await expect(name).toHaveValue("較新草稿");
		await expect(button(en ? "Load latest version" : "載入最新版本")).toHaveCount(0);
		await expect(again).toBeFocused();
		expect(installation.mock.control.requests).toHaveLength(1);
		await expectNoHorizontalOverflow(page);
	});

	test(`can shorten a legacy printed line after a named save error in ${language}`, async ({
		page,
		installation,
	}) => {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const draft = emptyDraft();
		draft.person.name.local = "紙測試";
		const result = await installation.api.post("/api/cards", {
			multipart: {
				front: {
					name: "test.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard({ lines: ["Quartz Example"] }),
				},
				draft: JSON.stringify(draft),
			},
		});
		expect(result.status()).toBe(201);
		const { id } = await result.json();
		const store = openSqlite(join(installation.dataDir, "my-network.db"));
		const line = "文".repeat(4001);
		try {
			await store.db
				.updateTable("card")
				.set({ draft_json: JSON.stringify({ ...draft, otherText: [line] }) })
				.where("id", "=", id)
				.execute();
		} finally {
			await store.close();
		}
		await page.goto(`/cards/${id}`);
		const text = page.getByRole("textbox", {
			name: en ? "Other printed text" : "其他印刷文字",
			exact: true,
		});
		await expect(text).toHaveValue(line);
		const name = page
			.getByRole("group", { name: en ? "Name" : "姓名", exact: true })
			.getByLabel(en ? "Local script" : "中文／原文");
		await name.fill("編輯測試");
		const save = page.getByRole("button", { name: en ? "Save draft" : "儲存草稿", exact: true });
		const attempts: string[] = [];
		page.on("request", (request) => {
			if (request.url().endsWith("/draft")) attempts.push(request.url());
		});
		await save.click();
		await expect(text).toBeFocused();
		await expect(text).toHaveAccessibleDescription(
			en ? /4001 characters.*4000/ : /4001 個字元.*4000/,
		);
		expect(attempts).toEqual([]);
		await expectNoHorizontalOverflow(page);
		await text.fill(line.slice(1));
		const saved = page.waitForResponse((r) => r.url().endsWith("/draft"));
		await save.click();
		expect((await saved).status()).toBe(200);
		await page.reload();
		await expect(text).toHaveValue(line.slice(1));
		await expect(name).toHaveValue("編輯測試");
	});
}
