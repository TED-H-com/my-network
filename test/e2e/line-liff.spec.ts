import type { Page, Route } from "@playwright/test";
import { renderTestCard } from "../helpers/images.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const sub = `U${"1".repeat(32)}`,
	liffId = "456-Abcd1234";
const sdk = "**/liff/edge/2/sdk.js";
const primary = "/line?liff.state=%2Fcapture";
const setting = {
	base: null,
	enabled: true,
	channelId: "",
	channelSecret: null,
	webhook: { enabled: false },
	liff: { enabled: true, liffId, loginChannelId: "456" },
};
async function enable(installation: Installation, page?: Page) {
	const { api, mock } = installation;
	const response = await api.put("/api/settings/line", {
		data: setting,
	});
	expect(response.status()).toBe(200);
	const line = mock.control.line;
	line.state.users.set(sub, { name: "Fern Example" });
	const liff = line.state.liff;
	liff.ids.add(liffId);
	liff.loggedIn = true;
	liff.inClient = true;
	liff.token = line.issueIdToken("456", sub);
	await page?.context().clearCookies();
	return liff;
}

function requests(page: Page, origin: string, method?: string) {
	const paths: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.origin === origin && (!method || request.method() === method)) paths.push(url.pathname);
	});
	return paths;
}

async function linkAccount(installation: Installation, page: Page) {
	const liff = await enable(installation, page);
	const { api } = installation;
	const res = await api.post("/line/session", {
		form: { id_token: liff.token ?? "" },
		maxRedirects: 0,
	});
	expect(res.status()).toBe(303);
	const { tag } = await (await api.get("/api/settings/line/liff-pending")).json();
	expect((await api.post("/api/settings/line/liff-link", { data: { tag } })).status()).toBe(204);
	return liff;
}

async function observeFlow(page: Page) {
	const documents: string[] = [];
	const calls: string[] = [];
	page.on("request", (request) => {
		if (request.isNavigationRequest()) {
			const { pathname, search } = new URL(request.url());
			documents.push(`${request.method()} ${pathname}${search}`);
		}
	});
	page.on("console", (message) => {
		if (message.text().startsWith("LIFF ")) calls.push(message.text());
	});
	// Observe calls in each document, including the one replaced by external login.
	await page.route(sdk, async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			response,
			body: `${await response.text()}
			const {init, login, getIDToken} = window.liff;
			window.liff.init = options => { console.log("LIFF init", location.pathname); return init(options); };
			window.liff.login = options => { console.log("LIFF login", options.redirectUri); return login(options); };
			window.liff.getIDToken = () => { console.log("LIFF token", location.pathname); return getIDToken(); };
		`,
		});
	});
	return { documents, calls };
}

test("LINE initializes both documents and submits only once before Capture with no local API traffic", async ({
	page,
	installation,
}) => {
	const { url } = installation;
	const liff = await linkAccount(installation, page);
	const paths = requests(page, url);
	const { documents, calls } = await observeFlow(page);
	const entry = `${primary}&code=private-code`;
	await page.goto(entry, { waitUntil: "commit" });
	await expect(page).toHaveURL("/capture");
	await expect(page.getByRole("heading", { name: "新增名片", exact: true })).toBeVisible();
	expect(documents).toEqual([
		`GET ${entry}`,
		"GET /line/capture",
		"POST /line/session",
		"GET /capture",
	]);
	expect(calls).toEqual(["LIFF init /line", "LIFF init /line/capture", "LIFF token /line/capture"]);
	expect(paths.slice(0, paths.indexOf("/capture") + 1)).toEqual([
		"/line",
		"/line/capture",
		"/line/session",
		"/capture",
	]);
	expect(installation.output()).not.toContain("private-code");
	expect(installation.output()).not.toContain(liff.token);
});

test("outside LINE reinitializes after a clean login callback and submits once for Cards", async ({
	page,
	installation,
}) => {
	const liff = await linkAccount(installation, page);
	liff.inClient = false;
	liff.loggedIn = false;
	const { documents, calls } = await observeFlow(page);
	const entry = "/line?liff.state=%2Fcards&code=once";
	await page.goto(entry, { waitUntil: "commit" });
	await expect(page).toHaveURL("/cards");
	expect(documents).toEqual([
		`GET ${entry}`,
		"GET /line/cards",
		"GET /line/cards?code=mock-callback",
		"POST /line/session",
		"GET /cards",
	]);
	expect(calls).toEqual([
		"LIFF init /line",
		"LIFF init /line/cards",
		`LIFF login ${installation.url}/line/cards`,
		"LIFF init /line/cards",
		"LIFF token /line/cards",
	]);
});

