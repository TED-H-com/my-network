import type { Locator, Page } from "@playwright/test";
import { type LineInput, lineViewSchema } from "../../src/shared/line.ts";
import { lineZh as line } from "../../src/web/i18n/areas/line.ts";
import { timestamp } from "../../src/web/i18n/format.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const path = "/api/settings/line",
	screen = "/settings?section=line",
	publicUrl = "https://cards.example.test/app";
const owner = `U${"1".repeat(32)}`,
	secret = "test-channel-secret";
const input: LineInput = {
	base: null,
	enabled: true,
	channelId: "123",
	channelSecret: secret,
	webhook: { enabled: true },
	liff: { enabled: true, loginChannelId: "456", liffId: "456-Abcd1234" },
};
const panel = (p: Page) => p.getByRole("region", { name: "LINE", exact: true });
const button = (p: Page, name: string) => panel(p).getByRole("button", { name, exact: true });
const field = (p: Page, name: string) => panel(p).getByLabel(name, { exact: true });
const toggle = (p: Page, name: string) => panel(p).getByRole("switch", { name, exact: true });
const dialog = (p: Page) => p.getByRole("dialog");
async function press(p: Page, control: Locator) {
	await expect(control).toBeEnabled();
	await control.focus();
	await expect(control).toBeFocused();
	await p.keyboard.press("Enter");
}
async function decide(p: Page, name = "確認") {
	await press(p, dialog(p).getByRole("button", { name, exact: true }));
}
async function stored(i: Installation) {
	return lineViewSchema.parse((await (await i.api.get("/api/settings")).json()).line);
}
function emulator(i: Installation) {
	const line = i.mock.control.line;
	line.state.channels.set(input.channelId, secret);
	line.state.users.set(owner, { name: "Fern Example" });
	line.state.liff.ids.add(input.liff.liffId);
	return line;
}
async function put(i: Installation, patch: Partial<LineInput> = {}) {
	emulator(i);
	const res = await i.api.put(path, { data: { ...input, ...patch } });
	expect(res.status()).toBe(200);
}
async function deliver(i: Installation, code: string) {
	const line = i.mock.control.line;
	const result = await line.signedDelivery(
		[
			{
				source: { type: "user", userId: owner },
				message: { id: "1001", type: "text", text: code },
			},
		],
		{ url: `${i.url}/api/line/webhook` },
	);
	expect(result.response.status).toBe(200);
}
async function photoLink(i: Installation) {
	const { code } = await (await i.api.post(`${path}/link-code`)).json();
	await deliver(i, code);
}
async function pending(i: Installation, p?: Page, name = "Fern Example") {
	const service = emulator(i);
	service.state.users.set(owner, { name });
	const token = service.issueIdToken("456", owner);
	const res = await (p?.request ?? i.api).post(`${i.url}/line/session`, {
		headers: { Origin: i.url },
		form: { id_token: token },
		maxRedirects: 0,
	});
	expect(res.headers().location).toBe("/login?notice=line_pending");
}
async function loginLink(i: Installation) {
	await pending(i);
	const { tag } = await (await i.api.get(`${path}/liff-pending`)).json();
	expect((await i.api.post(`${path}/liff-link`, { data: { tag } })).status()).toBe(204);
}
async function fill(p: Page) {
	for (const [key, v] of [
		["訊息頻道 ID", "123"],
		["頻道密鑰", secret],
		["LINE 登入頻道 ID", "456"],
		["LIFF ID", input.liff.liffId],
	] as const)
		await field(p, key).fill(v);
	for (const name of [
		"啟用 LINE 關閉後會暫停接收照片、操作圖文選單和使用 LINE 登入，所有設定都會保留。",
		"接收名片照片",
		"從 LINE 開啟並用 LINE 登入",
	])
		await press(p, toggle(p, name));
}

const heading = (page: Page, name: string) =>
	panel(page).getByRole("heading", { name, exact: true });
const text = (page: Page, value: string) => panel(page).getByText(value, { exact: true });
const fact = (page: Page, label: string) =>
	text(page, label).and(panel(page).locator("dt")).locator("xpath=following-sibling::dd");
const date = (iso: string) => timestamp(iso, "zh-TW", "Asia/Taipei");
const noLogin = { enabled: false, loginChannelId: "", liffId: "" };
const photos = "接收名片照片",
	menu = "個人圖文選單",
	login = "LINE 登入",
	disconnect = "中斷 LINE 連線";
const linked = "已連結接收照片的 LINE 帳號。",
	signedIn = "已連結用來登入的 LINE 帳號。";
function requests(p: Page) {
	const list: string[] = [];
	p.on("request", (r) => {
		const url = new URL(r.url());
		if (url.pathname.startsWith(path))
			list.push(`${r.method()} ${url.pathname.slice(path.length)}`);
	});
	return list;
}
async function status(i: Installation) {
	return (await i.api.get(`${path}/webhook-status`)).json();
}
async function issue(p: Page, i: Installation, label = "建立連結碼") {
	await press(p, button(p, label));
	const code = field(p, "連結碼");
	await expect(code).toHaveValue(/^[A-Z2-9]{8}$/);
	const { linkCodeWaiting, linkCodeExpiresAt } = await status(i);
	expect(linkCodeWaiting).toBe(true);
	const time = date(linkCodeExpiresAt);
	await expect(text(p, `有效期限為 ${time}。`)).toBeVisible();
	return { code: await code.inputValue(), time };
}
async function save(p: Page) {
	const response = p.waitForResponse(
		(r) => r.url().endsWith(path) && r.request().method() === "PUT",
	);
	await press(p, button(p, "儲存"));
	const result = await response;
	expect(result.status()).toBe(200);
	await expect(button(p, "取消")).toHaveCount(0);
	return result.request().postDataJSON();
}

const block = (page: Page, name: string) => heading(page, name).locator("..");
const navLine = (page: Page) => page.getByRole("link", { name: "LINE", exact: true });
const busy = (page: Page) => panel(page).locator('button[aria-busy="true"]');
const idle = (page: Page) => expect(busy(page)).toHaveCount(0);
async function preferences(i: Installation) {
	const res = await i.api.put("/api/settings/preferences", {
		data: { base: null, defaultRegion: "TW", language: "en", showLocalNumbers: false },
	});
	expect(res.status()).toBe(200);
}

