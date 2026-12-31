import { expect, test } from "./support/fixtures.ts";
import { expectImagesLoaded, expectNoHorizontalOverflow } from "./support/layout.ts";

test("overview, directory, wall, capture, editor and admin share page gutters", async ({
	page,
	installation,
}) => {
	let edge: number | undefined;
	for (const route of [
		"/",
		"/people",
		"/cards",
		"/capture",
		"/me",
		"/people/new",
		"/organizations",
		"/tags",
		"/review",
		"/search",
		"/settings",
		"/settings?section=line",
		"/export",
		"/print",
	]) {
		await page.goto(installation.url + route);
		await page.locator("main").waitFor();
		await page
			.locator("main .animate-pulse,main .animate-spin")
			.first()
			.waitFor({ state: "detached" });
		const bounds = await page
			// An empty live region can have a 1px screen-reader box before the directory.
			.locator("main > :visible:not([role=status]:empty)")
			.first()
			.evaluate((content) => {
				const { left, right } = content.getBoundingClientRect();
				return { left, right, width: document.documentElement.clientWidth };
			});
		if (bounds.width === 390) {
			expect(bounds.left, route).toBe(16);
			expect(bounds.width - bounds.right, route).toBe(bounds.left);
		} else if (
			[
				"/",
				"/people",
				"/cards",
				"/organizations",
				"/tags",
				"/search",
				"/settings",
				"/settings?section=line",
				"/export",
				"/print",
			].includes(route)
		) {
			edge ??= bounds.right;
			expect(bounds.right, route).toBe(1332);
			expect(bounds.right, route).toBe(edge);
		}
		await expectNoHorizontalOverflow(page);
		await expectImagesLoaded(page);
	}
});
