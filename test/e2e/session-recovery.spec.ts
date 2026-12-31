import type { Page } from "@playwright/test";
import { personSaveSchema } from "../../src/shared/edit.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { wangDaming } from "../helpers/people.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const login = (page: Page) => page.getByRole("heading", { level: 1, name: "登入" });
const nameField = (page: Page) =>
	page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");

async function signIn(page: Page) {
	await expect(login(page)).toBeVisible();
	await page
		.getByRole("main")
		.getByLabel(/^通行密語/)
		.fill(PASSPHRASE);
	await button(page, "登入").click();
	await expect(login(page)).toBeHidden();
}

async function signOut(page: Page) {
	await page.goto("/settings");
	await button(page, "登出").click();
	const logout = page.waitForResponse((r) => r.url().endsWith("/api/logout"));
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
	expect((await (await logout).allHeaders())["clear-site-data"]).toBe('"cache"');
	await expect(login(page)).toBeVisible();
	await expect(page).toHaveURL("/login");
}

// On a wide screen Settings shows every section, and the scheduled-backup panel asks for its status
// only after the storage facts arrive. Wait for it before the session expires: a read still on its way
// would meet the expired session first and end it before the action under test.
async function settingsRead(page: Page) {
	if ((page.viewportSize()?.width ?? 0) >= 768)
		await expect(page.getByRole("region", { name: "定期備份", exact: true })).toBeVisible();
}

async function createPerson({ api }: Installation) {
	return personDetailSchema.parse(
		await (
			await api.post("/api/people", {
				data: { baseUpdatedAt: null, edit: wangDaming() },
			})
		).json(),
	);
}

test("sign-out from a second tab replaces both addresses and Back filters older searches", async ({
	context,
	page,
	installation: _installation,
}) => {
	await page.goto("/search");
	await page.getByRole("searchbox", { name: "關鍵字" }).fill("OrchidSupplier");
	await button(page, "搜尋聯絡人").click();
	await expect(page).toHaveURL(/people\?q=OrchidSupplier/);
	const search = page.getByRole("searchbox");
	await search.fill("AnotherSearch");
	await search.press("Enter");
	await expect(page).toHaveURL(/people\?q=AnotherSearch/);
	const length = await page.evaluate(() => history.length);
	await signOut(await context.newPage());
	await expect(login(page)).toBeVisible();
	await expect(page).toHaveURL("/login");
	expect(await page.evaluate(() => history.length)).toBe(length);
	expect(await page.evaluate(() => localStorage.getItem("my-network.recent-searches"))).toBeNull();
	await page.goBack();
	await expect(page).toHaveURL("/login?next=%2Fpeople");
	await expect(login(page)).toBeVisible();
	await signIn(page);
	await expect(page).toHaveURL("/people");
	await expect(search).toHaveValue("");
});

test("recent searches stay on the device while the owner is signed in", async ({
	context,
	page,
	installation: _installation,
}) => {
	const recent = () => page.evaluate(() => localStorage.getItem("my-network.recent-searches"));
	await page.goto("/search");
	await page.getByRole("searchbox", { name: "關鍵字" }).fill("OrchidSupplier");
	await button(page, "搜尋聯絡人").click();
	await expect(page).toHaveURL(/people\?q=OrchidSupplier/);
	expect(await recent()).toContain("OrchidSupplier");
	// Only a signed-out session clears them: a reload and a second tab both start signed in.
	await page.reload();
	await expect(page.getByRole("searchbox")).toHaveValue("OrchidSupplier");
	const other = await context.newPage();
	await other.goto("/search");
	await expect(other.getByText("最近搜尋")).toBeVisible();
	await expect(button(other, "移除 OrchidSupplier")).toBeVisible();
	await other.reload();
	await expect(button(other, "移除 OrchidSupplier")).toBeVisible();
	expect(await recent()).toContain("OrchidSupplier");
});

test("expired search keeps a draft and a portal private without putting filters in next", async ({
	page,
	context,
	installation,
}) => {
	const person = await createPerson(installation);
	const path = `/people/${person.id}`;
	await page.goto(`${path}?q=OrchidSupplier&any=private%7Cfilter`);
	await button(page, "加入標籤").click();
	const dialog = page.getByRole("dialog");
	const field = dialog.getByLabel("標籤名稱");
	await field.fill("Private tag");
	await context.clearCookies();
	await dialog.getByRole("button", { name: "加入標籤", exact: true }).click();
	await expect(login(page)).toBeVisible();
	await expect(page).toHaveURL(`/login?next=${encodeURIComponent(path)}`);
	await expect(page.locator("dialog")).toBeHidden();
	const hidden = page.locator("dialog").getByLabel("標籤名稱");
	await hidden.focus();
	await expect(hidden).not.toBeFocused();
	await expect(page.getByRole("navigation")).toHaveCount(0);
	await signIn(page);
	await expect(page).toHaveURL(path);
	await expect(field).toHaveValue("Private tag");
});