// Pause before the write so its system event cannot replace the submitting control.
async function hold(page: Page, url: string) {
	let signal!: () => void;
	let release!: () => void;
	const arrived = new Promise<void>((resolve) => {
		signal = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(
		`**${url}`,
		async (route) => {
			signal();
			await gate;
			await route.continue();
		},
		{ times: 1 },
	);
	return { arrived, release };
}

test("checking leaves navigation focused and editing clears the result", async ({
	page,
	installation,
	isMobile,
}) => {
	await put(installation);
	await page.goto(screen);
	const check = button(page, line.test);
	await expect(check).toBeEnabled();
	const link = isMobile ? page.getByRole("button", { name: "返回", exact: true }) : navLine(page);
	await link.focus();
	await expect(link).toBeFocused();
	const held = await hold(page, `${path}/check`);
	try {
		await check.dispatchEvent("click");
		await held.arrived;
		await expect(check).toBeDisabled();
		await expect(link).toBeFocused();
	} finally {
		held.release();
	}
	await expect(text(page, line.connected)).toBeVisible();
	await expect(link).toBeFocused();
	await field(page, line.channelId).press("End");
	await page.keyboard.type("4");
	await expect(field(page, line.channelId)).toHaveValue("1234");
	await expect(text(page, line.connected)).toHaveCount(0);
});

test("refresh keeps scroll position and heading focus while only settings are outstanding", async ({
	page,
	installation,
}) => {
	await put(installation);
	await page.goto(screen);
	await expect(text(page, line.none)).toHaveCount(2);
	const refresh = button(page, line.refresh);
	await refresh.focus();
	await refresh.evaluate((node) => node.scrollIntoView({ block: "start", behavior: "instant" }));
	const scroll = () => page.evaluate(() => window.scrollY);
	await expect(heading(page, photos)).not.toBeInViewport();
	const before = await scroll();
	const held = await hold(page, "/api/settings");
	const statusRead = page.waitForResponse(`**${path}/webhook-status`);
	try {
		await press(page, refresh);
		await held.arrived;
		await (await statusRead).finished();
		await expect(heading(page, photos)).toBeFocused();
		expect(await scroll()).toBe(before);
		await expect(refresh).toHaveAttribute("aria-busy", "true");
		await expect(busy(page)).toHaveCount(1);
		await expect(panel(page).locator(":is(button, input, textarea, select):disabled")).toHaveText([
			"儲存",
			line.refresh,
		]);
	} finally {
		held.release();
	}
	await idle(page);
});

test("a preferences event leaves the focused refresh button enabled during a status read", async ({
	page,
	installation,
}) => {
	await put(installation);
	await page.goto(screen);
	await expect(text(page, line.none)).toHaveCount(2);
	const refresh = button(page, line.refresh);
	await button(page, line.createCode).focus();
	await page.keyboard.press("Tab");
	await expect(refresh).toBeFocused();
	const held = await hold(page, `${path}/webhook-status`);
	try {
		await preferences(installation);
		await held.arrived;
		await expect(refresh).toBeEnabled();
		await idle(page);
		await expect(refresh).toBeFocused();
	} finally {
		held.release();
	}
});

async function failure(page: Page, name: string, message: string) {
	const alert = block(page, name).getByRole("alert");
	await expect(alert).toBeVisible({ timeout: 15000 });
	await expect(alert.locator("span")).toHaveText(["無法完成", message]);
}
const network = "無法連上伺服器，請檢查網路連線後再試。";
test("failed status and pending reads report errors under their own headings", async ({
	page,
	installation,
}) => {
	await put(installation);
	const list = requests(page);
	for (const read of ["webhook-status", "liff-pending"])
		await page.route(`**${path}/${read}`, (r) => r.abort());
	await page.goto(screen);
	await failure(page, photos, network);
	await failure(page, login, network);
	for (const read of ["webhook-status", "liff-pending"])
		expect(list.filter((entry) => entry === `GET /${read}`)).toHaveLength(3);
});

test("failed code creation and unlink actions report errors under their own headings", async ({
	page,
	installation,
}) => {
	await put(installation);
	await loginLink(installation);
	await page.goto(screen);
	for (const endpoint of ["link-code", "link", "liff-link"])
		await page.route(`**${path}/${endpoint}`, (r) => r.abort());
	await press(page, button(page, line.createCode));
	await failure(page, photos, network);
	await photoLink(installation);
	await expect(text(page, linked)).toBeVisible();
	for (const name of [photos, login]) {
		await press(page, block(page, name).getByRole("button", { name: line.unlink, exact: true }));
		await decide(page);
		await failure(page, name, network);
	}
});

const off = {
	enabled: false,
	webhook: { enabled: false },
	channelSecret: "",
	liff: { ...input.liff, enabled: false },
};

test("disconnect ignores retained IDs and lists a lone sign-in link exactly", async ({
	page,
	installation,
}) => {
	await put(installation, off);
	await page.goto(screen);
	await expect(heading(page, login)).toBeVisible();
	await expect(heading(page, disconnect)).toHaveCount(0);
	await put(installation, { ...off, enabled: true, liff: input.liff });
	await loginLink(installation);
	await expect(text(page, signedIn)).toBeVisible();
	await put(installation, off);
	await expect(panel(page).getByRole("switch", { checked: false })).toHaveCount(3);
	await press(page, button(page, disconnect));
	await expect(dialog(page).locator("p > span")).toHaveText(["• LINE 登入帳號連結", line.keepIds]);
	await decide(page, "取消");
});

test("disconnect with only a switch on keeps IDs without listing losses", async ({
	page,
	installation,
}) => {
	await put(installation, { ...off, enabled: true });
	await page.goto(screen);
	await press(page, button(page, disconnect));
	await expect(dialog(page).locator("p > span")).toHaveText([line.keepIds]);
	await decide(page);
	await expect(heading(page, disconnect)).toHaveCount(0);
	await expect(heading(page, line.channel)).toBeFocused();
});

test("putting the switch back clears the save error before disconnect", async ({
	page,
	installation,
}) => {
	await put(installation, { ...off, liff: noLogin, channelSecret: secret });
	await page.goto(screen);
	const message = text(page, "請輸入 LINE 登入頻道 ID 和 LIFF ID。");
	await press(page, toggle(page, line.liff));
	await expect(toggle(page, line.liff)).toBeChecked();
	await press(page, button(page, "儲存"));
	await expect(message).toBeVisible();
	await press(page, toggle(page, line.liff));
	await expect(text(page, line.dirty)).toHaveCount(0);
	await expect(message).toHaveCount(0);
	await expect(button(page, "儲存")).toBeDisabled();
	await press(page, button(page, disconnect));
	await decide(page);
	await expect(heading(page, disconnect)).toHaveCount(0);
	await expect(message).toHaveCount(0);
});

test("a failed disconnect shows its own error after the refused change is undone", async ({
	page,
	installation,
}) => {
	await put(installation, { ...off, liff: noLogin, channelSecret: secret });
	await page.goto(screen);
	const message = text(page, "請輸入 LINE 登入頻道 ID 和 LIFF ID。");
	await press(page, toggle(page, line.liff));
	await press(page, button(page, "儲存"));
	await expect(message).toBeVisible();
	await press(page, toggle(page, line.liff));
	await expect(text(page, line.dirty)).toHaveCount(0);
	await expect(message).toHaveCount(0);
	await page.route(`**${path}`, (r) =>
		r.request().method() === "DELETE" ? r.abort() : r.fallback(),
	);
	await press(page, button(page, disconnect));
	await decide(page);
	await failure(page, disconnect, network);
	await expect(message).toHaveCount(0);
	await expect(heading(page, disconnect)).toBeVisible();
});

test("a system event retires a focused code replaced elsewhere", async ({ page, installation }) => {
	await put(installation);
	await page.goto(screen);
	await issue(page, installation);
	const code = field(page, line.code);
	await code.focus();
	await expect(code).toBeFocused();
	expect((await installation.api.post(`${path}/link-code`)).status()).toBe(200);
	await preferences(installation);
	await expect(code).toHaveCount(0);
	await expect(heading(page, photos)).toBeFocused();
});

test("status and pending identity follow section reopening and window visibility", async ({
	page,
	installation,
	isMobile,
}) => {
	await put(installation);
	await page.route("**/api/events", (r) => r.abort());
	const read = page.waitForResponse(`**${path}/liff-pending`);
	await page.goto(screen);
	expect(await (await read).json()).toEqual({ pending: false });
	await expect(text(page, line.none)).toHaveCount(2);
	const counter = fact(page, line.outcomes.verified);
	const identity = block(page, login).locator("bdi");
	const change = async (name: string) => {
		const delivery = await installation.mock.control.line.signedDelivery([], {
			url: `${installation.url}/api/line/webhook`,
		});
		expect(delivery.response.status).toBe(200);
		await pending(installation, page, name);
	};
	// Desktop keeps every panel mounted. Phone navigation unmounts the previous section.
	if (isMobile) {
		const back = page.getByRole("button", { name: "返回", exact: true });
		await press(page, back);
		await press(page, page.getByRole("link", { name: "語言與地區", exact: true }));
		await expect(panel(page)).toHaveCount(0);
		await change("Fern Example");
		await press(page, back);
		await press(page, navLine(page));
		await expect(counter).toHaveText("1");
		await expect(identity).toHaveText("Fern Example");
	}
	await change("Ivy Example");
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await expect(counter).toHaveText(isMobile ? "2" : "1");
	await expect(identity).toHaveText("Ivy Example");
});

test("never configured opens after Google with only the channel form and no LINE traffic", async ({
	page,
	installation,
}) => {
	const list = requests(page);
	await page.goto("/settings");
	await expect(page.getByRole("link", { name: "LINE", exact: true })).toBeVisible();
	const links = await page
		.locator('a[href^="/settings?section="]')
		.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("href")));
	const google = links.indexOf("/settings?section=google");
	expect(links.slice(google, google + 2)).toEqual(["/settings?section=google", screen]);
	await press(page, page.getByRole("link", { name: "LINE", exact: true }));
	await expect(heading(page, "頻道設定")).toBeVisible();
	await expect(panel(page).getByRole("switch", { checked: false })).toHaveCount(3);
	await expect(text(page, line.privacy)).toBeVisible();
	await expect(text(page, line.emulator)).toBeVisible();
	await expect(text(page, line.dirty)).toHaveCount(0);
	await expect(field(page, line.secret)).toHaveAttribute("type", "password");
	await expect(field(page, line.secret)).toHaveAccessibleDescription("");
	for (const name of [photos, menu, login, disconnect])
		await expect(heading(page, name)).toHaveCount(0);
	await expect(button(page, "測試連線")).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
	expect(list).toEqual([]);
	expect(installation.mock.control.requests).toEqual([]);
});

