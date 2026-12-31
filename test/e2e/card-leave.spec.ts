import type { Locator, Page } from "@playwright/test";
import { cardDetailSchema } from "../../src/shared/api.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { draftCard, pausedUpload, settle } from "./support/a11y-seed.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";

const cardPath = (url: string) => new URL(url, "http://localhost").pathname;

async function openDraft(page: Page, installation: Installation) {
	const path = `/cards/${await draftCard(installation)}?status=active`;
	await setUiLanguage(page, "en");
	await page.goto("/cards");
	await page.locator(`a[href="${path}"]`).press("Enter");
	await expect(page).toHaveURL(path);
	return path;
}

const leaveDialog = (page: Page) =>
	page.getByRole("dialog", { name: "Save changes before leaving?" });

const button = (scope: Page | Locator, name: string) =>
	scope.getByRole("button", { name, exact: true });
const skip = (page: Page) => page.locator('a[href="#main-content"]').press("Enter");
async function historySnapshot(page: Page) {
	const session = await page.context().newCDPSession(page);
	const { entries, currentIndex } = await session.send("Page.getNavigationHistory");
	await session.detach();
	return {
		index: currentIndex,
		entries: entries.map((e) => e.url.replace(new URL(page.url()).origin, "")),
	};
}

// Chromium can abort an in-flight network request during a second Back.
// Hold only the handoff of an already-read, real successful reply.
async function overlapSave(page: Page, path: string, submit: Locator, action = "draft") {
	await page.evaluate(
		(path) => {
			const read = Response.prototype.text;
			Response.prototype.text = async function (this: Response) {
				const body = await read.call(this);
				if (this.ok && this.url === new URL(path, location.href).href) {
					Response.prototype.text = read;
					await new Promise<void>((resolve) => {
						window.addEventListener("popstate", function atWall() {
							if (location.pathname === "/cards" && !location.hash) {
								window.removeEventListener("popstate", atWall);
								Reflect.set(window, "releasedDraft", true);
								resolve();
							}
						});
						history.back();
						history.back();
					});
				}
				return body;
			};
		},
		`/api${cardPath(path)}/${action}`,
	);
	await submit.click();
	await page.waitForFunction(() => Reflect.get(window, "releasedDraft") === true);
}

const field = (page: Page) => page.getByLabel("Nickname", { exact: true });
async function editDraft(page: Page, installation: Installation) {
	const path = await openDraft(page, installation);
	await field(page).fill("Unsaved");
	return path;
}

async function openFromFragment(page: Page, installation: Installation) {
	const path = `/cards/${await draftCard(installation)}?status=active`;
	await page.goto("/cards");
	await skip(page);
	await expect(page).toHaveURL("/cards#main-content");
	await page.locator(`a[href="${path}"]`).press("Enter");
	return path;
}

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
		`${cardPath(path)}/draft`,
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

for (const action of ["back", "forward"] as const)
	test(`rapid Back then ${action} keeps the editor and its history together`, async ({
		page,
		installation,
	}) => {
		await page.goto("/people");
		await expect(page.getByRole("searchbox")).toBeVisible();
		const path = await openDraft(page, installation);
		const nickname = page.getByLabel("Nickname", { exact: true });
		await nickname.fill("Keep this draft");
		page.on("dialog", (dialog) => dialog.dismiss());
		await page.evaluate((action) => {
			history.back();
			history[action]();
		}, action);
		const leave = leaveDialog(page);
		await expect(leave).toBeVisible();
		await expect(page).toHaveURL(path);
		await page.keyboard.press("Escape");
		await page.locator('a[href="#main-content"]').press("Enter");
		await expect(page).toHaveURL(`${path}#main-content`);
		await expect(nickname).toHaveValue("Keep this draft");
		await page.goBack();
		await expect(page).toHaveURL(path);
		await expect(leave).toHaveCount(0);
		await page.goBack();
		await leave.getByRole("button", { name: "Discard changes and leave" }).click();
		await expect(page).toHaveURL("/cards");
	});

