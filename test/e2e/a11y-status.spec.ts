import type { Page } from "@playwright/test";
import { renderTestCard } from "../helpers/images.ts";
import { identity, person } from "../helpers/people.ts";
import { liveRecords, measure, recordLiveRegions, setUiLanguage } from "./support/a11y.ts";
import { addPerson, settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

/**
 * Status messages, motion and hover. Live regions are recorded with a MutationObserver from the
 * first navigation, so the probes can tell a region that was already present (and announces a
 * change) from one inserted together with its message.
 */

test("the toast region and the duplicate-scan status exist before their messages", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/review");
	await settle(page);
	await expect(page.getByRole("region", { name: "系統通知" })).toHaveAttribute(
		"aria-live",
		"polite",
	);
	await expect(page.locator("p[role=status]")).toHaveCount(1);
});

test("the first notice is added to the notice region that was already on the page", async ({
	page,
	context,
	installation: _installation,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await setUiLanguage(page, "en");
	await page.goto("/settings?section=tokens");
	await page.getByRole("textbox", { name: /Token name/ }).fill("Region");
	await page.getByRole("button", { name: "Create token", exact: true }).click();
	const copy = page.getByRole("button", { name: "Copy New token", exact: true });
	await expect(copy).toBeVisible();
	const region = page.getByRole("region", { name: "Notifications" });
	await expect(region).toBeEmpty();
	// A region rendered together with its first message may not announce it.
	await region.evaluate((node) => node.setAttribute("data-before-notice", ""));
	await copy.click();
	await expect(region.getByRole("status").filter({ hasText: "Copied" })).toBeVisible();
	await expect(region).toHaveAttribute("data-before-notice", "");
});

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const notices = (page: Page) => page.locator("section[aria-live=polite]");

async function prepareCopy(page: Page) {
	await page.context().grantPermissions(["clipboard-write", "clipboard-read"]);
	await setUiLanguage(page, "en");
	await page.clock.install();
	await page.goto("/settings?section=tokens");
	await page.getByRole("textbox", { name: /Token name/ }).fill("Keyboard");
	await button(page, "Create token").press("Enter");
	const copy = button(page, "Copy New token");
	await expect(copy).toBeVisible();
	await page.mouse.move(0, 0);
	return async () => {
		await copy.press("Enter");
		const notice = notices(page).getByRole("status").filter({ hasText: "Copied" });
		await expect(notice).toBeVisible();
		return notice;
	};
}

test("a focused notice resumes with its remaining time after sign-in", async ({
	page,
	context,
	installation: _installation,
}) => {
	const other = await context.newPage();
	await other.goto("/people/new");
	await other.getByLabel("暱稱").fill("Draft");
	const copy = await prepareCopy(page);
	const notice = await copy();
	await expect(notice).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(2000);
	const close = notice.getByRole("button");
	await close.focus();
	await page.clock.fastForward(8000);
	await expect(close).toBeFocused();
	await context.clearCookies();
	await button(other, "儲存").press("Enter");
	await expect(page).toHaveURL(/login/);
	await page.clock.fastForward(10000);
	await page
		.getByRole("main")
		.getByLabel(/^Passphrase/)
		.fill(PASSPHRASE);
	await button(page, "Sign in").press("Enter");
	await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
	await page.clock.fastForward(500);
	await expect(notice).toBeVisible();
	await page.clock.fastForward(2600);
	await expect(notice).toHaveCount(0, { timeout: 600 });
});

// The upload receiver gets one broadcast per card from the sending tab.
async function reportUploads(page: Page, count: number, deleted = false) {
	await page.evaluate(
		({ total, deleted }) => {
			const channel = new BroadcastChannel("my-network-uploads");
			for (let i = 0; i < total; i++)
				channel.postMessage({
					key: crypto.randomUUID(),
					id: deleted ? null : crypto.randomUUID(),
					deleted,
				});
			channel.close();
		},
		{ total: count, deleted },
	);
}

function reportDeletions(page: Page, count: number) {
	return reportUploads(page, count, true);
}

async function prepareUploads(page: Page) {
	await setUiLanguage(page, "en");
	await page.clock.install();
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/people");
	await expect(page.getByRole("searchbox")).toBeVisible();
	await settle(page);
	await page.mouse.move(0, 0);
	return notices(page).getByRole("status");
}

async function uploadInsertions(page: Page) {
	return (await liveRecords(page)).filter(
		(record) =>
			record.kind === "inserted-with-content" &&
			record.role === "status" &&
			record.text === "Card uploaded",
	).length;
}

test("a focused upload keeps its Close button when a deletion arrives at the limit", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	const rows = await prepareUploads(page);
	await page.clock.pauseAt(await page.evaluate(() => Date.now() + 500));
	await reportUploads(page, 1);
	await expect(rows).toBeInViewport({ ratio: 1 });
	const close = rows.first().getByRole("button");
	await close.focus();
	await expect(close).toBeFocused();
	await reportUploads(page, 4);
	await expect(rows).toHaveCount(5);
	await expect(rows.last()).toBeInViewport({ ratio: 1 });
	await expect(close).toBeFocused();
	await reportDeletions(page, 1);
	await expect(rows.last()).toContainText("already been deleted");
	await expect(close).toBeFocused({ timeout: 1000 });
	// A different, already visible notice still makes room.
	await expect(rows).toHaveCount(5, { timeout: 1000 });
	expect(await uploadInsertions(page)).toBe(5);
	await close.press("Enter");
	await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
});

