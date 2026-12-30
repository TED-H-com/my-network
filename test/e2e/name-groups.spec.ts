import type { Locator, Page } from "@playwright/test";
import { person } from "../helpers/people.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

async function tabTo(page: Page, target: Locator, back = false) {
	await expect(target).toBeVisible();
	for (let i = 0; i < 45; i++) {
		if (await target.evaluate((node) => node === document.activeElement)) return;
		await page.keyboard.press(back ? "Shift+Tab" : "Tab");
	}
	await expect(target).toBeFocused();
}

async function touchSize(control: Locator) {
	const box = await control.boundingBox();
	expect(box?.width).toBeGreaterThanOrEqual(44);
	expect(box?.height).toBeGreaterThanOrEqual(44);
}

for (const language of LANGUAGES) {
	for (const list of ["people", "organizations"] as const) {
		test(`${list} keyboard jumps, restart and sort in ${language}`, async ({
			page,
			installation: { api },
		}, info) => {
			const people = list === "people";
			const phone = info.project.name === "phone";
			const en = language === "en";
			await setUiLanguage(page, language);
			const limit = people ? 2 : 20;
			for (const local of [
				...Array.from({ length: limit }, (_, i) => `王測試 ${i + 1}`),
				"Écho Lab",
				"5 Test",
			]) {
				const data = people
					? { edit: person({ local }), baseUpdatedAt: null }
					: {
							name: { local, latin: "" },
							kind: "company",
							note: "",
							website: "",
							baseUpdatedAt: null,
						};
				const res = await api.post(`/api/${list}`, { data });
				expect(res.status()).toBe(201);
			}
			const jumps: string[] = [];
			page.on("request", (req) => {
				const url = new URL(req.url());
				const from = url.searchParams.get("from");
				if (url.pathname === `/api/${list}` && from) jumps.push(from);
			});
			await page.goto(people ? "/people?limit=2" : "/organizations");
			const button = (name: string) => page.getByRole("button", { name, exact: true });
			const jump = en ? "Jump to" : "跳到";
			const nav = page.getByRole("navigation", { name: jump });
			const dialog = page.getByRole("dialog", { name: jump });
			const start = button(en ? "Show from the start" : "從頭顯示");
			const heading = (name: string) =>
				page.getByRole("heading", { name, level: people ? 2 : 3, exact: true });
			const label = en ? "4 strokes" : "4 畫";
			const first = heading(label);
			const other = en ? "Other" : "其他";
			const sort = page.getByRole("combobox", { name: en ? "Sort" : "排序", exact: true });
			const enter = () => page.keyboard.press("Enter");
			const noJump = async () => {
				await expect(nav).toHaveCount(0);
				await expect(button(jump)).toHaveCount(0);
				await expect(first).toHaveCount(0);
				await expect(start).toHaveCount(0);
			};
			if (!people) {
				await expect(page.getByText("王測試 1", { exact: true })).toBeVisible();
				await noJump();
				await tabTo(page, sort);
				await page.keyboard.press("ArrowDown");
				await expect(sort).toHaveValue("name");
			}
			await expect(first).toBeVisible();
			await expect(heading("E")).toHaveCount(0);
			await expectNoHorizontalOverflow(page);
			if (phone) {
				await expect(nav).toHaveCount(0);
				await tabTo(page, button(jump));
				await touchSize(button(jump));
				await enter();
				await expect(dialog).toBeVisible();
				await page.keyboard.press("Escape");
				await expect(button(jump)).toBeFocused();
			} else {
				await expect(button(jump)).toHaveCount(0);
				await expect(nav).toBeVisible();
			}
			async function choose(name: string, back = false) {
				if (phone) {
					await tabTo(page, button(jump), back);
					await enter();
					await expect(dialog).toBeVisible();
				}
				const index = phone ? dialog : nav;
				await expect(index.getByRole("link")).toHaveCount(3);
				for (const key of [`${label} (${limit})`, "E (1)", `${other} (1)`]) {
					const link = index.getByRole("link", { name: key, exact: true });
					await expect(link).toBeVisible();
					await touchSize(link);
				}
				await expectNoHorizontalOverflow(page);
				await tabTo(page, index.getByRole("link", { name, exact: true }), back && !phone);
				await enter();
				await expect(dialog).toHaveCount(0);
			}
			await choose(`${label} (${limit})`);
			await expect(first).toBeFocused();
			await expect(start).toHaveCount(0);
			expect(jumps).toEqual([]);
			await choose("E (1)", true);
			await expect(heading("E")).toBeFocused();
			await expect(heading("E")).toBeInViewport();
			await expect(heading(other)).toBeVisible();
			await expect(first).toHaveCount(0);
			expect(jumps).toEqual(["E"]);
			await expectNoHorizontalOverflow(page);
			await tabTo(page, start, true);
			await touchSize(start);
			await enter();
			await expect(first).toBeFocused();
			await expect(start).toHaveCount(0);
			await choose(`${other} (1)`, true);
			await expect(heading(other)).toBeFocused();
			await expect(heading("E")).toHaveCount(0);
			if (people) {
				await tabTo(page, button(en ? "Filters" : "篩選"), true);
				await enter();
				await tabTo(page, sort);
				await page.keyboard.press("ArrowDown");
				await page.keyboard.press("ArrowDown");
				await expect(sort).toHaveValue("added");
				await expect(sort.locator("option:checked")).toHaveText(en ? "Recently added" : "最近新增");
				await tabTo(page, button(en ? "Apply filters" : "套用篩選"), true);
				await enter();
				await expect(page).toHaveURL(/sort=added/);
				await expect(
					page.getByRole("listitem").filter({ hasText: "5 Test" }).first(),
				).toBeVisible();
				await expect(page.getByText("王測試 1", { exact: true })).toHaveCount(0);
			} else {
				await tabTo(page, sort, true);
				await page.keyboard.press("ArrowDown");
				await expect(sort).toHaveValue("recent");
				await expect(page.getByText("Écho Lab", { exact: true })).toBeVisible();
			}
			await noJump();
			await expect(heading(other)).toHaveCount(0);
			await expectNoHorizontalOverflow(page);
		});
	}
}

test("a loaded offscreen group scrolls into view and spans pages under one heading", async ({
	page,
	installation: { api },
}, info) => {
	await setUiLanguage(page, "en");
	const phone = info.project.name === "phone";
	for (const local of [
		...Array.from({ length: 13 }, (_, i) => `王測試 ${i + 1}`),
		"Echo 1",
		"Echo 2",
	]) {
		const res = await api.post("/api/people", {
			data: { edit: person({ local }), baseUpdatedAt: null },
		});
		expect(res.status()).toBe(201);
	}
	await page.goto("/people?limit=14");
	const heading = page.getByRole("heading", { level: 2, name: "E", exact: true });
	await expect(heading).toHaveCount(1);
	if (phone) {
		await tabTo(page, page.getByRole("button", { name: "Jump to" }));
		await page.keyboard.press("Enter");
	}
	await tabTo(page, page.getByRole("link", { name: "E (2)", exact: true }));
	await expect(heading).not.toBeInViewport();
	await page.keyboard.press("Enter");
	await expect(heading).toBeFocused();
	await expect(heading).toBeInViewport();
	await expect(page.getByRole("button", { name: "Show from the start" })).toHaveCount(0);
	await tabTo(page, page.getByRole("button", { name: "Load more", exact: true }));
	await page.keyboard.press("Enter");
	await expect(page.getByRole("listitem").filter({ hasText: "Echo 2" })).toHaveCount(1);
	await expect(heading).toHaveCount(1);
	await expectNoHorizontalOverflow(page);
});