test("an explicit key beats a conflicting state and an unknown state lands at home", async ({
	page,
	installation,
}) => {
	await linkAccount(installation, page);
	await page.goto("/line/people?liff.state=%2Fcards&code=once");
	await expect(page).toHaveURL("/people");
	await page.context().clearCookies();
	await page.goto("/line?liff.state=%2Funknown&code=once");
	await expect(page).toHaveURL("/");
});

test("an unknown LIFF ID or missing token offers retry and ordinary sign-in without posting", async ({
	page,
	installation,
}) => {
	const liff = await enable(installation, page);
	const paths = requests(page, installation.url);
	liff.ids.clear();
	await page.goto("/line/capture?liff.state=once");
	await expect(page.getByRole("link", { name: "再試一次" })).toHaveJSProperty(
		"href",
		`${installation.url}/line/capture`,
	);
	await expectNoHorizontalOverflow(page);
	liff.ids.add(liffId);
	liff.loggedIn = false;
	liff.token = null;
	expect(
		(
			await installation.api.put("/api/settings/preferences", {
				data: { language: "en", defaultRegion: "TW", base: null },
			})
		).status(),
	).toBe(200);
	await page.getByRole("link", { name: "再試一次" }).click();
	await expect(page.getByRole("link", { name: "Try again" })).toBeVisible();
	await expect(page.getByRole("link", { name: "Go to regular sign-in" })).toHaveAttribute(
		"href",
		"/login?next=%2Fcapture",
	);
	await expect(page.locator("#signing")).toBeHidden();
	await expectNoHorizontalOverflow(page);
	expect(paths).toEqual(["/line/capture", "/line/capture"]);
	expect(installation.mock.control.requests.map((r) => r.path)).toEqual([
		"/liff/edge/2/sdk.js",
		"/liff/edge/2/sdk.js",
	]);
});

test("the document policy blocks a same-origin fetch to the API", async ({
	page,
	installation,
	context,
}) => {
	const liff = await enable(installation, page);
	liff.ids.clear();
	// Use a separate page because the ordinary fixture rejects even deliberate policy violations.
	const probe = await context.newPage();
	await probe.goto("/line");
	const directive = await probe.evaluate(async () => {
		const blocked = new Promise<string>((resolve) =>
			document.addEventListener(
				"securitypolicyviolation",
				(event) => resolve(event.effectiveDirective),
				{ once: true },
			),
		);
		try {
			await fetch("/api/health");
			return "allowed";
		} catch {
			return blocked;
		}
	});
	expect(directive).toBe("connect-src");
	await probe.close();
});

for (const en of [false, true]) {
	test(`first sign-in asks before linking in ${en ? "English" : "Traditional Chinese"} and the next visit uses LINE`, async ({
		installation,
		page,
	}) => {
		const liff = await enable(installation, page);
		await page.goto("/line");
		await expect(page).toHaveURL(/\/login\?notice=line_pending$/);
		if (en) await page.getByText("EN", { exact: true }).click();
		await expect(
			page.getByRole("status").filter({ hasText: en ? "choose whether" : "選擇是否" }),
		).toBeVisible();
		await page.getByLabel(en ? "Passphrase" : "通行密語").fill(PASSPHRASE);
		await page.getByRole("button", { name: en ? "Sign in" : "登入", exact: true }).click();
		const dialog = page.getByRole("dialog", {
			name: en
				? "Link this LINE account to My Network?"
				: "要將這個 LINE 帳號連結到「我的人脈」嗎？",
		});
		await expect(dialog.getByText("Fern Example")).toBeVisible();
		await expectNoHorizontalOverflow(page);
		const link = dialog.getByRole("button", { name: en ? "Link" : "連結", exact: true });
		await link.focus();
		await page.keyboard.press("Enter");
		await expect(dialog).toHaveCount(0);
		await expect(page.locator("h1:visible").first()).toBeFocused();
		await page.context().clearCookies();
		await page.goto("/line/capture");
		await expect(page).toHaveURL(/\/capture$/);
		await expect(
			page.getByRole("heading", { name: en ? "Add card" : "新增名片", exact: true }),
		).toBeVisible();
		await page.context().clearCookies();
		liff.token = installation.mock.control.line.issueIdToken("456", `U${"9".repeat(32)}`);
		await page.goto("/line");
		await expect(
			page.getByText(en ? /does not match the linked account/ : /已連結的帳號不符/),
		).toBeVisible();
	});
}

