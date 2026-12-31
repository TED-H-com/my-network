import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { photoResultSchema } from "../../src/shared/api.ts";
import { emptyRelationship } from "../../src/shared/confirm.ts";
import { MOCK_API_KEY } from "../../tools/mock-upstream/server.ts";
import { draft, draftIdentity } from "../helpers/drafts.ts";
import { contact, identity, person } from "../helpers/people.ts";
import {
	focused,
	LANGUAGES,
	liveRecords,
	measure,
	recordLiveRegions,
	saveJson,
	setUiLanguage,
	structure,
} from "./support/a11y.ts";
import { addPerson, dashboard, draftCard } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
import { startE2EServer } from "./support/server.ts";

const editable = test.extend({
	server: async ({ browserName: _browser }, use) => {
		const server = await startE2EServer({
			env: {
				MYNETWORK_AI_PROVIDER: "",
				MYNETWORK_AI_MODEL: "",
				MYNETWORK_AI_API_KEY: "",
				MYNETWORK_AI_BASE_URL: "",
			},
		});
		try {
			await use(server);
		} finally {
			await server.stop();
		}
	},
});

const button = (scope: Page | Locator, name: string) =>
	scope.getByRole("button", { name, exact: true });
async function dialogReady(page: Page) {
	const dialog = page.getByRole("dialog");
	await expect(dialog.locator(":focus")).toHaveCount(1);
	await expect(dialog).toHaveAccessibleName(/.+/);
	return dialog;
}

// Wait for the actual entrance animation and font metrics before testing opacity and geometry.
async function survey(page: Page, state: string) {
	await expect(page.locator("main .animate-pulse")).toHaveCount(0);
	await page.evaluate(async () => {
		await document.fonts.ready;
		await Promise.all(
			document
				.getAnimations()
				.filter((a) => Number.isFinite(a.effect?.getComputedTiming().iterations))
				.map((a) => a.finished.catch(() => undefined)),
		);
	});
	const tree = await structure(page);
	const text = (await measure(page, "textContrast")).filter((t) => !t.inactive && !t.complex);
	const targets = await measure(page, "targets");
	const size = await measure(page, "overflow");
	const spacing = await measure(page, "textSpacing");
	const boundaries = await measure(page, "boundaries");
	const placeholders = await measure(page, "placeholders");
	await saveJson(["second", test.info().project.name, tree.lang, state].join("-"), {
		tree,
		text,
		targets,
		size,
		spacing,
		boundaries,
		placeholders,
	});
	// The desktop sidebar has its own h2 before the page h1.
	expect
		.soft(
			tree.headings.filter((h) => h.level === 1),
			state,
		)
		.toHaveLength(1);
	expect
		.soft(
			tree.landmarks.filter((l) => l.role === "main"),
			state,
		)
		.toHaveLength(1);
	expect.soft(tree.nameless, state).toEqual([]);
	expect.soft(spacing.lost, state).toEqual([]);
	expect.soft(spacing.widthAfter, state).toBeLessThanOrEqual(spacing.viewport);
	expect
		.soft(
			boundaries.filter((b) => Math.max(b.borderRatio, b.fillRatio) < 3 && b.boxShadow === "none"),
			state,
		)
		.toEqual([]);
	expect
		.soft(
			text.filter((t) => t.ratio < t.required),
			state,
		)
		.toEqual([]);
	expect.soft(size.scrollWidth, state).toBeLessThanOrEqual(size.width);
	expect
		.soft(
			targets.filter((t) => t.conflict),
			state,
		)
		.toEqual([]);
	expect
		.soft(
			placeholders.filter((t) => t.ratio < 4.5),
			state,
		)
		.toEqual([]);
}