test("keyboard save, check and code keep the secret write-only across reload and later saves", async ({
	page,
	installation,
}) => {
	emulator(installation);
	await page.goto(screen);
	await fill(page);
	expect(await save(page)).toEqual({ ...input, base: { version: null } });
	const saved = await stored(installation);
	expect(saved).toMatchObject({
		enabled: true,
		channelId: "123",
		hasSecret: true,
		webhook: { enabled: true, linked: false },
		liff: { ...input.liff, linked: false },
	});
	for (const reload of [false, true]) {
		if (reload) await page.reload();
		const password = field(page, "頻道密鑰");
		await expect(password).toHaveValue("");
		await expect(password).toHaveAttribute("autocomplete", "new-password");
		await expect(password).toHaveAccessibleDescription("已儲存密鑰。留空即可沿用。");
		expect(await page.content()).not.toContain(secret);
		await expect(panel(page).getByRole("switch", { checked: true })).toHaveCount(3);
		await expect(field(page, "訊息頻道 ID")).toHaveValue("123");
	}
	await field(page, "LINE 登入頻道 ID").fill("678");
	expect(await save(page)).toMatchObject({ channelSecret: null, base: { version: saved.version } });
	expect((await stored(installation)).hasSecret).toBe(true);
	await press(page, button(page, "測試連線"));
	await expect(text(page, "連線成功。")).toBeVisible();
	expect((await stored(installation)).bot).toEqual({
		displayName: "Example Cards",
		basicId: "@example",
	});
	await issue(page, installation);
	await expect(
		text(page, "請用自己的 LINE 帳號，把這 8 個字元傳給官方帳號 (Example Cards)。"),
	).toBeVisible();
	await page.reload();
	for (const value of ["Example Cards", "@example"]) await expect(text(page, value)).toBeVisible();
});

