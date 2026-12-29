import type { Locator, Page } from "@playwright/test";
import { cardDetailSchema } from "../../src/shared/api.ts";
import { contact, identity, person } from "../helpers/people.ts";
import {
	focused,
	focusIndicator,
	LANGUAGES,
	type Language,
	measure,
	setUiLanguage,
} from "./support/a11y.ts";
import { addPerson, dashboard, draftCard, pausedUpload, settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
import { uncertainName } from "./support/review.ts";

const button = (page: Page, name: string | RegExp) =>
	page.getByRole("button", { name, exact: typeof name === "string" });

async function press(page: Page, key: string, times = 1) {
	for (let i = 0; i < times; i++) await page.keyboard.press(key);
}

/** A dialog focuses its first control a frame after opening; a loaded machine can be slower. */
async function openedDialog(page: Page) {
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await expect
		.poll(() => dialog.evaluate((node) => node.contains(document.activeElement)))
		.toBe(true);
	return dialog;
}

test("a dialog opened from a button keeps Tab inside and gives focus back on Escape", async ({
	page,
	installation: { api },
}) => {
	const entry = await addPerson(api, person({ local: "測試鍵盤甲" }));
	await page.goto(`/people/${entry.id}`);
	const opener = button(page, "設定提醒");
	await opener.focus();
	await press(page, "Enter");
	const dialog = page.getByRole("dialog", { name: "設定提醒" });
	await expect(dialog).toBeVisible();
	for (let i = 0; i < 8; i++) {
		await press(page, "Tab");
		expect((await focused(page)).inDialog, `Tab ${i + 1} stays in the dialog`).toBe(true);
	}
	await press(page, "Escape");
	await expect(dialog).toHaveCount(0);
	await expect(opener).toBeFocused();
});

// Settings supplies the provider for the incoming question. Let another dialog open first.
async function incomingQuestion(page: Page, path = "/people") {
	await setUiLanguage(page, "en");
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/settings", async (route) => {
		await wait;
		await route.continue();
	});
	await page.goto(`${path}?ask=designer`);
	return release;
}

async function confirmationOver(page: Page, sheet: "Filters" | "More") {
	const release = await incomingQuestion(page);
	await button(page, sheet).press("Enter");
	const dialogs = await openedDialog(page);
	if (sheet === "More") {
		await press(page, "Tab");
		await expect(dialogs.getByRole("link").first()).toBeFocused();
	}
	release();
	await expect(dialogs).toHaveCount(2);
	const confirmation = dialogs.last();
	await expect(confirmation.getByRole("button", { name: "Close" })).toBeFocused();
	return confirmation;
}

test("Tab and Shift+Tab stay in the confirmation above Filters", async ({
	page,
	installation: _installation,
}) => {
	const confirmation = await confirmationOver(page, "Filters");
	await press(page, "Tab");
	await expect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
	await press(page, "Shift+Tab");
	await expect(confirmation.getByRole("button", { name: "Close" })).toBeFocused();
	await press(page, "Shift+Tab");
	await expect(confirmation.getByRole("button", { name: "Confirm" })).toBeFocused();
});

async function openMore(page: Page, language: Language) {
	// The opener only appears on narrow screens. Keep the sheet open across a resize.
	const viewport = page.viewportSize();
	await page.setViewportSize({ width: 390, height: 844 });
	await setUiLanguage(page, language);
	await page.goto("/people");
	await button(page, language === "en" ? /^More/ : /^更多/).press("Enter");
	const sheet = await openedDialog(page);
	if (viewport) await page.setViewportSize(viewport);
	const close = sheet.getByRole("button", { name: /^(Close|關閉)$/ });
	await expect(close).toBeFocused();
	return { sheet, close };
}

