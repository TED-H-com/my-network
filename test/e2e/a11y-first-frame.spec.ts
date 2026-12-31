import type { Page, Route } from "@playwright/test";
import { person } from "../helpers/people.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { addPerson, draftCard } from "./support/a11y-seed.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { holdFrames } from "./support/frames.ts";

// These tests supply their own frame limits, including holding indefinitely until focus moves.
test.use({ manualFrames: true });

test.beforeEach(async ({ page }) => {
	await setUiLanguage(page, "en");
});

const nickname = (page: Page) => page.getByLabel("Nickname", { exact: true });

async function openLeaveDialog(page: Page, installation: Installation) {
	await page.goto(`/cards/${await draftCard(installation)}`);
	await nickname(page).fill("Unsaved");
	await page.locator('a[href="/people"]:visible').first().press("Enter");
	const dialog = page.getByRole("dialog", { name: "Save changes before leaving?" });
	await expect(dialog).toBeAttached();
	return dialog;
}

async function openContactMenu(page: Page, { api }: Installation) {
	const entry = await addPerson(api, person({ latin: "Keyboard" }));
	await page.goto(`/people/${entry.id}`);
	await page.getByRole("button", { name: "More actions" }).press("Enter");
	return page.getByRole("menu");
}

test("a dialog control focused before the first frame keeps focus and takes the key", async ({
	page,
	installation,
}) => {
	await holdFrames(page);
	const dialog = await openLeaveDialog(page, installation);
	await dialog.getByRole("button", { name: "Discard changes and leave" }).press("Enter");
	await expect(page).toHaveURL("/people");
	await page.goBack();
	await expect(nickname(page)).toHaveValue("");
});

test("a menu item focused before the first frame keeps focus and takes the key", async ({
	page,
	installation,
}) => {
	await holdFrames(page);
	const menu = await openContactMenu(page, installation);
	await menu.getByRole("menuitem", { name: "Archive", exact: true }).press("Enter");
	await expect(page.getByRole("dialog", { name: "Archive", exact: true })).toBeVisible();
});

test("without a control in focus the first frame still places focus", async ({
	page,
	installation,
}) => {
	await holdFrames(page, 100);
	const menu = await openContactMenu(page, installation);
	await expect(menu.getByRole("menuitem", { name: "Merge with another contact" })).toBeFocused();
	await page.keyboard.press("Escape");
	const dialog = await openLeaveDialog(page, installation);
	await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
});

test.describe("slow Contacts navigation", () => {
	// The service worker can serve the chunk without passing through page.route.
	test.use({ serviceWorkers: "block" });

	test("Back before Contacts loads cannot restore a discarded card draft", async ({
		page,
		installation,
	}) => {
		await holdFrames(page);
		const dialog = await openLeaveDialog(page, installation);
		const card = page.url();
		let hold!: (route: Route) => void;
		const pending = new Promise<Route>((resolve) => {
			hold = resolve;
		});
		await page.route("**/assets/People-*.js", hold);
		await dialog.getByRole("button", { name: "Discard changes and leave" }).press("Enter");
		const chunk = await pending;
		try {
			await expect(page).toHaveURL("/people");
			await expect(nickname(page)).toBeHidden();
			await page.goBack();
			await expect(page).toHaveURL(card);
			await expect(nickname(page)).toBeVisible();
			await expect(nickname(page)).toHaveValue("");
			await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeDisabled();
		} finally {
			await chunk.continue();
		}
	});
});
