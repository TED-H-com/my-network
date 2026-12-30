import type { Locator, Page } from "@playwright/test";
import { contact, person } from "../helpers/people.ts";
import { type Language, measure, setUiLanguage } from "./support/a11y.ts";
import { addOrganization, addPerson, settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

// Keep spacing applied through validation, focus changes and server replies.
async function applyTextSpacing(page: Page) {
	await page.evaluate(() => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(
			"* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }",
		);
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
	});
}

async function expectCenterHit(control: Locator) {
	await expect(control).toBeFocused();
	const hit = await control.evaluate((node) => {
		const r = node.getBoundingClientRect();
		return node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
	});
	expect(hit, `Center of ${control} should be reachable`).toBe(true);
}

/**
 * WCAG 1.4.12 text spacing (line height 1.5, letter spacing 0.12em, word spacing 0.16em,
 * paragraph spacing 2em) at the phone's own width: no text may be cut off that was whole before.
 */

const PAGES: Record<Language, string[]> = {
	en: [
		"/export",
		"/export?import=wallet",
		"/people/new",
		"/organizations",
		"/settings?section=calendar",
		"/settings?section=line",
		"/settings?section=about",
		"/settings?section=storage",
	],
	"zh-TW": [
		"/export",
		"/export?import=wallet",
		"/people/new",
		"/organizations",
		"/settings?section=line",
		"/settings?section=about",
		"/settings?section=storage",
	],
};

for (const language of ["en", "zh-TW"] as const) {
	test(`no text is cut off with WCAG text spacing on the phone in ${language}`, async ({
		page,
		installation: { api },
	}, info) => {
		test.skip(info.project.name !== "phone", "The narrow layout is where spacing runs out");
		await addOrganization(
			api,
			"測試國際股份有限公司研究發展中心第一事業部",
			"Test International R&D",
		);
		await setUiLanguage(page, language);
		const cut: string[] = [];
		for (const path of PAGES[language]) {
			await page.goto(path);
			await settle(page);
			const result = await measure(page, "textSpacing");
			for (const lost of result.lost) cut.push(`${path}: ${lost}`);
			expect(result.widthAfter, `${path} scrolls sideways with text spacing`).toBeLessThanOrEqual(
				result.viewport,
			);
		}
		expect(cut).toEqual([]);
	});
}

test("screens reflow at 320 CSS px without sideways scrolling", async ({
	page,
	installation: _installation,
}, info) => {
	test.skip(info.project.name !== "phone", "Reflow is measured at 320 CSS px");
	await page.setViewportSize({ width: 320, height: 640 });
	const wide: string[] = [];
	for (const path of [
		"/",
		"/people",
		"/capture",
		"/review",
		"/settings",
		"/settings?section=line",
		"/settings?section=about",
		"/settings?section=storage",
		"/export",
		"/export?import=wallet",
		"/print",
	]) {
		await page.goto(path);
		await settle(page);
		const result = await measure(page, "overflow");
		if (result.scrollWidth > result.width) wide.push(`${path}: ${JSON.stringify(result)}`);
	}
	expect(wide).toEqual([]);
});

test("editor validation leaves room for keyboard focus with text spacing and a safe area", async ({
	page,
	installation: _installation,
}, info) => {
	const phone = info.project.name === "phone";
	await setUiLanguage(page, "en");
	await page.goto(phone ? "/people/new?self=1" : "/people/new");
	await page.evaluate(() => document.documentElement.style.setProperty("--safe-bottom", "34px"));
	await applyTextSpacing(page);
	const nickname = page.getByRole("textbox", { name: "Nickname" });
	const cancel = page.getByRole("button", { name: "Cancel", exact: true });
	const compact = { width: 320, height: 320 };
	const larger = phone ? { width: 320, height: 420 } : { width: 720, height: 450 };
	for (const size of [larger, compact]) {
		await page.setViewportSize(size);
		await nickname.fill("Name");
		await nickname.clear();
		await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
		await settle(page);
		await expectCenterHit(nickname);
		for (let i = 0; i < 45; i++) {
			await page.keyboard.press("Tab");
			if (
				!(await page.evaluate(() => document.activeElement?.closest("main form fieldset") != null))
			)
				break;
			const where = await measure(page, "obscured");
			expect(where.visible, `${where.rect} under ${where.cover}`).toBeGreaterThan(0);
		}
		await expectCenterHit(cancel);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			size.width,
		);
	}
	// Only the viewport height changes. The actions should pin again when they fit.
	await nickname.focus();
	await page.setViewportSize({ width: 320, height: 640 });
	await settle(page);
	await expectCenterHit(nickname);
	await expect(cancel).toBeInViewport({ ratio: 1 });
	await cancel.focus();
	await page.setViewportSize(compact);
	await settle(page);
	await expectCenterHit(cancel);
});