for (const language of LANGUAGES) {
	test(`Tab and Shift+Tab wrap between Close and the checked language in More in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		const { sheet, close } = await openMore(page, language);
		const selected = sheet.getByRole("radio", { checked: true });
		await expect(selected).toHaveValue(language);
		await press(page, "Tab");
		await expect(sheet.getByRole("link").first()).toBeFocused();
		await press(page, "Shift+Tab");
		await expect(close).toBeFocused();
		await press(page, "Shift+Tab");
		await expect(selected).toBeFocused();
		await press(page, "Shift+Tab");
		await expect(sheet.getByRole("link").last()).toBeFocused();
		await press(page, "Tab");
		await expect(selected).toBeFocused();
		await press(page, "Tab");
		await expect(close).toBeFocused();

		// Arrow keys change the group's Tab stop while More stays open.
		await press(page, "Shift+Tab");
		await press(page, language === "en" ? "ArrowLeft" : "ArrowRight");
		await expect(selected).toHaveValue(language === "en" ? "zh-TW" : "en");
		await press(page, "Tab");
		await expect(close).toBeFocused();
	});
}

test("a focused language that is not the checked one still ends More", async ({
	page,
	installation: _installation,
}) => {
	const { sheet, close } = await openMore(page, "en");
	// Some browsers move focus inside a group without changing the choice (Ctrl+Arrow in Firefox).
	const other = sheet.getByRole("radio", { checked: false });
	await other.focus();
	await expect(sheet.getByRole("radio", { checked: true })).toHaveValue("en");
	await press(page, "Tab");
	await expect(close).toBeFocused();
	await other.focus();
	await press(page, "Shift+Tab");
	await expect(sheet.getByRole("link").last()).toBeFocused();
});

test("an unselected radio group at either end of More wraps in both directions", async ({
	page,
	installation: _installation,
}) => {
	const { sheet, close } = await openMore(page, "en");
	// The language always has a value. Model a group awaiting its first choice.
	const radios = sheet.locator('input[type="radio"]');
	await radios.evaluateAll((inputs: HTMLInputElement[]) => {
		for (const input of inputs) input.checked = false;
	});
	const lastLink = sheet.getByRole("link").last();
	await lastLink.press("Tab");
	await expect(radios.first()).toBeFocused();
	await press(page, "Tab");
	await expect(close).toBeFocused();
	await press(page, "Shift+Tab");
	await expect(radios.last()).toBeFocused();
	await press(page, "Tab");
	await expect(close).toBeFocused();

	// Put the group before Close, keeping the sheet's controls together in Tab order.
	await sheet.locator("button, a, input").evaluateAll((controls: HTMLElement[]) => {
		for (const control of controls) control.tabIndex = control.matches("input") ? 1 : 2;
	});
	await lastLink.press("Tab");
	await expect(radios.first()).toBeFocused();
	await press(page, "Shift+Tab");
	await expect(lastLink).toBeFocused();
	await radios.last().press("Shift+Tab");
	await expect(lastLink).toBeFocused();
});

test("More only skips a radio when its own group has an available selection", async ({
	page,
	installation: _installation,
}) => {
	const { sheet, close } = await openMore(page, "zh-TW");
	const radios = sheet.locator('input[type="radio"]');
	const first = radios.first();
	const last = radios.last();
	// Vary the two real inputs to cover group boundaries a language picker never needs.
	for (const state of ["hidden", "disabled", "form", "different names", "unnamed", "same group"]) {
		await radios.evaluateAll((inputs: HTMLInputElement[], state) => {
			const [selected, other] = inputs;
			if (!selected || !other) throw new Error("Expected two language options");
			selected.style.visibility = state === "hidden" ? "hidden" : "";
			selected.disabled = state === "disabled";
			if (state === "form") {
				const form = document.createElement("form");
				selected.before(form);
				form.append(selected);
			} else if (selected.form) {
				selected.form.replaceWith(selected);
			}
			selected.name = state === "unnamed" ? "" : "language";
			other.name = state === "different names" ? "other" : selected.name;
		}, state);
		await close.press("Shift+Tab");
		await expect(state === "same group" ? first : last, state).toBeFocused();
	}
});

test("Escape closes one dialog at a time and returns to the focused link in More", async ({
	page,
	installation: _installation,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await confirmationOver(page, "More");
	const body = page.locator("body");
	await expect(body).toHaveCSS("overflow", "hidden");
	await press(page, "Escape");
	await expect(page).toHaveURL("/people");
	const sheet = page.getByRole("dialog");
	await expect(sheet).toHaveCount(1);
	await expect(sheet.getByRole("link").first()).toBeFocused();
	await expect(body).toHaveCSS("overflow", "hidden");
	await press(page, "Escape");
	await expect(sheet).toHaveCount(0);
	await expect(button(page, "More")).toBeFocused();
	await expect(body).not.toHaveCSS("overflow", "hidden");
});

// A second focus in the same frame could hide a brief jump into the covered dialog.
async function watchCoveredDialog(dialog: Locator) {
	await dialog.evaluate((panel) => {
		panel.addEventListener("focusin", () => (document.body.dataset.focusedBehind = "true"), {
			once: true,
		});
	});
}

// Run the provider's zero-delay query notifications without advancing to the focus frame.
async function showConfirmationBeforePaint(page: Page, release: () => void) {
	release();
	const dialogs = page.getByRole("dialog");
	await expect
		.poll(async () => {
			await page.clock.runFor(0);
			return dialogs.count();
		})
		.toBe(2);
	return dialogs.last();
}

test("releasing Space on Save as a confirmation opens never focuses the covered follow-up", async ({
	page,
	installation: { api },
}) => {
	// Only the two-column layout shows the incoming question alongside the selected person.
	await page.setViewportSize({ width: 1440, height: 900 });
	const entry = await addPerson(api, person({ latin: "Follow-up" }));
	await page.clock.install();
	const release = await incomingQuestion(page, `/people/${entry.id}`);
	await button(page, "Set follow-up").press("Enter");
	await openedDialog(page);
	const followup = page.getByRole("dialog", { name: "Set follow-up" });
	await followup.getByLabel("Follow-up note").fill("Send samples");
	const save = button(page, "Save");
	await save.focus();
	await page.clock.pauseAt(new Date(Date.now() + 1000));
	await page.keyboard.down("Space");
	const confirmation = await showConfirmationBeforePaint(page, release);
	await expect(save).toBeFocused();
	// The keyup still activates Save before the confirmation can take focus.
	await watchCoveredDialog(followup);
	await page.keyboard.up("Space");
	await page.clock.resume();
	await expect(followup).toHaveCount(0);
	await expect(confirmation.getByRole("button", { name: "Close" })).toBeFocused();
	expect(await page.locator("body").getAttribute("data-focused-behind")).toBeNull();
	await press(page, "Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(page.locator("h1:visible")).toBeFocused();
});

test("a confirmation arriving before More gets focus skips the covered sheet and its opener", async ({
	page,
	installation: _installation,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.clock.install();
	const release = await incomingQuestion(page);
	const more = button(page, "More");
	await expect(more).toBeVisible();
	// Both dialogs open before the next frame. The page button is still the active element.
	await page.clock.pauseAt(new Date(Date.now() + 1000));
	await more.press("Enter");
	const dialogs = page.getByRole("dialog");
	await expect(dialogs).toHaveCount(1);
	const sheet = dialogs.first();
	await watchCoveredDialog(sheet);
	const confirmation = await showConfirmationBeforePaint(page, release);
	await expect(more).toBeFocused();
	await page.clock.resume();
	await expect(confirmation.getByRole("button", { name: "Close" })).toBeFocused();
	expect(await page.locator("body").getAttribute("data-focused-behind")).toBeNull();

	await press(page, "Escape");
	await expect(dialogs).toHaveCount(1);
	await expect(more).not.toBeFocused();
	await expect(sheet.getByRole("button", { name: "Close" })).toBeFocused();
	await press(page, "Escape");
	await expect(more).toBeFocused();
});

test("Filters skips a hidden Close button on entry and when wrapping Tab", async ({
	page,
	installation: _installation,
}) => {
	await setUiLanguage(page, "en");
	await page.goto("/people");
	// Model a compact sheet that hides its header action but keeps the same markup.
	await page.addStyleTag({ content: 'dialog button[aria-label="Close"] { display: none }' });
	await button(page, "Filters").press("Enter");
	const sheet = page.getByRole("dialog");
	const first = sheet.getByRole("combobox", { name: "Sort" });
	await expect(first).toBeFocused();
	await press(page, "Shift+Tab");
	await expect(button(page, "Apply filters")).toBeFocused();
	await press(page, "Tab");
	await expect(first).toBeFocused();
});

test("applying an outline saves the rotation and returns focus to Adjust outline", async ({
	page,
	installation,
}) => {
	const id = await draftCard(installation);
	await setUiLanguage(page, "en");
	await page.goto(`/cards/${id}`);
	const opener = button(page, "Adjust outline");
	await expect(opener).toBeEnabled();
	await opener.press("Enter");
	const dialog = await openedDialog(page);
	await button(page, "Rotate left 90°").press("Enter");
	await expect(dialog.getByText("270° clockwise")).toBeVisible();
	await button(page, "Rotate right 90°").press("Enter");
	await press(page, "Enter");
	const saved = page.waitForResponse((response) => response.url().endsWith("/sides/front/adjust"));
	await button(page, "Apply changes").press("Enter");
	const card = cardDetailSchema.parse(await (await saved).json());
	expect(card.images[0]?.rotation).toBe(90);
	await expect(dialog).toHaveCount(0);
	await expect(opener).toBeEnabled();
	await expect(opener).toBeFocused();
});

async function closeOutlineOffline(page: Page) {
	const opener = button(page, "Adjust outline");
	await expect(opener).toBeEnabled();
	await opener.press("Enter");
	const dialog = await openedDialog(page);
	await page.context().setOffline(true);
	await expect(opener).toBeDisabled();
	await press(page, "Escape");
	await expect(dialog).toHaveCount(0);
	return opener;
}

test("Back from the skip link cancels the offline outline focus return", async ({
	page,
	context,
	installation,
}) => {
	const id = await draftCard(installation);
	await setUiLanguage(page, "en");
	const path = `/cards/${id}`;
	await page.goto(path);
	await page.getByRole("link", { name: "Skip to main content" }).press("Enter");
	await expect(page).toHaveURL(`${path}#main-content`);
	const opener = await closeOutlineOffline(page);
	// Same document and same button, with no intervening click or dialog.
	await page.goBack();
	await expect(page).toHaveURL(path);
	await expect(opener).toBeDisabled();
	expect((await focused(page)).isBody).toBe(true);
	await context.setOffline(false);
	await expect(opener).toBeEnabled();
	expect((await focused(page)).isBody).toBe(true);
});