test("Not now leaves the LINE identity unlinked", async ({ page, installation }) => {
	await enable(installation, page);
	await page.goto("/line");
	await page.getByLabel("通行密語").fill(PASSPHRASE);
	await page.getByRole("button", { name: "登入", exact: true }).click();
	await page.getByRole("button", { name: "暫時不要" }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await page.context().clearCookies();
	await page.goto("/line");
	await expect(page).toHaveURL(/\/login\?notice=line_pending$/);
});

test.describe("prefixed LINE entry", () => {
	test.use({
		serviceWorkers: "allow",
		serverEnv: { MYNETWORK_PUBLIC_URL: "https://cards.example.test/app" },
	});

	test("keeps the prefix through retry, browser login and form submission without caching LIFF", async ({
		page,
		installation,
	}) => {
		const liff = await enable(installation, page);
		liff.ids.clear();
		await page.goto("/login");
		await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
		const shell = () => page.evaluate(async () => (await caches.match("/"))?.text());
		const initial = await shell();
		expect(initial).toContain('id="root"');
		const response = await page.goto("/app/line?liff.state=%2Fcards&code=once");
		expect(response?.fromServiceWorker()).toBe(false);
		const retry = page.locator("#retry");
		await expect(retry).toBeVisible();
		await expect(retry).toHaveJSProperty("href", `${installation.url}/app/line/cards`);
		const secondary = await page.goto("/app/line/cards");
		expect(secondary?.fromServiceWorker()).toBe(false);
		await expect(retry).toBeVisible();
		expect(await shell()).toBe(initial);
		liff.ids.add(liffId);
		liff.loggedIn = false;
		liff.inClient = false;
		const { documents } = await observeFlow(page);
		await retry.click();
		await expect(page).toHaveURL(/\/login\?notice=line_pending&next=%2Fcards$/);
		expect(documents.filter((request) => request.includes("/app/"))).toEqual([
			"GET /app/line/cards",
			"GET /app/line/cards?code=mock-callback",
			"POST /app/line/session",
		]);
		expect(await shell()).toBe(initial);
	});
});

test.describe("service worker navigation", () => {
	test.use({ serviceWorkers: "allow" });

	test("the active service worker always bypasses LINE navigations and never replaces the offline shell", async ({
		page,
		installation,
		context,
	}) => {
		const liff = await enable(installation, page);
		liff.ids.clear();
		await page.goto("/login");
		await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
		const shell = () => page.evaluate(async () => (await caches.match("/"))?.text());
		expect(await page.evaluate(() => caches.keys())).toContain("my-network-shell-v3");
		const initial = await shell();
		expect(initial).toContain('id="root"');
		const policies = new Set<string>();
		for (const path of ["/line", "/line/capture", "/line", "/line/capture"]) {
			const response = await page.goto(path);
			expect(response?.fromServiceWorker()).toBe(false);
			policies.add(response?.headers()["content-security-policy"] ?? "");
			await expect(page.getByRole("link", { name: "再試一次" })).toBeVisible();
			expect(await shell()).toBe(initial);
			expect(await page.evaluate(async (url) => !!(await caches.match(url)), path)).toBe(false);
		}
		expect(policies.size).toBe(4);
		await context.setOffline(true);
		try {
			for (const path of ["/line", "/line/people"]) {
				const offline = await context.newPage();
				await expect(offline.goto(path)).rejects.toThrow(/ERR_INTERNET_DISCONNECTED|ERR_FAILED/);
				await offline.close();
			}
		} finally {
			await context.setOffline(false);
		}
	});
});

test("ordinary sign-in while LINE is off makes no LINE requests and shows no dialog", async ({
	page,
	installation,
}) => {
	await page.context().clearCookies();
	const paths = requests(page, installation.url);
	await page.goto("/login");
	await page.getByLabel("通行密語").fill(PASSPHRASE);
	await page.getByRole("button", { name: "登入", exact: true }).click();
	await expect(page.getByRole("navigation").first()).toBeVisible();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	expect(paths.some((path) => path.includes("/line"))).toBe(false);
	expect(installation.mock.control.requests).toEqual([]);
});

test("replacing the pending cookie changes the preview and a stale confirmation cannot link a different account", async ({
	page,
	installation,
}) => {
	const liff = await enable(installation, page);
	const line = installation.mock.control.line;
	await page.goto("/line");
	await expect(page).toHaveURL(/notice=line_pending$/);
	const second = `U${"2".repeat(32)}`;
	line.state.users.set(second, { name: "Example Maple" });
	liff.token = line.issueIdToken("456", second);
	await page.goto("/line");
	await page.getByLabel("通行密語").fill(PASSPHRASE);
	await page.getByRole("button", { name: "登入", exact: true }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText("Example Maple")).toBeVisible();
	await expect(dialog.getByText("Fern Example")).toHaveCount(0);
	const changed = await page.request.post("/line/session", {
		headers: { Origin: installation.url },
		form: { id_token: line.issueIdToken("456", sub) },
		maxRedirects: 0,
	});
	expect(changed.status()).toBe(303);
	await dialog.getByRole("button", { name: "連結", exact: true }).click();
	await expect(dialog.getByRole("alert")).toBeVisible();
	expect((await (await installation.api.get("/api/settings")).json()).line.liff.linked).toBe(false);
});

async function holdSdk(page: Page, path: string) {
	let finish!: (route: Route) => void;
	const pending = new Promise<Route>((resolve) => {
		finish = resolve;
	});
	await page.route(sdk, finish, { times: 1 });
	await page.goto(path, { waitUntil: "commit" });
	return pending;
}

async function signIn(page: Page, en = false) {
	if (en) await page.getByText("EN", { exact: true }).click();
	const pass = page.getByLabel(en ? "Passphrase" : "通行密語");
	if (!en) await expect(pass).toBeFocused();
	await pass.fill(PASSPHRASE);
	await pass.press("Enter");
}

async function promptOwner(page: Page, en = false) {
	await page.context().clearCookies();
	await page.goto(primary, { waitUntil: "commit" });
	await signIn(page, en);
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText("Fern Example")).toBeVisible();
	await expect(page).toHaveURL("/capture");
	await expect(dialog.getByRole("button").first()).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await expect(
		dialog.getByRole("button", { name: en ? "Link" : "連結", exact: true }),
	).toBeFocused();
	await expectNoHorizontalOverflow(page);
	return dialog;
}

