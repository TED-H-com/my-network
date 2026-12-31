import { join } from "node:path";
import type { Page } from "@playwright/test";
import { openSqlite } from "../../src/server/db/connect.ts";
import { cardSummarySchema } from "../../src/shared/api.ts";
import { confirmResultSchema } from "../../src/shared/confirm.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { cardContact, draft, draftIdentity, relationship } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const path = "/api/settings/followup-signatures";
async function seed({ api }: Installation, occasion = "交流會") {
	const self = await api.post("/api/people", {
		data: {
			baseUpdatedAt: null,
			edit: person(
				{ local: "葉範例", latin: "Sky Example" },
				{
					isSelf: true,
					contacts: [contact("phone", "202-555-0100")],
					identities: [
						identity(
							{ local: "測試社", latin: "Example Press" },
							[{ local: "主編", latin: "Editor" }],
							{ note: "private note", contacts: [contact("email", "press@example.org")] },
						),
						identity({ local: "測試團", latin: "Example Band" }, [
							{ local: "團長", latin: "Leader" },
						]),
					],
				},
			),
		},
	});
	expect(self.ok(), await self.text()).toBeTruthy();
	const upload = await api.post("/api/cards", {
		multipart: {
			front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
		},
	});
	const { id } = cardSummarySchema.parse(await upload.json());
	const confirmed = await api.post(`/api/cards/${id}/confirm`, {
		data: {
			draft: draft(
				{ local: "林範例", latin: "Ari Example" },
				[
					draftIdentity({ local: "測試會" }, [], {
						contacts: [cardContact("email", "team@example.org", { label: "Team" })],
					}),
				],
				{ sharedContacts: [cardContact("email", "home@example.org", { label: "Home" })] },
			),
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
			relationship: relationship({
				receivedDate: "2026-12-30",
				occasion,
				note: "private meeting",
			}),
		},
	});
	expect(confirmed.ok(), await confirmed.text()).toBeTruthy();
	return confirmResultSchema.parse(await confirmed.json()).personId;
}