test("signed-out deep links discard the AI question and never submit it on login", async ({
	page,
	context,
	installation: _installation,
}) => {
	await context.clearCookies();
	const questions: string[] = [];
	page.on("request", (request) => {
		if (request.url().endsWith("/api/search/ask")) questions.push(request.url());
	});
	await page.goto("/people?ask=OrchidSupplier&sort=recent");
	await expect(page).toHaveURL("/login?next=%2Fpeople%3Fsort%3Drecent");
	await signIn(page);
	await expect(page).toHaveURL("/people?sort=recent");
	await expect(page.getByRole("searchbox")).toHaveValue("");
	expect(questions).toHaveLength(0);
});

test("expired contact save preserves the draft and client key until manual retry", async ({
	page,
	context,
	installation,
}) => {
	const keys: (string | undefined)[] = [];
	page.on("request", (request) => {
		if (request.method() === "POST" && request.url().endsWith("/api/people"))
			keys.push(personSaveSchema.parse(request.postDataJSON()).clientKey);
	});
	await page.goto("/people/new");
	const name = nameField(page);
	await name.fill("Lost draft");
	await page.getByLabel("暱稱").fill("Second field");
	await context.clearCookies();
	await button(page, "儲存").click();
	await expect(page).toHaveURL("/login?next=%2Fpeople%2Fnew");
	await expect(login(page)).toBeVisible();
	await expect(page.locator("#main-content")).toBeHidden();
	await page.getByLabel(/^通行密語/).fill("wrong passphrase");
	await button(page, "登入").click();
	await expect(page.getByText("通行密語不正確。")).toBeVisible();
	await signIn(page);
	await expect(page).toHaveURL("/people/new");
	await expect(name).toHaveValue("Lost draft");
	await expect(page.getByLabel("暱稱")).toHaveValue("Second field");
	const contacts = async () => (await (await installation.api.get("/api/people")).json()).items;
	expect(await contacts()).toHaveLength(0);
	expect(keys).toHaveLength(1);
	expect(keys[0]).toBeTruthy();
	await button(page, "儲存").click();
	await expect(page).not.toHaveURL("/people/new");
	expect(keys).toEqual([keys[0], keys[0]]);
	expect(await contacts()).toHaveLength(1);
});

test("a committed contact followed by expiry is not duplicated on retry", async ({
	page,
	context,
	installation: { api },
}) => {
	await page.goto("/people/new");
	await nameField(page).fill("Saved once");
	let id: string | undefined;
	await page.route("**/api/people", async (route) => {
		if (route.request().method() !== "POST" || id) return route.continue();
		const response = await route.fetch();
		expect(response.status()).toBe(201);
		id = personDetailSchema.parse(await response.json()).id;
		await context.clearCookies();
		await route.fulfill({ status: 401 });
	});
	await button(page, "儲存").click();
	await signIn(page);
	await expect(nameField(page)).toHaveValue("Saved once");
	await button(page, "儲存").click();
	await expect(page).toHaveURL(`/people/${id}`);
	expect(await (await api.get("/api/people")).json()).toMatchObject({ total: 1 });
});

test("an expired edit keeps the existing contact unchanged until Save is pressed again", async ({
	page,
	context,
	installation,
}) => {
	const person = await createPerson(installation);
	const path = `/people/${person.id}`;
	await page.clock.install();
	await page.goto(`${path}/edit`);
	const nickname = page.getByLabel("暱稱");
	await nickname.fill("Private nickname");
	await context.clearCookies();
	await button(page, "儲存").click();
	await expect(login(page)).toBeVisible();
	// Stay away past the default collection time for unobserved queries.
	await page.clock.fastForward("06:00");
	await signIn(page);
	await expect(page).toHaveURL(`${path}/edit`);
	await expect(nickname).toHaveValue("Private nickname");
	const read = async () =>
		personDetailSchema.parse(await (await installation.api.get(`/api${path}`)).json());
	expect((await read()).nickname).toBe(person.nickname);
	await button(page, "儲存").click();
	await expect(page).toHaveURL(path);
	expect((await read()).nickname).toBe("Private nickname");
});

