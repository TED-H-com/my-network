import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { APIRequestContext, Browser, Page, Request } from "@playwright/test";
import sharp from "sharp";
import { AppError } from "../../src/shared/errors.ts";
import type { Screen } from "./screens.ts";

// Signed-in pages keep an EventSource open for their whole lifetime.
function observe(page: Page) {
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
					for (const image of images) {
						image.decoding = "sync";
						if (image.loading === "lazy") image.loading = "eager";
					}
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

// A decoded portrait can still be a blank compositor tile. Sample the centre
// to avoid the rounded mask, image border and overlaid delete button. The box is
// in CSS pixels; `scale` is the device scale factor of the screenshot.
export async function portraitPainted(
	png: Buffer,
	box: { x: number; y: number; width: number; height: number },
	scale = 1,
) {
	const pixels = await sharp(png)
		.extract({
			left: Math.round((box.x + box.width / 4) * scale),
			top: Math.round((box.y + box.height / 4) * scale),
			width: Math.max(1, Math.floor((box.width / 2) * scale)),
			height: Math.max(1, Math.floor((box.height / 2) * scale)),
		})
		.removeAlpha()
		.greyscale()
		.raw()
		.toBuffer();
	return pixels.some((value) => value !== pixels[0]);
}

export async function capture(
	browser: Browser,
	api: APIRequestContext,
	url: string,
	out: string,
	entry: Screen,
	photo: Buffer,
	deviceScaleFactor = 1,
) {
	const { screen, width, language } = entry;
	const phone = width < 768;
	const context = await browser.newContext({
		baseURL: url,
		deviceScaleFactor,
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
		const idle = observe(page);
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
		// Full-page screenshots can omit decoded images outside Chromium's painted tiles.
		if (entry.fullPage) {
			await page.evaluate(`async () => {
				const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
				for (let y = 0; y < document.documentElement.scrollHeight; y += innerHeight) {
					scrollTo(0, y);
					await Promise.all(Array.from(document.images).filter(image => {
						const { top, bottom } = image.getBoundingClientRect();
						return bottom > 0 && top < innerHeight;
					}).map(image => image.decode()));
					await paint();
				}
				scrollTo(0, 0);
				await paint();
			}`);
			// Returning to the top can evict the last raster tiles of long documents.
			// Keep them in view while taking the shot, with fixed bars at the page edges.
			const height = await page.evaluate<number>("document.documentElement.scrollHeight");
			if (height > (page.viewportSize()?.height ?? 0)) {
				await page.setViewportSize({ width, height });
				await page.evaluate(`async () => {
					await Promise.all(Array.from(document.images, image => image.decode()));
					await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
				}`);
			}
		}
		const portraits = entry.fullPage
			? await page.locator("#person-photos img, fieldset label img").all()
			: [];
		const boxes = await Promise.all(portraits.map((portrait) => portrait.boundingBox()));
		for (let attempt = 0; ; attempt++) {
			const png = await page.screenshot({
				path: join(out, entry.file),
				fullPage: entry.fullPage,
				animations: "disabled",
			});
			// A portrait without a box is not rendered at all, so there is nothing to check.
			const painted = await Promise.all(
				boxes.map((box) => (box ? portraitPainted(png, box, deviceScaleFactor) : true)),
			);
			if (painted.every(Boolean)) break;
			if (attempt === 2) throw new AppError("internal", "Blank portrait in screenshot");
			// Repaint in a fresh layer if Chromium dropped a tile on resize.
			await page.evaluate(`async () => {
				for (const image of document.images) image.style.willChange = "transform";
				await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			}`);
		}
		return { ...entry, calls };
	} finally {
		await context.close();
	}
}