test.describe("Google Contacts", () => {
	test.use({ google: true });
	for (const lang of LANGUAGES) {
		const en = lang === "en";
		test(`Connection, sync results and all three Google decisions are accessible in ${lang}`, async ({
			page,
			installation: { api, mock },
		}) => {
			await setUiLanguage(page, lang);
			await recordLiveRegions(page);
			const google = mock.control.google;
			google.email = "owner@example.test";
			const edit = person({ latin: "Audit Delta" });
			const saved = await addPerson(api, edit);
			const settings = "/settings?section=google";
			await page.goto(settings);
			const panel = page.getByRole("region", {
				name: en ? "Google Contacts" : "Google 聯絡人",
				exact: true,
			});
			await panel.getByLabel(en ? "OAuth client ID" : "OAuth 用戶端 ID").fill("audit-client");
			await panel.getByLabel(en ? "OAuth client secret" : "OAuth 用戶端密鑰").fill("audit-secret");
			await survey(page, "google-disconnected");
			await button(panel, en ? "Connect Google" : "連結 Google").press("Enter");
			const send = button(panel, en ? "Send now" : "立即傳送");
			await expect(send).toBeEnabled();
			await expect(panel).toContainText(google.email);
			await survey(page, "google-connected");
			await send.press("Enter");
			const sent = en ? "Created 1 · Updated 0" : "新增 1 · 更新 0";
			await expect(panel.getByText(sent, { exact: false })).toBeVisible();
			expect(
				(await liveRecords(page)).some((r) => r.kind === "changed" && r.text.includes(sent)),
			).toBe(true);
			await survey(page, "google-send");
			const [id] = google.contacts.keys();
			if (!id) throw new Error("No mock contact after send");
			google.edit(id, { emailAddresses: [{ type: "home", value: "remote@example.test" }] });
			google.edit("people/extra", { names: [{ givenName: "Audit", familyName: "Echo" }] });
			await button(panel, en ? "Receive now" : "立即接收").press("Enter");
			const received = en ? "Changed 1 · Deleted 0 · Failed 0" : "變更 1 · 刪除 0 · 失敗 0";
			await expect(panel.getByText(received)).toBeVisible();
			for (const summary of [sent, received]) {
				const status = panel.locator('[aria-live="polite"]').filter({ hasText: summary });
				await expect(status).toHaveCount(1);
			}
			const review = panel.getByRole("link", {
				name: en ? /Review Google questions/ : /查看 Google 待確認項目/,
			});
			await expect(review).toBeVisible();
			expect((await review.boundingBox())?.height).toBeGreaterThanOrEqual(24);
			await survey(page, "google-receive");
			await review.press("Enter");
			const article = page.getByRole("article");
			const answer = async (title: string, choice: string, state: string) => {
				await expect(article.getByRole("heading", { name: title, exact: true })).toBeVisible();
				const action = button(article, choice);
				await expect(action).toBeEnabled();
				await survey(page, state);
				await action.press("Enter");
				await expect(article).toHaveCount(0);
			};
			await expect(article).toContainText("remote@example.test");
			await answer(
				en ? "Google Contacts update" : "Google 聯絡人有變更",
				en ? "Take Google’s changes" : "採用 Google 的變更",
				"google-update",
			);
			const current = await (await api.get(`/api/people/${saved.id}`)).json();
			google.edit(id, { biographies: [{ value: "Remote revision" }] });
			const put = await api.put(`/api/people/${saved.id}`, {
				data: {
					edit: {
						...edit,
						contacts: [contact("email", "remote@example.test")],
						note: "Local revision",
					},
					baseUpdatedAt: current.updatedAt,
				},
			});
			expect(put.ok(), await put.text()).toBe(true);
			await page.goto(settings);
			await send.press("Enter");
			await review.press("Enter");
			await expect(article).toContainText("Remote revision");
			await expect(article).toContainText("Local revision");
			await answer(
				en ? "Google Contacts conflict" : "Google 聯絡人資料衝突",
				en ? "Send mine" : "傳送我的版本",
				"google-conflict",
			);
			google.deleteContact(id);
			await page.goto(settings);
			await send.press("Enter");
			await review.press("Enter");
			await answer(
				en ? "Contact deleted in Google" : "Google 聯絡人已刪除",
				en ? "Keep here and stop sending" : "保留在這裡並停止傳送",
				"google-deleted",
			);
			await page.goto(settings);
			await button(panel, en ? "Preview import" : "預覽匯入").press("Enter");
			await panel.locator('a[href="/export?import=google"]').press("Enter");
			await expect(page.getByRole("combobox", { name: /Audit.*Echo|Echo.*Audit/ })).toHaveValue(
				"new",
			);
			await survey(page, "google-import");
		});
	}
});