async function signOut(page: Page) {
	await page.goto("/settings");
	await page.getByRole("button", { name: "登出", exact: true }).click();
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
	await expect(page).toHaveURL("/login");
	expect((await (await page.request.get("/api/session")).json()).authenticated).toBe(false);
}

test("the entry shows signing in while LINE verification holds the form reply", async ({
	page,
	installation,
}) => {
	await enable(installation, page);
	const { control } = installation.mock;
	control.enqueue({}, { hold: "verification" });
	// A locator waits for the navigation to finish. Read the visible status in the submitting document.
	let progress: string[];
	await page.exposeFunction("reportProgress", (lines: string[]) => {
		progress = lines;
	});
	await page.addInitScript(() => {
		document.addEventListener(
			"formdata",
			() => {
				requestAnimationFrame(() => {
					const lines = [...document.querySelectorAll('[role="status"] p')];
					Reflect.get(
						window,
						"reportProgress",
					)(lines.filter((line) => line.checkVisibility()).map((line) => line.textContent));
				});
			},
			{ once: true },
		);
	});
	await page.goto("/line/capture", { waitUntil: "commit" });
	try {
		await expect.poll(() => control.requests.some((r) => r.hold === "verification")).toBe(true);
		await expect.poll(() => progress).toEqual(["正在登入…"]);
	} finally {
		control.release("verification");
	}
	await expect(page).toHaveURL("/login?notice=line_pending&next=%2Fcapture");
	await expect(page.getByLabel("通行密語")).toBeFocused();
});

test("a failed pending read offers Not now after two retries and leaves Capture usable", async ({
	page,
	installation,
}) => {
	await enable(installation, page);
	const paths = requests(page, installation.url);
	await page.route("**/liff-pending", (route) => route.abort());
	await page.goto(primary, { waitUntil: "commit" });
	await signIn(page);
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByRole("alert")).toContainText("無法連上伺服器");
	expect(paths.filter((p) => p.endsWith("/liff-pending"))).toHaveLength(3);
	await expect(dialog.getByRole("button", { name: "連結", exact: true })).toHaveCount(0);
	await dialog.getByRole("button", { name: "暫時不要" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(page).toHaveURL("/capture");
	await expect(page.getByRole("heading", { name: "新增名片", exact: true })).toBeFocused();
});

test("an offline confirmation can be retried manually after reconnecting", async ({
	page,
	installation,
	context,
}) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	const paths = requests(page, installation.url, "POST");
	const link = dialog.getByRole("button", { name: "連結", exact: true });
	await context.setOffline(true);
	try {
		await page.waitForFunction(() => !navigator.onLine);
		await link.click();
		await expect(dialog.getByRole("alert")).toContainText("無法連上伺服器");
		await expect(link).toBeEnabled();
	} finally {
		await context.setOffline(false);
	}
	await page.waitForFunction(() => navigator.onLine);
	await link.click();
	await expect(dialog).toHaveCount(0);
	expect((await (await installation.api.get("/api/settings")).json()).line.liff.linked).toBe(true);
	expect(paths.filter((p) => p.endsWith("/liff-link"))).toHaveLength(2);
});

