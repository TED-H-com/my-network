import type { BrowserContext, Page, Route } from "@playwright/test";
import { dashboardSchema } from "../../src/shared/api.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const login = (page: Page) => page.getByRole("heading", { level: 1, name: "登入" });
const nameField = (page: Page) =>
	page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");

async function draft(page: Page, name: string) {
	await page.goto("/people/new");
	await nameField(page).fill(name);
}

async function expire(page: Page, context?: BrowserContext) {
	await draft(page, "Other draft");
	await refuseSave(page, context);
}

async function refuseSave(page: Page, context?: BrowserContext) {
	// Keep the 401 local to this tab unless a worker can issue the request on its behalf.
	let refusedMethod: string | undefined;
	await (context ?? page).route("**/api/people", (route) => {
		const method = route.request().method();
		if (method !== "POST") return route.fallback();
		refusedMethod = method;
		return route.fulfill({ status: 401 });
	});
	await button(page, "儲存").click();
	await expect(login(page)).toBeVisible();
	// A 401 on the list refresh after a successful save would also open the login screen.
	expect(refusedMethod).toBe("POST");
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

async function focusAfterMinute(page: Page) {
	await page.clock.fastForward(61_000);
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
}

// Let the server answer under the old session, then deliver that answer after sign-in.
async function holdReply(page: Page, path: string, start: () => Promise<void>) {
	let hold!: (route: Route) => void;
	const pending = new Promise<Route>((resolve) => {
		hold = resolve;
	});
	await page.route(path, (route) => hold(route), { times: 1 });
	await start();
	const route = await pending;
	const response = await route.fetch();
	const deliver = async () => {
		const delivered = page.waitForResponse(path);
		await route.fulfill({ response });
		await (await delivered).finished();
	};
	return { response, deliver };
}

async function saveDraft(page: Page, name: string) {
	await expect(nameField(page)).toHaveValue(name);
	await button(page, "儲存").click();
	await expect(page.getByText("已儲存", { exact: true })).toBeVisible();
}

test("a late signed-out check cannot undo a successful sign-in", async ({
	page,
	context,
	installation: _installation,
}) => {
	await context.clearCookies();
	await page.clock.install();
	await page.goto("/people/new");
	await expect(login(page)).toBeVisible();
	const check = await holdReply(page, "**/api/session", () => focusAfterMinute(page));
	expect(await check.response.json()).toMatchObject({ authenticated: false });
	await resume(page);
	await nameField(page).fill("After sign-in");
	await check.deliver();
	await saveDraft(page, "After sign-in");
});

test("a focus check that finds a sign-in retires an earlier login 401", async ({
	page,
	context,
	installation: { api },
}) => {
	await context.clearCookies();
	await page.clock.install();
	await page.goto("/people/new");
	await page.getByLabel(/^通行密語/).fill("incorrect passphrase");
	const refused = await holdReply(page, "**/api/login", () => button(page, "登入").click());
	expect(refused.response.status()).toBe(401);
	// Another tab signed in. This tab learns about it only through GET /api/session.
	await context.addCookies((await api.storageState()).cookies);
	await focusAfterMinute(page);
	await nameField(page).fill("After focus");
	await refused.deliver();
	await saveDraft(page, "After focus");
});

test("an unrelated broadcast leaves the signed-in draft editable", async ({
	page,
	installation: _installation,
}) => {
	await draft(page, "Still editing");
	await page.evaluate(async () => {
		const sender = new BroadcastChannel("my-network-session-ended");
		const observer = new BroadcastChannel(sender.name);
		const delivered = new Promise<void>((resolve) => {
			observer.onmessage = () => resolve();
		});
		sender.postMessage({ type: "refresh", generation: Date.now() });
		await delivered;
		observer.close();
		sender.close();
	});
	await saveDraft(page, "Still editing");
});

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

async function announceUpdate(page: Page) {
	await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
	await page.evaluate(async () => {
		const registration = await navigator.serviceWorker.ready;
		const worker = new EventTarget();
		Object.defineProperty(registration, "installing", { value: worker, configurable: true });
		registration.dispatchEvent(new Event("updatefound"));
		Object.assign(worker, { state: "installed" });
		worker.dispatchEvent(new Event("statechange"));
	});
}

test.describe("service worker updates", () => {
	test.use({ serviceWorkers: "allow" });

	test("a dismissed update stays closed across a language change until another worker arrives", async ({
		page,
		installation: _installation,
	}, info) => {
		await setUiLanguage(page, "en");
		await page.goto("/people");
		await expect(page.getByRole("searchbox")).toBeVisible();
		await announceUpdate(page);
		const region = page.locator("section[aria-live=polite]");
		await expect(region).toContainText("A new version is available");
		await region.getByRole("button", { name: "Close" }).press("Enter");
		await expect(region).toBeEmpty();
		if (info.project.name === "phone") {
			await button(page, "More").press("Enter");
			await page.getByRole("dialog").getByText("繁體中文").click();
			await page.keyboard.press("Escape");
		} else await page.getByRole("complementary").getByText("繁體中文").click();
		await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant-TW");
		await settle(page);
		await expect(region).toBeEmpty({ timeout: 1000 });
		await announceUpdate(page);
		await expect(region).toContainText("有新版本，重新整理以更新");
		await expect(region.getByRole("button", { name: "重新整理" })).toBeVisible();
	});

	test("a replacement update notice does not inherit the previous reload button's focus", async ({
		page,
		installation: _installation,
	}) => {
		await draft(page, "Before update");
		await announceUpdate(page);
		const reload = button(page, "重新整理");
		await reload.focus();
		await expect(reload).toBeFocused();
		// Both notices use the same ID. Enter must not activate a different update.
		await announceUpdate(page);
		await expect(reload).not.toBeFocused();
		await expect(reload).toBeVisible();
	});

	test("a sticky update notice survives expiry and resume until dismissed", async ({
		page,
		context,
		installation: _installation,
	}) => {
		await page.clock.install();
		await draft(page, "Before update");
		await announceUpdate(page);
		const notice = page.getByText("有新版本，重新整理以更新", { exact: true });
		await page.clock.fastForward(10_000);
		await expect(notice).toBeVisible();
		await expire(await context.newPage(), context);
		await expect(login(page)).toBeVisible();
		await page.clock.fastForward(10_000);
		await resume(page);
		await expect(nameField(page)).toHaveValue("Before update");
		await page.clock.fastForward(10_000);
		await expect(notice).toBeVisible();
		await page
			.getByRole("region", { name: "系統通知" })
			.getByRole("button", { name: "關閉" })
			.click();
		await expect(notice).toBeHidden();
	});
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
	// The notice opens under the pointer that clicked 儲存, and a hovered notice waits.
	await page.mouse.move(0, 0);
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
