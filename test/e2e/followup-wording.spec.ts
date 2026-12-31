import type { Locator, Page } from "@playwright/test";
import { personDetailSchema } from "../../src/shared/model.ts";
import { contact, person } from "../helpers/people.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const switchPath = "/api/settings/followup-wording";
const path = "/api/followup/wording";
async function seed({ api }: Installation) {
	const edit = person(
		{ local: "陳範例", latin: "Kai Example" },
		{ contacts: [contact("email", "kai@example.test")] },
	);
	const response = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
	return personDetailSchema.parse(await response.json()).id;
}
async function target(locator: Locator) {
	await expect(locator).toBeVisible();
	const rect = await locator.boundingBox();
	expect(rect?.height).toBeGreaterThanOrEqual(44);
	expect(rect?.width).toBeGreaterThanOrEqual(44);
}
async function edit(field: Locator, value: string) {
	await field.press("Control+a");
	await field.page().keyboard.insertText(value);
	await expect(field).toHaveValue(value);
}
async function reflow(page: Page, dialog: Locator) {
	await expectNoHorizontalOverflow(page);
	expect(
		await dialog.evaluate((panel) =>
			Array.from(panel.querySelectorAll("div,span"))
				.filter((node) => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
				.map((node) => node.className),
		),
	).toEqual([]);
}
for (const language of ["en", "zh-TW"] as const) {
	const en = language === "en";
	const toggle = en ? "Suggest follow-up wording with AI" : "用 AI 建議追蹤信的用字";
	const label = en ? "Suggest wording with AI" : "用 AI 建議用字";
	const title = en ? "Write a follow-up email" : "寫跟進信";
	const use = en ? "Use this wording" : "使用這個用字";
	const discard = en ? "Discard" : "捨棄";
	const answer = {
		subject: en ? "Thank you" : "謝謝你",
		message: en ? "<b>Thank you</b> for your time." : "<b>謝謝你</b>撥空交流。",
	};
	async function settings(page: Page, enabled: boolean) {
		await page.goto("/settings?section=ai");
		const group = page.getByRole("group", { name: toggle });
		const control = group.getByRole("switch", { name: toggle, exact: true });
		await target(control);
		await expect(group).toContainText(en ? "one AI call" : "一次 AI 呼叫");
		await expect(control).toHaveAttribute("aria-checked", String(!enabled));
		await expect(group.getByRole("button")).toHaveCount(0);
		await control.press("Space");
		await page.keyboard.press("Tab");
		const save = group.getByRole("button", { name: en ? "Save" : "儲存" });
		await expect(save).toBeFocused();
		const pending = page.waitForResponse((r) => r.url().endsWith(switchPath));
		await page.keyboard.press("Enter");
		const reply = await pending;
		expect(reply.request().postDataJSON()).toEqual({ enabled, base: { enabled: !enabled } });
		expect(await reply.json()).toEqual({ enabled });
		await expect(control).toHaveAttribute("aria-checked", String(enabled));
		await expectNoHorizontalOverflow(page);
	}
	async function open(page: Page, id: string) {
		await page.goto(`/people/${id}`);
		await page
			.getByRole("button", { name: en ? "More actions" : "更多操作", exact: true })
			.press("Enter");
		await expect(page.getByRole("menuitem").first()).toBeFocused();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowUp");
		await expect(page.getByRole("menuitem", { name: title })).toBeFocused();
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog", { name: title });
		const field = (name: string) => dialog.getByLabel(name, { exact: true });
		const button = (name: string) => dialog.getByRole("button", { name, exact: true });
		const ask = button(label);
		const subject = field(en ? "Subject" : "主旨");
		const message = field(en ? "Message" : "內容");
		const signature = field(en ? "Signature" : "署名");
		await expect(subject).toBeVisible();
		const preview = page.getByRole("dialog", { name: label });
		async function confirm() {
			await expect(preview.getByRole("button").first()).toBeFocused();
			await page.keyboard.press("Tab");
			await page.keyboard.press("Tab");
			await expect(
				preview.getByRole("button", { name: en ? "Confirm" : "確認", exact: true }),
			).toBeFocused();
			await page.keyboard.press("Enter");
		}
		return { dialog, button, ask, subject, message, signature, preview, confirm };
	}
	test(`wording refusals keep the draft and focus in ${language}`, async ({
		page,
		installation,
	}) => {
		const id = await seed(installation);
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await settings(page, true);
		const { dialog, ask, confirm, subject } = await open(page, id);
		await edit(subject, "Paper sample");
		for (const [details, text] of [
			[{ reason: "wording_off" }, en ? "AI wording suggestions are off" : "追蹤信的用字建議已關閉"],
			[{ feature: "followup_wording" }, en ? "Set up an AI provider" : "請先設定 AI 服務"],
		] as const) {
			await page.route(
				`**${path}`,
				(route) =>
					route.fulfill({
						status: 409,
						json: { error: { code: "not_configured", message: "Disabled", details } },
					}),
				{ times: 1 },
			);
			await ask.press("Enter");
			await confirm();
			await expect(dialog.getByRole("alert")).toBeVisible();
			await expect(ask).toBeFocused();
			expect(await dialog.getByRole("alert").innerText()).toContain(text);
			await expect(subject).toHaveValue("Paper sample");
		}
		expect(installation.mock.control.requests).toEqual([]);
	});
	test(`consent, preview, edits, reset, discard and a bad answer in ${language}`, async ({
		page,
		installation,
	}) => {
		const id = await seed(installation);
		const { mock } = installation;
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await settings(page, true);
		const { dialog, button, ask, subject, message, signature, preview, confirm } = await open(
			page,
			id,
		);
		await target(ask);
		const languagePicker = dialog.getByLabel(en ? "Letter language" : "信件語言");
		await languagePicker.press(en ? "ArrowUp" : "ArrowDown");
		await ask.press("Enter");
		await expect(preview).toContainText(en ? "繁體中文" : "English");
		await page.keyboard.press("Escape");
		await expect(ask).toBeFocused();
		await languagePicker.press(en ? "ArrowDown" : "ArrowUp");
		const initial = { subject: await subject.inputValue(), message: await message.inputValue() };
		const draft = { language, subject: "A".repeat(170), message: "First line\n\nSecond  line" };
		await edit(subject, draft.subject);
		await edit(message, " ");
		await expect(ask).toBeDisabled();
		await ask.press("Enter");
		await expect(preview).toHaveCount(0);
		await expect(dialog.getByText(en ? /Enter a message\./ : /請填寫內容/)).toBeVisible();
		await edit(message, draft.message);
		await edit(signature, "Private signature");
		await ask.press("Enter");
		await expect(preview).toContainText(`Gemini (${mock.url})`);
		await expect(preview).toContainText(en ? "English" : "繁體中文");
		await expect(preview).toContainText(en ? "contact details" : "聯絡方式");
		await expect(preview).toContainText(
			en ? "personal information in the text" : "寫在文字中的個人資料",
		);
		await expect(preview).toContainText(en ? "signature" : "署名");
		await expect(preview).not.toContainText(/Private signature|kai@example.test/);
		for (const [name, text] of [
			[en ? "Subject" : "主旨", draft.subject],
			[en ? "Message" : "內容", draft.message],
		] as const) {
			const value = preview.getByText(name, { exact: true }).locator("..").locator("span");
			expect(await value.textContent()).toBe(text);
		}
		await reflow(page, preview);
		await page.keyboard.press("Escape");
		await expect(ask).toBeFocused();
		expect(mock.control.requests).toHaveLength(0);
		mock.control.enqueue(
			{ hold: "editing", value: answer },
			{ value: answer },
			{ hold: "invalid", body: "malformed" },
		);
		const sent = page.waitForRequest((req) => req.url().endsWith(path));
		await ask.press("Enter");
		await confirm();
		const request = await sent;
		expect(request.postDataJSON()).toEqual(draft);
		expect(request.headers()["x-ai-destination"]).toBe(
			encodeURIComponent(JSON.stringify(["gemini", mock.url])),
		);
		const live = dialog.getByRole("status");
		await expect(live).toContainText(en ? "Asking AI" : "正在請 AI");
		await live.evaluate((node) => node.setAttribute("data-held", "yes"));
		await expect(ask).toBeDisabled();
		await edit(subject, "Later subject");
		await edit(message, "Later message");
		mock.control.release("editing");
		await expect(
			dialog.getByRole("heading", { name: en ? "Suggested wording" : "AI 建議的用字" }),
		).toBeVisible();
		expect(await dialog.locator('[data-held="yes"]').allTextContents()).toEqual([
			en ? "Suggested wording" : "AI 建議的用字",
		]);
		await expect(message).toBeFocused();
		await target(button(use));
		await target(button(discard));
		await expect(dialog.getByText(answer.subject, { exact: true })).toBeVisible();
		await expect(dialog.getByText(answer.message, { exact: true })).toBeVisible();
		await expect(ask).toHaveCount(0);
		await expect(subject).toHaveValue("Later subject");
		await expect(message).toHaveValue("Later message");
		await reflow(page, dialog);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await expect(button(use)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(subject).toBeFocused();
		await expect(subject).toHaveValue(answer.subject);
		await expect(message).toHaveValue(answer.message);
		await expect(signature).toHaveValue("Private signature");
		await page.keyboard.press("Tab");
		await expect(button(en ? "Reset Subject" : "還原 主旨")).toBeFocused();
		await page.keyboard.press("Enter");
		await button(en ? "Reset Message" : "還原 內容").press("Enter");
		async function unchanged() {
			await expect(subject).toHaveValue(initial.subject);
			await expect(message).toHaveValue(initial.message);
			await expect(signature).toHaveValue("Private signature");
			await expect(ask).toBeFocused();
		}
		await ask.press("Enter");
		await confirm();
		await button(discard).press("Enter");
		await unchanged();
		await ask.press("Enter");
		await confirm();
		await expect.poll(() => mock.control.requests.at(-1)?.hold).toBe("invalid");
		await signature.press("End");
		await expect(signature).toBeFocused();
		mock.control.release("invalid");
		await expect(dialog.getByRole("alert")).toContainText(
			en ? "unreadable response" : "資料格式有誤",
		);
		await unchanged();
		await reflow(page, dialog);
		await page.keyboard.press("Escape");
		await settings(page, false);
		await expect(
			page.getByText(en ? "Follow-up wording" : "追蹤信的用字建議", { exact: true }),
		).toBeVisible();
		await expect((await open(page, id)).ask).toHaveCount(0);
		expect(mock.control.requests).toHaveLength(3);
	});

	test(`live opt-out removes the button and returns focus to the heading in ${language}`, async ({
		page,
		installation,
	}) => {
		const id = await seed(installation);
		const { api, mock } = installation;
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const toggleElsewhere = async (enabled: boolean) =>
			expect(
				(await api.put(switchPath, { data: { enabled, base: { enabled: !enabled } } })).ok(),
			).toBe(true);
		const { dialog, button, ask, confirm } = await open(page, id);
		await expect(ask).toHaveCount(0);
		for (const outcome of ["discard", "error"]) {
			await toggleElsewhere(true);
			await expect(ask).toBeVisible();
			mock.control.enqueue({ hold: outcome, value: outcome === "error" ? {} : answer });
			await ask.press("Enter");
			await confirm();
			await expect.poll(() => mock.control.requests.at(-1)?.hold).toBe(outcome);
			await toggleElsewhere(false);
			await expect(ask).toHaveCount(0);
			mock.control.release(outcome);
			if (outcome === "discard") await button(discard).press("Enter");
			else await expect(dialog.getByRole("alert")).toBeVisible();
			await expect(dialog.getByRole("heading", { name: title })).toBeFocused();
		}
	});

	test(`a stale consent save reports the stored value in ${language}`, async ({
		page,
		installation: { api, mock },
	}) => {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto("/settings?section=ai");
		const group = page.getByRole("group", { name: toggle });
		const control = group.getByRole("switch", { name: toggle });
		await control.press("Space");
		await page.route(
			`**${switchPath}`,
			async (route) => {
				await expect(control).toBeDisabled();
				expect(
					(await api.put(switchPath, { data: { enabled: true, base: { enabled: false } } })).ok(),
				).toBe(true);
				await route.continue();
			},
			{ times: 1 },
		);
		await group.getByRole("button", { name: en ? "Save" : "儲存" }).press("Enter");
		await expect(group.getByRole("alert")).toContainText(
			en ? "Settings changed elsewhere" : "設定已在別處變更",
		);
		await expect(group.getByRole("status")).toContainText(en ? "Enabled" : "已啟用");
		await group
			.getByRole("button", { name: en ? "Use the saved values" : "使用已儲存的值" })
			.press("Enter");
		await expect(control).toHaveAttribute("aria-checked", "true");
		await expect(group.getByRole("alert")).toHaveCount(0);
		expect(mock.control.requests).toEqual([]);
	});
	test.describe(`provider readiness in ${language}`, () => {
		test.use({
			serverEnv: {
				MYNETWORK_AI_PROVIDER: "",
				MYNETWORK_AI_MODEL: "",
				MYNETWORK_AI_BASE_URL: "",
				MYNETWORK_AI_API_KEY: "",
			},
		});
		test("a complete provider is required even with consent", async ({ page, installation }) => {
			const id = await seed(installation);
			const { api, mock } = installation;
			await page.addInitScript(
				(lang) => localStorage.setItem("my-network.language", lang),
				language,
			);
			await settings(page, true);
			const { ask, preview } = await open(page, id);
			await expect(ask).toHaveCount(0);
			for (const [provider, model, baseUrl, apiKey, ready] of [
				[null, "mock-gemini-large", null, "key", false],
				["gemini", "mock-gemini-large", null, "", false],
				["gemini", "", null, "key", false],
				["openai-compatible", "mock-gpt-small", null, "", false],
				["openai-compatible", "mock-gpt-small", mock.url, "", true],
			] as const) {
				const refresh = page.waitForResponse((r) => r.url().endsWith("/api/settings"));
				expect(
					(
						await api.put("/api/settings/ai", {
							data: { provider, model, baseUrl, apiKey, base: null },
						})
					).ok(),
				).toBe(true);
				await (await refresh).finished();
				// A missing button is only meaningful after React paints the refreshed setting.
				await page.evaluate(
					() =>
						new Promise<void>((resolve) =>
							requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
						),
				);
				await expect(ask).toHaveCount(ready ? 1 : 0);
			}
			await ask.press("Enter");
			await expect(preview).toContainText(mock.url);
			await page.keyboard.press("Escape");
			await expect(ask).toBeFocused();
			// A provider without a custom URL must still be named before a request.
			expect(
				(
					await api.put("/api/settings/ai", {
						data: {
							provider: "gemini",
							model: "mock-gemini-large",
							baseUrl: null,
							apiKey: "key",
							base: null,
						},
					})
				).ok(),
			).toBe(true);
			const next = await open(page, id);
			await next.ask.press("Enter");
			await expect(next.preview).toContainText("Gemini");
			await expect(next.preview).not.toContainText("Gemini (");
			await page.keyboard.press("Escape");
			expect(mock.control.requests).toEqual([]);
		});
	});
}
