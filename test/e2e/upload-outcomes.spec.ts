import type { Page } from "@playwright/test";
import { cardDetailSchema, cardListSchema, cardSummarySchema } from "../../src/shared/api.ts";
import { emptyRelationship } from "../../src/shared/confirm.ts";
import { renderTestCard } from "../helpers/images.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const login = (page: Page) => page.getByRole("heading", { level: 1, name: "登入" });

async function fillCapture(page: Page, name = "front.jpg", photo?: Buffer) {
	await page.locator("input[capture]").setInputFiles({
		name,
		mimeType: "image/jpeg",
		buffer: photo ?? (await renderTestCard()),
	});
	await button(page, "下一步").click();
	await button(page, "略過").click();
	await button(page, "略過").click();
	await page.getByLabel("場合").fill("Earlier meeting");
}

test("upload problems stay in capture order after both photos are refused", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/capture");
	const jpeg = await renderTestCard();
	const truncated = jpeg.subarray(0, jpeg.length / 2);
	await fillCapture(page, "first.jpg", truncated);
	await button(page, "儲存").click();
	const problems = page.getByText(/伺服器拒絕上傳/);
	await expect(problems).toHaveText(["first.jpg · 伺服器拒絕上傳"]);
	await button(page, "繼續新增下一張").click();
	await fillCapture(page, "second.jpg", truncated);
	await button(page, "儲存").click();
	await expect(problems).toHaveText(["first.jpg · 伺服器拒絕上傳", "second.jpg · 伺服器拒絕上傳"]);
});

test("storage retry keeps the skipped relationship and original capture key", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/capture");
	await fillCapture(page);
	await page.evaluate(() => {
		const put = IDBObjectStore.prototype.put;
		const keys: string[] = [];
		Object.assign(window, { captureKeys: keys });
		IDBObjectStore.prototype.put = function (...args) {
			const request = put.apply(this, args);
			if (this.name === "uploads") {
				keys.push(args[0].clientKey);
				if (keys.length === 1) this.transaction.abort();
				else IDBObjectStore.prototype.put = put;
			}
			return request;
		};
	});
	await button(page, "略過認識經過並儲存").click();
	await expect(page.getByText("無法儲存至這台裝置")).toBeVisible();
	await page.getByLabel("場合").fill("Edited after failure");
	const response = page.waitForResponse(
		(r) => r.request().method() === "POST" && r.url().endsWith("/api/cards"),
	);
	await button(page, "重試").click();
	const { id } = cardSummarySchema.parse(await (await response).json());
	const card = cardDetailSchema.parse(await (await api.get(`/api/cards/${id}`)).json());
	expect(card.relationship).toEqual(emptyRelationship());
	const keys: string[] = await page.evaluate(() => Reflect.get(window, "captureKeys"));
	expect(keys).toHaveLength(2);
	expect(keys[0]).toBeTruthy();
	expect(keys[1]).toBe(keys[0]);
});

test("an upload completed during session recovery restores its confirmation and card link", async ({
	page,
	context,
	installation: { api },
}) => {
	await page.goto("/capture");
	await fillCapture(page);
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/cards", async (route) => {
		const response = await route.fetch();
		await held;
		await route.fulfill({ response });
	});
	await button(page, "儲存").click();
	const cards = async () => cardListSchema.parse(await (await api.get("/api/cards")).json()).items;
	await expect.poll(cards).toHaveLength(1);
	const other = await context.newPage();
	await other.goto("/people/new");
	await other
		.getByRole("group", { name: "姓名", exact: true })
		.getByLabel("中文／原文")
		.fill("Other");
	await other.route("**/api/people", (route) => route.fulfill({ status: 401 }));
	await button(other, "儲存").click();
	await expect(login(page)).toBeVisible();
	const done = page.waitForResponse("**/api/cards");
	release();
	const { id } = cardSummarySchema.parse(await (await done).json());
	// Wait for the upload lock, which covers the IndexedDB deletion and completion notification.
	await page.evaluate(() => navigator.locks.request("my-network-upload", () => undefined));
	await page
		.getByRole("main")
		.getByLabel(/^通行密語/)
		.fill(PASSPHRASE);
	await button(page, "登入").click();
	await expect(page.getByRole("heading", { name: "已將名片上傳至伺服器" })).toBeVisible();
	await button(page, "查看這張名片").click();
	await expect(page).toHaveURL(`/cards/${id}`);
	expect(await cards()).toHaveLength(1);
});