for (const lang of LANGUAGES) {
	const en = lang === "en";
	test.describe(lang, () => {
		test.beforeEach(async ({ page }) => {
			await setUiLanguage(page, lang);
			await recordLiveRegions(page);
		});
		test("Batch review and the offline queue expose counts and keyboard controls", async ({
			page,
			context,
			installation: _installation,
		}) => {
			await page.goto("/capture");
			const picker = button(page, en ? "Choose multiple fronts" : "一次選取多張正面照片");
			const chooser = page.waitForEvent("filechooser");
			await picker.press("Enter");
			const buffer = await readFile("test/fixtures/faces/group-1.jpg");
			await (await chooser).setFiles(
				["one.jpg", "two.jpg", "three.jpg"].map((name) => ({
					name,
					buffer,
					mimeType: "image/jpeg",
				})),
			);
			await expect(
				page.getByRole("heading", { name: en ? "Cards to add · 3" : "將新增 3 張名片" }),
			).toBeFocused();
			await page.keyboard.press("Tab");
			const remove = button(page, en ? "Remove 1. one.jpg" : "移除 1. one.jpg");
			await expect(remove).toBeFocused();
			await remove.press("Enter");
			await expect(
				page.getByRole("heading", { name: en ? "Cards to add · 2" : "將新增 2 張名片" }),
			).toBeFocused();
			await survey(page, "capture-batch");
			await context.setOffline(true);
			await button(page, en ? "Add 2 cards" : "新增 2 張名片").press("Enter");
			const queue = page.getByRole("list", { name: en ? "Upload queue" : "上傳佇列" });
			await expect(queue.getByRole("listitem")).toHaveCount(2);
			const again = button(page, en ? "Add another card" : "繼續新增下一張");
			await again.press("Shift+Tab");
			await expect(queue).toBeFocused();
			await page.keyboard.press("Shift+Tab");
			await expect(queue).not.toBeFocused();
			await page.keyboard.press("Tab");
			await expect(queue).toBeFocused();
			await survey(page, "capture-queue");
			const messages = (await liveRecords(page)).map((row) => row.text);
			expect(messages).toContain(en ? "Cards to add · 2" : "將新增 2 張名片");
			expect(messages).toContain(en ? "Cards waiting to upload · 2" : "2 張名片等待上傳");
		});
		test("A face comparison identifies the candidate and confirms the choice by keyboard", async ({
			page,
			installation: { api },
		}) => {
			const state = (await dashboard(api)).faceState;
			test.skip(state === "off" || state === "missing", "Local face models unavailable");
			const entry = await addPerson(api, person({ latin: "Audit Face" }));
			const buffer = await readFile("test/fixtures/faces/group-1.jpg");
			async function group() {
				const response = await api.post(`/api/people/${entry.id}/photos`, {
					multipart: { photo: { name: "group.jpg", mimeType: "image/jpeg", buffer } },
				});
				return photoResultSchema.parse(await response.json()).photo;
			}
			const [face] = (await group()).faces;
			if (!face) throw new Error("No face in group fixture");
			expect(
				(await api.post(`/api/faces/${face.id}/assign`, { data: { personId: entry.id } })).status(),
			).toBe(204);
			await group();
			await page.goto("/review?kind=face_match");
			const question = page.getByRole("article").first();
			await expect(
				question.getByRole("img", { name: en ? "Face in photo" : "照片中的人臉" }),
			).toBeVisible();
			await expect(question.getByRole("link", { name: /Audit Face/ })).toHaveAttribute(
				"href",
				`/people/${entry.id}`,
			);
			await survey(page, "face-match");
			const yes = en ? "Yes" : "是";
			await button(question, yes).press("Enter");
			const dialog = await dialogReady(page);
			await expect(dialog).toHaveAccessibleName(/Audit Face/);
			await button(dialog, yes).press("Enter");
			await expect(dialog).toBeHidden();
			await expect.poll(async () => (await dashboard(api)).review.byKind.face_match ?? 0).toBe(0);
		});

		test("The duplicate role preview names the role picker and returns focus on Escape", async ({
			page,
			installation: { api },
		}) => {
			const add = (local: string) =>
				addPerson(
					api,
					person(
						{ latin: "Audit Role" },
						{ identities: [identity({ local: "測試公司" }, [{ local }])] },
					),
				);
			const a = await add("主管");
			const b = await add("經理");
			const response = await api.post(`/api/people/${a.id}/merge`, { data: { mergedId: b.id } });
			expect(response.ok(), await response.text()).toBe(true);
			await page.goto("/review?kind=duplicate_role");
			const article = page.getByRole("article");
			await expect(article).toContainText("主管");
			await expect(article).toContainText("經理");
			await survey(page, "duplicate-role");
			const merge = button(article, en ? "Merge into another role…" : "併入另一個身分…");
			await merge.press("Enter");
			const dialog = await dialogReady(page);
			const picker = dialog.getByRole("combobox", { name: en ? "Role to keep" : "要保留的身分" });
			await expect(picker).not.toHaveValue("");
			await page.keyboard.press("Escape");
			await expect(merge).toBeFocused();
		});

		test("Title history exposes both versions, the source card and the consequence of the decision", async ({
			page,
			installation,
		}) => {
			const { api } = installation;
			const entry = await addPerson(
				api,
				person(
					{ local: "測試職稱甲" },
					{ identities: [identity({ local: "測試學社" }, [{ local: "組長" }])] },
				),
			);
			const [role] = entry.identities;
			if (!role?.organization) throw new Error("Missing role");
			const block = draftIdentity(role.organization.name, [{ local: "部長" }], {
				identityId: role.id,
				organizationId: role.organization.id,
			});
			const id = await draftCard(installation);
			const response = await api.post(`/api/cards/${id}/confirm`, {
				data: {
					draft: draft(entry.name, [block]),
					relationship: emptyRelationship(),
					isSelf: false,
					personId: entry.id,
					baseUpdatedAt: entry.updatedAt,
					faceIds: [],
				},
			});
			expect(response.ok(), await response.text()).toBe(true);
			await page.goto("/review?kind=title_history");
			const article = page.getByRole("article");
			await expect(article).toContainText("部長");
			await expect(article).toContainText("組長");
			await expect(article.locator(`a[href="/cards/${id}"]`)).toHaveAccessibleName(/.+/);
			await survey(page, "title-history");
			const newer = button(article, en ? "Card is newer" : "名片較新");
			await newer.press("Enter");
			const dialog = await dialogReady(page);
			await expect(dialog).toHaveAccessibleDescription(en ? /department/ : /部門/);
			await button(dialog, en ? "Confirm" : "確認").press("Enter");
			await expect(article).toHaveCount(0);
		});

		const providerLabel = en ? "Provider" : "服務供應商";
		const modelLabel = en ? "Model" : "模型";
		const ai = (page: Page) =>
			page.getByRole("region", { name: en ? "AI card reading" : "AI 名片辨識", exact: true });
		async function chooseModel(page: Page, url: string) {
			await page.goto("/settings?section=ai");
			const panel = ai(page);
			const provider = panel.getByRole("combobox", { name: providerLabel });
			await provider.selectOption("anthropic");
			await panel.getByRole("button", { name: /claude-sonnet-5-6/ }).press("Enter");
			await expect(panel.getByLabel(modelLabel, { exact: true })).toHaveValue("claude-sonnet-5-6");
			await provider.selectOption("openai-compatible");
			await panel.getByLabel(en ? "Base URL" : "服務網址").fill(url);
			const key = panel.getByLabel(en ? "API key" : "API 金鑰", { exact: true });
			await expect(key).toHaveAccessibleDescription(en ? "Not set" : "未設定");
			await key.fill(MOCK_API_KEY);
			await button(panel, en ? "List available models" : "列出可用模型").press("Enter");
			await button(panel, "mock-gpt-small").press("Enter");
			await expect(panel.getByLabel(modelLabel, { exact: true })).toHaveValue("mock-gpt-small");
		}

		editable(
			"The provider, model, test result and metered usage are readable by keyboard",
			async ({ page, installation: { mock } }) => {
				await chooseModel(page, mock.url);
				const panel = ai(page);
				await survey(page, "ai-models");
				await button(panel, en ? "Save" : "儲存").press("Enter");
				await expect(panel.getByText(en ? "Configured" : "已設定", { exact: true })).toBeVisible();
				const usage = page.getByRole("region", {
					name: en ? "Usage and limits" : "用量與額度",
					exact: true,
				});
				await usage.getByLabel(en ? "Monthly call limit" : "每月次數上限").fill("2");
				await usage.getByLabel(en ? "Monthly token limit" : "每月 Token 上限").fill("100000");
				await usage.getByLabel(en ? "Warning (%)" : "提醒比例（%）").fill("50");
				await button(usage, en ? "Apply limits" : "套用額度").press("Enter");
				await expect(usage.getByRole("progressbar")).toHaveCount(2);
				await expect(button(panel, en ? "Test connection" : "測試連線")).toBeEnabled();
				await button(panel, en ? "Test connection" : "測試連線").press("Enter");
				await expect(
					panel.getByRole("status").filter({ hasText: /mock-gpt-small.*\d+ ms/ }),
				).toBeVisible();
				await expect(
					usage.getByRole("progressbar", { name: en ? "Billed calls" : "計費次數" }),
				).toHaveAttribute("aria-valuenow", "50");
				await usage.locator("summary").press("Enter");
				await expect(usage.getByRole("table").last().getByRole("row")).toHaveCount(13);
				await survey(page, "ai-usage");
			},
		);

		editable(
			"The selected model is distinguishable in the accessible list",
			async ({ page, installation: { mock } }) => {
				await chooseModel(page, mock.url);
				const panel = ai(page);
				async function selectedState() {
					const list = panel.getByRole("list", { name: en ? "Available models" : "可用模型" });
					const row = list.getByRole("listitem").filter({ hasText: "mock-gpt-small" });
					return {
						snapshot: await row.ariaSnapshot(),
						description: await row
							.getByRole("button")
							.evaluate(
								(b) => b.getAttribute("aria-describedby") ?? b.getAttribute("aria-description"),
							),
						current: await list
							.locator("[aria-current]:not([aria-current=false])")
							.filter({ hasText: "mock-gpt-small" })
							.count(),
					};
				}
				const selected = await selectedState();
				await button(panel, "mock-gpt-large").press("Enter");
				await expect(panel.getByLabel(modelLabel, { exact: true })).toHaveValue("mock-gpt-large");
				expect(await selectedState()).not.toEqual(selected);
				const current = panel.locator('li[aria-current="true"]');
				await expect(current).toHaveText(["mock-gpt-large"]);
				const model = panel.getByLabel(modelLabel, { exact: true });
				await model.fill("mock-gpt-small");
				await expect(current).toHaveText(["mock-gpt-small"]);
				await model.fill("custom-model");
				await expect(current).toHaveCount(0);
				await panel.getByRole("combobox", { name: providerLabel }).selectOption("anthropic");
				await model.fill("claude-sonnet-5-6");
				await expect(current).toContainText("claude-sonnet-5-6");
			},
		);

		editable(
			"The AI test reports its latency through an existing live region",
			async ({ page, installation: { mock } }) => {
				await chooseModel(page, mock.url);
				const panel = ai(page);
				await button(panel, en ? "Save" : "儲存").press("Enter");
				await expect(button(panel, en ? "Test connection" : "測試連線")).toBeEnabled();
				await button(panel, en ? "Test connection" : "測試連線").press("Enter");
				const result = /mock-gpt-small.*\d+ ms/;
				await expect(panel.getByText(result)).toBeVisible();
				const observed = (await liveRecords(page)).filter((r) => result.test(r.text));
				expect(
					observed.map((r) => r.kind),
					JSON.stringify(observed),
				).toContain("changed");
				const repeat = await holdReply(
					page,
					"/settings/ai/check",
					button(panel, en ? "Test connection" : "測試連線"),
				);
				const status = panel.locator('output[aria-live="polite"]');
				try {
					await expect(status).toBeEmpty();
				} finally {
					repeat.release();
				}
				await expect(status).toHaveText(result);
			},
		);

		test("The LINE channel reports invalid digits at the keyboard field", async ({
			page,
			installation: _installation,
		}) => {
			await page.goto("/settings?section=line");
			const field = page.getByLabel(en ? "Messaging API channel ID" : "訊息頻道 ID", {
				exact: true,
			});
			await field.focus();
			await page.keyboard.type("a");
			await expect(field).toHaveAttribute("aria-invalid", "true");
			await expect(field).toHaveAccessibleDescription(
				en ? "Enter 1 to 32 digits or leave blank." : "請輸入 1 至 32 位數字，或留空。",
			);
		});
		test("The enabled calendar has a labelled read-only URL that can be hidden by keyboard", async ({
			page,
			installation: _installation,
		}) => {
			await page.goto("/settings?section=calendar");
			const enable = button(page, en ? "Enable calendar" : "啟用日曆");
			await expect(enable).toBeEnabled();
			await enable.press("Enter");
			const url = page.getByRole("textbox", {
				name: en ? "Private calendar URL" : "私人日曆網址",
				exact: true,
			});
			await expect(url).toHaveValue(/.+/);
			await expect(url).not.toBeEditable();
			await button(page, en ? "Saved it, hide now" : "已保存，隱藏內容").press("Enter");
			await expect(url).toHaveCount(0);
		});
		test("The usage form identifies which monthly limit is invalid", async ({
			page,
			installation: _installation,
		}) => {
			await page.goto("/settings?section=ai");
			const usage = page.locator("#usage");
			const limit = usage.getByLabel(en ? "Monthly call limit" : "每月次數上限");
			await limit.fill("-1");
			const error = usage.getByRole("alert");
			await expect(error).toBeVisible();
			await expect(button(usage, en ? "Apply limits" : "套用額度")).toBeDisabled();
			const evidence = {
				message: await error.innerText(),
				invalid: await limit.getAttribute("aria-invalid"),
				described: await limit.getAttribute("aria-describedby"),
			};
			expect(
				evidence.invalid === "true" ||
					evidence.message.includes(en ? "Monthly call limit" : "每月次數上限"),
				JSON.stringify(evidence),
			).toBe(true);
			const tokens = usage.getByLabel(en ? "Monthly token limit" : "每月 Token 上限");
			const warning = usage.getByLabel(en ? "Warning (%)" : "提醒比例（%）");
			await expect(limit).toHaveAttribute("aria-invalid", "true");
			await expect(limit).toHaveAccessibleDescription(en ? /Monthly call limit/ : /每月次數上限/);
			await expect(tokens).not.toHaveAttribute("aria-invalid");
			await expect(warning).not.toHaveAttribute("aria-invalid");
			await tokens.fill("1.5");
			await warning.fill("101");
			await expect(error).toHaveCount(3);
			await expect(tokens).toHaveAttribute("aria-invalid", "true");
			await expect(tokens).toHaveAccessibleDescription(
				en ? /Monthly token limit/ : /每月 Token 上限/,
			);
			await expect(warning).toHaveAttribute("aria-invalid", "true");
			await expect(warning).toHaveAccessibleDescription(en ? /Warning \(%\)/ : /提醒比例（%）/);
			await limit.clear();
			await tokens.fill("0");
			await warning.fill("100");
			await expect(error).toHaveCount(0);
			await expect(usage.locator("input[aria-invalid], input[aria-describedby]")).toHaveCount(0);
			await expect(button(usage, en ? "Apply limits" : "套用額度")).toBeEnabled();
		});

		test("Wallet file selection and review", async ({ page, installation: _installation }) => {
			await page.goto("/export?import=wallet");
			const action = button(page, en ? "Preview" : "預覽");
			await expect(action).toBeDisabled();
			await survey(page, "wallet-file");
			await page.locator("main input[type=file]").setInputFiles({
				name: "wallet.json",
				mimeType: "application/json",
				buffer: Buffer.from(JSON.stringify([{ fn: "Paper Fiction" }])),
			});
			await action.focus();
			await page.keyboard.press("Enter");
			await expect(page.getByRole("article")).toBeVisible();
			await survey(page, "wallet-review");
		});
		const preview = en ? "Preview import" : "預覽匯入";
		const apply = en ? "Apply import" : "確認匯入";
		const report = en ? "Import report" : "匯入結果";
		const choose = en ? "Choose vCard or CSV" : "選擇 vCard 或 CSV";
		const address = "import@example.test";
		const vcardFile = [
			"vcard",
			"vCard",
			`BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Audit File\r\nEMAIL:${address}\r\nEND:VCARD`,
		] as const;
		const formats = [
			[
				"outlook",
				"Outlook CSV",
				`First Name,E-mail Address,Business Phone\r\nAudit,${address},5550100`,
			],
			[
				"generic",
				en ? "Generic CSV" : "一般 CSV",
				`Name,Email,Mystery\r\nAudit File,${address},test`,
			],
			[
				"google",
				"Google CSV",
				`First Name,Organization Name,E-mail 1 - Value\r\nAudit,Test Lab,${address}`,
			],
			vcardFile,
		] as const;
		const decision = (page: Page) =>
			page.getByRole("combobox", { name: en ? /Decision · .*Audit/ : /處理方式 · .*Audit/ });
		async function importFile(page: Page, [kind, label, value]: (typeof formats)[number]) {
			await page.goto("/export");
			const input = page.getByLabel(choose);
			const chooser = page.waitForEvent("filechooser");
			await input.press("Enter");
			const vcard = kind === "vcard";
			const name = vcard ? "audit.vcf" : "audit.csv";
			await (await chooser).setFiles({
				name,
				mimeType: vcard ? "text/vcard" : "text/csv",
				buffer: Buffer.from(`${value}\r\n`),
			});
			await expect(input).toHaveAccessibleDescription(name);
			await button(page, preview).press("Enter");
			await expect(page.getByText(`${label} · `, { exact: false }).first()).toBeVisible();
			await expect(decision(page)).toBeVisible();
		}
		async function confirm(page: Page) {
			const dialog = await dialogReady(page);
			await expect(dialog).toHaveAccessibleDescription(/.+/);
			await button(dialog, en ? "Confirm" : "確認").press("Enter");
			await expect(dialog).toBeHidden();
		}

		test("CSV, Google CSV and vCard matches default to Skip and the import report links to the new person", async ({
			page,
			installation: { api },
		}) => {
			await addPerson(
				api,
				person({ latin: "Audit File" }, { contacts: [contact("email", address)] }),
			);
			await page.goto("/export");
			const download = page.waitForEvent("download");
			await button(page, en ? "Download CSV" : "下載 CSV").press("Enter");
			const csv = await download;
			await page.getByLabel(choose).setInputFiles({
				name: "native.csv",
				mimeType: "text/csv",
				buffer: await readFile(await csv.path()),
			});
			// Move away while each request is in flight. Neither response should take focus back.
			const elsewhere = button(page, en ? "Download CSV" : "下載 CSV");
			await page.route("**/api/import/{preview,apply}", async (route) => {
				await elsewhere.focus();
				await route.continue();
			});
			await button(page, preview).press("Enter");
			await expect(page.getByText("My Network CSV · ", { exact: false })).toBeVisible();
			await expect(elsewhere).toBeFocused();
			await expect(decision(page)).toHaveValue("skip");
			await survey(page, "import-native");
			for (const format of formats) {
				await importFile(page, format);
				await expect(elsewhere).toBeFocused();
				await expect(decision(page)).toHaveValue("skip");
				await survey(page, `import-${format[0]}`);
			}
			await decision(page).press("ArrowDown");
			await expect(decision(page)).toHaveValue("new");
			await button(page, apply).press("Enter");
			await confirm(page);
			await expect(page.getByRole("heading", { name: report })).toBeVisible();
			await expect(elsewhere).toBeFocused();
			await expect(page.getByRole("link", { name: /Audit File/ })).toHaveAttribute(
				"href",
				/^\/people\//,
			);
			await survey(page, "import-report");
		});

		async function destination(page: Page) {
			const target = await focused(page);
			await page.keyboard.press("Tab");
			return { target, next: await focused(page) };
		}
		test("Keyboard focus follows the import preview and the completed report", async ({
			page,
			installation: _installation,
		}) => {
			await importFile(page, vcardFile);
			const afterPreview = await destination(page);
			await expect(
				page.getByRole("switch", {
					name: en ? "Show only rows that need your decision" : "只顯示需要你決定的項目",
				}),
			).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(decision(page)).toBeFocused();
			await button(page, apply).press("Enter");
			await confirm(page);
			await expect(page.getByRole("heading", { name: report })).toBeVisible();
			const afterImport = await destination(page);
			expect(
				{ afterPreview, afterImport },
				JSON.stringify({ afterPreview, afterImport }),
			).toMatchObject({
				afterPreview: {
					target: { isBody: false, tag: "h3", text: expect.stringMatching(/^vCard ·/) },
					next: { tag: "button" },
				},
				afterImport: {
					target: { isBody: false, tag: "h3", text: report },
					next: { tag: "a", text: expect.stringContaining("Audit File") },
				},
			});
		});

		async function backup(page: Page) {
			await page.goto("/export");
			const download = page.waitForEvent("download");
			await button(page, en ? "Download backup ZIP" : "下載備份 ZIP").press("Enter");
			const zip = await download;
			expect(zip.suggestedFilename()).toMatch(/^my-network-backup-.*\.zip$/);
			return zip.path();
		}
		async function restore(page: Page, path: string, checkProgress = false) {
			const input = page.getByLabel(en ? "Choose backup ZIP" : "選擇備份 ZIP");
			await input.setInputFiles(path);
			const inspect = button(page, en ? "Inspect backup" : "檢查備份");
			if (checkProgress) {
				// Pause before transmission. Replaying a file-backed XHR via route.fetch can lose its file.
				let release!: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				await page.route(
					"**/api/backup/inspect",
					async (route) => {
						await gate;
						await route.continue();
					},
					{ times: 1 },
				);
				await inspect.press("Enter");
				try {
					await expect(
						page.getByRole("progressbar", { name: en ? "Uploading" : "上傳中" }),
					).toBeVisible();
				} finally {
					release();
				}
			} else await inspect.press("Enter");
			await expect(
				page.getByRole("heading", { name: en ? "Backup details" : "備份內容" }),
			).toBeVisible();
			const afterInspect = await destination(page);
			if (checkProgress) await survey(page, "backup-manifest");
			await button(page, en ? "Restore" : "還原").press("Enter");
			await confirm(page);
			await expect(
				page.getByRole("heading", { name: en ? "Restore complete" : "還原完成" }),
			).toBeVisible();
			const afterRestore = await destination(page);
			if (checkProgress) await survey(page, "backup-report");
			return { afterInspect, afterRestore };
		}
		test("A keyboard user can download, inspect and restore a contact into a clean installation", async ({
			page,
			context,
			installation: { api },
		}) => {
			await addPerson(api, person({ latin: "Audit Backup" }));
			const path = await backup(page);
			const fresh = await startE2EServer();
			try {
				const setup = await context.request.post(`${fresh.url}/api/setup`, {
					headers: { Origin: fresh.url },
					data: { code: fresh.setupCode, passphrase: PASSPHRASE },
				});
				expect(setup.status()).toBe(200);
				await page.goto(`${fresh.url}/export`);
				await restore(page, path, true);
				expect(await (await context.request.get(`${fresh.url}/api/people`)).json()).toMatchObject({
					items: [{ name: { latin: "Audit Backup" } }],
				});
			} finally {
				await fresh.stop();
			}
		});

		test("Keyboard focus follows the inspection and restore results", async ({
			page,
			installation: _installation,
		}) => {
			const path = await backup(page);
			const steps = await restore(page, path);
			expect(steps, JSON.stringify(steps)).toMatchObject({
				afterInspect: {
					target: { isBody: false, tag: "h3", text: en ? "Backup details" : "備份內容" },
					next: { tag: "button", text: en ? "Restore" : "還原" },
				},
				afterRestore: {
					target: { isBody: false, tag: "h3", text: en ? "Restore complete" : "還原完成" },
				},
			});
		});
	});
}