test("without the Navigation API, cancelling Back keeps both neighbors and their state", async ({
	page,
	installation,
}) => {
	await page.addInitScript(() => {
		Reflect.deleteProperty(window, "navigation");
		history.replaceState({ wall: "original" }, "");
	});
	const path = await openDraft(page, installation);
	await page.locator('a[href="/people"]:visible').first().click();
	await expect(page).toHaveURL("/people");
	await page.goBack();
	const nickname = page.getByLabel("Nickname", { exact: true });
	await nickname.fill("Keep this draft");
	await page.goBack();
	const leave = leaveDialog(page);
	await expect(leave).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(nickname).toHaveValue("Keep this draft");
	await page.goForward();
	await expect(leave).toBeVisible();
	await expect(page).toHaveURL(path);
	await page.keyboard.press("Escape");
	await page.goBack();
	await leave.getByRole("button", { name: "Discard changes and leave" }).click();
	await expect(page).toHaveURL("/cards");
	expect(await page.evaluate(() => history.state)).toMatchObject({ wall: "original" });
	await page.goForward();
	await expect(page).toHaveURL(path);
	await page.goForward();
	await expect(page).toHaveURL("/people");
});

test("cancelling a Contacts link leaves Back pointing to the wall", async ({
	page,
	installation,
}) => {
	const path = await openDraft(page, installation);
	const nickname = page.getByLabel("Nickname", { exact: true });
	await nickname.fill("Keep this draft");
	const contacts = page.locator('a[href="/people"]:visible').first();
	const leave = leaveDialog(page);
	const length = await page.evaluate(() => history.length);
	await contacts.press("Enter");
	await expect(leave).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(leave).toHaveCount(0);
	await page.goBack();
	await expect(leave).toBeVisible();
	await expect(page).toHaveURL(path);
	await expect(nickname).toHaveValue("Keep this draft");
	await page.keyboard.press("Escape");
	await contacts.press("Enter");
	await leave.getByRole("button", { name: "Discard changes and leave" }).click();
	await expect(page).toHaveURL("/people");
	expect(await page.evaluate(() => history.length)).toBe(length + 1);
	await page.goBack();
	await expect(page).toHaveURL(path);
	await page.goBack();
	await expect(page).toHaveURL("/cards");
});

test("session expiry cancels the leave question and restores the outline until a fresh Back", async ({
	page,
	installation,
	context,
}) => {
	const path = await openDraft(page, installation);
	const nickname = page.getByLabel("Nickname", { exact: true });
	await nickname.fill("Keep this draft");
	const outline = page.getByRole("button", { name: "Adjust outline" });
	await expect(outline).toBeEnabled();
	await outline.press("Enter");
	const close = page.getByRole("dialog").getByRole("button", { name: "Close" });
	await expect(close).toBeFocused();
	await page.goBack();
	const leave = leaveDialog(page);
	await expect(leave).toBeVisible();
	const other = await context.newPage();
	await other.goto("/people/new");
	await other.getByRole("textbox", { name: /Nickname|暱稱/ }).fill("Other");
	await context.clearCookies();
	await other.getByRole("button", { name: /^(Save|儲存)$/ }).press("Enter");
	await expect(page).toHaveURL(/login/);
	await expect(page.locator("body")).not.toHaveCSS("overflow", "hidden");
	await page
		.getByRole("main")
		.getByLabel(/^Passphrase/)
		.fill(PASSPHRASE);
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page).toHaveURL(path);
	await expect(nickname).toHaveValue("Keep this draft");
	await expect(leave).toHaveCount(0);
	await expect(close).toBeFocused();
	await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
	await page.keyboard.press("Escape");
	await expect(page.locator("body")).not.toHaveCSS("overflow", "hidden");
	await expect(outline).toBeFocused();
	await page.goBack();
	await expect(leave).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(nickname).toHaveValue("Keep this draft");
});

for (const fallback of [false, true])
	test(`${fallback ? "without the Navigation API, " : ""}a skip link during Back cannot publish the wall under a dirty card`, async ({
		page,
		installation,
	}) => {
		if (fallback) await page.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
		const path = await openDraft(page, installation);
		const nickname = page.getByLabel("Nickname", { exact: true });
		await nickname.fill("Keep this draft");
		// Activate the real fragment link while the browser is still on the wall entry.
		await page.evaluate(() => {
			window.addEventListener(
				"popstate",
				() => document.querySelector<HTMLAnchorElement>('a[href="#main-content"]')?.click(),
				{ once: true },
			);
			history.back();
		});
		const leave = leaveDialog(page);
		await expect(leave).toBeVisible();
		await expect(page).toHaveURL(path);
		await expect(nickname).toHaveValue("Keep this draft");
		await leave.getByRole("button", { name: "Discard changes and leave" }).click();
		await expect(page).toHaveURL("/cards");
	});