test("a disabled outline opener regains focus when enabled unless focus has moved", async ({
	page,
	context,
	installation,
}) => {
	const id = await draftCard(installation);
	await setUiLanguage(page, "en");
	await page.goto(`/cards/${id}`);
	const preview = button(page, "Enlarge image");
	for (const moveFocus of [false, true]) {
		const opener = await closeOutlineOffline(page);
		if (moveFocus) await preview.focus();
		await context.setOffline(false);
		await expect(opener).toBeEnabled();
		await expect(moveFocus ? preview : opener).toBeFocused();
	}
});

test("reconnecting leaves focus alone after moving away from a disabled outline opener", async ({
	page,
	context,
	installation,
}) => {
	const id = await draftCard(installation);
	await setUiLanguage(page, "en");
	await page.goto(`/cards/${id}`);
	const preview = button(page, "Enlarge image");
	for (const openPreview of [true, false]) {
		const opener = await closeOutlineOffline(page);
		if (openPreview) {
			await preview.press("Enter");
			await openedDialog(page);
			await press(page, "Escape");
		} else {
			await preview.focus();
		}
		await expect(preview).toBeFocused();
		await preview.blur();
		expect((await focused(page)).isBody).toBe(true);
		await context.setOffline(false);
		await expect(opener).toBeEnabled();
		await settle(page);
		expect((await focused(page)).isBody).toBe(true);
	}
});