test("all five uploads get time after Filters closes even when a deletion follows", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	const rows = await prepareUploads(page);
	await button(page, "Filters").press("Enter");
	const panel = page.getByRole("dialog");
	await expect(panel.locator(":focus")).toHaveCount(1);
	await reportUploads(page, 5);
	await expect(rows).toHaveCount(5);
	await reportDeletions(page, 1);
	await expect(rows.last()).toContainText("already been deleted");
	await page.clock.fastForward(15000);
	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);
	const uploads = rows.filter({ hasText: "Card uploaded" });
	await expect(uploads).toHaveCount(5, { timeout: 1000 });
	await expect(uploads.first()).toBeInViewport({ ratio: 1 });
	await expect(uploads.last()).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(3000);
	await expect(uploads).toHaveCount(5);
	await page.clock.fastForward(2000);
	await expect(rows).toHaveCount(1);
	await expect(rows).toContainText("already been deleted");
	expect(await uploadInsertions(page)).toBe(5);
});

test("clipped uploads keep their places and the next upload enters the live region once a slot opens", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	const rows = await prepareUploads(page);
	await notices(page).evaluate((stack) => {
		stack.style.maxHeight = "64px";
	});
	await reportDeletions(page, 1);
	const close = rows.first().getByRole("button");
	await close.hover();
	await reportUploads(page, 6);
	// A later deletion updates the persistent row even while the sixth upload waits.
	await reportDeletions(page, 1);
	await expect(rows.first()).toContainText("× 2");
	const uploads = rows.filter({ hasText: "Card uploaded" });
	await expect(uploads).toHaveCount(5, { timeout: 1000 });
	await expect(uploads.first()).not.toBeInViewport();
	await page.clock.fastForward(6000);
	expect(await uploadInsertions(page)).toBe(5);
	await page.mouse.move(0, 0);
	await uploads.last().scrollIntoViewIfNeeded();
	await expect(uploads.last()).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(5000);
	await expect.poll(() => uploadInsertions(page)).toBe(6);
	await expect(uploads).toHaveCount(5);
	await expect(uploads.last()).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(3000);
	await expect(uploads).toHaveCount(5);
	await page.clock.fastForward(2000);
	await expect(uploads).toHaveCount(4);
	expect(await uploadInsertions(page)).toBe(6);
});

test("a sheet pauses both existing and incoming upload notices until it closes", async ({
	page,
	installation: _installation,
}) => {
	const rows = await prepareUploads(page);
	await reportUploads(page, 1);
	await expect(rows).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(2000);
	await button(page, "Filters").press("Enter");
	const panel = page.getByRole("dialog");
	await expect(panel.locator(":focus")).toHaveCount(1);
	await reportUploads(page, 1);
	await expect(rows).toHaveText(["Card uploaded", "Card uploaded"]);
	// Intersection alone still reports a fully visible row behind the sheet.
	await expect(rows.last()).toBeInViewport({ ratio: 1 });
	await settle(page);
	await page.clock.fastForward(6000);
	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);
	await expect(rows).toHaveCount(2, { timeout: 1000 });
	await expect(rows.last()).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(1000);
	await expect(rows).toHaveCount(2);
	await page.clock.fastForward(2100);
	await expect(rows).toHaveCount(1, { timeout: 1000 });
	await page.clock.fastForward(2000);
	await expect(rows).toHaveCount(0);
});

