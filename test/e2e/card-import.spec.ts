import type { Page } from "@playwright/test";
import { emptyDraft, emptyExtraction } from "../../src/shared/extraction.ts";
import { renderTestCard } from "../helpers/images.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

for (const language of ["en", "zh-TW"] as const) {
	const en = language === "en";
	const supplied = en ? "Fields supplied on import" : "匯入時已提供欄位資料";
	const unread = en ? "Not read by AI" : "尚未用 AI 辨識";
	const keep = en ? "Manually edited drafts will be kept." : "保留手動編輯過的草稿。";

	async function createImport(page: Page, installation: Installation) {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const draft = emptyDraft();
		draft.person.name.local = "紙測試";
		const result = await installation.api.post("/api/cards", {
			multipart: {
				front: {
					name: "ink.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard({ lines: ["Ink Example"] }),
				},
				draft: JSON.stringify(draft),
			},
		});
		expect(result.status()).toBe(201);
		const { id } = await result.json();
		const name = page
			.getByRole("group", { name: en ? "Name" : "姓名", exact: true })
			.getByLabel(en ? "Local script" : "中文／原文", { exact: true });
		const button = (label: string) => page.getByRole("button", { name: label, exact: true });
		const read = button(en ? "Read with AI" : "用 AI 辨識");
		const dialog = page.getByRole("dialog");
		const confirm = dialog.getByRole("button", { name: en ? "Confirm" : "確認", exact: true });
		const again = button(en ? "Read again" : "重新辨識");
		const replace = page.getByRole("checkbox", {
			name: en ? "Replace the edited draft with the new reading" : "以新結果取代編輯過的草稿",
			exact: true,
			includeHidden: true,
		});
		const done = page.getByText(en ? "Card read" : "辨識完成", { exact: true });
		async function edit() {
			await name.fill("修改測試");
			const saved = page.waitForResponse(
				(r) => r.url().endsWith(`/cards/${id}/draft`) && r.request().method() === "PUT",
			);
			await button(en ? "Save draft" : "儲存草稿").click();
			const response = await saved;
			expect(response.status()).toBe(200);
			expect(await response.json()).toMatchObject({ draftSource: "owner" });
			await expect(name).toHaveValue("修改測試");
		}
		async function submitRead() {
			const submitted = page.waitForResponse(
				(r) => r.url().endsWith(`/api/cards/${id}/reprocess`) && r.request().method() === "POST",
			);
			await confirm.click();
			const response = await submitted;
			expect(response.status()).toBe(200);
			return response;
		}
		return { id, name, button, read, again, dialog, confirm, replace, done, edit, submitRead };
	}

	test(`supplied fields stay local until confirmed and remain the reset point in ${language}`, async ({
		page,
		installation,
	}) => {
		const { name, button, read, again, dialog, confirm, replace, done, edit, submitRead } =
			await createImport(page, installation);
		await page.goto("/cards");
		const tile = page.getByRole("link", { name: /紙測試/ });
		await expect(tile).toContainText(supplied);
		await expect(tile).toContainText(unread);
		await expectNoHorizontalOverflow(page);
		await tile.click();
		await expect(page.getByText(supplied, { exact: true })).toBeVisible();
		await expect(page.getByText(unread, { exact: true })).toBeVisible();
		await expect(name).toHaveValue("紙測試");
		await expectNoHorizontalOverflow(page);
		const adjust = button(en ? "Adjust outline" : "調整外框");
		const plain = en
			? "This reprocesses this side and clears its previous codes and unlinked faces."
			: "將重新處理這一面，移除原有條碼與尚未連結的人臉。";
		const hint = dialog.locator("p").filter({ hasText: plain });
		await expect(read).toBeEnabled();
		await adjust.click();
		await expect(hint).toBeVisible();
		await expect(hint).toHaveText(plain);
		await page.keyboard.press("Escape");
		await read.press("Enter");
		await expect(dialog).toContainText(
			en ? "pictures and QR details will be sent to Gemini" : "傳送至 Gemini",
		);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Escape");
		await expect(read).toBeFocused();
		expect(installation.mock.control.requests).toHaveLength(0);
		installation.mock.control.enqueue({
			value: { ...emptyExtraction(), person: { name: { local: "誤讀", latin: "" }, reading: "" } },
		});
		await read.click();
		await confirm.click();
		await expect(done).toBeVisible({ timeout: 20000 });
		await expect(name).toHaveValue("紙測試");
		await adjust.click();
		await expect(hint).toHaveText(
			plain +
				(en
					? " Cards to send to gemini for reading · 1. Each card is one billed call."
					: "共 1 張名片，將傳送至 gemini 辨識，每張計費一次。"),
		);
		await page.keyboard.press("Escape");
		await edit();
		await expect(button(en ? "Save draft" : "儲存草稿")).toBeDisabled();
		await expect(replace).toBeVisible();
		await replace.check();
		await expect(replace).toBeChecked();
		const reset = button(en ? "Reset to imported fields" : "還原為匯入的欄位資料");
		await reset.click();
		await expect(dialog).toContainText(
			en ? "restore the fields supplied on import" : "還原為匯入時提供的欄位資料",
		);
		await confirm.click();
		await expect(name).toHaveValue("紙測試");
		await expectNoHorizontalOverflow(page);
		expect(installation.mock.control.requests).toHaveLength(1);
		await expect(again).toBeEnabled();
		await expect(replace).toHaveCount(0);
		await again.click();
		await expect(dialog).toContainText(keep);
		await expect(confirm).toHaveClass(/bg-brand-/);
		installation.mock.control.enqueue({ value: emptyExtraction() });
		const response = await submitRead();
		expect(response.request().postDataJSON()).toEqual({
			replaceDraft: false,
			destination: { provider: "gemini", baseUrl: installation.mock.url },
		});
	});

	test(`shows the first read of an edited import before any refresh answers in ${language}`, async ({
		page,
		installation,
	}) => {
		const { id, edit, read, again, dialog, confirm, replace, submitRead } = await createImport(
			page,
			installation,
		);
		await page.goto(`/cards/${id}`);
		await edit();
		await expect(read).toBeEnabled();
		const notRead = page.getByText(unread, { exact: true });
		await expect(notRead).toBeVisible();
		await expect(replace).toHaveCount(0);
		await read.click();
		const provider = `Gemini (${installation.mock.url})`;
		await expect(dialog).toContainText(
			en
				? `The card pictures and QR details will be sent to ${provider}. This may incur a charge. Your draft will stay as it is. Future picture edits may send the card again. When the reading is ready, choose “Use the AI reading” to switch to it.`
				: `這張名片的照片和 QR 碼資料會傳送至 ${provider} 辨識，可能產生費用。草稿會保留。之後若修改照片，系統可能會再次傳送名片辨識。辨識完成後，選擇「改用 AI 辨識結果」即可將結果套用到草稿。`,
		);
		await expect(confirm).toHaveClass(/bg-brand-/);
		await expect(confirm).not.toHaveClass(/bg-danger-/);

		// Card events also trigger GETs. Only the real POST can update the detail while held.
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = 0;
		await page.route(`**/api/cards/${id}`, async (route) => {
			if (route.request().method() === "GET") {
				held++;
				await gate;
			}
			await route.continue();
		});
		try {
			installation.mock.control.enqueue({ value: emptyExtraction() });
			const response = await submitRead();
			expect(await response.json()).toMatchObject({ id, extractionStatus: "pending" });
			await expect.poll(() => held).toBeGreaterThan(0);
			await expect(dialog).toHaveCount(0);
			await expect(
				page.getByText(en ? "Waiting to read" : "等待辨識", { exact: true }),
			).toBeVisible();
			await expect(again).toBeVisible();
			await expect(read).toHaveCount(0);
			await expect(notRead).toHaveCount(0);
		} finally {
			release();
		}
	});

	test(`clears replacement approval while the new reading is in flight in ${language}`, async ({
		page,
		installation,
	}) => {
		const { id, edit, name, read, again, dialog, confirm, replace, done } = await createImport(
			page,
			installation,
		);
		await page.goto(`/cards/${id}`);
		const { control } = installation.mock;
		const value = emptyExtraction();
		value.person.name.local = "新辨識測試";
		control.enqueue({ value: emptyExtraction() }, { value, hold: "replacement" });
		await read.click();
		await confirm.click();
		await expect(done).toBeVisible({ timeout: 20000 });
		await edit();
		await expect(replace).toBeVisible();
		await expect(replace).not.toBeChecked();
		await again.click();
		await expect(dialog).toContainText(keep);
		await expect(confirm).toHaveClass(/bg-brand-/);
		await expect(confirm).not.toHaveClass(/bg-danger-/);
		await page.keyboard.press("Escape");
		await replace.check();
		await expect(replace).toBeChecked();
		await again.click();
		await expect(dialog).toContainText(
			en
				? "Manually edited drafts will be replaced with the new reading."
				: "以新結果取代手動編輯過的草稿。",
		);
		await expect(confirm).toHaveClass(/bg-danger-/);
		try {
			await confirm.click();
			await expect.poll(() => control.requests[1]?.hold).toBe("replacement");
			await expect(page.getByText(en ? "Reading card" : "辨識中", { exact: true })).toBeVisible();
			await expect(name).toHaveValue("修改測試");
			await expect(replace).toBeVisible();
			await expect(replace).not.toBeChecked();
		} finally {
			control.release("replacement");
		}
		await expect(done).toBeVisible({ timeout: 20000 });
		await expect(name).toHaveValue("新辨識測試");
		expect(control.requests).toHaveLength(2);
	});
}