test("reconnect and focus keep the open preview without another read", async ({
	page,
	installation,
	context,
}) => {
	await enable(installation);
	await page.clock.install();
	const paths = requests(page, installation.url);
	const dialog = await promptOwner(page);
	// Age past both the 15-second query default and the one-minute session check.
	await page.clock.fastForward(61_000);
	const checked = page.waitForResponse("**/api/session");
	await context.setOffline(true);
	try {
		await page.waitForFunction(() => !navigator.onLine);
	} finally {
		await context.setOffline(false);
	}
	await page.waitForFunction(() => navigator.onLine);
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await checked;
	await expect(dialog.getByText("Fern Example")).toBeVisible();
	expect(paths.filter((p) => p.endsWith("/liff-pending"))).toHaveLength(1);
});

test("Link stays busy and ignores a second click until confirmation returns", async ({
	page,
	installation,
}) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	const paths = requests(page, installation.url, "POST");
	const link = dialog.getByRole("button", { name: "連結", exact: true });
	const held = await holdReply(page, "/settings/line/liff-link", link);
	try {
		await expect(link).toBeDisabled();
		await expect(link).toHaveAttribute("aria-busy", "true");
		await expect(link.locator("svg")).toBeVisible();
		await link.click({ force: true });
	} finally {
		held.release();
	}
	await expect(dialog).toHaveCount(0);
	expect(paths.filter((p) => p.endsWith("/liff-link"))).toHaveLength(1);
});

test("a refused LINE sign-in leads to ordinary sign-in without a pending read or dialog", async ({
	page,
	installation,
}) => {
	const liff = await enable(installation, page);
	liff.token = "refused";
	const paths = requests(page, installation.url);
	await page.goto(primary, { waitUntil: "commit" });
	await expect(page).toHaveURL("/login?notice=line_refused&next=%2Fcapture");
	await signIn(page);
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeVisible();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	expect(paths).not.toContain("/api/settings/line/liff-pending");
});

test("signing in elsewhere during the SDK download still offers the LINE account", async ({
	page,
	installation,
}) => {
	await enable(installation, page);
	const route = await holdSdk(page, "/line/capture");
	const login = await page.request.post("/api/login", { data: { passphrase: PASSPHRASE } });
	expect(login.status()).toBe(200);
	await route.continue();
	await expect(page).toHaveURL("/capture");
	await expect(page.getByRole("dialog").getByText("Fern Example")).toBeVisible();
});

test("session expiry preserves the unanswered offer and Link works after sign-in", async ({
	page,
	installation,
	context,
}) => {
	await enable(installation);
	await page.clock.install();
	const dialog = await promptOwner(page);
	await context.clearCookies({ name: "mn_session" });
	await page.clock.fastForward(61_000);
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await expect(page).toHaveURL("/login?next=%2Fcapture");
	await expect(dialog).toBeHidden();
	await signIn(page);
	await expect(page).toHaveURL("/capture");
	await expect(dialog.getByText("Fern Example")).toBeVisible();
	await dialog.getByRole("button", { name: "連結", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	expect((await (await installation.api.get("/api/settings")).json()).line.liff.linked).toBe(true);
});

test("explicit sign-out in another tab asks again about an unanswered offer after sign-in", async ({
	page,
	installation,
	context,
}) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	await signOut(await context.newPage());
	await expect(page).toHaveURL("/login");
	await expect(dialog).toHaveCount(0);
	const preview = page.waitForResponse("**/liff-pending");
	await signIn(page);
	expect((await preview).status()).toBe(200);
	await expect(dialog.getByText("Fern Example")).toBeVisible();
});

test("plain sign-in and an unknown notice have no LINE status paragraph", async ({
	page,
	installation: _installation,
	context,
}) => {
	await context.clearCookies();
	for (const path of ["/login", "/login?notice=unknown"]) {
		await page.goto(path);
		await expect(page.getByLabel("通行密語")).toBeFocused();
		await expect(page.getByRole("status")).toHaveCount(0);
	}
});

test("returning owner keeps the menu destination with an active session", async ({
	page,
	installation,
}) => {
	await enable(installation);
	const seen: string[] = [];
	page.on("request", (r) => {
		if (r.isNavigationRequest()) seen.push(new URL(r.url()).pathname);
	});
	for (const key of ["capture", "cards", "people"]) {
		await page.goto(`/line/${key}`);
		expect(new URL(page.url()).pathname).toBe(`/${key}`);
		await page.goto(`/line?liff.state=%2F${key}`);
		expect(new URL(page.url()).pathname).toBe(`/${key}`);
	}
	expect(installation.mock.control.requests).toEqual([]);
	expect(seen).toContain("/line");
});

test("the emulator loads the secondary document before Capture, and normal logout ends LINE sessions", async ({
	page,
	installation,
}) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	await page.keyboard.press("Enter");
	await expect(dialog).toHaveCount(0);
	await signOut(page);
	const seen: string[] = [];
	page.on("request", (r) => {
		if (r.isNavigationRequest()) seen.push(new URL(r.url()).pathname);
	});
	await page.goto(primary, { waitUntil: "commit" });
	await expect(page.getByRole("heading", { name: "新增名片", exact: true })).toBeVisible();
	expect(seen).toEqual(["/line", "/line/capture", "/line/session", "/capture"]);
	await signOut(page);
	await page.reload();
	await expect(page.getByLabel("通行密語")).toBeFocused();
});