test("a new notice leaves the focused Close button in view until focus leaves the stack", async ({
	page,
	installation: _installation,
}) => {
	await page.setViewportSize({ width: 320, height: 320 });
	await recordLiveRegions(page);
	const rows = await prepareUploads(page);
	// Hold the notice timers: a closing notice would scroll the arrival into view by itself.
	await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
	await reportUploads(page, 3);
	await expect(rows).toHaveCount(3);
	const close = rows.first().getByRole("button");
	await close.focus();
	await expect(close).toBeInViewport({ ratio: 1 });
	await reportDeletions(page, 1);
	await expect(rows).toHaveCount(4);
	await expect(close).toBeFocused();
	await expect(close).toBeInViewport({ ratio: 1, timeout: 1000 });
	expect(
		(await liveRecords(page)).some(
			(record) =>
				record.kind === "changed" &&
				record.live === "polite" &&
				record.text.includes("already been deleted"),
		),
	).toBe(true);
	await expect(rows.last()).not.toBeInViewport({ ratio: 1 });
	await page.getByRole("searchbox").focus();
	await expect(rows.last()).toBeInViewport({ ratio: 1 });
});

test("a hovered notice delays scrolling and the clipped arrival keeps its full time", async ({
	page,
	installation: _installation,
}) => {
	const rows = await prepareUploads(page);
	await notices(page).evaluate((stack) => {
		stack.style.maxHeight = "64px";
	});
	await reportDeletions(page, 1);
	const close = rows.first().getByRole("button");
	await close.hover();
	await reportUploads(page, 1);
	await expect(rows).toHaveCount(2);
	await expect(close).toBeInViewport({ ratio: 1, timeout: 1000 });
	const arrival = rows.filter({ hasText: "Card uploaded" });
	await expect(arrival).not.toBeInViewport();
	await page.clock.fastForward(6000);
	await expect(arrival).toHaveCount(1);
	await page.mouse.move(0, 0);
	await expect(arrival).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(3000);
	await expect(arrival).toHaveCount(1);
	await page.clock.fastForward(2000);
	await expect(arrival).toHaveCount(0);
});

test("repeated deletion notices update one count and leave new feedback visible", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	const copy = await prepareCopy(page);
	const rows = notices(page).getByRole("status");
	await reportDeletions(page, 1);
	await expect(rows).toContainText("already been deleted");
	const single = await rows.innerText();
	const close = rows.getByRole("button");
	await close.focus();
	await reportDeletions(page, 17);
	await expect(rows).toHaveText([/\b18\b/], { timeout: 2000 });
	await expect(close).toBeFocused();
	const updates = (await liveRecords(page)).filter(
		(record) => record.kind === "changed" && record.text.includes("already been deleted"),
	);
	const messages = updates.map((record) => record.text);
	expect(new Set(messages).size).toBe(messages.length);
	expect(messages.at(-1)).toContain("18");
	await page.clock.fastForward(30000);
	const notice = await copy();
	await expect(notice).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(5000);
	await expect(notice).toHaveCount(0);
	await expect(rows).toHaveCount(1);
	await close.press("Enter");
	await reportDeletions(page, 1);
	await expect(rows).toHaveText(single);
});

test("a new notice scrolls into view and pauses while the stack hides it", async ({
	page,
	installation: _installation,
}) => {
	const copy = await prepareCopy(page);
	// Leave room for one row, as in a crowded stack of persistent recovery links.
	await notices(page).evaluate((stack) => {
		stack.style.maxHeight = "64px";
	});
	await reportDeletions(page, 1);
	await expect(notices(page)).toContainText("already been deleted");
	const notice = await copy();
	await expect(notice).toBeInViewport({ ratio: 1, timeout: 1500 });
	await page.clock.fastForward(2000);
	await notices(page).evaluate((stack) => {
		stack.scrollTop = 0;
	});
	await expect(notice).not.toBeInViewport();
	await page.clock.fastForward(8000);
	await expect(notice).toHaveCount(1);
	await notice.scrollIntoViewIfNeeded();
	await expect(notice).toBeInViewport({ ratio: 1 });
	await page.clock.fastForward(500);
	await expect(notice).toBeVisible();
	await page.clock.fastForward(2600);
	await expect(notice).toHaveCount(0, { timeout: 600 });
});

test("a retained notice follows the page language without replacing the live region", async ({
	page,
	installation: _installation,
}, info) => {
	await recordLiveRegions(page);
	const copy = await prepareCopy(page);
	const region = notices(page);
	await expect(region).toBeEmpty();
	await region.evaluate((node) => node.setAttribute("data-before-copy", "true"));
	await copy();
	await expect(region).toHaveAttribute("data-before-copy", "true");
	const changes = (await liveRecords(page)).filter(
		(record) => record.role === "section" && record.text === "Copied",
	);
	expect(changes.map((record) => record.kind)).toEqual(["changed"]);
	if (info.project.name === "phone") {
		await button(page, "More").press("Enter");
		await page.getByRole("dialog").getByText("繁體中文").click();
		await page.keyboard.press("Escape");
	} else await page.getByRole("complementary").getByText("繁體中文").click();
	await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant-TW");
	await expect(region.getByRole("button")).toHaveAccessibleName("關閉");
	await expect(region.getByRole("status")).toHaveText("已複製", { timeout: 1000 });
});

