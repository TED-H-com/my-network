import type { Page } from "@playwright/test";
import { cardListSchema, cardSummarySchema } from "../../src/shared/api.ts";
import { newId } from "../../src/shared/ids.ts";
import { draft } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { person } from "../helpers/people.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { addOrganization, addPerson } from "./support/a11y-seed.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";

const settings = "/settings?section=appearance";
const stored = () => JSON.parse(localStorage.getItem("my-network.last-place") ?? "null");
const pref = () => localStorage.getItem("my-network.resume");
const first = () => {
	const top = Math.max(
		...Array.from(
			document.querySelectorAll("header[data-app-chrome]"),
			(el) => el.getBoundingClientRect().bottom,
		),
	);
	const tiles = Array.from(
		document.querySelectorAll<HTMLAnchorElement>('main li a[href^="/cards/"]'),
	);
	const index = tiles.findIndex((el) => el.getBoundingClientRect().top >= top);
	const tile = tiles[index];
	return {
		index,
		id: tile?.pathname.split("/")[2],
		gap: tile ? tile.getBoundingClientRect().top - top : -1,
	};
};

async function addCard({ api }: Installation, index: number) {
	const name = `Test Reed ${index}`;
	const response = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "test.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ width: 480, height: 288, lines: [name] }),
			},
			draft: JSON.stringify(draft({ local: name }, [])),
		},
	});
	expect(response.status(), await response.text()).toBe(201);
	return cardSummarySchema.parse(await response.json()).id;
}

async function remembered(page: Page, path: string) {
	await expect.poll(() => page.evaluate(stored)).toMatchObject({ path, v: 1 });
}

