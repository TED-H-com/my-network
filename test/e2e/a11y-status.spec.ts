import { renderTestCard } from "../helpers/images.ts";
import { identity, person } from "../helpers/people.ts";
import { liveRecords, measure, recordLiveRegions, setUiLanguage } from "./support/a11y.ts";
import { addPerson, settle } from "./support/a11y-seed.ts";
import { expect, test } from "./support/fixtures.ts";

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