test("server prerequisites refuse incomplete saves while malformed fields block submission locally", async ({
	page,
	installation,
}) => {
	await page.goto(screen);
	for (const [name, reason] of [
		[photos, "請輸入 LINE 頻道 ID 和密鑰。"],
		["從 LINE 開啟並用 LINE 登入", "請輸入 LINE 登入頻道 ID 和 LIFF ID。"],
	] as const) {
		await press(page, toggle(page, name));
		await press(page, button(page, "儲存"));
		await expect(text(page, reason)).toBeVisible();
		expect((await stored(installation)).version).toBeNull();
		await press(page, button(page, "取消"));
	}
	const list = requests(page);
	for (const [label, value, message, overLimit] of [
		["訊息頻道 ID", "12x", "請輸入 1 至 32 位數字，或留空。", false],
		["LINE 登入頻道 ID", "1".repeat(33), "已輸入 33 個字元，最多 32 個字元。", true],
		["LIFF ID", "456-bad", "請輸入 1 至 32 位數字、半形連字號及 8 個半形英數字，或留空。", false],
		["頻道密鑰", "x".repeat(1025), "已輸入 1025 個字元，最多 1024 個字元。", true],
	] as const) {
		await field(page, label).fill(value);
		await expect(field(page, label)).toHaveAccessibleDescription(message);
		if (overLimit) {
			await press(page, button(page, "儲存"));
			await expect(field(page, label)).toBeFocused();
		} else {
			await expect(button(page, "儲存")).toBeDisabled();
		}
		await press(page, button(page, "取消"));
	}
	expect(list).toEqual([]);
	expect(installation.mock.control.requests).toEqual([]);
});

test("failed check refreshes settings without an event and shows no invented profile", async ({
	page,
	installation,
}) => {
	await put(installation, { channelSecret: "wrong", liff: noLogin });
	await page.route("**/api/events", (r) => r.abort());
	const list = requests(page);
	await page.goto(screen);
	await expect(heading(page, photos)).toBeVisible();
	await expect(heading(page, menu)).toBeVisible();
	await expect(heading(page, login)).toHaveCount(0);
	await expect(text(page, "尚無紀錄")).toHaveCount(2);
	expect(list).toEqual(["GET /webhook-status"]);
	await put(installation, { channelSecret: null, liff: noLogin, webhook: { enabled: false } });
	await press(page, button(page, "測試連線"));
	await expect(text(page, "外部服務拒絕存取，請檢查 API 金鑰和存取權限。")).toBeVisible();
	await expect(toggle(page, photos)).not.toBeChecked();
	await expect(text(page, "尚未查詢官方帳號。")).toBeVisible();
	expect((await stored(installation)).bot).toBeNull();
	await expect(button(page, "建立連結碼")).toBeDisabled();
	await expect(text(page, "請先啟用 LINE 並開啟接收名片照片。")).toBeVisible();
});

test("stale save offers both choices and pins a typed secret to the visible channel", async ({
	page,
	installation,
}) => {
	await put(installation);
	await page.route("**/api/events", (r) => r.abort());
	await page.goto(screen);
	const id = field(page, "訊息頻道 ID");
	const notice = text(page, "設定已在別處變更，這次未儲存。已保留你的輸入，請核對目前儲存的值。");
	await press(page, toggle(page, photos));
	await expect(toggle(page, photos)).not.toBeChecked();
	await put(installation, { liff: { ...input.liff, loginChannelId: "777" } });
	await press(page, button(page, "儲存"));
	await expect(notice).toBeVisible();
	// Switch includes its description in the label.
	await expect(toggle(page, "接收名片照片 目前儲存的值為「已啟用」。")).not.toBeChecked();
	await expect(button(page, "取消")).toHaveCount(0);
	await expect(button(page, "儲存")).toHaveCount(0);
	await expect(button(page, "套用我的變更")).toBeEnabled();
	await press(page, button(page, "使用已儲存的值"));
	await expect(toggle(page, photos)).toBeChecked();
	await expect(field(page, "LINE 登入頻道 ID")).toHaveValue("777");
	await field(page, "頻道密鑰").fill(secret);
	await put(installation, { channelId: "999", channelSecret: "different" });
	await press(page, button(page, "儲存"));
	await expect(notice).toBeVisible();
	await expect(id).toHaveValue("123");
	await expect(id).toHaveAccessibleDescription("目前儲存的值為「999」。");
	await press(page, button(page, "套用我的變更"));
	await expect(notice).toHaveCount(0);
	expect((await stored(installation)).channelId).toBe("123");
	await press(page, button(page, "測試連線"));
	await expect(text(page, "連線成功。")).toBeVisible();
});

test("partial IDs and a lone secret expose only the applicable blocks", async ({
	page,
	installation,
}) => {
	const list = requests(page);
	const partial = {
		enabled: false,
		webhook: { enabled: false },
		liff: { ...noLogin, loginChannelId: "123" },
		channelSecret: null,
	};
	await put(installation, partial);
	await page.goto(screen);
	await expect(field(page, line.loginChannelId)).toHaveValue("123");
	await expect(heading(page, disconnect)).toHaveCount(0);
	await put(installation, {
		...partial,
		channelId: "",
		liff: { ...noLogin, liffId: input.liff.liffId },
	});
	await expect(field(page, line.liffId)).toHaveValue(input.liff.liffId);
	for (const name of [photos, menu, login, disconnect])
		await expect(heading(page, name)).toHaveCount(0);
	await expect(button(page, "測試連線")).toHaveCount(0);
	await put(installation, { ...partial, channelId: "", channelSecret: secret, liff: noLogin });
	await expect(field(page, "訊息頻道 ID")).toHaveValue("");
	await expect(heading(page, disconnect)).toBeVisible();
	await expect(heading(page, photos)).toHaveCount(0);
	await expect(heading(page, menu)).toHaveCount(0);
	expect(list).toEqual([]);
	await press(page, button(page, disconnect));
	await decide(page);
	await expect(heading(page, disconnect)).toHaveCount(0);
	await expect(heading(page, "頻道設定")).toBeFocused();
	expect((await stored(installation)).hasSecret).toBe(false);
});
test("the master switch gates codes but a stored connection remains testable", async ({
	page,
	installation,
}) => {
	await put(installation, { enabled: false });
	await page.goto(screen);
	await expect(button(page, "建立連結碼")).toBeDisabled();
	await expect(button(page, "測試連線")).toBeEnabled();
	await expect(button(page, "建立選單")).toBeEnabled();
	await press(page, button(page, "建立選單"));
	await expect(text(page, "請先開啟 LINE 功能。")).toBeVisible();
	expect(installation.mock.control.requests).toEqual([]);
});
test("photo unlink returns keyboard focus to the receiver heading", async ({
	page,
	installation,
}) => {
	await put(installation);
	await photoLink(installation);
	await page.goto(screen);
	await press(page, button(page, "取消連結"));
	await decide(page);
	await expect(button(page, "建立連結碼")).toBeEnabled();
	await expect(heading(page, photos)).toBeFocused();
	expect((await stored(installation)).webhook.linked).toBe(false);
});
test("no public URL explains both missing addresses", async ({ page, installation }) => {
	await put(installation);
	await page.goto(screen);
	await expect(text(page, "請設定 MYNETWORK_PUBLIC_URL，才能顯示公開網址。")).toHaveCount(2);
	for (const label of ["Webhook 網址", "LIFF 端點網址"])
		await expect(field(page, label)).toHaveCount(0);
});
test.describe("HTTP", () => {
	test.use({ serverEnv: { MYNETWORK_PUBLIC_URL: "http://cards.example.test" } });
	test("an insecure public URL explains the HTTPS requirement twice", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await page.goto(screen);
		await expect(text(page, "請使用不含帳密、查詢參數或片段的 HTTPS 公開網址。")).toHaveCount(2);
	});
});