test("a Review answer disabled with its question regains focus when the connection returns", async ({
	page,
	context,
	installation: { api },
}) => {
	const contacts = [contact("email", "pair@example.test")];
	for (const latin of ["Ana", "Beth"]) await addPerson(api, person({ latin }, { contacts }));
	expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
	await expect.poll(async () => (await dashboard(api)).review.total).toBe(1);
	await setUiLanguage(page, "en");
	await page.goto("/review?kind=duplicate_person");
	const opener = button(page, "Different people");
	await expect(opener).toBeEnabled();
	await opener.press("Enter");
	await openedDialog(page);
	await context.setOffline(true);
	await expect(opener).toBeDisabled();
	// The question's fieldset disables the button, which has no attribute of its own.
	expect(await opener.evaluate((node) => node.hasAttribute("disabled"))).toBe(false);
	await press(page, "Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	expect((await focused(page)).isBody).toBe(true);
	await context.setOffline(false);
	await expect(opener).toBeEnabled();
	await expect(opener).toBeFocused();
});

test("the More actions menu works with arrow keys and Escape", async ({
	page,
	installation: { api },
}) => {
	const entry = await addPerson(api, person({ local: "測試鍵盤乙" }));
	await page.goto(`/people/${entry.id}`);
	const trigger = button(page, "更多操作");
	await trigger.focus();
	await press(page, "Enter");
	const items = page.getByRole("menuitem");
	await expect(items.first()).toBeFocused();
	await press(page, "ArrowDown");
	await expect(items.nth(1)).toBeFocused();
	await press(page, "End");
	await expect(items.last()).toBeFocused();
	await press(page, "Escape");
	await expect(page.getByRole("menu")).toHaveCount(0);
	await expect(trigger).toBeFocused();
});

test("focus returns to More actions after the merge dialog opened from it is closed", async ({
	page,
	installation: { api },
}) => {
	const entry = await addPerson(api, person({ local: "測試焦點甲" }));
	await page.goto(`/people/${entry.id}`);
	const trigger = button(page, "更多操作");
	await trigger.focus();
	await press(page, "Enter");
	await expect(page.getByRole("menuitem", { name: "與其他聯絡人合併" })).toBeFocused();
	await press(page, "Enter");
	const dialog = page.getByRole("dialog", { name: "與其他聯絡人合併" });
	await expect(dialog).toBeVisible();
	await press(page, "Escape");
	await expect(dialog).toHaveCount(0);
	expect(await focused(page)).toMatchObject({ isBody: false, text: "更多操作" });
	await expect(trigger).toBeFocused();
});

test("a dialog opened from a menu item has keyboard focus inside it", async ({
	page,
	installation: { api },
}) => {
	const entry = await addPerson(api, person({ local: "測試焦點丙" }));
	await page.goto(`/people/${entry.id}`);
	const trigger = button(page, "更多操作");
	await trigger.focus();
	await press(page, "Enter");
	await expect(page.getByRole("menuitem", { name: "與其他聯絡人合併" })).toBeFocused();
	await press(page, "Enter");
	const dialog = page.getByRole("dialog", { name: "與其他聯絡人合併" });
	await expect(dialog).toBeVisible();
	// Check that the dialog still has focus after the opening frame.
	await page.waitForTimeout(300);
	const opened = await focused(page);
	await press(page, "Tab");
	const afterTab = await focused(page);
	expect({ opened: opened.inDialog, afterTab: afterTab.inDialog }, JSON.stringify(opened)).toEqual({
		opened: true,
		afterTab: true,
	});
});

test("focus returns to More actions after cancelling the archive confirmation", async ({
	page,
	installation: { api },
}) => {
	const entry = await addPerson(api, person({ local: "測試焦點乙" }));
	await page.goto(`/people/${entry.id}`);
	const trigger = button(page, "更多操作");
	await trigger.focus();
	await press(page, "Enter");
	// The menu focuses its first item a frame after opening; a loaded machine can be slower.
	await expect(page.getByRole("menuitem").first()).toBeFocused();
	await press(page, "ArrowDown");
	await expect(page.getByRole("menuitem", { name: "封存" })).toBeFocused();
	await press(page, "Enter");
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await press(page, "Escape");
	await expect(dialog).toHaveCount(0);
	expect(await focused(page)).toMatchObject({ isBody: false, text: "更多操作" });
	await expect(trigger).toBeFocused();
});

test("focus is kept somewhere useful after a Review question is answered", async ({
	page,
	installation: { api },
}) => {
	const contacts = [contact("email", "pair-keyboard@example.test")];
	await addPerson(api, person({ local: "測試鍵盤丙", latin: "Test Key C" }, { contacts }));
	await addPerson(api, person({ local: "測試鍵盤丁", latin: "Test Key D" }, { contacts }));
	await addPerson(api, person({ local: "測試鍵盤戊" }));
	expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
	await expect.poll(async () => (await dashboard(api)).review.total).toBe(1);
	await page.goto("/review");
	// The pair is disabled until both contacts load, and a disabled button cannot take focus.
	await expect(button(page, "不是同一人")).toBeEnabled();
	await button(page, "不是同一人").focus();
	await press(page, "Enter");
	const dialog = await openedDialog(page);
	await dialog.getByRole("button", { name: "確認", exact: true }).focus();
	await press(page, "Enter");
	await expect(page.getByText("沒有待確認的項目")).toBeVisible();
	await expect(page.getByRole("heading", { name: "沒有待確認的項目" })).toBeFocused();
	expect((await focused(page)).isBody, "focus fell back to <body>").toBe(false);
});

test("focus is not dropped when a contact row is removed in the editor", async ({
	page,
	installation: { api },
}) => {
	const contacts = [contact("email", "remove-row@example.test"), contact("phone", "0223456780")];
	const entry = await addPerson(api, person({ local: "測試移除甲" }, { contacts }));
	await page.goto(`/people/${entry.id}/edit`);
	await settle(page);
	await button(page, "移除電子郵件").focus();
	await press(page, "Enter");
	const dialog = await openedDialog(page);
	await dialog.getByRole("button", { name: "移除", exact: true }).focus();
	await button(page, "移除電子郵件").evaluate((trigger) => {
		trigger.addEventListener("focus", () => (document.body.dataset.refocused = "true"), {
			once: true,
		});
	});
	await press(page, "Enter");
	await expect(dialog).toHaveCount(0);
	await expect(button(page, "移除電子郵件")).toHaveCount(0);
	expect(await page.locator("body").getAttribute("data-refocused")).toBeNull();
	await expect(page.getByRole("combobox", { name: "聯絡類型" })).toBeFocused();
	expect((await focused(page)).isBody, "focus fell back to <body>").toBe(false);
});

test("the passphrase field keeps focus after a wrong passphrase", async ({ page, server }) => {
	const setup = await page.request.post("/api/setup", {
		headers: { Origin: server.url },
		data: { code: server.setupCode, passphrase: PASSPHRASE },
	});
	expect(setup.status()).toBe(200);
	await page.context().clearCookies();
	await page.goto("/login");
	const field = page.getByRole("main").getByLabel(/^通行密語/);
	await field.focus();
	await page.keyboard.type("not the passphrase");
	await press(page, "Enter");
	await expect(page.getByText("通行密語不正確。")).toBeVisible();
	await expect(field).toBeFocused();
	await expect(field).toHaveAttribute("aria-invalid", "true");
	await expect(field).toHaveAccessibleDescription("通行密語不正確。");
});

test("a hidden Filters sheet allows passphrase retry after session expiry", async ({
	page,
	context,
	installation: _installation,
}) => {
	const other = await context.newPage();
	await other.goto("/people/new");
	await other.getByLabel("暱稱").fill("Draft");
	await setUiLanguage(page, "en");
	await page.goto("/people");
	await button(page, "Filters").press("Enter");
	await openedDialog(page);
	await context.clearCookies();
	await button(other, "儲存").press("Enter");
	await expect(page).toHaveURL(/login/);
	await expect(page.locator("dialog[open]")).toBeHidden();
	const field = page.getByRole("main").getByLabel(/^Passphrase/);
	await field.fill("mistyped passphrase");
	await button(page, "Sign in").press("Enter");
	await expect(field).toHaveAttribute("aria-invalid", "true");
	await expect(field).toBeFocused();
});

test("after signing in again, Escape on the Filters sheet returns focus to Filters", async ({
	page,
	context,
	installation: _installation,
}) => {
	const other = await context.newPage();
	await other.goto("/people/new");
	await other.getByLabel("暱稱").fill("Draft");
	await setUiLanguage(page, "en");
	await page.goto("/people");
	await button(page, "Filters").press("Enter");
	await openedDialog(page);
	await context.clearCookies();
	await button(other, "儲存").press("Enter");
	await expect(page).toHaveURL(/login/);
	await page
		.getByRole("main")
		.getByLabel(/^Passphrase/)
		.fill(PASSPHRASE);
	await button(page, "Sign in").press("Enter");
	await expect(page).toHaveURL("/people");
	// The sheet stays open across the sign-in and keeps the button that opened it.
	await openedDialog(page);
	await press(page, "Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(button(page, "Filters")).toBeFocused();
});

test("focus stays on a control after Next in card capture", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/capture");
	await page
		.locator("input[type=file]:not([capture]):not([multiple])")
		.setInputFiles("test/fixtures/faces/group-1.jpg");
	const next = button(page, "下一步");
	await next.focus();
	await press(page, "Enter");
	await expect(page.getByRole("heading", { name: "名片背面" })).toBeVisible();
	expect((await focused(page)).isBody, "focus fell back to <body>").toBe(false);
	await expect(page.getByRole("heading", { name: "名片背面" })).toBeFocused();
	await button(page, "上一步").press("Enter");
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeFocused();
});

test("a Settings section link moves keyboard focus to that section", async ({
	page,
	installation: _installation,
}, info) => {
	await page.goto("/settings");
	await settle(page);
	const link = page.getByRole("link", { name: "API 權杖" });
	await link.focus();
	await press(page, "Enter");
	await expect(page).toHaveURL(/section=tokens/);
	await expect(page.getByRole("heading", { name: "API 權杖" })).toBeFocused();
	await press(page, "Tab");
	const inside = await page.evaluate(
		() => !!document.activeElement?.closest("#tokens") || document.activeElement?.id === "tokens",
	);
	expect(inside, `Tab after the link went to ${JSON.stringify(await focused(page))}`).toBe(true);
	if (info.project.name === "phone") {
		await button(page, "返回").press("Enter");
		await expect(link).toBeFocused();
		await link.press("Enter");
		await expect(page).toHaveURL(/section=tokens/);
		await page.goBack();
		await expect(link).toBeFocused();
	}
});

test("Settings Back and Forward keep focus inside More", async ({
	page,
	installation: _installation,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/settings");
	const link = page.getByRole("link", { name: "API 權杖" });
	const heading = page.getByRole("heading", { name: "API 權杖" });
	await link.press("Enter");
	await expect(heading).toBeFocused();
	const more = page.getByRole("navigation").getByRole("button", { name: /^更多/ });
	await more.press("Enter");
	const sheet = await openedDialog(page);
	await page.goBack();
	await expect(link).toBeVisible();
	expect.soft(await sheet.evaluate((node) => node.contains(document.activeElement))).toBe(true);
	await page.goForward();
	await expect(heading).toBeVisible();
	expect(await sheet.evaluate((node) => node.contains(document.activeElement))).toBe(true);
	await press(page, "Escape");
	await expect(more).toBeFocused();
});

test("focus is not dropped when an API token is created and hidden again", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/settings?section=tokens");
	await settle(page);
	await page.getByRole("textbox", { name: /權杖名稱/ }).fill("測試權杖");
	await button(page, "建立權杖").focus();
	await press(page, "Enter");
	await expect(page.getByText("新權杖").first()).toBeVisible();
	const afterCreate = await focused(page);
	await expect(page.getByRole("heading", { name: /^只顯示這一次/ })).toBeFocused();
	await button(page, "已保存，隱藏內容").focus();
	await press(page, "Enter");
	await expect(button(page, "建立權杖")).toBeVisible();
	const afterHide = await focused(page);
	await expect(page.getByRole("textbox", { name: /權杖名稱/ })).toBeFocused();
	expect({ afterCreate: afterCreate.isBody, afterHide: afterHide.isBody }).toEqual({
		afterCreate: false,
		afterHide: false,
	});
});

test("a token that arrives while a dialog is open leaves focus in the dialog", async ({
	page,
	installation: _installation,
}, testInfo) => {
	await page.goto("/settings?section=tokens");
	await settle(page);
	await page.getByRole("textbox", { name: /權杖名稱/ }).fill("測試權杖");
	const held = await holdReply(page, "/tokens", button(page, "建立權杖"));
	// Any open dialog counts: the phone opens More, the desktop asks before signing out.
	const opener =
		testInfo.project.name === "phone"
			? page.getByRole("navigation").getByRole("button", { name: /^更多/ })
			: button(page, "登出");
	await opener.click();
	const dialog = await openedDialog(page);
	held.release();
	// The heading renders in the same commit that decides focus.
	await expect(page.getByRole("heading", { name: /^只顯示這一次/ })).toBeAttached();
	expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
	await press(page, "Escape");
	await expect(dialog).toHaveCount(0);
	await expect(opener).toBeFocused();
});

test("Review correction moves focus into the editor and back on cancel", async ({
	page,
	installation,
}) => {
	await uncertainName(installation, { local: "測式鍵盤" });
	await page.goto("/review?kind=field_uncertain");
	const edit = button(page, "修改內容");
	await edit.focus();
	await press(page, "Enter");
	const field = page.getByRole("textbox", { name: /更正後的值/ });
	await expect(field).toBeVisible();
	const intoEditor = await field.evaluate((element) => element === document.activeElement);
	await page.getByRole("main").getByRole("button", { name: "取消", exact: true }).focus();
	await press(page, "Enter");
	await expect(edit).toBeVisible();
	const backToButton = await edit.evaluate((element) => element === document.activeElement);
	expect({ intoEditor, backToButton }).toEqual({ intoEditor: true, backToButton: true });
});

for (const destination of ["Dismiss dialog", "question filter"]) {
	test(`a late Review correction leaves focus in the ${destination}`, async ({
		page,
		installation,
	}) => {
		const id = await uncertainName(installation);
		await setUiLanguage(page, "en");
		await page.goto("/review?kind=field_uncertain");
		await button(page, "Edit").press("Enter");
		await page.getByRole("textbox", { name: /Corrected value/ }).fill("Corrected");
		const held = await holdReply(page, `/people/${id}`, button(page, "Save"), "PUT");
		const dismiss = page.getByRole("article").getByRole("button", { name: /Dismiss/ });
		const filter = page.getByRole("combobox", { name: "Question type" });
		try {
			if (destination === "Dismiss dialog") {
				await dismiss.press("Enter");
				await openedDialog(page);
			} else {
				await filter.focus();
			}
		} finally {
			held.release();
		}
		await expect(page.getByText("Corrected value · Corrected")).toBeVisible();
		if (destination === "Dismiss dialog") {
			await expect(page.getByRole("dialog").locator(":focus")).toHaveCount(1);
			await press(page, "Escape");
			await expect(dismiss).toBeFocused();
		} else {
			await expect(filter).toBeFocused();
		}
	});
}

test("no focused field in the phone editor is hidden behind the sticky bar and bottom nav", async ({
	page,
	installation: _installation,
}, info) => {
	test.skip(info.project.name !== "phone", "The sticky save bar and bottom nav are phone layout");
	await page.goto("/people/new");
	await settle(page);
	await page.getByRole("heading", { level: 1 }).click();
	const hidden: string[] = [];
	for (let i = 0; i < 45; i++) {
		await press(page, "Tab");
		const where = await measure(page, "obscured");
		const what = await focused(page);
		if (where.points > 0 && where.visible === 0) {
			const label = await page.evaluate(() => {
				const active = document.activeElement as HTMLInputElement | null;
				const group = active?.closest("fieldset")?.querySelector("legend")?.textContent ?? "";
				const own = active?.labels?.[0]?.textContent ?? "";
				return [group, own].filter(Boolean).join(" / ");
			});
			hidden.push(
				`${what.tag} "${what.name || what.text || label}" at ${where.rect} under ${where.cover}`,
			);
			if (hidden.length === 1)
				await page.screenshot({ path: "test-results/a11y/obscured-focus-phone.png" });
		}
	}
	expect(hidden).toEqual([]);
});

test("focus is not dropped when the undo toast times out while focused", async ({
	page,
	installation: { api },
}) => {
	test.setTimeout(90_000);
	const contacts = [contact("email", "toast-pair@example.test")];
	await addPerson(api, person({ local: "測試吐司甲" }, { contacts }));
	await addPerson(api, person({ local: "測試吐司乙" }, { contacts }));
	expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
	await expect.poll(async () => (await dashboard(api)).review.total).toBe(1);
	await page.goto("/review");
	// Merge stays disabled until both contacts have loaded; a global Enter would reach <body>.
	const merge = button(page, "合併");
	await expect(merge).toBeEnabled();
	await merge.focus();
	await expect(merge).toBeFocused();
	await press(page, "Enter");
	const dialog = await openedDialog(page);
	await dialog.getByRole("button", { name: "合併", exact: true }).focus();
	await press(page, "Enter");
	const undo = page
		.getByRole("region", { name: "系統通知" })
		.getByRole("button", { name: "復原合併" });
	await expect(undo).toBeVisible();
	await undo.focus();
	await page.waitForTimeout(13_000);
	expect((await focused(page)).isBody, "focus fell back to <body>").toBe(false);
	await expect(undo).toBeFocused();
	await press(page, "Tab");
	await expect(button(page, "關閉")).toBeFocused();
	await press(page, "Enter");
	await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
});

test("Settings list rows show a visible focus indicator", async ({
	page,
	installation: _installation,
}, info) => {
	await page.goto("/settings");
	await settle(page);
	const rows = page.getByRole("link", { name: /語言與地區|API 權杖|儲存空間/ });
	await expect(rows).toHaveCount(3);
	const result: Record<string, number> = {};
	for (const name of ["語言與地區", "API 權杖", "儲存空間"]) {
		const row = page.getByRole("link", { name, exact: true });
		const box = await row.boundingBox();
		const indicator = await focusIndicator(page, row);
		expect(indicator.focusVisible).toBe(true);
		// A 1 CSS px line all the way round is the least a visible indicator can be.
		result[name] =
			Math.round((indicator.changed / (2 * ((box?.width ?? 0) + (box?.height ?? 0)))) * 100) / 100;
	}
	await info.attach("coverage", { body: JSON.stringify(result), contentType: "application/json" });
	// WCAG 2.4.7 (AA) asks only that some indicator is visible; a clipped outline still counts.
	for (const [name, coverage] of Object.entries(result))
		expect(coverage, `${name}: changed pixels per perimeter pixel`).toBeGreaterThan(0);
});

test("the skip link is the first Tab stop and moves the Tab order into main", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/people");
	await settle(page);
	await press(page, "Tab");
	const skip = page.getByRole("link", { name: /跳至主要內容/ });
	await expect(skip).toBeFocused();
	expect((await focused(page)).focusVisible).toBe(true);
	await press(page, "Enter");
	await press(page, "Tab");
	expect(await page.evaluate(() => !!document.activeElement?.closest("main"))).toBe(true);
});

