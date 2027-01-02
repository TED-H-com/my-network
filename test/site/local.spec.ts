import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { serve } from "./server.ts";

let server: Awaited<ReturnType<typeof serve>>;
test.beforeAll(async () => {
	server = await serve();
});
test.afterAll(async () => {
	await server?.close();
});

test("local Web contacts persist, keep roles and notes separate, export, and restore safely", async ({
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("request", (r) => {
		if (r.method() !== "GET" || (r.url().startsWith("http") && !r.url().startsWith(server.url)))
			errors.push(r.url());
	});
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const field = (name: string) => page.getByLabel(name, { exact: true });
	const fits = async () =>
		expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
	await page.goto(`${server.url}?lang=en#app`);
	await fits();
	await button("My digital card").click();
	await button("Save contact").click();
	await expect(page.getByRole("alert")).toContainText("Enter at least one name");
	await field("Name").fill("岳青");
	await field("Name · Latin").fill("Carl Yue");
	await field("Organization").fill("第一組織");
	await field("Email").fill("carl@one.example");
	await button("Add role").click();
	await field("Organization").last().fill("Second org");
	await field("Email").last().fill("carl@two.example");
	await page.getByLabel(/Private notes/).fill("Confidential note");
	await fits();
	await button("Save contact").click();
	await expect(page.getByRole("heading", { name: "岳青 Carl Yue" })).toBeVisible();
	await button("Second org").click();
	await button("Show QR").click();
	await expect(page.getByRole("img", { name: "Contact QR code" })).toBeVisible();
	await fits();
	const vcf = page.waitForEvent("download");
	await button(".vcf").click();
	const output = await readFile(await (await vcf).path(), "utf8");
	expect(output).toContain("carl@two.example");
	expect(output).not.toContain("carl@one.example");
	expect(output).not.toContain("Confidential note");
	await button("Edit").click();
	await field("Name · Latin").fill("Charles Yue");
	await button("Save contact").click();
	await expect(page.getByRole("heading", { name: "岳青 Charles Yue" })).toBeVisible();
	await page.reload();
	await field("Search contacts").fill("missing");
	await expect(page.getByText("No matches")).toBeVisible();
	await field("Search contacts").fill("charles two.example");
	const entry = page.getByRole("button", { name: /Charles Yue/ });
	await expect(entry).toBeVisible();
	await page.getByText("Data and export options").click();
	const transfer = page.waitForEvent("download");
	let warning = "";
	page.once("dialog", (d) => {
		warning = d.message();
		return d.accept();
	});
	await button("Private export to Desktop / Server").click();
	expect(warning).toContain("private notes and no photos");
	const owner = await transfer;
	expect(owner.suggestedFilename()).toBe("my-network-private.vcf");
	const privateCard = await readFile(await owner.path(), "utf8");
	expect(privateCard.match(/BEGIN:VCARD/g)).toHaveLength(1);
	expect(privateCard).toContain("VERSION:4.0");
	expect(privateCard).toContain("Confidential note");
	expect(privateCard).toContain("carl@one.example");
	expect(privateCard).toContain("carl@two.example");
	const backup = page.waitForEvent("download");
	await button("Back up").click();
	const path = await (await backup).path();
	expect(await readFile(path, "utf8")).toContain("Confidential note");
	const restore = page.locator("#local-restore");
	page.once("dialog", (d) => d.accept());
	await restore.setInputFiles(path);
	await expect(page.getByText("Added 0, skipped 1.")).toBeVisible();
	await entry.click();
	page.once("dialog", (d) => d.accept());
	await button("Delete contact").click();
	await expect(button("Back up")).toBeDisabled();
	await restore.setInputFiles({
		name: "partial.jsonl",
		mimeType: "text/plain",
		buffer: Buffer.from("{}"),
	});
	await expect(page.getByText(/Invalid backup/)).toBeVisible();
	page.once("dialog", (d) => d.accept());
	await restore.setInputFiles(path);
	await expect(page.getByText("Added 1, skipped 0.")).toBeVisible();
	await expect(entry).toBeVisible();
	await button("繁體中文").click();
	await button("我的數位名片").click();
	await expect(page.getByRole("heading", { name: "岳青 Charles Yue" })).toBeVisible();
	await button("官網").click();
	await expect(page.locator("#home")).toBeVisible();
	expect(errors).toEqual([]);
});
test("local Web exports a draft even when IndexedDB is disabled", async ({ page }) => {
	await page.addInitScript("Object.defineProperty(window, 'indexedDB', { value: undefined });");
	await page.goto(`${server.url}?lang=zh-TW#app`);
	await expect(page.getByText(/無法讀取本機資料/)).toBeVisible();
	await page.getByRole("button", { name: "新增聯絡人" }).click();
	await page.getByLabel("姓名", { exact: true }).fill("莉莉");
	await page.getByRole("button", { name: "儲存聯絡人" }).click();
	await expect(page.getByText(/無法儲存/)).toBeVisible();
	const download = page.waitForEvent("download");
	await page.getByRole("button", { name: "匯出 .vcf" }).click();
	expect(await readFile(await (await download).path(), "utf8")).toContain("FN:莉莉");
});