test.describe("public HTTPS", () => {
	test.use({ serverEnv: { MYNETWORK_PUBLIC_URL: publicUrl } });
	test("signed link replaces the focused code via system events and unlink returns focus", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await page.goto(screen);
		await expect(field(page, "Webhook 網址")).toHaveValue(`${publicUrl}/api/line/webhook`);
		const { code } = await issue(page, installation);
		const codeField = field(page, "連結碼");
		await expect(codeField).toBeEnabled();
		await codeField.focus();
		await expect(codeField).toBeFocused();
		// The settings event must discard the code even if the counters lag behind.
		const waiting = await hold(page, `${path}/webhook-status`);
		await deliver(installation, code);
		await expect(text(page, linked)).toBeVisible();
		await expect(codeField).toHaveCount(0);
		expect(await page.content()).not.toContain(code);
		expect((await stored(installation)).webhook.linked).toBe(true);
		await expect(heading(page, photos)).toBeFocused();
		waiting.release();
		await press(page, button(page, "取消連結"));
		await expect(dialog(page)).toHaveAccessibleName("要取消接收照片的 LINE 帳號連結嗎？");
		await decide(page);
		await expect(button(page, "建立連結碼")).toBeEnabled();
		await expect(heading(page, photos)).toBeFocused();
		expect((await stored(installation)).webhook.linked).toBe(false);
	});

	test("a waiting code is shown only once and replacement invalidates the old code", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await page.goto(screen);
		const old = await issue(page, installation);
		await expect(text(page, line.replaceCode)).toBeVisible();
		await expect(text(page, line.enableReceiver)).toHaveCount(0);
		await page.reload();
		await expect(
			text(page, `連結碼已建立，有效期限為 ${old.time}。連結碼只會顯示一次。`),
		).toBeVisible();
		await expect(field(page, "連結碼")).toHaveCount(0);
		const next = await issue(page, installation, "建立新連結碼");
		await deliver(installation, old.code);
		expect((await stored(installation)).webhook.linked).toBe(false);
		await deliver(installation, next.code);
		await expect(text(page, linked)).toBeVisible();
		expect((await stored(installation)).webhook.linked).toBe(true);
	});

	test("a superseded code disappears on status refresh even before linking", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await page.goto(screen);
		const first = await issue(page, installation);
		const replacement = await (await installation.api.post(`${path}/link-code`)).json();
		await press(page, button(page, "重新整理"));
		await expect(
			text(page, `連結碼已建立，有效期限為 ${date(replacement.expiresAt)}。連結碼只會顯示一次。`),
		).toBeVisible();
		await expect(field(page, "連結碼")).toHaveCount(0);
		expect(await page.content()).not.toContain(first.code);
		expect(await page.content()).not.toContain(replacement.code);
		await expect(page.locator("body")).not.toBeFocused();
	});

	test("delivery counts omit zeros, refresh once and never poll during five idle seconds", async ({
		page,
		installation,
	}) => {
		await put(installation);
		const url = `${installation.url}/api/line/webhook`;
		const line = installation.mock.control.line;
		await line.signedDelivery([], { url });
		await photoLink(installation);
		const list = requests(page);
		await page.goto(screen);
		await expect(fact(page, "通過 Webhook 驗證")).toHaveText("1");
		await expect(fact(page, "已連結帳號")).toHaveText("1");
		await expect(fact(page, "最近一次結果")).toHaveText("已連結帳號");
		const initial = await status(installation);
		await expect(fact(page, "開始統計時間")).toHaveText(date(initial.since));
		await expect(fact(page, "上次收到已簽署請求的時間")).toHaveText(date(initial.lastSignedAt));
		expect((await line.signedDelivery([], { url, signature: "wrong" })).response.status).toBe(401);
		await expect(text(page, "簽章缺漏或不符")).toHaveCount(0);
		await expect(panel(page).locator("dl").first().locator("dt")).toHaveCount(5);
		await press(page, button(page, "重新整理"));
		await expect(fact(page, "簽章缺漏或不符")).toHaveText("1");
		const reads = () => list.filter((item) => item === "GET /webhook-status");
		expect(reads()).toHaveLength(2);
		await page.waitForTimeout(5000);
		expect(reads()).toHaveLength(2);
	});

	test("unsaved edits and offline state lock actions, cancel restores the stored configuration", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await photoLink(installation);
		await pending(installation, page);
		await installation.api.post(`${path}/rich-menu`, { data: {} });
		await page.goto(screen);
		await expect(button(page, "連結這個 LINE 帳號")).toBeEnabled();
		await expect(button(page, "移除選單")).toBeEnabled();
		const actions = panel(page)
			.getByRole("button")
			.filter({ hasNotText: /^(儲存|取消)$/ });
		const count = await actions.count();
		expect(count).toBeGreaterThanOrEqual(9);
		await field(page, "LIFF ID").fill("456-Qwer5678");
		await expect(text(page, "請先儲存或取消變更。")).toHaveCount(1);
		for (const control of await actions.all()) await expect(control).toBeDisabled();
		await press(page, button(page, "取消"));
		await expect(field(page, "LIFF ID")).toHaveValue(input.liff.liffId);
		await expect(heading(page, line.channel)).toBeFocused();
		for (const control of await actions.all()) await expect(control).toBeEnabled();
		await page.context().setOffline(true);
		for (const control of await panel(page).locator("button,input,textarea").all())
			await expect(control).toBeDisabled();
		await page.context().setOffline(false);
		await expect(button(page, "測試連線")).toBeEnabled();
		await expectNoHorizontalOverflow(page);
	});

	test("personal menu facts, replacement decisions, check and removal", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await photoLink(installation);
		await page.goto(screen);
		const list = requests(page);
		const state = installation.mock.control.line.state;
		await expect(button(page, line.create)).toBeEnabled();
		await expect(text(page, line.menuId)).toHaveCount(0);
		await expect(panel(page).getByText("選擇選單連結的開啟方式：", { exact: false })).toBeVisible();
		await press(page, button(page, "建立選單"));
		await expect(button(page, "重新建立")).toBeEnabled();
		const saved = await stored(installation);
		expect(saved.richMenuId).toBe(state.userMenus.get(owner));
		await expect(fact(page, "選單 ID")).toHaveText(saved.richMenuId ?? "");
		await expect(fact(page, "開啟方式")).toHaveText("外部瀏覽器");
		await expect(fact(page, "選單語言")).toHaveText("繁體中文");
		await expect(fact(page, line.language).getByText("繁體中文", { exact: true })).toHaveAttribute(
			"lang",
			"zh-Hant-TW",
		);
		await expect(fact(page, "建立時間")).toHaveText(date(saved.richMenuCreatedAt ?? ""));
		await press(page, button(page, "向 LINE 查詢"));
		await expect(text(page, "選單存在，已連結到你的帳號。")).toBeVisible();
		const foreign = `richmenu-${"b".repeat(32)}`;
		state.userMenus.set(owner, foreign);
		const inside = panel(page).getByRole("radio", { name: line.inside, exact: true });
		await text(page, line.inside).click();
		await expect(inside).toBeChecked();
		const create = button(page, "重新建立");
		await press(page, create);
		await expect(dialog(page)).toHaveAccessibleName("你的 LINE 帳號已有其他圖文選單。要取代嗎？");
		await decide(page, "取消");
		await expect(create).toBeEnabled();
		await expect(heading(page, menu)).toBeFocused();
		expect(list.filter((x) => x === "POST /rich-menu")).toHaveLength(2);
		expect(state.userMenus.get(owner)).toBe(foreign);
		await expect(inside).toBeChecked();
		await expect(text(page, "選單存在，已連結到你的帳號。")).toHaveCount(0);
		await press(page, create);
		await decide(page);
		await expect(create).toBeEnabled();
		expect(list.filter((x) => x === "POST /rich-menu")).toHaveLength(4);
		const next = await stored(installation);
		expect(next.richMenuId).not.toBe(saved.richMenuId);
		expect(next.richMenuId).toBe(state.userMenus.get(owner));
		expect(next.richMenuTarget).toBe("liff");
		expect(
			(await installation.api.post(`${path}/rich-menu`, { data: { target: "browser" } })).status(),
		).toBe(200);
		await expect(fact(page, line.target)).toHaveText(line.browser);
		await expect(panel(page).getByRole("radio", { name: line.browser, exact: true })).toBeChecked();
		await press(page, button(page, "移除選單"));
		await expect(dialog(page)).toHaveAccessibleName("要從 LINE 刪除已記錄的選單和未清理的選單嗎？");
		await decide(page);
		await expect(button(page, "移除選單")).toHaveCount(0);
		await expect(heading(page, menu)).toBeFocused();
		expect((await stored(installation)).richMenuId).toBeNull();
		expect(state.userMenus.has(owner)).toBe(false);
	});

	test("upload and cleanup failures expose both IDs, retry clears the unfinished menu and LIFF refusal comes from LINE settings", async ({
		page,
		installation,
	}) => {
		await put(installation, { liff: noLogin });
		await photoLink(installation);
		await page.route("**/api/events", (r) => r.abort());
		await page.goto(screen);
		const control = installation.mock.control;
		control.enqueue({}, {}, {}, { status: 400 }, {}, { status: 503 });
		await press(page, button(page, "建立選單"));
		await expect(button(page, "移除選單")).toBeEnabled();
		const { unfinishedMenuId: id } = await stored(installation);
		expect(id).toBeTruthy();
		const unfinished = text(page, `選單 ${id} 尚未清理。下次建立或移除選單時會一併清除。`);
		await expect(unfinished).toBeVisible();
		await expect(text(page, `未清理的選單 ID 為 ${id}。`)).toBeVisible();
		await press(page, button(page, disconnect));
		await expect(dialog(page).locator("p > span")).toHaveText([
			"• 已儲存的頻道密鑰",
			"• 照片接收帳號連結",
			"• 圖文選單紀錄",
			line.leaveMenu,
			line.keepIds,
		]);
		await decide(page, "取消");
		await press(page, button(page, "建立選單"));
		await expect(button(page, "重新建立")).toBeEnabled();
		const old = await stored(installation);
		expect(old.unfinishedMenuId).toBeNull();
		expect(control.line.state.menus.has(id ?? "")).toBe(false);
		await expect(unfinished).toHaveCount(0);
		control.enqueue({}, {}, {}, {}, {}, { status: 500 });
		await press(page, button(page, "重新建立"));
		await expect(text(page, `新選單已連結，但無法刪除舊選單 ${old.richMenuId}。`)).toBeVisible();
		const next = await stored(installation);
		expect(next.unfinishedMenuId).toBe(old.richMenuId);
		expect(next.richMenuId).toBe(control.line.state.userMenus.get(owner));
		await text(page, "LINE 內（LIFF）").click();
		await press(page, button(page, "重新建立"));
		await expect(text(page, "請開啟 LIFF 並輸入 LINE 登入頻道 ID 和 LIFF ID。")).toBeVisible();
	});

	test("English headings, switches, outcomes and three menu checks follow the installation language", async ({
		page,
		installation,
	}) => {
		await put(installation);
		const line = installation.mock.control.line;
		await line.signedDelivery([], { url: `${installation.url}/api/line/webhook` });
		await photoLink(installation);
		await setUiLanguage(page, "en");
		await page.goto(screen);
		for (const name of [
			"Channel settings",
			"Receiving card photos",
			"Personal rich menu",
			"LINE sign-in",
			"Disconnect LINE",
		])
			await expect(heading(page, name)).toBeVisible();
		for (const name of [
			"Enable LINE Turning this off stops photo reception, menu operations and LINE sign-in. All settings stay saved.",
			"Receive card photos",
			"Open from LINE and sign in with LINE",
		])
			await expect(toggle(page, name)).toBeChecked();
		for (const name of ["Webhook verified", "Account linked"])
			await expect(fact(page, name)).toHaveText("1");
		const check = async (value: string) => {
			await press(page, button(page, "Check with LINE"));
			await expect(text(page, value)).toBeVisible();
		};
		await check("Menu not found at LINE.");
		await press(page, button(page, "Create menu"));
		await expect(button(page, "Create again")).toBeEnabled();
		await check("The menu exists and is linked to you.");
		line.state.userMenus.delete(owner);
		await check("The menu exists but is not linked to you.");
		const hint = text(
			page,
			"The menu still uses the previous language. Create it again to update the text.",
		);
		await expect(hint).toHaveCount(0);
		await preferences(installation);
		await expect(hint).toBeVisible();
		await text(page, "Inside LINE (LIFF)").click();
		await press(page, button(page, "Create again"));
		await expect(hint).toHaveCount(0);
		expect(await stored(installation)).toMatchObject({
			richMenuLanguage: "en",
			richMenuTarget: "liff",
		});
		await page.reload();
		await expect(
			panel(page).getByRole("radio", { name: "Inside LINE (LIFF)", exact: true }),
		).toBeChecked();
		await expectNoHorizontalOverflow(page);
	});

	test("sign-in link, unlink and confirmation of a pending identity in this browser", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await loginLink(installation);
		await page.route("**/api/events", (r) => r.abort());
		const list = requests(page);
		await page.goto(screen);
		await expect(field(page, "LIFF 端點網址")).toHaveValue(`${publicUrl}/line`);
		await expect(text(page, `https://liff.line.me/${input.liff.liffId}`)).toBeVisible();
		await expect(text(page, signedIn)).toBeVisible();
		expect(list).not.toContain("GET /liff-pending");
		await press(page, button(page, "取消連結"));
		await expect(dialog(page)).toHaveAccessibleName("要取消用來登入的 LINE 帳號連結嗎？");
		await decide(page);
		await expect(text(page, signedIn)).toHaveCount(0);
		await expect(heading(page, login)).toBeFocused();
		expect((await stored(installation)).liff.linked).toBe(false);
		await expect(text(page, line.loginHelp)).toBeVisible();
		await expect(button(page, line.refresh)).toBeEnabled();
		await pending(installation, page);
		await press(page, button(page, line.refresh));
		await expect(panel(page).locator("p", { has: page.locator("bdi") })).toHaveText(
			"此瀏覽器待連結的 LINE 帳號 · Fern Example",
		);
		const link = button(page, "連結這個 LINE 帳號");
		await press(page, link);
		await expect(dialog(page).locator("bdi")).toHaveText("Fern Example");
		await decide(page, "暫時不要");
		await expect(link).toBeFocused();
		await press(page, link);
		const confirm = dialog(page).getByRole("button", { name: "連結", exact: true });
		await expect(confirm).toBeEnabled();
		await page.context().setOffline(true);
		await expect(confirm).toBeDisabled();
		await page.context().setOffline(false);
		await expect(confirm).toBeEnabled();
		await decide(page, "連結");
		await expect(text(page, signedIn)).toBeVisible();
		expect((await stored(installation)).liff.linked).toBe(true);
		await expect(heading(page, login)).toBeFocused();
		await expect(link).toHaveCount(0);
	});

	const losses = [
		"• 已儲存的頻道密鑰",
		"• 照片接收帳號連結",
		"• LINE 登入帳號連結",
		"• 上次查詢的官方帳號資料",
		"• 圖文選單紀錄",
		"選單仍會留在 LINE，請先移除選單。",
	];
	async function complete(i: Installation) {
		await put(i);
		await photoLink(i);
		await loginLink(i);
		expect((await i.api.post(`${path}/check`)).status()).toBe(200);
		expect((await i.api.post(`${path}/rich-menu`, { data: {} })).status()).toBe(200);
		return stored(i);
	}
	test("a channel change elsewhere clears both check results", async ({ page, installation }) => {
		await complete(installation);
		await page.goto(screen);
		await expect(button(page, line.test)).toBeEnabled();
		await expect(text(page, line.connected)).toHaveCount(0);
		await press(page, button(page, line.test));
		await expect(text(page, line.connected)).toBeVisible();
		await press(page, button(page, line.check));
		await expect(text(page, line.existsLinked)).toBeVisible();
		await expect(text(page, line.connected)).toBeVisible();
		await put(installation, { channelId: "789", channelSecret: "another-secret" });
		await expect(field(page, line.channelId)).toHaveValue("789");
		await expect(text(page, line.connected)).toHaveCount(0);
		await expect(text(page, line.existsLinked)).toHaveCount(0);
	});

	test("disconnect lists an unfinished menu even after the other losses are cleared", async ({
		page,
		installation,
	}) => {
		await put(installation, { liff: noLogin });
		await photoLink(installation);
		await page.goto(screen);
		installation.mock.control.enqueue({}, {}, {}, { status: 400 }, {}, { status: 503 });
		await press(page, button(page, line.create));
		await expect(button(page, line.remove)).toBeEnabled();
		expect((await installation.api.delete(`${path}/link`)).ok()).toBe(true);
		await put(installation, { ...off, liff: noLogin });
		expect((await stored(installation)).unfinishedMenuId).toBeTruthy();
		await expect(heading(page, menu)).toHaveCount(0);
		await press(page, button(page, disconnect));
		await expect(dialog(page).locator("p > span")).toHaveText([
			"• 圖文選單紀錄",
			line.leaveMenu,
			line.keepIds,
		]);
		await decide(page, "取消");
	});

	async function heldAction(
		page: Page,
		name: string,
		label: string,
		endpoint: string,
		confirm = false,
	) {
		const action = block(page, name).getByRole("button", { name: label, exact: true });
		const held = await hold(page, path + endpoint);
		try {
			await press(page, action);
			if (confirm) await decide(page);
			await held.arrived;
			await expect(action).toHaveAttribute("aria-busy", "true");
			await expect(busy(page)).toHaveCount(1);
			await expect(panel(page).locator(":is(button,input,select,textarea):enabled")).toHaveCount(0);
			await expect(heading(page, name)).toBeFocused();
		} finally {
			held.release();
		}
		await idle(page);
	}

	test("held link code and both unlink actions lock the panel and focus their heading", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await loginLink(installation);
		await page.goto(screen);
		await heldAction(page, photos, line.createCode, "/link-code");
		const code = field(page, line.code);
		await expect(code).toHaveValue(/^[A-Z2-9]{8}$/);
		await deliver(installation, await code.inputValue());
		await expect(text(page, linked)).toBeVisible();
		await heldAction(page, photos, line.unlink, "/link", true);
		await expect(button(page, line.createCode)).toBeEnabled();
		await heldAction(page, login, line.unlink, "/liff-link", true);
		await expect(text(page, line.loginHelp)).toBeVisible();
	});

	test("held menu actions and disconnect lock the panel and focus their heading", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await photoLink(installation);
		await page.goto(screen);
		await heldAction(page, menu, line.create, "/rich-menu");
		await expect(button(page, line.again)).toBeEnabled();
		await heldAction(page, menu, line.check, "/rich-menu/check");
		await expect(text(page, line.existsLinked)).toBeVisible();
		await heldAction(page, menu, line.remove, "/rich-menu", true);
		await expect(button(page, line.remove)).toHaveCount(0);
		await heldAction(page, disconnect, disconnect, "", true);
		await expect(heading(page, disconnect)).toHaveCount(0);
	});

	test("menu checks and removals replace earlier results and failures", async ({
		page,
		installation,
	}) => {
		await complete(installation);
		await page.goto(screen);
		const control = installation.mock.control;
		const alert = block(page, menu).getByRole("alert");
		const result = text(page, line.existsLinked);
		const check = button(page, line.check);
		const remove = button(page, line.remove);
		const failed = "外部服務無法完成請求，請檢查服務設定或稍後再試。";
		control.enqueue({ status: 500 });
		await press(page, check);
		await failure(page, menu, failed);
		for (const action of [line.again, line.remove]) {
			control.enqueue({ status: 500 });
			await press(page, button(page, action));
			if (action === line.remove) await decide(page);
			await failure(page, menu, failed);
			await expect(result).toHaveCount(0);
			await press(page, check);
			await expect(result).toBeVisible();
			await expect(alert).toHaveCount(0);
		}
		await text(page, line.inside).click();
		await press(page, remove);
		await decide(page);
		await expect(remove).toHaveCount(0);
		await expect(result).toHaveCount(0);
		await expect(panel(page).getByRole("radio", { name: line.inside })).toBeChecked();
	});

	test("dropping save lists exactly the affected links, secret, profile and menu before any PUT", async ({
		page,
		installation,
	}) => {
		const before = await complete(installation);
		const list = requests(page);
		await page.goto(screen);
		await expect(text(page, signedIn)).toBeVisible();
		await expect(text(page, linked)).toBeVisible();
		await expectNoHorizontalOverflow(page);
		expect(list).toEqual(["GET /webhook-status"]);
		const description = dialog(page).locator("p > span");
		await field(page, "LIFF ID").fill("456-Abcd9999");
		await press(page, button(page, "儲存"));
		await expect(description).toHaveText(["• LINE 登入帳號連結"]);
		await decide(page, "取消");
		await press(page, button(page, "取消"));
		await field(page, "訊息頻道 ID").fill("789");
		// The receiver cannot stay on when changing channels without a replacement secret.
		await press(page, toggle(page, photos));
		await press(page, button(page, "儲存"));
		await expect(description).toHaveText(losses);
		await decide(page, "取消");
		await expect(button(page, "儲存")).toBeFocused();
		expect(list).not.toContain("PUT ");
		expect(await stored(installation)).toEqual(before);
		await press(page, button(page, "儲存"));
		await decide(page);
		await expect(heading(page, menu)).toHaveCount(0);
		await expect(text(page, signedIn)).toHaveCount(0);
		expect(await stored(installation)).toMatchObject({
			channelId: "789",
			hasSecret: false,
			webhook: { linked: false },
			liff: { linked: false },
			bot: null,
			richMenuId: null,
			unfinishedMenuId: null,
		});
	});

	test("disconnect confirms all losses, leaves IDs and never calls LINE", async ({
		page,
		installation,
	}) => {
		const before = await complete(installation);
		const count = installation.mock.control.requests.length;
		await page.goto(screen);
		await press(page, button(page, disconnect));
		await expect(dialog(page).locator("p > span")).toHaveText([
			...losses,
			"所有開關都會關閉，並保留各項 ID。",
		]);
		const request = page.waitForRequest((r) => r.url().endsWith(path) && r.method() === "DELETE");
		await decide(page);
		expect((await request).postDataJSON()).toEqual({ base: { version: before.version } });
		await expect(heading(page, photos)).toHaveCount(0);
		await expect(heading(page, menu)).toHaveCount(0);
		await expect(heading(page, disconnect)).toHaveCount(0);
		await expect(heading(page, line.channel)).toBeFocused();
		await expect(panel(page).getByRole("switch", { checked: false })).toHaveCount(3);
		await expect(field(page, "訊息頻道 ID")).toHaveValue("123");
		await expect(heading(page, login)).toBeVisible();
		expect(await stored(installation)).toMatchObject({
			channelId: "123",
			enabled: false,
			hasSecret: false,
			webhook: { enabled: false, linked: false },
			liff: { ...input.liff, enabled: false, linked: false },
			bot: null,
			richMenuId: null,
			unfinishedMenuId: null,
		});
		expect(installation.mock.control.requests).toHaveLength(count);
	});

	test("disconnect conflict refreshes the stored version for a second explicit attempt", async ({
		page,
		installation,
	}) => {
		await put(installation);
		await page.route("**/api/events", (r) => r.abort());
		await page.goto(screen);
		await press(page, button(page, disconnect));
		await put(installation, { channelId: "789" });
		await decide(page);
		await expect(text(page, "其他裝置已變更 LINE 設定，請重新載入後再試。")).toBeVisible();
		await expect(field(page, "訊息頻道 ID")).toHaveValue("789");
		expect((await stored(installation)).hasSecret).toBe(true);
		await press(page, button(page, disconnect));
		await decide(page);
		await expect(heading(page, photos)).toHaveCount(0);
		expect((await stored(installation)).hasSecret).toBe(false);
	});
});

test("a held connection check or save locks conflicting controls and keeps keyboard focus", async ({
	page,
	installation,
}) => {
	await put(installation);
	await page.goto(screen);
	const id = field(page, "訊息頻道 ID");
	for (const method of ["POST", "PUT"] as const) {
		const checking = method === "POST";
		if (!checking) await field(page, "LIFF ID").fill("456-Qwer5678");
		const action = button(page, checking ? "測試連線" : "儲存");
		const held = await holdReply(
			page,
			checking ? "/settings/line/check" : "/settings/line",
			action,
			method,
		);
		try {
			await expect(action).toBeDisabled();
			await expect(id).toBeDisabled();
			await expect(button(page, "建立選單")).toBeDisabled();
			await expect(heading(page, "頻道設定")).toBeFocused();
		} finally {
			held.release();
		}
		await expect(id).toBeEnabled();
		await expect(button(page, "建立選單")).toBeEnabled();
	}
	const after = await stored(installation);
	expect(after.liff.liffId).toBe("456-Qwer5678");
	expect(after.bot?.displayName).toBe("Example Cards");
});