test("Contacts search keeps the caret on submit and accepts typing immediately after Escape", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/people");
	const search = page.getByRole("searchbox");
	await search.fill("orchid");
	await search.press("ArrowLeft");
	await search.press("Enter");
	await expect(page).toHaveURL(/q=orchid/);
	await expect(search).toBeFocused();
	await expect(search).toHaveJSProperty("selectionStart", 5);
	await expect(search).toHaveJSProperty("selectionEnd", 5);
	await page.keyboard.press("Escape");
	await page.keyboard.type("rose");
	await expect(page).toHaveURL("/people");
	await expect(search).toBeFocused();
	await expect(search).toHaveValue("rose");
});

test("Contacts search from a selected contact keeps the caret for that submission only", async ({
	page,
	installation: { api },
}) => {
	const entry = await addPerson(api, person({ latin: "Alice" }));
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`/people/${entry.id}`);
	const search = page.getByRole("searchbox");
	await search.fill("Ali");
	await search.press("ArrowLeft");
	await press(page, "Enter");
	await expect(page).toHaveURL("/people?q=Ali");
	await expect(search).toBeFocused();
	await expect(search).toHaveJSProperty("selectionStart", 2);
	await expect(search).toHaveJSProperty("selectionEnd", 2);
	await page.keyboard.type("l");
	await expect(search).toHaveValue("Alli");
	await page.goBack();
	await expect(page).toHaveURL(`/people/${entry.id}`);
	await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
	await page.goForward();
	await expect(search).toHaveValue("Ali");
	await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
	await button(page, "清除搜尋").press("Enter");
	await expect(page).toHaveURL("/people");
	await expect(search).toBeFocused();
});

