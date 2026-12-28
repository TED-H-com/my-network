import { cardDetailSchema } from "../../src/shared/api.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { draftCard, settle } from "./support/a11y-seed.ts";
import { expect, test } from "./support/fixtures.ts";

/** Pointer input: dragging alternatives (WCAG 2.5.7) and target size (WCAG 2.5.8). */

test("an outline corner can be moved with single taps, not only by dragging", async ({
	page,
	installation,
}) => {
	const id = await draftCard(installation, "測試外框甲");
	await page.goto(`/cards/${id}`);
	await settle(page);
	await page.getByRole("button", { name: "調整外框" }).click();
	const dialog = page.getByRole("dialog", { name: "調整外框" });
	await expect(dialog).toBeVisible();
	const polygon = dialog.locator("svg polygon");
	const start = await polygon.getAttribute("points");
	const corner = dialog.getByRole("button", { name: "角點 1" });
	const image = dialog.locator("img").first();
	const area = await image.boundingBox();
	if (!area) throw new Error("no image");
	// Single pointer, no movement while pressed: tap the corner, then tap where it should go.
	await corner.click();
	const hintVisible = await dialog.getByText(/點一下照片來移動角點 1/).isVisible();
	await page.mouse.click(area.x + area.width * 0.3, area.y + area.height * 0.3);
	const afterTap = await polygon.getAttribute("points");
	const tapMoved = afterTap !== start;
	// The same corner follows a drag, so moving corners is a real function of the dialog.
	const box = await corner.boundingBox();
	if (!box) throw new Error("no corner");
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(area.x + area.width * 0.25, area.y + area.height * 0.25, { steps: 8 });
	await page.mouse.up();
	const dragMoved = (await polygon.getAttribute("points")) !== start;
	expect({ tapMoved, dragMoved }).toEqual({ tapMoved: true, dragMoved: true });
	expect(hintVisible).toBe(true);
	expect(await polygon.getAttribute("points")).not.toBe(afterTap);
	await expect(corner).toHaveAttribute("aria-pressed", "false");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

test("corner placement cancels, rejects crossed outlines and accepts touch", async ({
	page,
	installation,
}, info) => {
	const id = await draftCard(installation);
	await setUiLanguage(page, "en");
	await page.goto(`/cards/${id}`);
	await page.getByRole("button", { name: "Adjust outline" }).click();
	const dialog = page.getByRole("dialog", { name: "Adjust outline" });
	const corner = dialog.getByRole("button", { name: "Corner 1" });
	const polygon = dialog.locator("polygon");
	const start = await polygon.getAttribute("points");
	const touch = info.project.name === "phone";
	const select = () => (touch ? corner.tap() : corner.click());
	await select();
	await expect(corner).toHaveAttribute("aria-pressed", "true");
	await expect(dialog.getByText(/Tap the photo to move corner 1/)).toBeVisible();
	await select();
	await expect(corner).toHaveAttribute("aria-pressed", "false");
	await corner.press("Space");
	await expect(corner).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.press("Escape");
	await expect(corner).toHaveAttribute("aria-pressed", "false");
	async function placeAt(fraction: number) {
		await select();
		const area = await dialog.locator("img").boundingBox();
		if (!area) throw new Error("no image");
		const x = area.x + area.width * fraction;
		const y = area.y + area.height * fraction;
		if (touch) await page.touchscreen.tap(x, y);
		else await page.mouse.click(x, y);
		await expect(corner).toHaveAttribute("aria-pressed", "false");
		return polygon.getAttribute("points");
	}
	expect(await placeAt(0.8)).toBe(start);
	expect(await placeAt(0.3)).not.toBe(start);
	const saved = page.waitForResponse((response) => response.url().endsWith("/sides/front/adjust"));
	await dialog.getByRole("button", { name: "Apply changes" }).click();
	const card = cardDetailSchema.parse(await (await saved).json());
	const front = card.images[0];
	if (!front?.quad) throw new Error("no saved outline");
	expect(front.quad[0].x / front.width).toBeCloseTo(0.3, 2);
	expect(front.quad[0].y / front.height).toBeCloseTo(0.3, 2);
	await expect(dialog).toBeHidden();
});
