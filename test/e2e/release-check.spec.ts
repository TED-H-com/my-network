import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, test } from "./support/fixtures.ts";

import { expectTouchTarget } from "./support/layout.ts";

test.use({ timezoneId: "America/New_York" });

for (const language of LANGUAGES) {
	const en = language === "en";
	test(`only a keyboard press in About checks for a release in ${language}`, async ({
		page,
		installation: { mock, api },
	}, info) => {
		const { version } = await (await api.get("/api/health")).json();
		const requests = () =>
			mock.control.requests.filter((request) => request.operation === "releases");
		mock.control.releases = { tag: "v999999.0.0", date: "2027-01-04T18:00:00Z", delayMs: 1000 };
		await setUiLanguage(page, language);
		await page.goto("/settings");
		const links = page.locator('a[href^="/settings?section="]');
		await expect(links.last()).toHaveText(en ? "About" : "關於");
		const sections = await links.evaluateAll((nodes) =>
			nodes.map((node) => new URL((node as HTMLAnchorElement).href).searchParams.get("section")),
		);
		expect(sections.slice(-2)).toEqual(["storage", "about"]);
		for (const section of sections) {
			if (section === "about") break;
			await page.goto(`/settings?section=${section}`);
			await expect(page.locator(`#${section} h2`)).toBeVisible();
		}
		await page.goto("/settings");
		const about = page.getByRole("link", { name: en ? "About" : "關於", exact: true });
		await expect(about).toBeVisible();
		for (
			let i = 0;
			i < 50 && !(await about.evaluate((node) => node === document.activeElement));
			i++
		)
			await page.keyboard.press("Tab");
		await expect(about).toBeFocused();
		await page.keyboard.press("Enter");
		const panel = page.locator("#about");
		await expect(panel.getByRole("heading")).toBeFocused();
		await expect(
			panel.getByText(en ? `My Network version ${version}` : `我的人脈 版本 ${version}`),
		).toBeVisible();
		await expect(panel).toContainText("api.github.com");
		await expect(panel).toContainText(
			en ? "Nothing is checked unless you press the button." : "不按就不會查詢。",
		);
		const button = panel.getByRole("button");
		const output = panel.locator('output[aria-live="polite"]');
		await expect(output).toBeEmpty();
		await page.keyboard.press("Tab");
		await expect(button).toBeFocused();
		await expect(button).toHaveAccessibleName(en ? "Check for a newer version" : "檢查新版本");
		expect(requests()).toHaveLength(0);
		await page.keyboard.press("Enter");
		await expect(button).toHaveText(en ? "Checking…" : "正在檢查…");
		await expect(button).toBeDisabled();
		await expect(button).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(output).toContainText(
			en
				? `A newer version, v999999.0.0, was released on Jan 5, 2027. This server runs ${version}.`
				: `有新版本 v999999.0.0，2027年1月5日 發布。這台伺服器是 ${version}。`,
		);
		await expect(button).toBeEnabled();
		await expect(button).toBeFocused();
		expect(requests()).toHaveLength(1);
		const link = output.getByRole("link", { name: en ? "Read the release notes" : "查看發布說明" });
		await expect(link).toHaveAttribute(
			"href",
			"https://github.com/TED-H-com/my-network/releases/tag/v999999.0.0",
		);
		await expect(link).toHaveAttribute("target", "_blank");
		await expect(link).toHaveAttribute("rel", "noopener noreferrer");
		await page.keyboard.press("Tab");
		await expect(link).toBeFocused();
		await expectTouchTarget(link);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			info.project.name === "phone" ? 390 : 1440,
		);
	});

	test(`About replaces the result and announces failures in ${language}`, async ({
		page,
		installation: { mock, api },
	}) => {
		await setUiLanguage(page, language);
		const { version } = await (await api.get("/api/health")).json();
		await page.goto("/settings?section=about");
		const panel = page.locator("#about");
		const button = panel.getByRole("button");
		const output = panel.locator("output");
		for (const [reply, text] of [
			[
				{ tag: `v${version}` },
				en
					? `The latest release is v${version}, the same version number as this server.`
					: `最新的正式版本是 v${version}，與這台伺服器的版本號相同。`,
			],
			[
				{ tag: "v0.0.0" },
				en
					? `This server’s version, ${version}, is newer than the latest release, v0.0.0.`
					: `這台伺服器的版本 ${version} 比最新的正式版本 v0.0.0 新。`,
			],
			[
				{ status: 404 },
				en ? "No release has been published on GitHub yet." : "GitHub 上還沒有正式版本。",
			],
			[
				{ status: 429 },
				en
					? "GitHub refused the check for now (too many requests). Try again later."
					: "GitHub 暫時拒絕查詢（次數限制），請稍後再試。",
			],
			[
				{ status: 500 },
				en
					? "No usable answer came from GitHub. Try again later."
					: "無法取得 GitHub 的回覆，請稍後再試。",
			],
		] as const) {
			mock.control.releases = reply;
			await button.press("Enter");
			await expect(output).toHaveText(text);
			await expect(output.getByRole("link")).toHaveCount(0);
			await expect(button).toBeFocused();
		}
	});
}