for (const target of ["Set reminder", "More"] as const) {
	test(`Contacts search does not reclaim focus from ${target} after resizing`, async ({
		page,
		installation: { api },
	}) => {
		const entry = await addPerson(api, person({ latin: "Alice" }));
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`/people/${entry.id}`);
		const search = page.getByRole("searchbox");
		await search.fill("Ali");
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(search).toHaveCount(0);
		if (target === "More") {
			await page.getByRole("navigation").getByRole("button", { name: /^更多/ }).press("Enter");
			await openedDialog(page);
		} else {
			const reminder = button(page, "設定提醒");
			await reminder.focus();
			await expect(reminder).toBeFocused();
		}
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect(search).toBeVisible();
		await settle(page);
		if (target === "More") expect((await focused(page)).inDialog).toBe(true);
		await expect(search).not.toBeFocused();
	});
}

test("applying changed filters returns focus to the replacement Filters button", async ({
	page,
	installation: _installation,
}) => {
	await setUiLanguage(page, "en");
	await page.goto("/people");
	const filters = button(page, "Filters");
	await filters.press("Enter");
	const sheet = await openedDialog(page);
	await sheet.getByRole("checkbox", { name: "Archived", exact: true }).check();
	await button(page, "Apply filters").press("Enter");
	await expect(page).toHaveURL(/status=archived/);
	await expect(sheet).toHaveCount(0);
	await expect(filters).toBeFocused();

	// Move focus within the sheet between navigation and the directory replacement.
	await filters.press("Enter");
	await openedDialog(page);
	await sheet.getByRole("checkbox", { name: "Archived", exact: true }).uncheck();
	await sheet.getByRole("button", { name: "Close" }).evaluate((close) => {
		window.addEventListener("pushState", () => close.focus(), { once: true });
	});
	await button(page, "Apply filters").press("Enter");
	await expect(page).toHaveURL("/people");
	await expect(sheet).toHaveCount(0);
	await expect(filters).not.toBeFocused();
});