for (const language of ["zh-TW", "en"] as const) {
	const en = language === "en";
	const menu = en ? "More actions" : "更多操作";
	const action = en ? "Write a follow-up email" : "寫跟進信";
	const openMail = en ? "Open in mail app" : "用郵件 App 開啟";
	const noRecipient = en
		? "Choose a recipient first or copy the message."
		: "請先選擇收件人，或改用複製。";
	const copyMessage = en ? "Copy message" : "複製內容";
	const mention = en ? "Mention where we met" : "提到認識的場合";
	const subject = en ? "Staying in touch" : "保持聯絡";
	const message = en
		? "Dear Ari Example,\n\nI look forward to staying in touch.\n\nBest regards,"
		: "林範例 您好：\n\n期待日後有機會進一步交流。\n\n敬祝\n商祺";
	const meetingSubject = en ? "Great to meet you at 交流會" : "很高興在交流會認識您";
	const meetingMessage = en
		? "Dear Ari Example,\n\nIt was a pleasure to meet you at 交流會 on 30 December 2026.\nI look forward to staying in touch.\n\nBest regards,"
		: "林範例 您好：\n\n很高興在 2026 年 12 月 30 日的交流會認識您。\n期待日後有機會進一步交流。\n\n敬祝\n商祺";
	const first = en
		? "Sky Example\nEditor\nExample Press\npress@example.org"
		: "葉範例\n主編\n測試社\npress@example.org";
	const second = en ? "Sky Example\nLeader\nExample Band" : "葉範例\n團長\n測試團";
	const opener = (page: Page) => page.getByRole("button", { name: menu, exact: true });
	async function open(page: Page) {
		await opener(page).press("Enter");
		await expect(page.getByRole("menuitem").first()).toBeFocused();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowUp");
		const item = page.getByRole("menuitem", { name: action });
		await expect(item).toBeFocused();
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog", { name: action });
		const field = (name: string) => dialog.getByLabel(name, { exact: true });
		const to = field(en ? "To" : "收件人");
		await expect(to).toBeVisible();
		await page.keyboard.press("Tab");
		await expect(to).toBeFocused();
		if (page.viewportSize()?.width === 390)
			expect(await dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
		await expectNoHorizontalOverflow(page);
		return {
			dialog,
			to,
			field,
			signature: field(en ? "Signature" : "署名"),
			body: field(en ? "Message" : "內容"),
			title: field(en ? "Subject" : "主旨"),
			link: dialog.getByRole("link", { name: openMail }),
			button: (name: string) => dialog.getByRole("button", { name, exact: true }),
		};
	}
	async function visit(page: Page, id: string) {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${id}`);
	}
	test(`local follow-up letter, keyboard edits and mail hand-off in ${language}`, async ({
		page,
		installation,
	}) => {
		const id = await seed(installation);
		const writes: string[] = [];
		const historyReads: string[] = [];
		page.on("request", (request) => {
			if (request.method() !== "GET") writes.push(request.url());
			if (request.url().endsWith(path)) historyReads.push(request.url());
		});
		await visit(page, id);
		await expect(opener(page)).toBeVisible();
		expect(historyReads).toEqual([]);
		const { dialog, to, field, signature, body, title, link, button } = await open(page);
		await expect(to.locator("option")).toHaveText([
			"team@example.org · Team · 測試會",
			"home@example.org · Home",
			en ? "None" : "不指定",
		]);
		await expect(title).toHaveValue(subject);
		await expect(body).toHaveValue(message);
		await expect(signature).toHaveValue(first);
		const href = await link.getAttribute("href");
		expect(href).toBe(
			`mailto:team@example.org?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent([message, first].join("\n\n").replaceAll("\n", "\r\n"))}`,
		);
		expect(decodeURIComponent(href ?? "")).not.toMatch(/private|202-555-0100/);
		await page.keyboard.press("ArrowDown");
		await expect(link).toHaveAttribute("href", /^mailto:home@example.org\?/);
		await page.keyboard.press("Tab");
		const sender = field(en ? "Send as" : "寄件身分");
		await expect(sender).toBeFocused();
		const lang = field(en ? "Letter language" : "信件語言");
		await expect(lang).toHaveValue(language);
		await expect(lang.locator("option")).toHaveText(["繁體中文", "English"]);
		const occasion = field(mention);
		await expect(occasion).toHaveValue("");
		await expect(occasion.locator("option")).toHaveText([
			en ? "Do not mention a meeting" : "不提見面",
			"交流會 · 2026-12-30",
		]);
		for (const control of [lang, occasion, title, body]) {
			await page.keyboard.press("Tab");
			await expect(control).toBeFocused();
		}
		await page.keyboard.press("Control+a");
		await page.keyboard.type("Edited locally");
		for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+Tab");
		await expect(sender).toBeFocused();
		await page.keyboard.press("ArrowDown");
		await expect(signature).toHaveValue(second);
		await expect(body).toHaveValue("Edited locally");
		await page.keyboard.press("Tab");
		await page.keyboard.press(en ? "ArrowUp" : "ArrowDown");
		await expect(title).toHaveValue(en ? "保持聯絡" : "Staying in touch");
		await expect(body).toHaveValue("Edited locally");
		await page.keyboard.press("Tab");
		await expect(occasion).toBeFocused();
		await page.keyboard.press("ArrowDown");
		await expect(title).toHaveValue(en ? "很高興在交流會認識您" : "Great to meet you at 交流會");
		await expect(body).toHaveValue("Edited locally");
		await expect(link).toHaveAttribute("href", /^mailto:home@example.org\?/);
		await page.keyboard.press("Shift+Tab");
		await page.keyboard.press(en ? "ArrowDown" : "ArrowUp");
		await expect(signature).toHaveValue(second);
		await expect(title).toHaveValue(meetingSubject);
		for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
		await expect(button(en ? "Reset Message" : "還原 內容")).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(body).toHaveValue(meetingMessage);
		await occasion.selectOption("");
		await expect(body).toHaveValue(message);
		await expect(title).toHaveValue(subject);
		await to.selectOption("");
		await expect(button(openMail)).toBeDisabled();
		await expect(button(openMail)).toHaveAccessibleDescription(noRecipient);
		await expect(dialog.getByText(noRecipient)).toBeVisible();
		await to.selectOption({ index: 0 });
		await signature.fill("🪪".repeat(500));
		await expect(button(copyMessage)).toBeEnabled();
		await signature.fill(`${"🪪".repeat(500)}x`);
		await expect(signature).toHaveAttribute("aria-invalid", "true");
		await expect(
			dialog
				.getByText(
					en ? "Use at most 1,000 characters for the signature." : "署名最多 1,000 個字元。",
				)
				.first(),
		).toBeVisible();
		await expect(button(copyMessage)).toBeDisabled();
		await expect(link).toHaveCount(0);
		await button(en ? "Reset Signature" : "還原 署名").click();
		await body.fill("中".repeat(300));
		await expect(button(openMail)).toBeDisabled();
		await expect(
			dialog.getByText(
				en
					? "The message is too long to hand to a mail app; copy it instead."
					: "內容太長，無法交給郵件 App；請改用複製。",
			),
		).toBeVisible();
		await expect(button(copyMessage)).toBeEnabled();
		await button(en ? "Reset Message" : "還原 內容").click();
		expect(writes).toEqual([]);
		// Exercise the click handler without handing a URL to the system.
		await link.evaluate((element) =>
			element.addEventListener("click", (event) => event.preventDefault(), { once: true }),
		);
		const saved = page.waitForResponse(
			(r) => r.url().endsWith(path) && r.request().method() === "POST",
		);
		await link.press("Enter");
		expect((await saved).request().postDataJSON()).toEqual({ text: second });
		expect(writes).toEqual([installation.url + path]);
		await page.keyboard.press("Escape");
		await expect(opener(page)).toBeFocused();
		const after = await installation.api.get(`/api/people/${id}`);
		expect(personDetailSchema.parse(await after.json()).lastContactedDate).toBeNull();
		expect(installation.mock.control.requests).toHaveLength(0);
	});
	test(`clipboard, refusal, signature recall and confirmed clearing in ${language}`, async ({
		page,
		context,
		installation,
	}) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await visit(page, await seed(installation));
		const { button, signature, field } = await open(page);
		const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
		await button(en ? "Copy subject" : "複製主旨").click();
		await expect.poll(clipboard).toBe(subject);
		const history = async () => (await installation.api.get(path)).json();
		expect(await history()).toEqual({ signatures: [] });
		await signature.fill("  Sky\nExample  ");
		await button(copyMessage).click();
		await expect.poll(clipboard).toBe(`${message}\n\n  Sky\nExample  `);
		await expect.poll(history).toEqual({ signatures: ["Sky\nExample"] });
		await page.reload();
		await open(page);
		const earlier = field(en ? "Earlier signatures" : "之前的署名");
		await expect(earlier).toBeVisible();
		await earlier.selectOption({ index: 1 });
		await expect(signature).toHaveValue("Sky\nExample");
		await field(en ? "Send as" : "寄件身分").selectOption({ index: 1 });
		await expect(signature).toHaveValue("Sky\nExample");
		await expectNoHorizontalOverflow(page);
		const clear = button(en ? "Clear saved signatures" : "清除署名紀錄");
		await clear.click();
		await page.keyboard.press("Escape");
		await expect(clear).toBeVisible();
		expect(await history()).toEqual({ signatures: ["Sky\nExample"] });
		await clear.click();
		await page.getByRole("button", { name: en ? "Confirm" : "確認", exact: true }).click();
		await expect(earlier).toHaveCount(0);
		expect(await history()).toEqual({ signatures: [] });
		await expect(signature).toHaveValue("Sky\nExample");
		await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
		await button(copyMessage).click();
		const selected = field(en ? "Selected text" : "選取的文字");
		await expect(selected).toBeFocused();
		// The signature is sent to this server even when clipboard access fails.
		await expect.poll(history).toEqual({ signatures: ["Sky\nExample"] });
		await expect(selected).toHaveAttribute("readonly", "");
		expect(
			await selected.evaluate((el: HTMLTextAreaElement) =>
				el.value.slice(el.selectionStart, el.selectionEnd),
			),
		).toBe(`${message}\n\nSky\nExample`);
		await expect(
			page.getByText(en ? /Copy the selected text manually/ : /請複製已選取的文字/),
		).toBeVisible();
	});
	test(`unreadable signatures survive hand-off until confirmed clear in ${language}`, async ({
		page,
		installation,
	}) => {
		const id = await seed(installation);
		await visit(page, id);
		const initialRead = page.waitForResponse((r) => r.url().endsWith(path));
		const { button, dialog, signature, field } = await open(page);
		expect(await (await initialRead).json()).toEqual({ signatures: [] });
		const store = openSqlite(join(installation.dataDir, "my-network.db"));
		try {
			await store.db
				.insertInto("setting")
				.values({
					key: "followupSignatures",
					value_json: '{"signatures": [',
					updated_at: new Date().toISOString(),
				})
				.execute();
		} finally {
			await store.close();
		}
		const notice = dialog
			.getByRole("alert")
			.filter({ hasText: en ? "saved signatures could not be read" : "無法讀取已儲存的署名" });
		const clear = button(en ? "Clear saved signatures" : "清除署名紀錄");
		const writes: string[] = [];
		page.on("request", (req) => {
			if (req.url().endsWith(path) && req.method() !== "GET") writes.push(req.method());
		});
		const rejected = page.waitForResponse(
			(r) => r.url().endsWith(path) && r.request().method() === "POST",
		);
		await button(copyMessage).click();
		expect((await rejected).status()).toBe(409);
		await expect(notice).toBeVisible();
		await page.reload();
		await open(page);
		await expect(notice).toBeVisible();
		await expect(notice).toContainText(en ? "cannot save new ones" : "暫時無法儲存新署名");
		await expect(clear).toBeVisible();
		await expect(field(en ? "Earlier signatures" : "之前的署名")).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
		await signature.fill("Keep this draft");
		await button(copyMessage).click();
		await clear.click();
		await page.keyboard.press("Escape");
		await expect(clear).toBeFocused();
		expect(await (await installation.api.get(path)).json()).toEqual({ unreadable: true });
		expect(writes).toEqual(["POST"]);
		await clear.click();
		await page.getByRole("button", { name: en ? "Confirm" : "確認", exact: true }).click();
		await expect(notice).toHaveCount(0);
		await expect(clear).toHaveCount(0);
		await expect(signature).toHaveValue("Keep this draft");
		expect(await (await installation.api.get(path)).json()).toEqual({ signatures: [] });
		expect(writes).toEqual(["POST", "DELETE"]);
	});

	test(`only the visible draft goes to AI with the meeting off and on in ${language}`, async ({
		page,
		installation,
	}) => {
		const id = await seed(installation);
		const { api, mock } = installation;
		expect(
			(
				await api.put("/api/settings/followup-wording", {
					data: { enabled: true, base: { enabled: false } },
				})
			).ok(),
		).toBe(true);
		await visit(page, id);
		const { button, field, signature, title, body } = await open(page);
		await signature.fill("Private signature");
		for (const index of [0, 1]) {
			await field(mention).selectOption({ index });
			const draft = {
				subject: await title.inputValue(),
				message: await body.inputValue(),
				language,
			};
			expect(draft.subject).toBe(index ? meetingSubject : subject);
			expect(draft.message).toBe(index ? meetingMessage : message);
			const hold = `inspect-${index}`;
			mock.control.enqueue({ hold, value: { subject: "Suggestion", message: "Hello" } });
			const sent = page.waitForRequest((req) => req.url().endsWith("/api/followup/wording"));
			await button(en ? "Suggest wording with AI" : "用 AI 建議用字").click();
			await page.getByRole("button", { name: en ? "Confirm" : "確認", exact: true }).click();
			expect((await sent).postDataJSON()).toEqual(draft);
			// The emulator drops the body on release.
			await expect.poll(() => mock.control.requests[index]?.hold).toBe(hold);
			const wire = JSON.stringify(mock.control.requests[index]?.body);
			mock.control.release(hold);
			await button(en ? "Discard" : "捨棄").click();
			expect(wire).not.toMatch(/Private signature|private meeting|team@example.org/);
			expect(wire.includes("交流會")).toBe(index === 1);
		}
		expect(mock.control.requests).toHaveLength(2);
	});
	test(`a receipt date alone offers no meeting in ${language}`, async ({ page, installation }) => {
		await visit(page, await seed(installation, ""));
		const { field, title, body } = await open(page);
		await expect(field(mention)).toHaveCount(0);
		await expect(title).toHaveValue(subject);
		await expect(body).toHaveValue(message);
	});
	test(`no address or owner role, archived menu in ${language}`, async ({
		page,
		installation: { api, mock },
	}) => {
		const response = await api.post("/api/people", {
			data: { edit: person({ latin: "Ari Example" }), baseUpdatedAt: null },
		});
		const { id } = personDetailSchema.parse(await response.json());
		await visit(page, id);
		const writes: string[] = [];
		page.on("request", (req) => {
			if (req.method() !== "GET") writes.push(req.url());
		});
		const { button, signature, dialog, to, body, title, field } = await open(page);
		await expect(field(mention)).toHaveCount(0);
		await expect(title).toHaveValue(subject);
		await expect(body).toHaveValue(en ? message : message.replace("林範例", "Ari Example"));
		await expect(to).toHaveValue("");
		await expect(signature).toHaveValue("");
		await expect(dialog.getByRole("link", { name: en ? "My cards" : "我的名片" })).toHaveAttribute(
			"href",
			"/me",
		);
		await expect(button(openMail)).toBeDisabled();
		await expect(button(openMail)).toHaveAccessibleDescription(noRecipient);
		await expect(dialog.getByText(noRecipient)).toBeVisible();
		await expect(button(copyMessage)).toBeEnabled();
		await page.keyboard.press("Escape");
		await expect(opener(page)).toBeFocused();
		expect(writes).toEqual([]);
		const me = await api.post("/api/people", {
			data: { edit: person({ latin: "No Role Example" }, { isSelf: true }), baseUpdatedAt: null },
		});
		expect(me.ok(), await me.text()).toBeTruthy();
		await page.reload();
		await open(page);
		await expect(signature).toHaveValue("");
		await expect(dialog.getByRole("link", { name: en ? "My cards" : "我的名片" })).toHaveAttribute(
			"href",
			"/me",
		);
		await signature.fill("  ");
		await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
		await button(copyMessage).click();
		await expect(dialog.locator("textarea[readonly]")).toBeFocused();
		expect(writes).toEqual([]);
		await page.keyboard.press("Escape");
		await api.post(`/api/people/${id}/archive`);
		await page.reload();
		await opener(page).press("Enter");
		await expect(page.getByRole("menu")).toBeVisible();
		await expect(page.getByRole("menuitem", { name: action })).toHaveCount(0);
		expect(mock.control.requests).toHaveLength(0);
	});
}
