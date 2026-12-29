import type { Page } from "@playwright/test";
import { cardDetailSchema } from "../../src/shared/api.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { draftCard } from "./support/a11y-seed.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";

async function openDraft(page: Page, installation: Installation) {
	const path = `/cards/${await draftCard(installation)}`;
	await setUiLanguage(page, "en");
	await page.goto("/cards");
	await page.locator(`a[href="${path}"]`).press("Enter");
	await expect(page).toHaveURL(path);
	return path;
}

const leaveDialog = (page: Page) =>
	page.getByRole("dialog", { name: "Save changes before leaving?" });

for (const opener of ["", "Adjust outline", "Enlarge image", "Delete card permanently"]) {
	test(`browser Back protects card edits with ${opener || "no dialog"} open`, async ({
		page,
		installation,
	}) => {
		const path = await openDraft(page, installation);
		const occasion = page.getByLabel("Occasion", { exact: true });
		await occasion.fill("Draft meeting");
		const trigger = page.getByRole("button", { name: opener, exact: true });
		const close = page.getByRole("dialog").getByRole("button", { name: "Close" });
		const corner = page.getByRole("button", { name: "Corner 1" });
		if (opener) {
			await expect(trigger).toBeEnabled();
			await trigger.press("Enter");
			await expect(close).toBeFocused();
			if (opener === "Adjust outline") await corner.press("Enter");
		}
		await page.goBack();
		const leave = leaveDialog(page);
		await expect(leave).toBeVisible();
		await expect(page).toHaveURL(path);
		await expect(leave.getByRole("button", { name: "Close" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(leave).toHaveCount(0);
		await expect(page).toHaveURL(path);
		await expect(occasion).toHaveValue("Draft meeting");
		if (opener) {
			if (opener === "Adjust outline") {
				await expect(corner).toBeFocused();
				await expect(corner).toHaveAttribute("aria-pressed", "true");
				await page.keyboard.press("Escape");
				await expect(corner).toHaveAttribute("aria-pressed", "false");
			} else {
				await expect(close).toBeFocused();
			}
			await page.keyboard.press("Escape");
			await expect(trigger).toBeFocused();
			await trigger.press("Enter");
			await expect(close).toBeFocused();
		} else {
			await expect(occasion).toBeFocused();
		}
		await page.goBack();
		await leave.getByRole("button", { name: "Discard changes and leave" }).click();
		await expect(page).toHaveURL("/cards");
		await expect(page.getByRole("dialog")).toHaveCount(0);
	});
}

test("browser Forward after cancelling Back protects the same card edits", async ({
	page,
	installation,
}) => {
	const path = await openDraft(page, installation);
	const occasion = page.getByLabel("Occasion", { exact: true });
	await expect(occasion).toBeVisible();
	// Give Forward a real destination distinct from the card wall behind us.
	await page.locator('a[href="/people"]:visible').first().click();
	await expect(page).toHaveURL("/people");
	await page.goBack();
	await occasion.fill("Draft meeting");
	await page.goBack();
	const leave = leaveDialog(page);
	await expect(leave).toBeVisible();
	await leave.getByRole("button", { name: "Close" }).click();
	await expect(page).toHaveURL(path);
	await expect(occasion).toHaveValue("Draft meeting");
	await page.goForward();
	await expect(leave).toBeVisible();
	await expect(page).toHaveURL(path);
	await leave.getByRole("button", { name: "Discard changes and leave" }).click();
	await expect(page).toHaveURL("/people");
});

test("Save and leave follows browser Back once after the draft save finishes", async ({
	page,
	installation,
}) => {
	const path = await openDraft(page, installation);
	await page.getByLabel("Nickname", { exact: true }).fill("Saved nickname");
	await page.goBack();
	const leave = leaveDialog(page);
	await expect(leave).toBeVisible();
	const save = await holdReply(
		page,
		`${path}/draft`,
		leave.getByRole("button", { name: "Save and leave" }),
		"PUT",
	);
	await page.goBack();
	await expect(page).toHaveURL(path);
	await expect(leave).toHaveCount(0);
	save.release();
	await expect(page).toHaveURL("/cards");
	await page.goForward();
	await expect(page).toHaveURL(path);
	await expect(page.getByLabel("Nickname", { exact: true })).toHaveValue("Saved nickname");
	const saved = cardDetailSchema.parse(await save.response.json());
	expect(saved.draft.person.nickname).toBe("Saved nickname");
});

test("cancelling a link chosen in More returns focus to More", async ({ page, installation }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const path = await openDraft(page, installation);
	const nickname = page.getByLabel("Nickname", { exact: true });
	await nickname.fill("Draft nickname");
	const more = page.getByRole("navigation").getByRole("button", { name: "More" });
	await more.press("Enter");
	const sheet = page.getByRole("dialog");
	await expect(sheet.getByRole("button", { name: "Close" })).toBeFocused();
	// More closes as the link is chosen, and the leave question takes its place.
	await sheet.getByRole("link").first().press("Enter");
	const leave = leaveDialog(page);
	await expect(leave.getByRole("button", { name: "Close" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(leave).toHaveCount(0);
	await expect(page).toHaveURL(path);
	await expect(nickname).toHaveValue("Draft nickname");
	await expect(more).toBeFocused();
});