for (const en of [false, true]) {
	test(`offline Link fails immediately in ${en ? "English" : "Traditional Chinese"} and never replays on reconnect`, async ({
		page,
		installation,
		context,
	}) => {
		await enable(installation);
		const dialog = await promptOwner(page, en);
		const paths = requests(page, installation.url);
		await context.setOffline(true);
		try {
			await page.waitForFunction(() => !navigator.onLine);
			await page.keyboard.press("Enter");
			await expect(dialog.getByRole("alert")).toContainText(
				en ? "Cannot reach the server" : "無法連上伺服器",
				{ timeout: 5000 },
			);
			const close = dialog.getByRole("button", { name: en ? "Close" : "關閉", exact: true });
			const later = dialog.getByRole("button", { name: en ? "Not now" : "暫時不要" });
			await expect(close).toBeEnabled();
			await expect(later).toBeEnabled();
			if (en) await close.click();
			else await page.keyboard.press("Escape");
			await expect(dialog).toHaveCount(0);
		} finally {
			await context.setOffline(false);
		}
		await page.waitForFunction(() => navigator.onLine);
		expect((await (await installation.api.get("/api/settings")).json()).line.liff.linked).toBe(
			false,
		);
		expect(paths.filter((p) => p.endsWith("/liff-link"))).toEqual(["/api/settings/line/liff-link"]);
	});
}

test("a stalled Link fails at ten seconds, ignores late success and permits Not now", async ({
	page,
	installation,
}) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	const endpoint = "**/api/settings/line/liff-link";
	// Record the browser deadline while using the real fetch and abort semantics.
	await page.evaluate(() => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		AbortSignal.timeout = (ms) => {
			document.documentElement.dataset.deadline = String(ms);
			return timeout(ms);
		};
	});
	let release!: (route: Route) => void;
	const pending = new Promise<Route>((resolve) => {
		release = resolve;
	});
	const failed = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/liff-link"));
	await page.route(endpoint, release);
	await page.keyboard.press("Enter");
	const route = await pending;
	await expect(page.locator("html")).toHaveAttribute("data-deadline", "10000");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("button", { name: "暫時不要" })).toBeDisabled();
	await expect(dialog.getByRole("alert")).toContainText("無法連上伺服器", { timeout: 15000 });
	expect(await failed).toBe(route.request());
	await route.fulfill({ status: 204 });
	await expect(dialog.getByRole("alert")).toContainText("無法連上伺服器");
	await dialog.getByRole("button", { name: "暫時不要" }).click();
	await expect(dialog).toHaveCount(0);
});

test("link dialog exposes the chosen name and consequence as its accessible description", async ({
	page,
	installation,
}) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	await expect(dialog).toHaveAccessibleName(/LINE/);
	await expect(dialog).toHaveAccessibleDescription(/Fern Example.*所有聯絡人/);
	await page.keyboard.press("Escape");
	await expect(page.locator("h1:visible").first()).toBeFocused();
});

for (const language of ["en", "zh-TW"]) {
	test(`failed SDK load offers two keyboard exits in ${language}`, async ({
		page,
		installation,
	}) => {
		await enable(installation);
		await page.context().clearCookies();
		expect(
			(
				await installation.api.put("/api/settings/preferences", {
					data: { language, defaultRegion: "TW", base: null },
				})
			).status(),
		).toBe(200);
		const loads: string[] = [];
		page.on("request", (r) => {
			if (r.method() === "POST") loads.push(new URL(r.url()).pathname);
		});
		await page.route(sdk, (r) => r.abort("failed"));
		await page.goto("/line/cards?code=once");
		await expect(page.locator("html")).toHaveAttribute("lang", language);
		await expect(page.locator("#starting")).toBeHidden();
		await expect(page.locator("#signing")).toBeHidden();
		await expect(page.getByRole("status")).toContainText(
			language === "en" ? "Could not sign in" : "無法用 LINE 登入",
		);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Tab");
		await expect(page.locator("#retry")).toBeFocused();
		await expect(page.locator("#retry")).toHaveJSProperty("href", `${installation.url}/line/cards`);
		await page.keyboard.press("Tab");
		await expect(page.locator('a[href="/login?next=%2Fcards"]')).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL("/login?next=%2Fcards");
		expect(loads).toEqual([]);
	});
}