test("Back to an unnumbered entry keeps the destination state until Discard", async ({
	page,
	installation,
}) => {
	await page.addInitScript(() => {
		Reflect.deleteProperty(window, "navigation");
		history.replaceState({ wall: "original" }, "");
		history.pushState(null, "", "#main-content");
	});
	const path = await openDraft(page, installation);
	const nickname = page.getByLabel("Nickname", { exact: true });
	await nickname.fill("Keep this draft");
	await page.evaluate(() => history.go(-2));
	const leave = leaveDialog(page);
	await expect(leave).toBeVisible();
	await expect(page).toHaveURL(path);
	await expect(nickname).toHaveValue("Keep this draft");
	await leave.getByRole("button", { name: "Discard changes and leave" }).click();
	await expect(page).toHaveURL("/cards");
	expect(await page.evaluate(() => history.state)).toMatchObject({ wall: "original" });
});

test("overlapping Back requests keep the first wall fragment as the leave destination", async ({
	page,
	installation,
}) => {
	await page.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
	await setUiLanguage(page, "en");
	const path = await openFromFragment(page, installation);
	const nickname = page.getByLabel("Nickname", { exact: true });
	await nickname.fill("Keep this draft");
	const before = await historySnapshot(page);
	await page.evaluate(() => {
		history.back();
		history.back();
	});
	const leave = leaveDialog(page);
	await expect(leave).toBeVisible();
	await expect(page).toHaveURL(path);
	await expect(nickname).toHaveValue("Keep this draft");
	// Both requests have settled. No outstanding retry may push another editor.
	await settle(page);
	expect(await historySnapshot(page)).toEqual(before);
	await leave.getByRole("button", { name: "Discard changes and leave" }).click();
	await expect(page).toHaveURL("/cards#main-content");
	await page.goForward();
	await expect(page).toHaveURL(path);
});

test("Back to a wall fragment protects the draft and Discard returns to that fragment", async ({
	page,
	installation,
}) => {
	const path = `/cards/${await draftCard(installation)}?status=active`;
	await setUiLanguage(page, "en");
	await page.goto("/cards#main");
	await page.locator(`a[href="${path}"]`).press("Enter");
	await field(page).fill("Unsaved");
	await page.goBack();
	await expect(leaveDialog(page)).toBeVisible();
	await expect(page).toHaveURL(path);
	await expect(field(page)).toHaveValue("Unsaved");
	await button(page, "Discard changes and leave").click();
	await expect(page).toHaveURL("/cards#main");
});

for (const code of [409, 500, 404])
	test(`failed Save and leave (${code}) keeps the draft and both neighbors`, async ({
		page,
		installation,
	}) => {
		const path = await openDraft(page, installation);
		await expect(field(page)).toBeVisible();
		await page.locator('a[href="/people"]:visible').first().press("Enter");
		await expect(page).toHaveURL("/people");
		await page.goBack();
		await field(page).fill("Unsaved");
		const before = await historySnapshot(page);
		if (code === 404)
			expect((await installation.api.delete(`/api${cardPath(path)}`)).ok()).toBe(true);
		else
			await page.route(`**/api${cardPath(path)}/draft`, (r) =>
				r.fulfill({
					status: code,
					json: { error: { code: code === 409 ? "conflict" : "internal", message: "Failed" } },
				}),
			);
		await page.goBack();
		await button(page, "Save and leave").click();
		await expect(page.locator("section[aria-live=polite]").getByRole("alert")).toBeVisible();
		await expect(page).toHaveURL(path);
		await expect(field(page)).toHaveValue("Unsaved");
		await expect(field(page)).toBeEnabled();
		await settle(page);
		await expect(leaveDialog(page)).toHaveCount(0);
		expect(await historySnapshot(page)).toEqual(before);
		await page.goBack();
		await expect(leaveDialog(page)).toBeVisible();
		expect(await historySnapshot(page)).toEqual(before);
		if (code === 409) await expect(button(page, "Save and leave")).toBeDisabled();
		await button(page, "Discard changes and leave").click();
		await expect(page).toHaveURL("/cards");
	});

