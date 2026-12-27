import type { Page, Route } from "@playwright/test";
import { dashboardSchema } from "../../src/shared/api.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const login = (page: Page) => page.getByRole("heading", { level: 1, name: "登入" });
const nameField = (page: Page) =>
	page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");

async function draft(page: Page, name: string) {
	await page.goto("/people/new");
	await nameField(page).fill(name);
}

async function expire(page: Page) {
	await draft(page, "Other draft");
	await refuseSave(page);
}

async function refuseSave(page: Page) {
	await page.route("**/api/people", (route) => route.fulfill({ status: 401 }));
	await button(page, "儲存").click();
	await expect(login(page)).toBeVisible();
}

async function resume(page: Page) {
	await expect(login(page)).toBeVisible();
	await page
		.getByRole("main")
		.getByLabel(/^通行密語/)
		.fill(PASSPHRASE);
	await button(page, "登入").click();
	await expect(login(page)).toBeHidden();
}

test("an old 401 fails the original save without expiring either recovered tab", async ({
	page,
	context,
	installation: _installation,
}) => {
	await draft(page, "Original draft");
	let attempts = 0;
	let hold!: (route: Route) => void;
	const pending = new Promise<Route>((resolve) => {
		hold = resolve;
	});
	await page.route("**/api/people", (route) => {
		attempts++;
		hold(route);
	});
	await button(page, "儲存").click();
	const save = await pending;
	const other = await context.newPage();
	await expire(other);
	await resume(page);
	await resume(other);
	await other.evaluate(() => {
		const messages: unknown[] = [];
		new BroadcastChannel("my-network-session-ended").onmessage = (event) =>
			messages.push(event.data);
		Object.assign(window, { messages });
	});
	await save.fulfill({ status: 401 });
	await expect(page.getByRole("alert")).toContainText("請重新登入後再試。");
	await expect(nameField(page)).toHaveValue("Original draft");
	await expect(nameField(other)).toHaveValue("Other draft");
	expect(await other.evaluate(() => Reflect.get(window, "messages"))).toEqual([]);
	expect(attempts).toBe(1);
});

test("restoring a face search reloads the preview without uploading the photo again", async ({
	page,
	context,
	installation: { api },
}) => {
	const { faceState } = dashboardSchema.parse(await (await api.get("/api/dashboard")).json());
	test.skip(
		faceState === "off" || faceState === "missing",
		"The local face models are not installed",
	);
	let uploads = 0;
	page.on("request", (request) => {
		if (request.url().endsWith("/api/people/find-by-face")) uploads++;
	});
	await page.goto("/search");
	await page.locator("input[capture]").setInputFiles("test/fixtures/faces/sun-yat-sen-1.jpg");
	const result = page.getByRole("heading", { name: "人臉 1" });
	await expect(result).toBeVisible();
	const photo = page.getByRole("img", { name: "比對照片" });
	const preview = await photo.getAttribute("src");
	await expire(await context.newPage());
	await resume(page);
	await expect(photo).not.toHaveAttribute("src", preview ?? "");
	await photo.evaluate((image: HTMLImageElement) => image.decode());
	await expect(result).toBeVisible();
	expect(uploads).toBe(1);
});

test("expiry cancels the discard prompt and a new confirmation discards the draft", async ({
	page,
	context,
	installation: _installation,
}) => {
	await draft(page, "Keep until confirmed");
	await button(page, "取消").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await expire(await context.newPage());
	await resume(page);
	await expect(nameField(page)).toHaveValue("Keep until confirmed");
	await expect(dialog).toBeHidden();
	await button(page, "取消").click();
	await dialog.getByRole("button", { name: "確認", exact: true }).click();
	await expect(page).toHaveURL("/people");
});

test("a success toast uses only its remaining visible time after sign-in", async ({
	page,
	context,
	installation: _installation,
}) => {
	const other = await context.newPage();
	await draft(other, "Other draft");
	await page.clock.install();
	await draft(page, "Saved contact");
	await button(page, "儲存").click();
	const toast = page.getByText("已儲存", { exact: true });
	await expect(toast).toBeVisible();
	await page.clock.fastForward(2000);
	await refuseSave(other);
	await expect(login(page)).toBeVisible();
	await page.clock.fastForward(10000);
	await resume(page);
	await expect(toast).toBeVisible();
	await page.clock.fastForward(3000);
	await expect(toast).toBeHidden({ timeout: 750 });
});

test("an HTML success response shows a localized alert without schema diagnostics", async ({
	page,
	installation: _installation,
}) => {
	await draft(page, "Unexpected reply");
	await page.route("**/api/people", (route) =>
		route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>offline" }),
	);
	await button(page, "儲存").click();
	const alert = page.getByRole("alert");
	await expect(alert).toContainText(
		"伺服器回傳的資料格式有誤，請再試一次。若問題持續發生，請重新載入應用程式。",
	);
	await expect(alert).not.toContainText(/invalid_type|Invalid input|offline/);
});
