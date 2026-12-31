import { expect, type Locator, type Page } from "@playwright/test";

/** The page must not scroll sideways at this width; names the widest offenders when it does. */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
	const report = await page.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const offenders = [...document.querySelectorAll<HTMLElement>("body *")]
			.filter((element) => {
				const { width: w, height, left, right } = element.getBoundingClientRect();
				if (
					!w ||
					!height ||
					(right <= width + 0.5 && left >= -0.5) ||
					getComputedStyle(element).visibility === "hidden"
				)
					return false;
				for (
					let parent = element.parentElement;
					parent && parent !== document.body;
					parent = parent.parentElement
				) {
					if (getComputedStyle(parent).overflowX !== "visible") return false;
				}
				return true;
			})
			.slice(0, 5)
			.map((element) =>
				`${element.tagName.toLowerCase()}.${element.getAttribute("class") ?? ""}`.slice(0, 120),
			);
		return { scrollWidth: document.documentElement.scrollWidth, width, offenders };
	});
	expect(report.offenders, "visible elements outside the viewport").toEqual([]);
	expect(
		report.scrollWidth,
		`wider than the screen: ${report.offenders.join(" | ")}`,
	).toBeLessThanOrEqual(report.width);
}

/** Every image on the page has loaded and decoded. */
export async function expectImagesLoaded(page: Page): Promise<void> {
	const broken = await page.evaluate(async () => {
		const images = [...document.images];
		await Promise.all(images.map((image) => image.decode().catch(() => undefined)));
		return images.filter((image) => image.naturalWidth === 0).map((image) => image.src);
	});
	expect(broken).toEqual([]);
}

/** Check the clickable area at both standard and extra-large text sizes. */
export async function expectTouchTarget(target: Locator, input?: Locator) {
	const page = target.page();
	await expect(target).toBeVisible();
	for (const size of ["standard", "extra-large"]) {
		await page.locator("html").evaluate((html, size) => {
			html.dataset.textSize = size;
		}, size);
		const box = await target.boundingBox();
		if (!box) throw new Error("Missing target");
		expect.soft(box.width, size).toBeGreaterThanOrEqual(44);
		expect.soft(box.height, size).toBeGreaterThanOrEqual(44);
		if (input) {
			const textEnd = await input.evaluate(
				(field) =>
					field.getBoundingClientRect().right - parseFloat(getComputedStyle(field).paddingRight),
			);
			expect.soft(textEnd, size).toBeLessThanOrEqual(box.x);
		}
		await expectNoHorizontalOverflow(page);
	}
}