test("a deep link keeps edits through fragment Back and cancelled unloads", async ({
	page,
	installation,
}) => {
	const path = `/cards/${await draftCard(installation)}`;
	await page.goto("/api/session");
	await setUiLanguage(page, "en");
	await page.goto(path);
	await field(page).pressSequentially("Text");
	await page.locator('a[href="#main-content"]').press("Enter");
	await expect(page).toHaveURL(`${path}#main-content`);
	await page.goBack();
	await expect(page).toHaveURL(path);
	await expect(leaveDialog(page)).toHaveCount(0);
	for (const action of ["history", "reload", "close"]) {
		const dialog = page.waitForEvent("dialog", { timeout: 4000 }).then(async (d) => {
			await d.dismiss();
			return d.type();
		});
		if (action === "history") await page.evaluate(() => history.back());
		if (action === "reload") await page.evaluate(() => location.reload());
		if (action === "close") await page.close({ runBeforeUnload: true });
		expect(await dialog).toBe("beforeunload");
		await expect(field(page)).toHaveValue("Text");
	}
});

test("a second card has independent edits and sign-out clears its question", async ({
	page,
	installation,
}) => {
	const second = `/cards/${await draftCard(installation, "Second")}?status=active`;
	const path = await editDraft(page, installation);
	await page.goBack();
	await button(page, "Discard changes and leave").click();
	await expect(page).toHaveURL("/cards");
	await page.locator(`a[href="${second}"]`).first().press("Enter");
	await expect(field(page)).toHaveValue("");
	await field(page).fill("Second draft");
	await page.goBack();
	await expect(leaveDialog(page)).toBeVisible();
	await page.evaluate(() => window.dispatchEvent(new Event("my-network-session-ended")));
	await expect(page).toHaveURL("/login");
	await expect(page.locator("dialog")).toHaveCount(0);
	await expect(page.locator("body")).not.toHaveCSS("overflow", "hidden");
	expect(path).not.toBe(second);
});

for (const phase of [
	"cancelled second Back",
	"expiry before Back",
	"expiry just after cancelled second Back",
]) {
	test(`fallback preserves wall and Forward across ${phase}`, async ({
		page,
		installation,
		context,
	}) => {
		await setUiLanguage(page, "en");
		await page.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
		const path = `/cards/${await draftCard(installation)}?status=active`;
		await page.goto("/people");
		await expect(page.getByRole("searchbox")).toBeVisible();
		await page.goto("/cards");
		await page.locator(`a[href="${path}"]`).press("Enter");
		const field = page.getByLabel("Nickname", { exact: true });
		await expect(field).toBeVisible();
		await page.locator('a[href="/people"]:visible').first().press("Enter");
		await expect(page).toHaveURL("/people");
		await page.goBack();
		await field.fill("keep");
		const leave = page.getByRole("dialog", { name: "Save changes before leaving?" });
		const before = await historySnapshot(page);
		expect(before.entries.slice(-3)).toEqual(["/cards", path, "/people"]);
		if (phase.startsWith("expiry")) await context.clearCookies();
		if (phase.endsWith("second Back")) {
			const refusal = page.waitForEvent("dialog").then(async (d) => {
				expect(d.type()).toBe("beforeunload");
				await d.dismiss();
			});
			await page.evaluate(() => {
				history.back();
				history.back();
			});
			await refusal;
		}
		if (phase.startsWith("expiry")) {
			await page.evaluate(() => window.dispatchEvent(new Event("my-network-session-expired")));
			await expect(page).toHaveURL(/login/);
			await page
				.getByRole("main")
				.getByLabel(/^Passphrase/)
				.fill(PASSPHRASE);
			await page.getByRole("button", { name: "Sign in" }).click();
			await expect(page).toHaveURL(path);
			await expect(field).toHaveValue("keep");
			await settle(page);
			await expect(leave).toHaveCount(0);
			expect(await historySnapshot(page)).toEqual(before);
			await page.goBack();
		}
		await expect(leave).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(leave).toHaveCount(0);
		await expect(field).toHaveValue("keep");
		expect(await historySnapshot(page)).toEqual(before);
		await page.goForward();
		await expect(leave).toBeVisible();
		expect(await historySnapshot(page)).toEqual(before);
		await leave.getByRole("button", { name: "Discard changes and leave" }).click();
		await expect(page).toHaveURL("/people");
		expect(await historySnapshot(page)).toEqual({ ...before, index: before.index + 1 });
	});
}