test("going offline is announced through a live region that was already on the page", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	await page.goto("/people");
	await settle(page);
	await page.context().setOffline(true);
	await expect(page.getByText(/離線|連線/).first()).toBeVisible();
	const records = (await liveRecords(page)).filter((record) => /離線|連線/.test(record.text));
	await page.context().setOffline(false);
	expect(records.length).toBeGreaterThan(0);
	expect(
		records.map((record) => record.kind),
		"the offline message should be a change inside an existing live region",
	).not.toContain("inserted-with-content");
});

test.describe("with reduced motion requested", () => {
	test.use({ contextOptions: { reducedMotion: "reduce" } });

	test("loading indicators stop animating when the user prefers reduced motion", async ({
		page,
		installation: _installation,
	}) => {
		await page.route("**/api/people?**", async (route) => {
			await new Promise((resolve) => setTimeout(resolve, 5000));
			await route.continue().catch(() => undefined);
		});
		await page.goto("/people");
		await expect(
			page.locator('output[aria-label="載入中…"], [aria-hidden="true"].animate-pulse').first(),
		).toBeVisible();
		expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(
			true,
		);
		const running = (await measure(page, "animations")).filter(
			(animation) => animation.iterations === Number.POSITIVE_INFINITY || animation.duration > 10,
		);
		expect(running).toEqual([]);
	});
});

test("long text truncated on the phone is still available without hovering", async ({
	page,
	installation: { api },
}, info) => {
	test.skip(info.project.name !== "phone", "Hover is only unavailable on the touch screen");
	const organization = "測試國際股份有限公司研究發展中心第一事業部亞太區域營運總部";
	const entry = await addPerson(
		api,
		person(
			{ local: "測試長職稱", latin: "Test Long Title" },
			{
				identities: [
					identity(
						{ local: organization },
						[{ local: "資深首席研究員兼專案負責人暨跨部門協調窗口與對外發言人" }],
						{ isPrimary: true },
					),
				],
			},
		),
	);
	await page.goto("/people");
	await settle(page);
	// The list truncates long lines and repeats them in a title tooltip, which touch cannot show.
	const titled = await page.evaluate(() =>
		Array.from(document.querySelectorAll<HTMLElement>("main [title]")).map((element) => ({
			title: element.title,
			text: element.textContent?.trim() ?? "",
			cut: element.scrollWidth > element.clientWidth + 1,
			size: `${element.scrollWidth} in ${element.clientWidth}`,
		})),
	);
	const truncated = titled.filter((item) => item.cut);
	expect(truncated.length, JSON.stringify(titled)).toBeGreaterThan(0);
	// Screen readers get the whole line, and the contact's page shows it in full.
	for (const item of truncated) expect(item.text).toBe(item.title);
	await page.goto(`/people/${entry.id}`);
	await settle(page);
	const full = page.getByRole("main").getByText(organization).first();
	await expect(full).toBeVisible();
	expect(await full.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
		true,
	);
});

test("the upload queue and capture result announce changes in existing regions", async ({
	page,
	context,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	await page.goto("/capture");
	await page.locator("input[capture]").setInputFiles({
		name: "front.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard(),
	});
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await button("下一步").click();
	await button("略過").click();
	await button("略過").click();
	await context.setOffline(true);
	await button("儲存").click();
	const stored = "名片已保存在這台裝置上";
	const sent = "已將名片上傳至伺服器";
	await expect(page.getByRole("heading", { name: stored })).toBeVisible();
	await context.setOffline(false);
	await expect(page.getByRole("heading", { name: sent })).toBeVisible();
	const records = await liveRecords(page);
	for (const text of ["1 張名片等待上傳", stored, sent]) {
		const messages = records.filter((record) => record.text === text);
		expect(
			messages.map((record) => record.kind),
			text,
		).toEqual(["changed"]);
	}
	// The toast is still visible. Only the capture heading should announce this success.
	await expect(page.getByText("名片已上傳", { exact: true })).toHaveAttribute(
		"aria-hidden",
		"true",
	);
	await button("繼續新增下一張").click();
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeVisible();
	await expect(page.getByText(sent)).toHaveCount(0);
});
