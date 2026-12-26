import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { APIRequestContext, Browser, Page, Request } from "@playwright/test";
import { AppError } from "../../src/shared/errors.ts";
import type { Screen } from "./screens.ts";

// Signed-in pages keep an EventSource open for their whole lifetime.
function observe(page: Page, screen: Screen["screen"]) {
	const pending = new Set<Request>();
	const errors: string[] = [];
	const calls = new Set<string>();
	let changed = Date.now();
	page.on("request", (request) => {
		const { pathname } = new URL(request.url());
		if (pathname.startsWith("/api/")) {
			const route = pathname
				.replace(/\/[a-f0-9-]{36}(?=\/|$)/g, "/:id")
				.replace(/\/blobs\/.+/, "/blobs/:sha");
			calls.add(`${request.method()} ${route}`);
		}
		if (request.resourceType() !== "eventsource") {
			pending.add(request);
			changed = Date.now();
		}
	});
	function done(request: Request) {
		if (pending.delete(request)) changed = Date.now();
	}
	page.on("requestfinished", done);
	page.on("requestfailed", done);
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("response", (res) => {
		// RoutedViewport requests the dashboard even on the signed-out page.
		if (
			screen === "login" &&
			res.status() === 401 &&
			new URL(res.url()).pathname === "/api/dashboard"
		)
			return;
		if (res.status() >= 400) errors.push(`${res.status()} ${res.url()}`);
	});
	return async () => {
		const deadline = Date.now() + 20000;
		for (;;) {
			if (Date.now() > deadline)
				throw new AppError(
					"upstream_timeout",
					`Waiting for ${[...pending].map((r) => r.url()).join(", ") || "page stability"}`,
				);
			if (errors.length) throw new AppError("internal", errors.join("\n"));
			if (!pending.size && Date.now() - changed >= 500) {
				await page.locator(".animate-pulse, .animate-spin").first().waitFor({ state: "detached" });
				// Chromium defers even decode() for lazy images far below the fold.
				await page.waitForFunction(`() => {
					const images = Array.from(document.images);
					for (const image of images) if (image.loading === "lazy") image.loading = "eager";
					return document.fonts.status === "loaded" && images.every(image => image.complete && image.naturalWidth > 0);
				}`);
				if (!pending.size && Date.now() - changed >= 500 && !errors.length) break;
			}
			await delay(50);
		}
		const failures = await page
			.locator('[role="alert"].bg-danger-50, [role="alert"].border-danger-200')
			.allTextContents();
		if (failures.length) throw new AppError("internal", failures.join("\n"));
		return [...calls].sort();
	};
}

export async function capture(
	browser: Browser,
	api: APIRequestContext,
	url: string,
	out: string,
	entry: Screen,
	photo: Buffer,
) {
	const { screen, width, language } = entry;
	const phone = width < 768;
	const context = await browser.newContext({
		baseURL: url,
		viewport: { width, height: phone ? 844 : 900 },
		isMobile: phone,
		hasTouch: phone,
		locale: language,
		timezoneId: "Asia/Taipei",
		serviceWorkers: "block",
		storageState: {
			cookies: screen === "login" ? [] : (await api.storageState()).cookies,
			origins: [{ origin: url, localStorage: [{ name: "my-network.language", value: language }] }],
		},
	});
	try {
		await context.route("**/*", (route) =>
			new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
		);
		const page = await context.newPage();
		page.setDefaultTimeout(15000);
		const idle = observe(page, screen);
		await page.goto(entry.route);
		await page.locator("h1:visible").first().waitFor();
		await page.locator(`html[lang="${language === "en" ? "en" : "zh-Hant-TW"}"]`).waitFor();
		if (screen === "login") await page.locator('input[autocomplete="current-password"]').waitFor();
		if (screen === "digital-card") {
			await page.getByRole("button", { name: entry.title, exact: true }).first().click();
			await page.getByRole("dialog").getByRole("img").first().waitFor();
		}
		if (screen === "people" && width >= 1024)
			await page.locator('main button[aria-current="page"]').waitFor();
		if (screen === "search") {
			await page
				.locator('input[type="file"]:not([capture])')
				.setInputFiles({ name: "portrait.png", mimeType: "image/png", buffer: photo });
			await page.locator("main a[href^='/people/']").first().waitFor();
		}
		const calls = await idle();
		if (new URL(page.url()).pathname !== entry.route)
			throw new AppError("internal", `Unexpected redirect to ${page.url()}`);
		if (
			await page.evaluate(
				"document.documentElement.scrollWidth > document.documentElement.clientWidth",
			)
		)
			throw new AppError("internal", "Horizontal overflow");
		await page.screenshot({
			path: join(out, entry.file),
			fullPage: entry.fullPage,
			animations: "disabled",
		});
		return { ...entry, calls };
	} finally {
		await context.close();
	}
}
