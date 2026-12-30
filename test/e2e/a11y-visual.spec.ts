import type { Page } from "@playwright/test";
import { identity, person } from "../helpers/people.ts";
import {
	type BoundaryResult,
	contrastFailures,
	LANGUAGES,
	measure,
	saveJson,
	setUiLanguage,
} from "./support/a11y.ts";
import { addPerson, draftCard, seed, settle } from "./support/a11y-seed.ts";
import { expect, test } from "./support/fixtures.ts";

/**
 * Non-text contrast (WCAG 1.4.11) from computed colours: the border or fill that shows where a
 * control is must reach 3:1 against the colour next to it.
 */

async function boundaries(page: Page, kinds: RegExp): Promise<BoundaryResult[]> {
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.mouse.move(0, 0);
	return (await measure(page, "boundaries")).filter((item) => kinds.test(item.kind));
}

const report = (items: BoundaryResult[]) =>
	items
		.filter((item) => Math.max(item.borderRatio, item.fillRatio) < 3 && item.boxShadow === "none")
		.map(
			(item) =>
				`${item.kind} "${item.name}": border ${item.border} ${item.borderRatio}:1, fill ${item.fill} ${item.fillRatio}:1 on ${item.outside}`,
		);

async function editor(page: Page, api: Parameters<typeof addPerson>[0]) {
	const entry = await addPerson(
		api,
		person(
			{ local: "測試邊框甲", latin: "Test Border" },
			{ identities: [identity({ local: "測試邊框組織" }, [{ local: "經理" }])] },
		),
	);
	await page.goto(`/people/${entry.id}/edit`);
	await settle(page);
}

test("text fields have a boundary with at least 3:1 contrast", async ({
	page,
	installation: { api },
}) => {
	await editor(page, api);
	const fields = await boundaries(
		page,
		/^(input:(text|email|tel|url|date|search)|textarea|select)/,
	);
	expect(fields.length).toBeGreaterThan(0);
	expect(report(fields)).toEqual([]);
});

test("unchecked checkboxes have a boundary with at least 3:1 contrast", async ({
	page,
	installation: { api },
}) => {
	await editor(page, api);
	const boxes = await boundaries(page, /^input:checkbox$/);
	expect(boxes.length).toBeGreaterThan(0);
	expect(report(boxes)).toEqual([]);
});

test("a switch that is off has a boundary with at least 3:1 contrast", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/people");
	await settle(page);
	await expect(page.getByRole("switch")).toHaveAttribute("aria-checked", "false");
	const switches = await boundaries(page, /^switch$/);
	expect(switches.length).toBeGreaterThan(0);
	expect(report(switches)).toEqual([]);
});

test("text on the Review screens reaches its contrast minimum once the entrance animation ends", async ({
	page,
	installation,
}, info) => {
	test.setTimeout(120_000);
	await seed(installation);
	const failures: string[] = [];
	const lowest: Record<string, unknown>[] = [];
	for (const language of LANGUAGES) {
		await setUiLanguage(page, language);
		for (const kind of ["", "field_uncertain", "duplicate_person", "tag_suggestion"]) {
			await page.goto(kind ? `/review?kind=${kind}` : "/review");
			await settle(page);
			const measured = await measure(page, "textContrast");
			const real = measured.filter((item) => !item.inactive && !item.complex);
			const least = [...real].sort((a, b) => a.ratio - b.ratio)[0];
			if (least)
				lowest.push({ language, kind, text: least.text, ratio: least.ratio, fg: least.fg });
			for (const item of await contrastFailures(page))
				failures.push(
					`${language} ${kind}: "${item.text}" ${item.fg} on ${item.bg} ${item.ratio}:1`,
				);
		}
	}
	await saveJson(`review-contrast-${info.project.name}`, lowest);
	expect(failures).toEqual([]);
});

test("the chosen segment of a segmented control stands out from its track by 3:1", async ({
	page,
	server: _server,
}) => {
	// The sign-in screens carry the language segmented control on both layouts.
	await page.goto("/setup");
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	const found = await measure(page, "segments");
	expect(found.length).toBeGreaterThan(0);
	const weak = found
		.filter((item) => Math.max(item.fillRatio, item.borderRatio) < 3)
		.map(
			(item) =>
				`"${item.name}" chosen "${item.selected}": fill ${item.fill} ${item.fillRatio}:1, border ${item.border} ${item.borderRatio}:1 on track ${item.track}; text colour change ${item.textChange}:1`,
		);
	expect(weak).toEqual([]);
});

test("selected segments stay distinct in Settings, the sidebar, cards and print in both languages", async ({
	page,
	installation,
}, info) => {
	const card = await draftCard(installation);
	const desktop = info.project.name === "desktop";
	// Stored credentials show the menu target switch even when LINE is off.
	const saved = await installation.api.put("/api/settings/line", {
		data: {
			base: { version: null },
			enabled: false,
			channelId: "123",
			channelSecret: "test-channel-secret",
			webhook: { enabled: false },
			liff: { enabled: false, loginChannelId: "", liffId: "" },
		},
	});
	expect(saved.status()).toBe(200);
	for (const language of LANGUAGES) {
		await setUiLanguage(page, language);
		for (const path of [
			"/settings?section=regionTitle",
			"/settings?section=line",
			"/cards",
			"/print",
			`/cards/${card}`,
		]) {
			await page.goto(path);
			await settle(page);
			await expect(page.locator("html")).toHaveAttribute(
				"lang",
				language === "en" ? "en" : "zh-Hant-TW",
			);
			await expect(
				page.locator("main fieldset:has(input[type=radio].sr-only)").first(),
			).toBeVisible();
			const segments = await measure(page, "segments");
			// Desktop also shows the sidebar language selector.
			expect(segments.length, path).toBeGreaterThanOrEqual(desktop ? 2 : 1);
			for (const item of segments) {
				expect(
					Math.max(item.fillRatio, item.borderRatio),
					`${path}: ${item.name}`,
				).toBeGreaterThanOrEqual(3);
			}
		}
		if (desktop) {
			await page.setViewportSize({ width: 800, height: 900 });
			await expect(
				page.getByRole("complementary").getByRole("button", { name: /Switch to|切換/ }),
			).toBeVisible();
			const rail = await measure(page, "overflow");
			expect(rail.scrollWidth).toBeLessThanOrEqual(rail.width);
			await page.setViewportSize({ width: 1440, height: 900 });
		}
	}
});