test("Create my profile has the right heading and document title when navigation focuses it", async ({
	page,
	installation: _installation,
}) => {
	await setUiLanguage(page, "en");
	await page.goto("/me");
	const create = button(page, "Create my profile");
	await expect(create).toBeVisible();
	const heading = page.getByRole("heading", { level: 1 });
	await heading.evaluate((node) => {
		node.addEventListener(
			"focus",
			() => {
				node.setAttribute("data-heading-at-focus", node.textContent ?? "");
				node.setAttribute("data-title-at-focus", document.title);
			},
			{ once: true },
		);
	});
	await create.press("Enter");
	await expect(heading).toBeFocused();
	expect(await heading.getAttribute("data-heading-at-focus")).toBe("Create my profile");
	expect(await heading.getAttribute("data-title-at-focus")).toBe("Create my profile — My Network");
	await expect(page).toHaveTitle("Create my profile — My Network");
});

test("Tab moves through the People screen without getting stuck", async ({
	page,
	installation: { api },
}) => {
	for (const name of ["測試順序甲", "測試順序乙", "測試順序丙"])
		await addPerson(api, person({ local: name }));
	await page.goto("/people");
	await settle(page);
	const seen: string[] = [];
	for (let i = 0; i < 40; i++) {
		await press(page, "Tab");
		const what = await focused(page);
		seen.push(`${what.tag}:${what.name || what.text}`);
	}
	let repeats = 0;
	for (let i = 1; i < seen.length; i++) if (seen[i] === seen[i - 1]) repeats += 1;
	expect(repeats).toBe(0);
	expect(new Set(seen).size).toBeGreaterThan(10);
});

test("Review keeps focus on a corrected question, advances after an answer, and leaves the filter focused on an external answer", async ({
	page,
	installation,
}) => {
	await uncertainName(installation, { local: "測式甲" });
	await uncertainName(installation, { local: "測式乙" });
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	await page.goto("/review?kind=field_uncertain");
	const questions = page.getByRole("article");
	await expect(questions).toHaveCount(2);
	const first = questions.first();
	await first.getByRole("button", { name: "Edit", exact: true }).press("Enter");
	const field = first.getByRole("textbox", { name: /Corrected value/ });
	await expect(field).toBeFocused();
	await field.fill("Corrected name");
	await button(page, "Save").press("Enter");
	// The question stays open after a correction, so focus goes back to the row's button.
	await expect(first.getByText("Corrected value · Corrected name")).toBeVisible();
	await expect(first.getByRole("button", { name: "Edit", exact: true })).toBeFocused();
	await expect(questions).toHaveCount(2);
	await press(page, "Tab");
	await expect(first.getByRole("button", { name: "Looks right" })).toBeFocused();
	await press(page, "Enter");
	await expect(questions).toHaveCount(1);
	await expect(first.getByRole("heading", { level: 2 })).toBeFocused();
	const filter = page.getByRole("combobox", { name: "Question type" });
	await filter.focus();
	const id = (await first.getAttribute("id"))?.replace(/^review-/, "");
	const response = await installation.api.post(`/api/review/${id}/answer`, {
		data: { action: "checked" },
	});
	expect(response.ok(), await response.text()).toBe(true);
	await expect(page.getByRole("heading", { name: "Nothing to review" })).toBeVisible();
	await expect(filter).toBeFocused();
});

test("removing the last contact detail focuses the previous row, then the add button", async ({
	page,
	installation: { api },
}) => {
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	const contacts = [contact("email", "previous@example.test"), contact("phone", "0223456780")];
	const entry = await addPerson(api, person({ latin: "Row removal" }, { contacts }));
	await page.goto(`/people/${entry.id}/edit`);
	const remove = page.getByRole("button", { name: /^Remove (Email|Phone)$/ });
	await expect(remove).toHaveCount(2);
	for (const count of [1, 0]) {
		await remove.last().press("Enter");
		const dialog = await openedDialog(page);
		await dialog.getByRole("button", { name: "Remove", exact: true }).press("Enter");
		await expect(remove).toHaveCount(count);
		if (count) await expect(page.getByRole("combobox", { name: "Contact type" })).toBeFocused();
		else await expect(button(page, "Add contact detail")).toBeFocused();
	}
});

for (const kind of ["title", "role"] as const) {
	test(`removing a ${kind} focuses the next row, previous row or Add ${kind}`, async ({
		page,
		installation: { api },
	}) => {
		await setUiLanguage(page, "en");
		const identities = [
			identity({ latin: "Studio" }, [
				{ latin: "Lead" },
				{ latin: "Designer" },
				{ latin: "Artist" },
			]),
			identity({ latin: "College" }, []),
			identity({ latin: "Gallery" }, []),
		];
		const entry = await addPerson(api, person({ latin: "Row removal" }, { identities }));
		await page.goto(`/people/${entry.id}/edit`);
		const remove = button(page, kind === "title" ? "Remove Title" : /^Remove Role \d+$/);
		const add =
			kind === "title"
				? page
						.getByRole("region", { name: "Role 1", exact: true })
						.getByRole("button", { name: "Add title" })
				: button(page, "Add role");
		const fields =
			kind === "title"
				? page.getByRole("group", { name: "Title", exact: true }).getByLabel("Local script")
				: page
						.getByRole("region", { name: /^Role \d+$/ })
						.getByRole("checkbox", { name: "Primary", exact: true });
		await expect(remove).toHaveCount(3);
		for (const [index, remaining] of [
			[1, 2],
			[1, 1],
			[0, 0],
		] as const) {
			await remove.nth(index).press("Enter");
			const dialog = await openedDialog(page);
			await dialog.getByRole("button", { name: "Remove", exact: true }).press("Enter");
			await expect(remove).toHaveCount(remaining);
			const target = remaining ? fields.nth(remaining - 1) : add;
			await expect(target).toBeFocused();
		}
	});
}

