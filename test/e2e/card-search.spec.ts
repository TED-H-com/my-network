import { cardSummarySchema } from "../../src/shared/api.ts";
import { draft } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow, expectTouchTarget } from "./support/layout.ts";

test("keyboard search follows only matching drafts through detail, reload, Back and clear", async ({
	page,
	installation,
}) => {
	await setUiLanguage(page, "en");
	const ids: string[] = [];
	const buffer = await renderTestCard({ lines: ["Example"] });
	for (const latin of ["Quill Ash", "Other Birch", "Quill Cedar"]) {
		const result = await installation.api.post("/api/cards", {
			multipart: {
				front: { name: "card.jpg", mimeType: "image/jpeg", buffer },
				draft: JSON.stringify(draft({ latin }, [], { otherText: ["Test%20"] })),
			},
		});
		expect(result.status()).toBe(201);
		ids.push(cardSummarySchema.parse(await result.json()).id);
	}
	await page.goto("/cards");
	const field = page.getByRole("searchbox", { name: "Search cards" });
	await expect(field).toHaveAttribute("placeholder", "Name, company, phone, email…");
	await expect(field).toHaveAttribute("autocomplete", "off");
	await expect(field).toHaveAttribute("maxlength", "200");
	const history = await page.evaluate(() => window.history.length);
	await field.pressSequentially("Quill");
	await expect(page).toHaveURL("/cards?q=Quill");
	// Wait for the result page before asserting that a nonmatch is missing.
	await expect(page.getByRole("link", { name: /Quill Cedar/ })).toBeVisible();
	await expect(page.getByRole("link", { name: /Other Birch/ })).toHaveCount(0);
	await page.getByRole("radio", { name: "Needs review" }).press("Space");
	await expect(page).toHaveURL("/cards?status=draft&q=Quill");
	await field.press("End");
	await page.keyboard.type(" Test%20");
	await field.press("Enter");
	const query = "?status=draft&q=Quill+Test%2520";
	await expect(page).toHaveURL(`/cards${query}`);
	expect(await page.evaluate(() => window.history.length)).toBe(history);
	await expectNoHorizontalOverflow(page);
	await page.getByRole("link", { name: /Quill Cedar/ }).press("Enter");
	await expect(page).toHaveURL(`/cards/${ids[2]}${query}`);
	const next = page.getByRole("link", { name: "Next card" });
	const previous = page.getByRole("link", { name: "Previous card" });
	await expect(next).toHaveAttribute("href", `/cards/${ids[0]}${query}`);
	await expect(previous).toHaveCount(0);
	await next.press("Enter");
	await expect(page).toHaveURL(`/cards/${ids[0]}${query}`);
	await page.reload();
	await expect(previous).toHaveAttribute("href", `/cards/${ids[2]}${query}`);
	await expect(next).toHaveCount(0);
	await previous.press("Enter");
	await expect(page).toHaveURL(`/cards/${ids[2]}${query}`);
	await page.getByRole("button", { name: "Back", exact: true }).press("Enter");
	await expect(page).toHaveURL(`/cards${query}`);
	await expect(field).toHaveValue("Quill Test%20");
	await field.press("Tab");
	await expect(page.getByRole("button", { name: "Clear search" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(field).toBeFocused();
	await expect(field).toHaveValue("");
	await expect(page).toHaveURL("/cards?status=draft");
	await expect(page.getByRole("link", { name: /Other Birch/ })).toBeVisible();
	expect(
		await page.evaluate(() =>
			[JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join(""),
		),
	).not.toContain("Quill");
	expect(installation.mock.control.requests).toHaveLength(0);
});

for (const language of ["en", "zh-TW"] as const) {
	test(`empty keyword results name the status in ${language}`, async ({ page, installation }) => {
		await setUiLanguage(page, language);
		await page.goto("/cards");
		const en = language === "en";
		const field = page.getByRole("searchbox", { name: en ? "Search cards" : "搜尋名片" });
		await expect(field).toHaveAttribute(
			"placeholder",
			en ? "Name, company, phone, email…" : "姓名、公司、電話、Email…",
		);
		const q = "a".repeat(200);
		await field.fill(q);
		await field.press("Enter");
		await expect(
			page.getByText(en ? `No cards match “${q}”.` : `沒有符合「${q}」的名片。`, { exact: true }),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await page.getByRole("radio", { name: en ? "Archived" : "已封存" }).press("Space");
		await expect(
			page.getByText(
				en ? `No cards in “Archived” match “${q}”.` : `「已封存」中沒有符合「${q}」的名片。`,
				{ exact: true },
			),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
		const clear = page.getByRole("button", { name: en ? "Clear search" : "清除搜尋" });
		await expectTouchTarget(clear, field);
		await field.press("Tab");
		await expect(clear).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(field).toBeFocused();
		await expect(page).toHaveURL("/cards?status=archived");
		expect(installation.mock.control.requests).toHaveLength(0);
	});
}

test("typing waits 300 ms from the last edit and Enter applies immediately", async ({
	page,
	installation,
}) => {
	await page.clock.install();
	await page.goto("/cards");
	const field = page.getByRole("searchbox", { name: "搜尋名片" });
	await expect(field).toBeVisible();
	await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 60000)));
	await field.fill("a");
	await page.clock.runFor(250);
	await field.fill("ab");
	await page.clock.runFor(299);
	expect(new URL(page.url()).search).toBe("");
	await page.clock.runFor(1);
	await expect(page).toHaveURL("/cards?q=ab");
	await field.fill("abc");
	await field.press("Enter");
	await expect(page).toHaveURL("/cards?q=abc");
	await page.clock.resume();
	expect(installation.mock.control.requests).toHaveLength(0);
});
