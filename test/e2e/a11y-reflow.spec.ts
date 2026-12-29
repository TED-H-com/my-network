import { person } from "../helpers/people.ts";
import { type Language, measure, setUiLanguage } from "./support/a11y.ts";
import { addOrganization, addPerson, settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

/**
 * WCAG 1.4.12 text spacing (line height 1.5, letter spacing 0.12em, word spacing 0.16em,
 * paragraph spacing 2em) at the phone's own width: no text may be cut off that was whole before.
 */

const PAGES: Record<Language, string[]> = {
	en: ["/export", "/people/new", "/organizations", "/settings?section=calendar"],
	"zh-TW": ["/export", "/people/new", "/organizations"],
};

for (const language of ["en", "zh-TW"] as const) {
	test(`no text is cut off with WCAG text spacing on the phone in ${language}`, async ({
		page,
		installation: { api },
	}, info) => {
		test.skip(info.project.name !== "phone", "The narrow layout is where spacing runs out");
		await addOrganization(
			api,
			"測試國際股份有限公司研究發展中心第一事業部",
			"Test International R&D",
		);
		await setUiLanguage(page, language);
		const cut: string[] = [];
		for (const path of PAGES[language]) {
			await page.goto(path);
			await settle(page);
			const result = await measure(page, "textSpacing");
			for (const lost of result.lost) cut.push(`${path}: ${lost}`);
			expect(result.widthAfter, `${path} scrolls sideways with text spacing`).toBeLessThanOrEqual(
				result.viewport,
			);
		}
		expect(cut).toEqual([]);
	});
}

test("screens reflow at 320 CSS px without sideways scrolling", async ({
	page,
	installation: _installation,
}, info) => {
	test.skip(info.project.name !== "phone", "Reflow is measured at 320 CSS px");
	await page.setViewportSize({ width: 320, height: 640 });
	const wide: string[] = [];
	for (const path of ["/", "/people", "/capture", "/review", "/settings", "/export", "/print"]) {
		await page.goto(path);
		await settle(page);
		const result = await measure(page, "overflow");
		if (result.scrollWidth > result.width) wide.push(`${path}: ${JSON.stringify(result)}`);
	}
	expect(wide).toEqual([]);
});

test("phone headings and organization names keep their text at 320 px with WCAG spacing", async ({
	page,
	installation: { api },
}, info) => {
	test.skip(info.project.name !== "phone", "Reflow is measured at 320 CSS px");
	await page.setViewportSize({ width: 320, height: 640 });
	const entry = await addPerson(api, person({ local: "測試甲", latin: "Test Alpha" }));
	const name = "測試國際股份有限公司研究發展中心第一事業部";
	await addOrganization(api, name, "Test International R&D");
	await page.goto("/organizations");
	await expect(page.getByText(name, { exact: true })).toBeVisible();
	const organization = await measure(page, "textSpacing");
	expect(organization.lost).toEqual([]);
	expect(organization.widthAfter).toBeLessThanOrEqual(organization.viewport);

	await setUiLanguage(page, "en");
	for (const [path, title] of [
		[`/people/${entry.id}`, "Contact details"],
		["/export", "Export & backup"],
		["/missing-page", "Page not found"],
	] as const) {
		await page.goto(path);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await settle(page);
		const result = await measure(page, "textSpacing");
		expect(result.lost, path).toEqual([]);
		expect(result.widthAfter, path).toBeLessThanOrEqual(result.viewport);
	}
});

test("the first-run and sign-in pages keep their text at 320 px with WCAG spacing", async ({
	page,
	server,
}, info) => {
	test.skip(info.project.name !== "phone", "Reflow is measured at 320 CSS px");
	await page.setViewportSize({ width: 320, height: 640 });
	const cut: string[] = [];
	const check = async (heading: string) => {
		await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
		await settle(page);
		const result = await measure(page, "textSpacing");
		for (const lost of result.lost) cut.push(`${heading}: ${lost}`);
		expect(result.widthAfter, `${heading} scrolls sideways with text spacing`).toBeLessThanOrEqual(
			result.viewport,
		);
	};
	await page.goto("/setup");
	await check("第一次使用");
	await page.getByText("EN", { exact: true }).click();
	await check("First run");
	const response = await page.request.post("/api/setup", {
		headers: { Origin: server.url },
		data: { code: server.setupCode, passphrase: PASSPHRASE },
	});
	expect(response.status()).toBe(200);
	await page.context().clearCookies();
	await page.goto("/login");
	await check("Sign in");
	await page.getByText("中", { exact: true }).click();
	await check("登入");
	expect(cut).toEqual([]);
});