for (const language of LANGUAGES) {
	const en = language === "en";
	const toggle = (page: Page) =>
		page.getByRole("switch", {
			name: en ? "Reopen where I left off" : "重新開啟時回到上次的畫面",
			exact: true,
		});
	async function enable(page: Page) {
		await setUiLanguage(page, language);
		await page.goto(settings);
		await expect(toggle(page)).not.toBeChecked();
		await expect(
			page.getByText(en ? /For 24 hours, this browser/ : /只在這個瀏覽器保留 24 小時/),
		).toBeVisible();
		await toggle(page).press("Space");
		await expect(toggle(page)).toBeChecked();
		expect(await page.evaluate(pref)).toBe('{"enabled":true}');
	}
	async function home(page: Page) {
		await expect(
			page.getByRole("heading", { level: 1, name: en ? "Overview" : "總覽", exact: true }),
		).toBeVisible();
		await expect(page.locator('main a[href="/people"]').first()).toBeVisible();
		await expect(page).toHaveURL("/");
		await expect(page.getByRole("alert")).toHaveCount(0);
	}

	test(`filtered wall restores its first full row on page two in ${language}`, async ({
		page,
		installation,
	}) => {
		test.setTimeout(240_000);
		for (let i = 0; i < 80; i++) await addCard(installation, i);
		// Background picture processing invalidates the wall. Let all 80 jobs settle
		// before paging so a live refresh cannot cancel the keyboard load.
		await expect
			.poll(
				async () => {
					const response = await installation.api.get("/api/cards?status=draft&limit=80");
					const { items } = cardListSchema.parse(await response.json());
					return items.filter((card) => card.processStatus === "ready").length;
				},
				{ timeout: 150_000, intervals: [500, 1000, 2000] },
			)
			.toBe(80);
		await enable(page);
		await page.goto("/cards");
		await page.locator("input[value=draft]").press("Space");
		await expect(page).toHaveURL("/cards?status=draft");
		const tiles = page.locator('main li a[href^="/cards/"]');
		await expect(tiles).toHaveCount(50);
		await page
			.getByRole("button", { name: en ? "Load more" : "載入更多", exact: true })
			.press("Enter");
		await expect(tiles).toHaveCount(80);
		await tiles.nth(61).press("Tab");
		await expect.poll(async () => (await page.evaluate(first)).index).toBeGreaterThanOrEqual(50);
		const { id, index } = await page.evaluate(first);
		expect(id).toBeTruthy();
		await expect
			.poll(() => page.evaluate(stored))
			.toMatchObject({ anchor: id, path: "/cards?status=draft" });
		await page.goto("/");
		await expect(page.locator("input[value=draft]")).toBeChecked();
		await expect(page).toHaveURL("/cards?status=draft");
		await expect(tiles).toHaveCount(80);
		await expect.poll(async () => (await page.evaluate(first)).gap).toBeLessThan(1);
		expect(await page.evaluate(first)).toMatchObject({ id, index });
		await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
	});

	test(`person resumes once after sign-in, direct card links win in ${language}`, async ({
		page,
		context,
		installation,
	}) => {
		const entry = await addPerson(installation.api, person({ latin: "Test Quill" }));
		const path = `/people/${entry.id}`;
		const card = `/cards/${await addCard(installation, 1)}`;
		await enable(page);
		await page.goto(path);
		await remembered(page, path);
		await page.goto("/");
		await expect(page).toHaveURL(path);
		await expect(page.getByText("Test Quill", { exact: true }).first()).toBeVisible();
		// Let the owner's last request finish before dropping the cookie. A live 401
		// should erase the place, which is a different test below.
		await Promise.all([page.waitForResponse("**/api/dashboard"), page.goto(settings)]);
		await expect(toggle(page)).toBeChecked();
		// The wide layout loads every settings panel; their requests must also be done.
		await page.waitForLoadState("networkidle");
		await context.clearCookies();
		const gets: string[] = [];
		page.on("request", (request) => {
			if (request.url().endsWith(`/api${path}`)) gets.push(request.url());
		});
		await page.goto("/");
		const password = page.getByRole("textbox", { name: en ? /^Passphrase/ : /^通行密語/ });
		await expect(password).toBeVisible();
		expect(gets).toHaveLength(0);
		await remembered(page, path);
		const before = await page.evaluate(() => history.length);
		await password.fill(PASSPHRASE);
		await password.press("Enter");
		await expect(page).toHaveURL(path);
		await expect(page.getByText("Test Quill", { exact: true }).first()).toBeVisible();
		expect(gets).toHaveLength(1);
		expect(await page.evaluate(() => history.length)).toBe(before);
		await page.locator('a[href="/"]:visible').first().press("Enter");
		await home(page);
		await remembered(page, "/");
		await page.goto(path);
		await remembered(page, path);
		await page.goto(card);
		await remembered(page, card);
		await expect(page).toHaveURL(card);
		await page.goto("/");
		await expect(page).toHaveURL(card);
		await page.goto("/?explicit");
		await expect(page.locator('main a[href="/people"]').first()).toBeVisible();
		await expect(page).toHaveURL("/?explicit");
		await page.goto(card);
		await remembered(page, card);
		await page.goto("/#main-content");
		await expect(page.locator('main a[href="/people"]').first()).toBeVisible();
		await expect(page).toHaveURL("/#main-content");
	});

	test(`search text never reaches storage and the sort survives in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await enable(page);
		await page.addInitScript(() => {
			const write = Storage.prototype.setItem;
			Storage.prototype.setItem = function (key, value) {
				if (key === "my-network.last-place" && value.includes("PrivateReed"))
					sessionStorage.setItem("leak", "yes");
				write.call(this, key, value);
			};
		});
		await page.goto("/people?sort=recent");
		const search = page.locator('main input[type="search"]').first();
		await search.pressSequentially("PrivateReed");
		await search.press("Enter");
		await expect(page).toHaveURL(/q=PrivateReed/);
		await remembered(page, "/people?sort=recent");
		await page.goto("/");
		await expect(page).toHaveURL("/people?sort=recent");
		await expect(search).toHaveValue("");
		expect(await page.evaluate(() => sessionStorage.getItem("leak"))).toBeNull();
		expect(JSON.stringify(await page.evaluate(stored))).not.toContain("PrivateReed");
	});

	test(`expired and deleted records clear quietly, only HTTP 200 restores in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const entry = await addPerson(api, person({ latin: "Test Comet" }));
		const path = `/people/${entry.id}`;
		const now = Date.now();
		await page.clock.setFixedTime(now);
		await enable(page);
		await page.goto(path);
		await remembered(page, path);
		await page.goto(settings);
		await expect(toggle(page)).toBeChecked();
		await page.clock.setFixedTime(now + 86400001);
		await page.goto("/");
		await home(page);
		expect(await page.evaluate(stored)).toBeNull();
		await page.goto(path);
		await remembered(page, path);
		await page.goto(settings);
		await page.route(
			`**/api${path}`,
			async (route) => route.fulfill({ status: 201, response: await route.fetch() }),
			{ times: 1 },
		);
		await page.goto("/");
		await expect.poll(() => page.evaluate(stored)).toBeNull();
		await home(page);
		await page.goto(path);
		await remembered(page, path);
		await page.goto(settings);
		expect((await api.delete(`/api${path}`, { data: { deleteCards: false } })).status()).toBe(200);
		await page.goto("/");
		await expect.poll(() => page.evaluate(stored)).toBeNull();
		await home(page);
	});

	test(`default, switch off and sign-out protect the browser in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await setUiLanguage(page, language);
		await page.goto("/cards");
		await page.locator("input[value=draft]").press("Space");
		await page.goto("/");
		await home(page);
		expect(await page.evaluate(stored)).toBeNull();
		await enable(page);
		await page.goto("/cards");
		await remembered(page, "/cards");
		await page.goto(settings);
		await toggle(page).press("Space");
		await expect(toggle(page)).not.toBeChecked();
		expect(await page.evaluate(stored)).toBeNull();
		await page.goto("/");
		await home(page);
		await enable(page);
		await page.goto("/people");
		await remembered(page, "/people");
		await page.goto("/settings");
		await page
			.getByRole("main")
			.getByRole("button", { name: en ? "Sign out" : "登出", exact: true })
			.press("Enter");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		await expect(page).toHaveURL("/login");
		await expect.poll(() => page.evaluate(stored)).toBeNull();
		expect(await page.evaluate(pref)).toBe('{"enabled":true}');
	});

	test(`blocked storage disables the switch without errors in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await page.addInitScript((language) => {
			Object.defineProperty(navigator, "language", { value: language });
			Object.defineProperty(window, "localStorage", {
				get() {
					throw new DOMException("Unavailable", "SecurityError");
				},
			});
		}, language);
		await page.goto(settings);
		await expect(toggle(page)).toBeDisabled();
		await expect(
			page.getByText(
				en
					? "This browser does not allow storage, so it cannot remember where you left off."
					: "這個瀏覽器不允許儲存，無法記住上次的畫面。",
			),
		).toBeVisible();
		await expect(page.getByRole("alert")).toHaveCount(0);
		await page.goto("/");
		await home(page);
	});

	test(`organization filters and a missing anchor stop at the end in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const org = await addOrganization(api, "測試星雲");
		await enable(page);
		const path = "/organizations?kind=company&sort=name";
		await page.goto("/organizations");
		const kind = page.getByRole("combobox", { name: en ? "Organization type" : "組織類型" });
		const sort = page.getByRole("combobox", { name: en ? "Sort" : "排序" });
		await kind.press("ArrowDown");
		await sort.press("ArrowDown");
		await expect(page).toHaveURL(path);
		await expect(page.locator(`a[href="/organizations/${org.id}"]`)).toBeVisible();
		await expect.poll(() => page.evaluate(stored)).toMatchObject({ path, anchor: org.id });
		await page.goto("/");
		await expect(page).toHaveURL(path);
		const row = page.locator(`a[href="/organizations/${org.id}"]`);
		await expect
			.poll(() =>
				row.evaluate((el) => {
					const header = Math.max(
						...Array.from(
							document.querySelectorAll("header[data-app-chrome]"),
							(h) => h.getBoundingClientRect().bottom,
						),
					);
					return Math.abs(el.getBoundingClientRect().top - header);
				}),
			)
			.toBeLessThan(1);
		await page.goto(settings);
		await page.evaluate((anchor) => {
			const key = "my-network.last-place";
			localStorage.setItem(
				key,
				JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "null"), anchor }),
			);
		}, newId());
		await page.goto("/");
		await expect(page).toHaveURL(path);
		await expect.poll(() => page.evaluate(stored)).toMatchObject({ path, anchor: org.id });
		expect(await page.evaluate(() => scrollY)).toBe(0);
		await expect(kind).toHaveValue("company");
		await expect(sort).toHaveValue("name");
		await page.locator(`a[href="/organizations/${org.id}"]`).press("Enter");
		await remembered(page, `/organizations/${org.id}`);
		await page.goto("/");
		await expect(page).toHaveURL(`/organizations/${org.id}`);
	});
	test(`a live session expiry clears the place in ${language}`, async ({
		page,
		context,
		installation: _installation,
	}) => {
		await enable(page);
		await page.goto("/cards");
		await remembered(page, "/cards");
		await expect(page.locator("input[value=draft]")).toBeVisible();
		await context.clearCookies();
		await page.locator('a[href="/people"]:visible').first().press("Enter");
		await expect(page).toHaveTitle(en ? /Sign in again/ : /請重新登入/);
		await expect.poll(() => page.evaluate(stored)).toBeNull();
		expect(await page.evaluate(pref)).toBe('{"enabled":true}');
	});
}