test("the editor actions stop pinning when less than a field's height is left between the bars", async ({
	page,
	installation: _installation,
}, info) => {
	await setUiLanguage(page, "en");
	await page.goto(info.project.name === "phone" ? "/people/new?self=1" : "/people/new");
	await page.getByRole("textbox", { name: "Nickname" }).fill("Form");
	const bar = page.locator("main form > div").last();
	await page.setViewportSize({ width: 320, height: 640 });
	await settle(page);
	await expect(bar).toHaveCSS("position", "sticky");
	const property = (name: string) =>
		page.evaluate((key) => parseFloat(document.documentElement.style.getPropertyValue(key)), name);
	// The header, the navigation and the actions stay the same height at this width.
	const occupied =
		(await bar.evaluate((node) => node.getBoundingClientRect().height)) +
		(await property("--editor-header")) +
		(await property("--editor-nav"));
	for (const free of [64, 63, 1, 64]) {
		await page.setViewportSize({ width: 320, height: Math.ceil(occupied) + free });
		await settle(page);
		await expect(bar).toHaveCSS("position", free < 64 ? "static" : "sticky");
		expect(await property("--editor-actions"), `${free} px left`).toBe(
			free < 64 ? 0 : await bar.evaluate((node) => node.getBoundingClientRect().height),
		);
	}
});

test("a long save conflict leaves the edited field and reload action reachable", async ({
	page,
	installation: { api },
}, info) => {
	await setUiLanguage(page, "en");
	const entry = await addPerson(api, person({ latin: "Original" }));
	const path = `/people/${entry.id}`;
	await page.setViewportSize(
		info.project.name === "phone" ? { width: 320, height: 480 } : { width: 720, height: 450 },
	);
	await page.goto(`${path}/edit`);
	const nickname = page.getByRole("textbox", { name: "Nickname" });
	await nickname.fill("Local");
	await applyTextSpacing(page);
	const edit = person(
		{ latin: "Remote" },
		{
			reading: "Remote",
			nickname: "Remote",
			note: "Remote",
			contacts: [contact("email", "remote@example.test")],
			lastContactedDate: "2026-01-01",
			nextFollowupDate: "2026-12-31",
			nextFollowupNote: "Later",
		},
	);
	const response = await api.put(`/api${path}`, { data: { baseUpdatedAt: entry.updatedAt, edit } });
	expect(response.ok(), await response.text()).toBe(true);
	await page.getByRole("button", { name: "Save", exact: true }).press("Enter");
	const reload = page.getByRole("button", { name: "Reload latest version" });
	await expect(reload).toBeVisible();
	await expect(page.getByRole("main").getByRole("alert")).toBeInViewport();
	await nickname.focus();
	await settle(page);
	await expectCenterHit(nickname);
	await reload.focus();
	await expectCenterHit(reload);
	await reload.press("Enter");
	await expect(nickname).toHaveValue("Remote");
});

test("phone headings and organization names keep their text at 320 px with WCAG spacing", async ({
	page,
	installation: { api },
}, info) => {
	test.skip(info.project.name !== "phone", "Reflow is measured at 320 CSS px");
	await page.setViewportSize({ width: 320, height: 640 });
	const entry = await addPerson(api, person({ local: "測試甲", latin: "Test Alpha" }));
	const name = "測試國際股份有限公司研究發展中心第一事業部";
	await addOrganization(api, name, "Test International R&D");
	await page.goto("/organizations");
	await expect(page.getByText(name, { exact: true })).toBeVisible();
	const organization = await measure(page, "textSpacing");
	expect(organization.lost).toEqual([]);
	expect(organization.widthAfter).toBeLessThanOrEqual(organization.viewport);

	await setUiLanguage(page, "en");
	for (const [path, title] of [
		[`/people/${entry.id}`, "Contact details"],
		["/export", "Export & backup"],
		["/export?import=wallet", "Export & backup"],
		["/missing-page", "Page not found"],
	] as const) {
		await page.goto(path);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await settle(page);
		const result = await measure(page, "textSpacing");
		expect(result.lost, path).toEqual([]);
		expect(result.widthAfter, path).toBeLessThanOrEqual(result.viewport);
	}
});

test("the first-run and sign-in pages keep their text at 320 px with WCAG spacing", async ({
	page,
	server,
}, info) => {
	test.skip(info.project.name !== "phone", "Reflow is measured at 320 CSS px");
	await page.setViewportSize({ width: 320, height: 640 });
	const cut: string[] = [];
	const check = async (heading: string) => {
		await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
		await settle(page);
		const result = await measure(page, "textSpacing");
		for (const lost of result.lost) cut.push(`${heading}: ${lost}`);
		expect(result.widthAfter, `${heading} scrolls sideways with text spacing`).toBeLessThanOrEqual(
			result.viewport,
		);
	};
	await page.goto("/setup");
	await check("第一次使用");
	await page.getByText("EN", { exact: true }).click();
	await check("First run");
	const response = await page.request.post("/api/setup", {
		headers: { Origin: server.url },
		data: { code: server.setupCode, passphrase: PASSPHRASE },
	});
	expect(response.status()).toBe(200);
	await page.context().clearCookies();
	await page.goto("/login");
	await check("Sign in");
	await page.getByText("中", { exact: true }).click();
	await check("登入");
	expect(cut).toEqual([]);
});