for (const language of ["en", "zh-TW"]) {
	test(`a stalled SDK offers immediate ordinary sign-in in ${language} without submitting`, async ({
		page,
		installation,
	}) => {
		await enable(installation, page);
		expect(
			(
				await installation.api.put("/api/settings/preferences", {
					data: { language, defaultRegion: "TW", base: null },
				})
			).status(),
		).toBe(200);
		const paths = requests(page, installation.url);
		await page.route(sdk, () => {});
		await page.goto(primary, { waitUntil: "commit" });
		await expect(page.locator("#starting")).toBeVisible();
		const link = page.getByRole("link", {
			name: language === "en" ? "Go to regular sign-in" : "前往一般登入頁面",
		});
		await expect(link).toBeVisible();
		const progress = page.locator("#starting");
		const fontSize = (element: Element) => Number.parseFloat(getComputedStyle(element).fontSize);
		expect(await link.evaluate(fontSize)).toBeLessThan(await progress.evaluate(fontSize));
		expect((await link.boundingBox())?.y).toBeGreaterThan((await progress.boundingBox())?.y ?? 0);
		await page.keyboard.press("Tab");
		await expect(link).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL("/login?next=%2Fcapture");
		expect(paths).not.toContain("/line/session");
	});
}
test("normal HTML keeps its original policy with either switch position", async ({
	installation,
}) => {
	const { api } = installation;
	const policy = async (path: string) => (await api.get(path)).headers()["content-security-policy"];
	const normal = await policy("/");
	expect(normal).toContain("script-src 'self'");
	expect(normal).not.toContain(installation.mock.url);
	expect(await policy("/line/capture")).toBe(normal);
	await enable(installation);
	for (const path of [
		"/",
		"/login",
		"/index.html",
		"/capture",
		"/people",
		"/cards",
		"/line/other",
		"/unknown",
	]) {
		expect(await policy(path)).toBe(normal);
	}
});

test("turning LINE off before passphrase sign-in withdraws the offer", async ({
	page,
	installation,
}) => {
	await enable(installation);
	await page.context().clearCookies();
	await page.goto(primary, { waitUntil: "commit" });
	const pass = page.getByLabel("通行密語");
	await expect(pass).toBeFocused();
	expect(
		(
			await installation.api.put("/api/settings/line", { data: { ...setting, enabled: false } })
		).status(),
	).toBe(200);
	await pass.fill(PASSPHRASE);
	const preview = page.waitForResponse("**/liff-pending");
	await pass.press("Enter");
	await expect(page.getByRole("navigation").first()).toBeVisible();
	expect(await (await preview).json()).toEqual({ pending: false });
	await expect(page).toHaveURL("/capture");
	expect(await page.getByRole("dialog").count()).toBe(0);
});

test("retry after a failed SDK download keeps the Capture destination", async ({
	page,
	installation,
}) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	await page.keyboard.press("Enter");
	await expect(dialog).toHaveCount(0);
	await signOut(page);
	await page.route(sdk, (r) => r.abort(), { times: 1 });
	await page.goto(`${primary}&code=once`);
	const retry = page.getByRole("link", { name: "再試一次" });
	await expect(retry).toHaveJSProperty("href", `${installation.url}/line/capture`);
	await retry.click();
	await expect(page.getByRole("navigation").first()).toBeVisible();
	expect(new URL(page.url()).pathname).toBe("/capture");
});

for (const language of ["zh-TW", "en"]) {
	test(`the login notice populates an empty status without describing the focused field in ${language}`, async ({
		page,
		installation,
	}) => {
		await enable(installation);
		await page.context().clearCookies();
		await page.addInitScript((lang) => {
			if (location.pathname !== "/login") return;
			localStorage.setItem("my-network.language", lang);
			const initiallyEmpty = new WeakSet<Element>();
			new MutationObserver(() => {
				for (const status of document.querySelectorAll('[role="status"],[aria-live]')) {
					if (!status.textContent) initiallyEmpty.add(status);
					if (status.textContent?.includes("LINE") && initiallyEmpty.has(status))
						status.setAttribute("data-primed", "yes");
				}
			}).observe(document, { subtree: true, childList: true, characterData: true });
		}, language);
		await page.goto(primary, { waitUntil: "commit" });
		const field = page.getByLabel(language === "en" ? "Passphrase" : "通行密語");
		await expect(field).toBeFocused();
		const notice = page.getByRole("status").filter({ hasText: "LINE" });
		await expect(notice).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await expect(notice).toHaveAttribute("data-primed", "yes");
		await expect(field).not.toHaveAccessibleDescription(/LINE/);
	});
}