for (const lang of LANGUAGES) {
	const en = lang === "en";
	const question = (page: Page) =>
		page.getByRole("dialog", {
			name: en ? "Save changes before leaving?" : "離開前要儲存變更嗎？",
		});
	const nickname = (page: Page) => page.getByLabel(en ? "Nickname" : "暱稱", { exact: true });
	const discard = en ? "Discard changes and leave" : "捨棄變更並離開";
	const saveLeave = en ? "Save and leave" : "儲存並離開";
	const close = en ? "Close" : "關閉";
	const saveDraft = en ? "Save draft" : "儲存草稿";
	const confirm = en ? "Confirm" : "確認";
	const value = en ? "Keep this" : "保留草稿";
	async function open(page: Page, installation: Installation, query = "") {
		const path = `/cards/${await draftCard(installation)}?status=active`;
		if (query) {
			await page.goto(cardPath(path) + query);
			await expect(nickname(page)).toBeVisible();
			await page.locator('a[href="/cards"]:visible').first().press("Enter");
		} else await page.goto("/cards");
		await page.locator(`a[href="${path}"]`).first().press("Enter");
		await nickname(page).fill(value);
		expect(await page.evaluate(() => !!window.navigation?.currentEntry)).toBe(en);
		return path;
	}
	test.describe(en ? "Navigation API en" : "fallback zh-TW", () => {
		test.beforeEach(async ({ page }) => {
			if (!en) await page.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
			await setUiLanguage(page, lang);
		});
		test("Save and leave still reaches the wall after Skip while saving", async ({
			page,
			installation,
		}) => {
			const path = await open(page, installation);
			await page.goBack();
			const held = await holdReply(
				page,
				`${cardPath(path)}/draft`,
				button(question(page), saveLeave),
				"PUT",
			);
			try {
				await skip(page);
				await expect(page).toHaveURL(`${path}#main-content`);
			} finally {
				held.release();
			}
			expect(cardDetailSchema.parse(await held.response.json()).draft.person.nickname).toBe(value);
			await expect(page.locator("main fieldset[disabled]")).toHaveCount(0);
			await settle(page);
			const snapshot = await historySnapshot(page);
			expect(snapshot.entries[snapshot.index], JSON.stringify(snapshot)).toBe("/cards");
			await expect(page).toHaveURL("/cards");
		});

		test("Back to a bookmark of the same card keeps edits without asking", async ({
			page,
			installation,
		}) => {
			const query = "?from=bookmark";
			const path = await open(page, installation, query);
			await page.evaluate(() => history.go(-2));
			await expect(page).toHaveURL(cardPath(path) + query);
			await settle(page);
			await expect(question(page)).toHaveCount(0);
			await expect(nickname(page)).toHaveValue(value);
			await page.goForward();
			await expect(question(page)).toBeVisible();
			await expect(page).toHaveURL(cardPath(path) + query);
			await page.evaluate(() => history.go(2));
			await expect(page).toHaveURL(path);
			await expect(question(page)).toHaveCount(1);
			await button(question(page), discard).click();
			await expect(page).toHaveURL("/cards");
		});
		test("Save and leave follows the wall after moving to the bookmarked query during save", async ({
			page,
			installation,
		}) => {
			const query = "?from=bookmark";
			const path = await open(page, installation, query);
			await page.goBack();
			const held = await holdReply(
				page,
				`${cardPath(path)}/draft`,
				button(question(page), saveLeave),
				"PUT",
			);
			try {
				await page.evaluate(() => history.go(-2));
				await expect(page).toHaveURL(cardPath(path) + query);
				await expect(question(page)).toHaveCount(0);
			} finally {
				held.release();
			}
			await expect(page).toHaveURL("/cards");
			await page.goForward();
			await expect(page).toHaveURL(path);
			await expect(nickname(page)).toHaveValue(value);
		});
		test("a fragment replacing the proposed Forward entry opens the original destination once", async ({
			page,
			installation,
		}) => {
			const path = await open(page, installation);
			await page.locator('a[href="/people"]:visible').first().press("Enter");
			await button(question(page), discard).click();
			await expect(page).toHaveURL("/people");
			await page.goBack();
			await nickname(page).fill(value);
			await page.goForward();
			await expect(button(question(page), close)).toBeFocused();
			await skip(page);
			await expect(page).toHaveURL(`${path}#main-content`);
			const before = await historySnapshot(page);
			await button(question(page), discard).click();
			await expect(page).toHaveURL("/people");
			expect(await historySnapshot(page)).toEqual({
				index: before.index + 1,
				entries: [...before.entries, "/people"],
			});
		});
		test("a second traversal cannot replace the first open leave question", async ({
			page,
			installation,
		}) => {
			const path = await open(page, installation, "?from=bookmark");
			await page.locator('a[href="/people"]:visible').first().press("Enter");
			await expect(button(question(page), close)).toBeFocused();
			await page.goBack();
			await expect(page).toHaveURL(path);
			await expect(question(page)).toHaveCount(1);
			await button(question(page), discard).click();
			await expect(page).toHaveURL("/people");
			await page.goBack();
			await expect(page).toHaveURL(path);
		});
		test("one Discard after Forward to a card fragment while Back is asking", async ({
			page,
			installation,
		}) => {
			const path = await open(page, installation);
			await skip(page);
			await expect(page).toHaveURL(`${path}#main-content`);
			await page.goBack();
			await expect(page).toHaveURL(path);
			await page.goBack();
			await expect(button(question(page), close)).toBeFocused();
			await page.goForward();
			await expect(page).toHaveURL(`${path}#main-content`);
			await settle(page);
			await expect(question(page)).toBeVisible();
			await button(question(page), discard).click();
			await expect(page).not.toHaveURL(`${path}#main-content`);
			await settle(page);
			const snapshot = await historySnapshot(page);
			expect({
				url: snapshot.entries[snapshot.index],
				dialogs: await question(page).count(),
			}).toEqual({ url: "/cards", dialogs: 0 });
		});

		test("a successful late reply cannot carry Save and leave across sign-in", async ({
			page,
			installation,
			context,
		}) => {
			const path = await open(page, installation);
			await page.locator('a[href="/people"]:visible').first().press("Enter");
			const held = await holdReply(
				page,
				`${cardPath(path)}/draft`,
				button(question(page), saveLeave),
				"PUT",
			);
			try {
				await context.clearCookies();
				await page.evaluate(() => window.dispatchEvent(new Event("my-network-session-expired")));
				await expect(page).toHaveURL(/login/);
				await page
					.getByRole("main")
					.getByLabel(/^(Passphrase|通行密語)/)
					.fill(PASSPHRASE);
				await button(page, en ? "Sign in" : "登入").click();
				await expect(page).toHaveURL(path);
				await expect(nickname(page)).toHaveValue(value);
				await expect(question(page)).toHaveCount(0);
			} finally {
				held.release();
			}
			await expect(page.locator("main fieldset[disabled]")).toHaveCount(0);
			await settle(page);
			expect(new URL(page.url()).pathname).toBe(cardPath(path));
			await expect(nickname(page)).toHaveValue(value);
			await nickname(page).fill("After");
			await page.goBack();
			await expect(question(page)).toBeVisible();
			await button(question(page), discard).click();
			await expect(page).toHaveURL("/cards");
		});

		test("expiry during interrupted reversal preserves the previous wall", async ({
			page,
			installation,
			context,
		}) => {
			await page.goto("/people");
			await expect(page.getByRole("searchbox")).toBeVisible();
			const path = await open(page, installation);
			await context.clearCookies();
			const refusal = page.waitForEvent("dialog").then(async (d) => {
				expect(d.type()).toBe("beforeunload");
				await d.dismiss();
			});
			await page.evaluate(() => {
				window.addEventListener(
					"beforeunload",
					() => window.dispatchEvent(new Event("my-network-session-expired")),
					{ once: true },
				);
				history.back();
				history.back();
			});
			await refusal;
			await expect(page).toHaveURL(/login/);
			await page
				.getByRole("main")
				.getByLabel(/^(Passphrase|通行密語)/)
				.fill(PASSPHRASE);
			await button(page, en ? "Sign in" : "登入").click();
			await expect(page).toHaveURL(path);
			await expect(nickname(page)).toHaveValue(value);
			await settle(page);
			await expect(question(page)).toHaveCount(0);
			const snapshot = await historySnapshot(page);
			expect(snapshot.entries[snapshot.index - 1], JSON.stringify(snapshot)).toBe("/cards");
			await page.goBack();
			await expect(question(page)).toBeVisible();
		});

		test("queue actions preserve the draft until Save draft or Restore original reading", async ({
			page,
			installation,
		}) => {
			await pausedUpload(page, en);
			const remove = button(page, en ? "Discard" : "捨棄");
			await expect(remove).toBeVisible();
			const path = await open(page, installation);
			const queue = page.getByRole("link", {
				name: en ? "Unsent cards · 1" : "尚有 1 張名片未上傳",
				exact: true,
			});
			const before = await historySnapshot(page);
			await queue.press("Enter");
			await expect(button(question(page), close)).toBeFocused();
			await expect(button(question(page), saveLeave)).toBeEnabled();
			await expect(button(question(page), discard)).toBeEnabled();
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
			).toBe(true);
			await page.keyboard.press("Escape");
			await expect(queue).toBeFocused();
			expect(await historySnapshot(page)).toEqual(before);
			await remove.press("Enter");
			const lower = page.getByRole("dialog", { name: en ? "Discard" : "捨棄", exact: true });
			await expect(button(lower, close)).toBeFocused();
			await page.goBack();
			await expect(button(question(page), close)).toBeFocused();
			await page.keyboard.press("Escape");
			await expect(button(lower, close)).toBeFocused();
			await button(lower, confirm).click();
			await expect(queue).toHaveCount(0);
			await expect(nickname(page)).toHaveValue(value);
			await button(page, saveDraft).click();
			await expect(nickname(page)).toBeEnabled();
			await expect(button(page, saveDraft)).toBeDisabled();
			expect(
				cardDetailSchema.parse(await (await installation.api.get(`/api${cardPath(path)}`)).json())
					.draft.person.nickname,
			).toBe(value);
			await page.goBack();
			await expect(page).toHaveURL("/cards");
			await page.goForward();
			await nickname(page).fill("New");
			await button(page, en ? "Restore original reading" : "還原為辨識結果").click();
			await button(page.getByRole("dialog"), confirm).click();
			await expect(nickname(page)).toHaveValue("");
			await expect(nickname(page)).toBeEnabled();
			await page.goBack();
			await expect(page).toHaveURL("/cards");
			await expect(question(page)).toHaveCount(0);
		});
	});
}