test("hover and focus independently pause a notification until both leave", async ({
	page,
	context,
	installation: _installation,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.clock.install();
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	await page.goto("/settings?section=tokens");
	await page.getByRole("textbox", { name: /Token name/ }).fill("Keyboard");
	await button(page, "Create token").press("Enter");
	const copy = button(page, "Copy New token");
	await copy.press("Enter");
	const toast = page.getByRole("status").filter({ hasText: "Copied" });
	await toast.hover();
	await page.clock.fastForward(6000);
	await expect(toast).toBeVisible();
	await toast.getByRole("button").focus();
	await page.mouse.move(0, 0);
	await page.clock.fastForward(6000);
	await expect(toast.getByRole("button")).toBeFocused();
	await copy.focus();
	await page.clock.fastForward(6000);
	await expect(toast).toHaveCount(0);
	await expect(copy).toBeFocused();
});

test("English editor fields stay visible with a safe area and after a layout change", async ({
	page,
	installation: _installation,
}, info) => {
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	await page.goto("/people/new");
	await settle(page);
	await page.evaluate(() => document.documentElement.style.setProperty("--safe-bottom", "34px"));
	const widths = info.project.name === "phone" ? [390] : [1440, 800];
	for (const width of widths) {
		await page.setViewportSize({ width, height: info.project.name === "phone" ? 844 : 900 });
		const nickname = page.getByRole("textbox", { name: "Nickname" });
		await nickname.fill("Keyboard");
		await nickname.clear();
		await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
		for (let i = 0; i < 45; i++) {
			await press(page, "Tab");
			if (!(await page.evaluate(() => !!document.activeElement?.closest("main form fieldset"))))
				break;
			const where = await measure(page, "obscured");
			expect(
				where.visible,
				`${width}px, Tab ${i + 1}: ${where.rect} under ${where.cover}`,
			).toBeGreaterThan(0);
		}
		await expect(button(page, "Cancel")).toBeFocused();
	}
});

test("a hidden More opener returns focus to the visible heading after resizing", async ({
	page,
	installation: _installation,
}) => {
	await setUiLanguage(page, "en");
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/people");
	await button(page, "More").press("Enter");
	await openedDialog(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await press(page, "Escape");
	await expect(page.locator("h1:visible")).toBeFocused();
});
for (const lang of LANGUAGES) {
	const en = lang === "en";
	const question = (page: Page) =>
		page.getByRole("dialog", {
			name: en ? "Save changes before leaving?" : "離開前要儲存變更嗎？",
		});
	const field = (page: Page) => page.getByLabel(en ? "Nickname" : "暱稱", { exact: true });
	const value = en ? "Draft" : "草稿";
	test(`outline opened during Back regains keyboard focus after Stay (${lang})`, async ({
		page,
		installation,
	}) => {
		if (!en) await page.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
		await setUiLanguage(page, lang);
		const path = `/cards/${await draftCard(installation)}?status=active`;
		await page.goto("/cards");
		await page.locator(`a[href="${path}"]`).press("Enter");
		await field(page).fill(value);
		const outline = button(page, en ? "Adjust outline" : "調整外框");
		await expect(outline).toBeEnabled();
		await outline.evaluate((el: HTMLElement) => {
			window.addEventListener(
				"popstate",
				() => {
					el.focus();
					el.click();
				},
				{ once: true },
			);
			history.back();
		});
		await expect(question(page).getByRole("button", { name: en ? "Close" : "關閉" })).toBeFocused();
		await expect(page.getByRole("dialog")).toHaveCount(2);
		await page.keyboard.press("Escape");
		await expect(question(page)).toHaveCount(0);
		await expect(page).toHaveURL(path);
		await settle(page);
		await expect(
			page.getByRole("dialog").getByRole("button", { name: en ? "Close" : "關閉" }),
		).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(outline).toBeFocused();
		await expect(field(page)).toHaveValue(value);
	});

	test(`Escape after the last upload finishes leaves focus in the editor (${lang})`, async ({
		page,
		installation,
	}) => {
		if (en) await page.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
		await setUiLanguage(page, lang);
		const retry = await pausedUpload(page, en);
		const path = `/cards/${await draftCard(installation)}?status=active`;
		await page.goto("/cards");
		await page.locator(`a[href="${path}"]`).press("Enter");
		await field(page).fill(value);
		const held = await holdReply(page, "/cards", retry);
		const queue = page.getByRole("link", {
			name: en ? "Cards waiting to upload · 1" : "1 張名片等待上傳",
			exact: true,
		});
		try {
			await queue.press("Enter");
			await expect(
				question(page).getByRole("button", { name: en ? "Close" : "關閉" }),
			).toBeFocused();
		} finally {
			held.release();
		}
		await expect(queue).toHaveCount(0);
		await page.keyboard.press("Escape");
		await expect(question(page)).toHaveCount(0);
		await expect(page).toHaveURL(path);
		await expect(field(page)).toHaveValue(value);
		await settle(page);
		await expect(page.locator("h1:visible")).toBeFocused();
	});
}

test("Contacts focuses the heading when resizing removes the confirmation opener", async ({
	page,
	installation: { api },
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const entry = await addPerson(api, person({ latin: "Contact" }));
	const release = await incomingQuestion(page, `/people/${entry.id}`);
	const filters = button(page, "Filters");
	await filters.focus();
	await expect(filters).toBeFocused();
	release();
	await openedDialog(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(filters).toHaveCount(0);
	await expect(page.getByRole("dialog")).toHaveCount(1);
	await press(page, "Escape");
	await expect(page.locator("h1:visible")).toBeFocused();
});

test("More opened without focus does not inherit a covering question's outside button", async ({
	page,
	installation: _installation,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const release = await incomingQuestion(page);
	const more = button(page, "More");
	// Activate the sheet without focusing its button, then let the delayed question
	// arrive while focus is outside it.
	await more.evaluate((el: HTMLElement) => {
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
		el.click();
	});
	await openedDialog(page);
	await more.focus();
	release();
	const dialogs = page.getByRole("dialog");
	await expect(dialogs).toHaveCount(2);
	await expect(dialogs.last().getByRole("button", { name: "Close" })).toBeFocused();
	await press(page, "Escape");
	await expect(dialogs).toHaveCount(1);
	await expect(dialogs.getByRole("button", { name: "Close" })).toBeFocused();
	await press(page, "Escape");
	await expect(page.locator("h1:visible")).toBeFocused();
});

test("a removed offline opener falls back immediately instead of waiting for reconnect", async ({
	page,
	context,
	installation: { api },
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const entry = await addPerson(api, person({ latin: "Resizing" }));
	const release = await incomingQuestion(page, `/people/${entry.id}`);
	const follow = button(page, "Set follow-up");
	await follow.focus();
	const opener = await follow.elementHandle();
	release();
	await openedDialog(page);
	await context.setOffline(true);
	await expect(follow).toBeDisabled();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect.poll(() => opener.evaluate((el) => el.isConnected)).toBe(false);
	await press(page, "Escape");
	await expect(page.locator("h1:visible")).toBeFocused();
	await context.setOffline(false);
	await expect(follow).toBeEnabled();
	await expect(page.locator("h1:visible")).toBeFocused();
});

test("Escape keeps focus the owner already moved from Filters to search", async ({
	page,
	installation: _installation,
}) => {
	await setUiLanguage(page, "en");
	await page.goto("/people");
	await button(page, "Filters").press("Enter");
	await openedDialog(page);
	const search = page.getByRole("searchbox");
	await search.focus();
	await press(page, "Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(search).toBeFocused();
});