test("a Settings draft survives expiry in another tab and is discarded by explicit sign-out", async ({
	page,
	context,
	installation: _installation,
}) => {
	const other = await context.newPage();
	await other.goto("/people/new");
	await nameField(other).fill("Another draft");
	await page.goto("/settings?section=tokens");
	const field = page.getByLabel("權杖名稱");
	await field.fill("Draft name");
	await settingsRead(page);
	await context.clearCookies();
	await button(other, "儲存").click();
	await expect(login(other)).toBeVisible();
	await signIn(page);
	await expect(page).toHaveURL("/settings?section=tokens");
	await expect(field).toHaveValue("Draft name");
	await signOut(page);
	await expect(other).toHaveURL("/login");
	await expect(other.locator("#main-content")).toHaveCount(0);
	await signIn(other);
	await expect(other).toHaveURL("/");
});

test("an expired Settings submission waits for a manual retry", async ({
	page,
	context,
	installation: _installation,
}) => {
	let attempts = 0;
	page.on("request", (request) => {
		if (request.method() === "POST" && request.url().endsWith("/api/tokens")) attempts++;
	});
	await page.goto("/settings?section=tokens");
	const field = page.getByLabel("權杖名稱");
	await field.fill("Draft token");
	await settingsRead(page);
	await context.clearCookies();
	await button(page, "建立權杖").click();
	await signIn(page);
	await expect(field).toHaveValue("Draft token");
	expect(attempts).toBe(1);
	await button(page, "建立權杖").click();
	await expect(page.getByLabel("新權杖", { exact: true })).toBeVisible();
	expect(attempts).toBe(2);
});

test("reloading during sign-in discards an expired draft", async ({
	page,
	context,
	installation: _installation,
}) => {
	await page.goto("/people/new");
	await nameField(page).fill("Discard on reload");
	await context.clearCookies();
	await button(page, "儲存").click();
	await expect(login(page)).toBeVisible();
	await page.reload();
	await signIn(page);
	await expect(page).toHaveURL("/people/new");
	await expect(nameField(page)).toHaveValue("");
});

test("a refused sign-in in a stale tab leaves a signed-in tab and its draft alone", async ({
	context,
	page,
	installation: _installation,
}) => {
	await signOut(page);
	// Signing in is not announced to other tabs, so this one keeps showing sign-in.
	const stale = await context.newPage();
	await stale.goto("/login");
	await expect(login(stale)).toBeVisible();
	await signIn(page);
	await page.goto("/people/new");
	await nameField(page).fill("StaleTabDraft");
	await page.evaluate(() => {
		const seen: unknown[] = [];
		new BroadcastChannel("my-network-session-ended").onmessage = (event) => seen.push(event.data);
		Object.assign(window, { sessionMessages: seen });
	});
	await stale
		.getByRole("main")
		.getByLabel(/^通行密語/)
		.fill("not the passphrase");
	const refused = stale.waitForResponse((r) => r.url().endsWith("/api/login"));
	await button(stale, "登入").click();
	expect((await refused).status()).toBe(401);
	await expect(stale.getByText("通行密語不正確。")).toBeVisible();
	// The refusal is handled before the message appears; give a broadcast time to arrive.
	await page.waitForTimeout(500);
	expect(await page.evaluate(() => Reflect.get(window, "sessionMessages"))).toEqual([]);
	await expect(login(page)).toBeHidden();
	await expect(page).toHaveURL("/people/new");
	await expect(nameField(page)).toHaveValue("StaleTabDraft");
});

test("a save answered after sign-out in another tab leaves the plain sign-in address", async ({
	context,
	page,
	installation: _installation,
}) => {
	await page.goto("/organizations");
	await button(page, "新增組織").click();
	await page.getByRole("textbox", { name: "中文／原文" }).fill("LateOrganization");
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let answered!: () => void;
	const stored = new Promise<void>((resolve) => {
		answered = resolve;
	});
	await page.route("**/api/organizations", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		const response = await route.fetch();
		answered();
		await released;
		await route.fulfill({ response });
	});
	await button(page, "儲存").click();
	// The organization is stored; only its answer is held back until this tab has signed out.
	await stored;
	await signOut(await context.newPage());
	await expect(login(page)).toBeVisible();
	await expect(page).toHaveURL("/login");
	const delivered = page.waitForResponse(
		(r) => r.url().endsWith("/api/organizations") && r.request().method() === "POST",
	);
	release();
	expect((await delivered).ok()).toBe(true);
	// The save's own success handler runs after the answer; give it time to try to navigate.
	await page.waitForTimeout(500);
	await expect(page).toHaveURL("/login");
	await expect(login(page)).toBeVisible();
	await signIn(page);
	await expect(page).toHaveURL("/");
});