test("the linked owner can save a card from LINE and sign out", async ({ page, installation }) => {
	await enable(installation);
	const dialog = await promptOwner(page);
	await page.keyboard.press("Enter");
	await expect(dialog).toHaveCount(0);
	await signOut(page);
	await page.goto(primary, { waitUntil: "commit" });
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeVisible();
	await page.locator("input[capture]").setInputFiles({
		name: "front.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Fern Example", "fern@example.org"] }),
	});
	await expect(page.getByRole("img", { name: "名片正面" })).toBeVisible();
	await expectNoHorizontalOverflow(page);
	for (const name of ["下一步", "略過", "略過"])
		await page.getByRole("button", { name, exact: true }).click();
	await page.getByLabel("場合").fill("測試交流會");
	await page.getByRole("button", { name: "儲存", exact: true }).click();
	await expect(page.getByRole("button", { name: "查看這張名片", exact: true })).toBeEnabled();
	const cards = (await (await installation.api.get("/api/cards")).json()).items;
	expect(cards).toHaveLength(1);
	const saved = await (await installation.api.get(`/api/cards/${cards[0].id}`)).json();
	expect(saved.images).toHaveLength(1);
	expect(saved.relationship.occasion).toBe("測試交流會");
	await signOut(page);
});

test("external login replaces a one-time code on a direct path and retains the key", async ({
	page,
	installation,
}) => {
	const liff = await linkAccount(installation, page);
	liff.loggedIn = liff.inClient = false;
	const { documents, calls } = await observeFlow(page);
	const entry = "/line/people?code=once&liff.state=%2Fcards";
	await page.goto(entry, { waitUntil: "commit" });
	await expect(page).toHaveURL("/people");
	expect(documents).toEqual([
		`GET ${entry}`,
		"GET /line/people?code=mock-callback",
		"POST /line/session",
		"GET /people",
	]);
	expect(calls).toEqual([
		"LIFF init /line/people",
		`LIFF login ${installation.url}/line/people`,
		"LIFF init /line/people",
		"LIFF token /line/people",
	]);
});

test("an unknown state keeps both exits at their bare addresses on failure", async ({
	page,
	installation,
}) => {
	await enable(installation, page);
	await page.route(sdk, (r) => r.abort());
	await page.goto("/line?liff.state=%2Fcards%3Fcode%3Donce&code=once");
	await expect(page.getByRole("link", { name: "再試一次" })).toHaveJSProperty(
		"href",
		`${installation.url}/line`,
	);
	await expect(page.getByRole("link", { name: "前往一般登入頁面" })).toHaveAttribute(
		"href",
		"/login",
	);
});

test("choosing ordinary sign-in during download prevents a late SDK from starting the next navigation", async ({
	page,
	installation,
}) => {
	await enable(installation, page);
	const paths = requests(page, installation.url);
	const route = await holdSdk(page, primary);
	// Keep the original document alive to exercise the race with a late download.
	const popup = page.context().waitForEvent("page");
	await page.getByRole("link", { name: "前往一般登入頁面" }).click({ modifiers: ["Control"] });
	const login = await popup;
	await expect(login).toHaveURL("/login?next=%2Fcapture");
	await route.continue();
	await page.waitForLoadState();
	expect(await page.evaluate(() => typeof Reflect.get(window, "liff"))).toBe("object");
	await expect(page).toHaveURL(primary);
	expect(paths).toEqual(["/line"]);
});

test("choosing ordinary sign-in during init stops a late token submission", async ({
	page,
	installation,
}) => {
	await enable(installation, page);
	const paths = requests(page, installation.url);
	await page.route(sdk, async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			response,
			body: `${await response.text()}
			const init = window.liff.init;
			window.liff.init = async options => {
				await init(options);
				await new Promise(resolve => window.finishInit = resolve);
			};
		`,
		});
	});
	await page.goto("/line/people");
	const popup = page.context().waitForEvent("page");
	await page.getByRole("link", { name: "前往一般登入頁面" }).click({ modifiers: ["Control"] });
	await expect(await popup).toHaveURL("/login?next=%2Fpeople");
	await page.evaluate(() => Reflect.get(window, "finishInit")());
	await expect(page.locator("#starting")).toBeVisible();
	expect(paths).toEqual(["/line/people"]);
});
