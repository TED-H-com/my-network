import type { Page } from "@playwright/test";
import { contrastFailures, LANGUAGES, measure, setUiLanguage } from "./support/a11y.ts";
import { seed, settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { holdFrames } from "./support/frames.ts";

const settings = "/settings?section=appearance";
const stored = () => JSON.parse(localStorage.getItem("my-network.appearance") ?? "null");

async function checkAppearance(page: Page, theme: string, textSize: string, scheme = theme) {
	const html = page.locator("html");
	await expect(html).toHaveAttribute("data-theme", theme);
	await expect(html).toHaveAttribute("data-text-size", textSize);
	await expect(html).toHaveCSS("color-scheme", scheme);
	await expect(html).toHaveCSS(
		"font-size",
		textSize === "standard" ? "16px" : textSize === "large" ? "18px" : "20px",
	);
	await expect(page.locator("body")).toHaveCSS(
		"background-color",
		scheme === "dark" ? "rgb(16, 24, 39)" : "rgb(255, 255, 255)",
	);
}

async function checkReflow(page: Page, path: string) {
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	await settle(page);
	await checkAppearance(page, "light", "extra-large");
	const metrics = await measure(page, "overflow");
	expect.soft(metrics.scrollWidth, path).toBeLessThanOrEqual(metrics.width);
	expect.soft(metrics.offenders, path).toEqual([]);
}

async function checkContrast(page: Page, path: string) {
	await settle(page);
	await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.mouse.move(0, 0);
	expect.soft(await contrastFailures(page), path).toEqual([]);
	expect
		.soft(
			(await measure(page, "placeholders")).filter((item) => item.ratio < 4.5),
			path,
		)
		.toEqual([]);
	const boundaries = await measure(page, "boundaries");
	expect
		.soft(
			boundaries.filter(
				(item) => Math.max(item.borderRatio, item.fillRatio) < 3 && item.boxShadow === "none",
			),
			path,
		)
		.toEqual([]);
	const segments = await measure(page, "segments");
	expect
		.soft(
			segments.filter((item) => Math.max(item.borderRatio, item.fillRatio) < 3),
			path,
		)
		.toEqual([]);
}

for (const language of LANGUAGES) {
	const en = language === "en";
	const appearance = en ? "Appearance" : "外觀";
	const signOut = en ? "Sign out" : "登出";

	test(`keyboard appearance choices apply immediately, follow the system and survive sign-out in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await setUiLanguage(page, language);
		await page.emulateMedia({ colorScheme: "dark" });
		await page.goto("/settings");
		const start = await page.evaluate(() => performance.timeOrigin);
		const main = page.getByRole("main");
		const link = main.getByRole("link", { name: appearance, exact: true });
		await expect(main.locator('a[href^="/settings?section="]').nth(1)).toHaveAccessibleName(
			appearance,
		);
		await link.press("Enter");
		const panel = page.getByRole("region", { name: appearance });
		await expect(
			panel.getByText(en ? "Applies to this browser only." : "只套用在這個瀏覽器。"),
		).toBeVisible();
		const theme = panel.getByRole("group", { name: en ? "Theme" : "主題" });
		const size = panel.getByRole("group", { name: en ? "Text size" : "文字大小" });
		await checkAppearance(page, "light", "standard");
		expect(await page.evaluate(stored)).toBeNull();
		await expect(theme.getByRole("radio", { name: en ? "Light" : "淺色" })).toBeChecked();
		await expect(size.getByRole("radio", { name: en ? "Standard" : "標準" })).toBeChecked();
		await page.keyboard.press("Tab");
		await expect(theme.getByRole("radio", { checked: true })).toBeFocused();
		await page.keyboard.press("ArrowRight");
		await expect(theme.getByRole("radio", { name: en ? "Dark" : "深色" })).toBeFocused();
		await checkAppearance(page, "dark", "standard");
		await expect(page.locator('[aria-live="polite"] [data-toast-id="appearance"]')).toContainText(
			en ? "Saved" : "已儲存",
		);
		await page.keyboard.press("ArrowRight");
		await expect(
			theme.getByRole("radio", { name: en ? "Match the system" : "跟隨系統" }),
		).toBeChecked();
		for (const colorScheme of ["light", "dark", "light"] as const) {
			await page.emulateMedia({ colorScheme });
			await checkAppearance(page, "system", "standard", colorScheme);
		}
		await page.keyboard.press("ArrowRight");
		await checkAppearance(page, "light", "standard");
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("Tab");
		await page.keyboard.press("ArrowRight");
		await expect(size.getByRole("radio", { name: en ? "Large" : "大", exact: true })).toBeFocused();
		await checkAppearance(page, "dark", "large");
		await page.keyboard.press("ArrowRight");
		await expect(size.getByRole("radio", { name: en ? "Extra large" : "特大" })).toBeChecked();
		await checkAppearance(page, "dark", "extra-large");
		await page.keyboard.press("ArrowRight");
		await checkAppearance(page, "dark", "standard");
		await page.keyboard.press("ArrowLeft");
		await checkAppearance(page, "dark", "extra-large");
		expect(await page.evaluate(() => performance.timeOrigin)).toBe(start);
		const choice = { theme: "dark", textSize: "extra-large" };
		expect(await page.evaluate(stored)).toEqual(choice);
		await page.reload();
		await expect(theme.getByRole("radio", { name: en ? "Dark" : "深色" })).toBeChecked();
		await expect(size.getByRole("radio", { name: en ? "Extra large" : "特大" })).toBeChecked();
		await theme.getByRole("radio", { checked: true }).press("ArrowRight");
		await size.getByRole("radio", { checked: true }).press("ArrowLeft");
		await page.reload();
		await checkAppearance(page, "system", "large", "light");
		await theme.getByRole("radio", { checked: true }).press("ArrowLeft");
		await size.getByRole("radio", { checked: true }).press("ArrowRight");
		await page.goto("/settings");
		await main.getByRole("button", { name: signOut, exact: true }).press("Enter");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		await expect(
			page.getByRole("heading", { level: 1, name: en ? "Sign in" : "登入", exact: true }),
		).toBeVisible();
		const password = page.getByRole("textbox", { name: en ? /^Passphrase/ : /^通行密語/ });
		await password.fill(PASSPHRASE);
		await checkAppearance(page, "dark", "extra-large");
		await password.press("Enter");
		await expect(page.locator("[data-app-chrome]").first()).toBeAttached();
		await checkAppearance(page, "dark", "extra-large");
		expect(await page.evaluate(stored)).toEqual(choice);
	});

	// The first frame comes from the shell cache, so this test needs the service worker that the
	// browser tests block by default.
	test.describe(`with the service worker in ${language}`, () => {
		test.use({ serviceWorkers: "allow" });

		test(`first frame uses saved appearance on reload and offline in ${language}`, async ({
			page,
			context,
			installation: _installation,
		}) => {
			await setUiLanguage(page, language);
			await page.goto(settings);
			await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
			expect(
				await page.evaluate(async () =>
					(await caches.open("my-network-shell-v3")).match("/appearance.js").then(Boolean),
				),
			).toBe(true);
			await page.evaluate(() =>
				localStorage.setItem(
					"my-network.appearance",
					JSON.stringify({ theme: "dark", textSize: "extra-large" }),
				),
			);
			await holdFrames(page);
			// Observe the parser-blocking script itself, before styles or the React module can run.
			await page.addInitScript(() => {
				document.addEventListener(
					"load",
					(event) => {
						const script = event.target;
						if (
							script instanceof HTMLScriptElement &&
							script.getAttribute("src") === "/appearance.js"
						) {
							const root = document.documentElement;
							if (
								!script.type &&
								!script.async &&
								!script.defer &&
								!document.querySelector('link[rel="stylesheet"]')
							) {
								root.dataset.startup = `${root.dataset.theme} ${root.dataset.textSize}`;
							}
						}
					},
					true,
				);
			});
			for (const offline of [false, true]) {
				await context.setOffline(offline);
				await page.reload();
				await expect(page.locator("html")).toHaveAttribute("data-startup", "dark extra-large");
				await checkAppearance(page, "dark", "extra-large");
			}
		});
	});

	test(`blocked storage keeps appearance until reload in ${language}`, async ({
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
		const panel = page.getByRole("region", { name: appearance });
		await panel.locator("input[value=light]").press("ArrowRight");
		await panel.locator("input[value=standard]").press("ArrowLeft");
		await checkAppearance(page, "dark", "extra-large");
		await expect(page.locator('[data-toast-id="appearance"]')).toContainText(
			en
				? "Applied. This browser cannot store the choice, so reloading the page restores the defaults."
				: "已套用。這個瀏覽器無法儲存設定，重新整理後會恢復預設。",
		);
		await expect(page.getByRole("alert")).toHaveCount(0);
		await page.locator('a[href="/people"]:visible').first().press("Enter");
		await expect(page).toHaveURL("/people");
		await checkAppearance(page, "dark", "extra-large");
		await page.goBack();
		await expect(panel.locator("input[value=dark]")).toBeChecked();
		await expect(panel.locator("input[value=extra-large]")).toBeChecked();
		await page.reload();
		await checkAppearance(page, "light", "standard");
	});

	test(`all sizes respect the browser default in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await setUiLanguage(page, language);
		await page.goto(settings);
		const panel = page.getByRole("region", { name: appearance });
		const cdp = await page.context().newCDPSession(page);
		await cdp.send("Page.setFontSizes", { fontSizes: { standard: 20 } });
		await expect(page.locator("html")).toHaveCSS("font-size", "20px");
		await panel.locator("input[value=standard]").press("ArrowRight");
		await expect(page.locator("html")).toHaveCSS("font-size", "22.5px");
		await page.keyboard.press("ArrowRight");
		await expect(page.locator("html")).toHaveCSS("font-size", "25px");
	});

	test(`dark text, placeholders, controls and segments meet contrast minima in ${language}`, async ({
		page,
		installation,
	}, info) => {
		test.setTimeout(150_000);
		const { alpha, draft } = await seed(installation);
		await setUiLanguage(page, language);
		await page.addInitScript(() =>
			localStorage.setItem("my-network.appearance", '{"theme":"dark"}'),
		);
		for (const path of [
			"/",
			"/people",
			`/people/${alpha}`,
			`/people/${alpha}/edit`,
			"/cards",
			`/cards/${draft}`,
			"/capture",
			"/review",
			"/export",
			"/settings",
		]) {
			await page.goto(path);
			await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
			await checkContrast(page, path);
			if (path === `/people/${alpha}`) {
				const open = page.getByRole("button", {
					name: en ? "Digital card" : "數位名片",
					exact: true,
				});
				await open.press("Enter");
				const dialog = page.getByRole("dialog");
				await expect(dialog.getByRole("img")).toHaveCSS("background-color", "rgb(255, 255, 255)");
				await expect(dialog.locator(".card-swatches")).toHaveCSS(
					"background-color",
					"rgb(255, 255, 255)",
				);
				await checkContrast(page, "digital card");
				await page.keyboard.press("Escape");
				await expect(open).toBeFocused();
			}
		}
		await page.getByRole("main").getByRole("button", { name: signOut, exact: true }).press("Enter");
		await expect(page.getByRole("dialog")).toBeVisible();
		await checkContrast(page, "dialog");
		await page.keyboard.press("Escape");
		await expect(
			page.getByRole("main").getByRole("button", { name: signOut, exact: true }),
		).toBeFocused();
		const sections = await page
			.locator('main a[href^="/settings?section="]')
			.evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
		expect(sections.map((url) => new URL(url).searchParams.get("section"))).toEqual([
			"regionTitle",
			"appearance",
			"ai",
			"google",
			"line",
			"face",
			"tokens",
			"devices",
			"pass",
			"calendar",
			"storage",
			"about",
		]);
		// All panels are already rendered together on the wide layout.
		for (const url of sections) {
			if (info.project.name === "phone") await page.goto(url);
			await expect(page.locator(`#${new URL(url).searchParams.get("section")} h2`)).toBeVisible();
			if (info.project.name === "phone") await checkContrast(page, url);
		}
	});

	test(`extra large text reflows at 390 px in ${language}`, async ({ page, installation }) => {
		test.setTimeout(150_000);
		const { long, draft } = await seed(installation);
		await setUiLanguage(page, language);
		await page.setViewportSize({ width: 390, height: 844 });
		await page.addInitScript(() =>
			localStorage.setItem("my-network.appearance", '{"textSize":"extra-large"}'),
		);
		for (const path of [
			"/",
			"/people",
			"/people/new",
			"/people/new?self=1",
			`/people/${long}`,
			`/people/${long}/edit`,
			"/organizations",
			"/capture",
			"/cards",
			`/cards/${draft}`,
			"/review",
			"/settings",
			settings,
			"/settings?section=calendar",
			"/settings?section=line",
			"/export",
			"/export?import=wallet",
			"/print",
			"/missing-page",
		]) {
			await page.goto(path);
			await checkReflow(page, path);
		}
	});

	test(`first run and sign-in reflow at 390 px with extra large text in ${language}`, async ({
		page,
		server,
	}) => {
		await setUiLanguage(page, language);
		await page.setViewportSize({ width: 390, height: 844 });
		await page.addInitScript(() =>
			localStorage.setItem("my-network.appearance", '{"textSize":"extra-large"}'),
		);
		await page.goto("/setup");
		await checkReflow(page, "/setup");
		const response = await page.request.post("/api/setup", {
			headers: { Origin: server.url },
			data: { code: server.setupCode, passphrase: PASSPHRASE },
		});
		expect(response.status()).toBe(200);
		await page.context().clearCookies();
		await page.goto("/login");
		await checkReflow(page, "/login");
	});
}
