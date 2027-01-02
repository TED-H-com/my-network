import { expect, test } from "@playwright/test";
import QRCode from "qrcode";
import { renderTestCard } from "../helpers/images.ts";
import { serve } from "./server.ts";

test("web app reloads offline and scans English, Chinese and vCard without any uploads", async ({
	page,
	context,
}) => {
	test.setTimeout(65000);
	const server = await serve();
	try {
		const errors: string[] = [];
		context.on("request", (request) => {
			if (
				request.method() !== "GET" ||
				(request.url().startsWith("http") && !request.url().startsWith(server.url))
			)
				errors.push(request.url());
		});
		page.on("pageerror", (error) => errors.push(error.message));
		await page.goto(`${server.url}?lang=zh-TW`);
		await page.getByRole("link", { name: "立即使用" }).click();
		await expect(page.locator("#local-scan-photo")).toBeAttached();
		await expect
			.poll(() => page.evaluate("!!navigator.serviceWorker.controller"), { timeout: 15000 })
			.toBe(true);
		await expect(page.getByText("已備妥離線掃描。")).toBeVisible();
		await context.setOffline(true);
		await page.reload();
		const photo = page.locator("#local-scan-photo");
		await photo.setInputFiles({
			name: "card.jpg",
			mimeType: "image/jpeg",
			buffer: await renderTestCard({
				lines: ["王大明", "Jamie Chen", "Cloud Labs", "jamie@example.org"],
			}),
		});
		await expect(page.getByText("檢視辨識文字與 QR 內容")).toBeVisible({ timeout: 25000 });
		await expect(page.getByLabel("電子郵件", { exact: true })).toHaveValue("jamie@example.org");
		await expect(page.getByLabel("英文姓名", { exact: true })).toHaveValue("Jamie Chen");
		await page.locator('input[id$="-back"]').setInputFiles({
			name: "back.png",
			mimeType: "image/png",
			buffer: await QRCode.toBuffer(
				"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:David Smith\r\nTEL;TYPE=CELL:0912345678\r\nEMAIL:alternate@example.org\r\nEND:VCARD",
				{ width: 640 },
			),
		});
		await expect(page.getByLabel("手機", { exact: true })).toHaveValue("0912345678", {
			timeout: 20000,
		});
		await expect(page.getByLabel("電子郵件", { exact: true })).toHaveValue("jamie@example.org");
		await expect(page.getByLabel("英文姓名", { exact: true })).toHaveValue("Jamie Chen");
		await page.getByRole("button", { name: "儲存聯絡人" }).click();
		await expect(page.getByText(/Jamie Chen/).first()).toBeVisible();
		await page.reload();
		const saved = page.getByRole("button", { name: /Jamie Chen/ });
		await expect(saved).toBeVisible();
		const backup = page.waitForEvent("download");
		await page.getByRole("button", { name: "備份", exact: true }).click();
		const path = await (await backup).path();
		await saved.click();
		page.once("dialog", (d) => d.accept());
		await page.getByRole("button", { name: "刪除聯絡人", exact: true }).click();
		await expect(saved).toHaveCount(0);
		page.once("dialog", (d) => d.accept());
		await page.locator("#local-restore").setInputFiles(path);
		await saved.click();
		await page.getByText("名片照片", { exact: true }).click();
		for (const name of ["名片正面", "名片背面"]) {
			const image = page.getByRole("img", { name, exact: true });
			await expect(image).toBeVisible();
			await expect
				.poll(() =>
					image.evaluate((img) => (img as unknown as { naturalWidth: number }).naturalWidth),
				)
				.toBeGreaterThan(0);
		}
		await page.reload();
		await photo.setInputFiles({
			name: "qr.png",
			mimeType: "image/png",
			buffer: await QRCode.toBuffer(
				"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:林美琪\r\nEMAIL:mei@example.org\r\nEND:VCARD",
				{ width: 640 },
			),
		});
		await expect(page.getByLabel("姓名", { exact: true })).toHaveValue("林美琪", {
			timeout: 20000,
		});
		await expect(page.getByLabel("電子郵件", { exact: true })).toHaveValue("mei@example.org");
		expect(errors).toEqual([]);
	} finally {
		await context.setOffline(false);
		await server.close();
	}
});