for (const lang of LANGUAGES) {
	const en = lang === "en";
	const question = (page: Page) =>
		page.getByRole("dialog", {
			name: en ? "Save changes before leaving?" : "離開前要儲存變更嗎？",
		});
	const field = (page: Page) => page.getByLabel(en ? "Nickname" : "暱稱", { exact: true });
	const value = en ? "Draft" : "草稿";
	test.describe(en ? "fallback en" : "Navigation API zh-TW", () => {
		test.beforeEach(async ({ page }) => {
			if (en) await page.addInitScript(() => Reflect.deleteProperty(window, "navigation"));
			await setUiLanguage(page, lang);
		});
		test("a successful save during overlapping Back requests still takes the Contacts link once", async ({
			page,
			installation,
		}) => {
			const path = await openFromFragment(page, installation);
			await field(page).fill(value);
			await page.locator('a[href="/people"]:visible').first().press("Enter");
			await overlapSave(page, path, button(page, en ? "Save and leave" : "儲存並離開"));
			await expect(page).toHaveURL("/people");
			const snapshot = await historySnapshot(page);
			expect(snapshot.entries[snapshot.index - 1]).toBe(path);
			await expect(page.getByRole("searchbox")).toBeVisible();
			await settle(page);
			await page.goBack();
			await settle(page);
			expect(new URL(page.url()).pathname).toBe(cardPath(path));
			await expect(field(page)).toHaveValue(value);
			await page.goBack();
			await expect(page).toHaveURL("/cards#main-content");
		});
		test("a pending reversal does not resurrect a leave prompt after the editor saves", async ({
			page,
			installation,
		}) => {
			const path = await openFromFragment(page, installation);
			await field(page).fill(value);
			await overlapSave(page, path, button(page, en ? "Save draft" : "儲存草稿"));
			await expect(page).toHaveURL(path);
			await expect(field(page)).toBeEnabled();
			await settle(page);
			await expect(field(page)).toHaveValue(value);
			await expect(question(page)).toHaveCount(0);
			await page.goBack();
			await expect(page).toHaveURL("/cards#main-content");
		});
		test("a confirmation that finishes during overlapping Back requests opens the contact after the card", async ({
			page,
			installation,
		}) => {
			const path = await openFromFragment(page, installation);
			await button(page, en ? "New contact" : "新聯絡人").click();
			await button(page, en ? "Confirm card" : "確認名片").click();
			const confirm = button(page.getByRole("dialog"), en ? "Confirm" : "確認");
			await overlapSave(page, path, confirm, "confirm");
			await expect(page).toHaveURL(/\/people\/[^/?#]+$/);
			const { personId } = cardDetailSchema.parse(
				await (await installation.api.get(`/api${cardPath(path)}`)).json(),
			);
			expect(new URL(page.url()).pathname).toBe(`/people/${personId}`);
			await settle(page);
			const snapshot = await historySnapshot(page);
			expect(snapshot.entries.slice(snapshot.index - 3, snapshot.index)).toEqual([
				"/cards",
				"/cards#main-content",
				path,
			]);
			await expect(question(page)).toHaveCount(0);
			await page.goBack();
			await expect(page).toHaveURL(path);
		});
	});
}

test("a successful Save and leave during another Back replays the original wall fragment once", async ({
	page,
	installation,
}) => {
	await setUiLanguage(page, "en");
	const path = await openFromFragment(page, installation);
	await field(page).fill("Saved during return");
	await page.goBack();
	await overlapSave(page, path, button(leaveDialog(page), "Save and leave"));
	await expect(page).toHaveURL("/cards#main-content");
	await expect(leaveDialog(page)).toHaveCount(0);
	await page.goForward();
	await expect(page).toHaveURL(path);
	await expect(field(page)).toHaveValue("Saved during return");
});

test("the saved card link changes the query without asking and becomes the editor entry", async ({
	page,
	installation,
}) => {
	const path = `/cards/${await draftCard(installation)}`;
	await setUiLanguage(page, "en");
	await page.goto(`${path}?from=bookmark`);
	await expect(field(page)).toBeVisible();
	await page.locator('a[href="/cards"]:visible').first().press("Enter");
	await page.locator(`a[href="${path}?status=active"]`).first().press("Enter");
	await field(page).fill("Saved");
	const held = await holdReply(page, `${path}/draft`, button(page, "Save draft"), "PUT");
	try {
		await page.evaluate(() => history.go(-2));
		await expect(page).toHaveURL(`${path}?from=bookmark`);
	} finally {
		held.release();
	}
	const link = page.getByRole("link", { name: "View saved changes" });
	await expect(link).toBeVisible();
	await field(page).fill("New draft");
	await link.press("Enter");
	await expect(page).toHaveURL(path);
	await expect(leaveDialog(page)).toHaveCount(0);
	await expect(field(page)).toHaveValue("New draft");
	await page.goBack();
	await expect(page).toHaveURL(`${path}?from=bookmark`);
	await expect(field(page)).toHaveValue("New draft");
});

test("Back during a failed Save draft does not open a stale question", async ({
	page,
	installation,
}) => {
	const path = await editDraft(page, installation);
	const before = await historySnapshot(page);
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(`**/api${cardPath(path)}/draft`, async (route) => {
		await held;
		await route.fulfill({ status: 500, json: { error: { code: "internal", message: "Failed" } } });
	});
	const requested = page.waitForRequest(
		(r) => r.method() === "PUT" && r.url().endsWith(`${cardPath(path)}/draft`),
	);
	await button(page, "Save draft").click();
	await requested;
	try {
		await page.goBack();
		await expect(page).toHaveURL(path);
		await expect(leaveDialog(page)).toHaveCount(0);
	} finally {
		release();
	}
	await expect(page.locator("section[aria-live=polite]").getByRole("alert")).toBeVisible();
	await expect(field(page)).toBeEnabled();
	await expect(field(page)).toHaveValue("Unsaved");
	await expect(leaveDialog(page)).toHaveCount(0);
	expect(await historySnapshot(page)).toEqual(before);
	await page.goBack();
	await expect(leaveDialog(page)).toBeVisible();
});
