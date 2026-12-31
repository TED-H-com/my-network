import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import sharp from "sharp";
import { cardDetailSchema, cardListSchema, personListSchema } from "../../src/shared/api.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { walletPreviewSchema } from "../../src/shared/wallet.ts";
import { identity, person } from "../helpers/people.ts";
import {
	allowWalletInserts,
	mixedWalletFailures,
	refuseWalletContacts,
	walletZip,
} from "../helpers/wallet.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { addPerson } from "./support/a11y-seed.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

function hold() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
const path = "/export?import=wallet";
const root = "/api/import/wallet/preview";
const picture = { originalImageFile: "images/card-1.png" };
const name = "Papertest Fiction";
const records = [
	{ ...picture, fn: "Paper New", categories: "Sun、Moon", createdAt: "2025-01-01T17:00:00Z" },
	picture,
	{ fn: name, note: "extra" },
	{ fn: "NoPhoto Fiction" },
	{ ...picture, fn: name },
];
async function zip(rows: unknown[]) {
	const bytes = await sharp({ create: { width: 160, height: 80, channels: 3, background: "pink" } })
		.png()
		.toBuffer();
	return {
		name: "wallet.zip",
		mimeType: "application/zip",
		buffer: await walletZip([
			["data.json", JSON.stringify(rows)],
			["images/card-1.png", bytes],
			["other", "ignore"],
		]),
	};
}

const button = (page: Page | Locator, name: string) =>
	page.getByRole("button", { name, exact: true });
const text = (page: Page | Locator, value: string) => page.getByText(value, { exact: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const pick = (page: Page) => page.locator("main input[type=file]");
const row = (page: Page, n: number) => page.getByRole("article").nth(n - 1);
const select = (page: Page, n: number) => row(page, n).getByRole("combobox");
const start = (page: Page) => button(page, "開始匯入");
const current = async (api: APIRequestContext) =>
	walletPreviewSchema.nullable().parse(await (await api.get(root)).json());
const date = (page: Page) =>
	page.getByRole("checkbox", { name: "以每筆資料的建立日期作為收到名片的日期", exact: true });
const all = (page: Page) => page.getByRole("checkbox", { name: "將所有分類加為標籤", exact: true });
const only = (page: Page) =>
	page.getByRole("radio", { name: "只匯入我已選擇處理方式的紀錄", exact: true });
async function stage(page: Page, rows: unknown[] = records) {
	await page.goto(path);
	await pick(page).setInputFiles(await zip(rows));
	await button(page, "預覽").click();
	await expect(heading(page, "檢視匯入資料")).toBeVisible();
}
async function confirm(page: Page) {
	await button(page.getByRole("dialog"), "確認").click();
}
async function apply(page: Page, said?: string) {
	await start(page).click();
	if (said) await expect(page.getByRole("dialog")).toContainText(said);
	await confirm(page);
	await expect(heading(page, "匯入結果")).toBeVisible();
}
async function cards(api: APIRequestContext) {
	return cardListSchema.parse(await (await api.get("/api/cards")).json()).items;
}
async function stored(api: APIRequestContext) {
	const list = await cards(api);
	expect(list).toHaveLength(1);
	return cardDetailSchema.parse(await (await api.get(`/api/cards/${list[0]?.id}`)).json());
}
async function fact(page: Page, label: string, value: number) {
	await expect(
		page
			.locator("dl div")
			.filter({ has: text(page, label) })
			.locator("dd"),
	).toHaveText(String(value));
}
async function loaded(article: Locator) {
	await expect
		.poll(() =>
			article
				.locator("img")
				.evaluateAll((images) =>
					images.some((image) => image instanceof HTMLImageElement && image.naturalWidth > 0),
				),
		)
		.toBe(true);
}
async function enter(page: Page, control: Locator) {
	await control.focus();
	await page.keyboard.press("Enter");
}

test("entry is opt-in and requires a nonempty file", async ({ page, installation: { api } }) => {
	let requests = 0;
	page.on("request", (r) => {
		if (r.url().includes("/api/import/wallet/")) requests++;
	});
	await page.goto("/export");
	const entry = page
		.getByRole("region", { name: "匯入聯絡人", exact: true })
		.getByRole("link", { name: "匯入名片快手的備份", exact: true });
	await expect(entry).toHaveAttribute("href", path);
	expect(requests).toBe(0);
	await entry.click();
	await expect(heading(page, "選擇備份檔")).toBeFocused();
	await expect(button(page, "預覽")).toBeDisabled();
	await expect(text(page, "要重新預覽，請再選一次備份檔。")).toHaveCount(0);
	await pick(page).setInputFiles({
		name: "empty.json",
		mimeType: "application/json",
		buffer: Buffer.alloc(0),
	});
	await expect(button(page, "預覽")).toBeDisabled();
	expect(await current(api)).toBeNull();
	await page.locator('main a[href="/export"]').click();
	await expect(entry).toBeVisible();
});

test("a failed first read offers a retry", async ({ page, installation: _installation }) => {
	await page.route(`**${root}`, (route) => route.abort(), { times: 1 });
	await page.goto(path);
	const retry = button(page, "重試");
	await expect(retry).toBeVisible();
	await expect(text(page, "無法完成")).toBeVisible();
	await expect(text(page, "載入中…")).toHaveCount(0);
	await expect(pick(page)).toHaveCount(0);
	// No step is named before its screen is there.
	await expect(heading(page, "選擇備份檔")).toHaveCount(0);
	await retry.click();
	await expect(heading(page, "選擇備份檔")).toBeFocused();
	await expect(retry).toHaveCount(0);
	await expect(text(page, "無法完成")).toHaveCount(0);
});

test("a record with only a name shows nothing it does not have", async ({
	page,
	installation: _installation,
}) => {
	let pictures = 0;
	page.on("request", (r) => {
		if (r.url().includes("/picture")) pictures++;
	});
	await page.goto(path);
	await pick(page).setInputFiles({
		name: "wallet.json",
		mimeType: "application/json",
		buffer: Buffer.from(JSON.stringify([{ fn: "Paper Fiction" }])),
	});
	await expect(all(page)).toBeVisible();
	await button(page, "預覽").click();
	await expect(row(page, 1).getByRole("heading")).toHaveText(["第 1 筆 · Paper Fiction"]);
	// The file has no categories and no long notes, so neither is offered.
	await expect(all(page)).toHaveCount(0);
	await expect(page.locator("main").getByRole("radio")).toHaveCount(2);
	await expect(row(page, 1).locator("p")).toHaveText(["建立日期 · —"]);
	await expect(select(page, 1).locator("option")).toHaveText([
		"依匯入時的建議（目前建議新增聯絡人）",
		"新增聯絡人",
		"略過",
	]);
	await expect(page.locator("main details")).toHaveCount(0);
	await expect(page.locator("main h4")).toHaveCount(1);
	await expect(page.locator("main h5")).toHaveCount(0);
	// Besides the row, the page holds the one sentence about where the file is read.
	await expect(page.locator("main p")).toHaveCount(2);
	await apply(page);
	// A report with nothing waiting, undecided or failed has no sentence, link or button for them.
	await expect(page.locator("main p")).toHaveCount(0);
	await expect(page.locator("main").getByRole("link")).toHaveText(["匯出與備份"]);
	await expect(page.locator("main").getByRole("button")).toHaveText([
		"完成並移除預覽檔",
		"繼續檢視這份預覽",
	]);
	// Nothing empty takes a place between the counts and the buttons.
	const counts = await page.locator("main dl").boundingBox();
	const finish = await button(page, "完成並移除預覽檔").boundingBox();
	expect((finish?.y ?? 0) - ((counts?.y ?? 0) + (counts?.height ?? 0))).toBeCloseTo(16, 1);
	expect(pictures).toBe(0);
});

test("an empty backup shows its counts and no position field", async ({
	page,
	installation: _installation,
}) => {
	await page.goto(path);
	await pick(page).setInputFiles({
		name: "wallet.json",
		mimeType: "application/json",
		buffer: Buffer.from("[]"),
	});
	await button(page, "預覽").click();
	await fact(page, "總筆數", 0);
	await expect(page.getByRole("spinbutton")).toHaveCount(0);
	await expect(page.getByRole("article")).toHaveCount(0);
});

test("default suggestions, waiting links and live Cards and Contacts without AI", async ({
	page,
	installation: { api, mock },
}, info) => {
	await addPerson(api, person({ latin: name }));
	await page.goto("/people");
	await expect(text(page, name).first()).toBeVisible();
	await page.locator('a[href="/cards"]:visible').first().click();
	await expect(heading(page, "名片")).toBeVisible();
	if (info.project.name === "phone") await button(page, "更多").click();
	await page.locator('a[href="/export"]:visible').first().click();
	await page.locator('a[href="/export?import=wallet"]').click();
	await pick(page).setInputFiles(await zip(records));
	await button(page, "預覽").click();
	await expect(heading(page, "檢視匯入資料")).toBeFocused();
	await expect(page.locator("dl dd")).toHaveText(["5", "5", "0", "0", "2", "0", "0", "0"]);
	await expect(page.getByRole("checkbox", { name: "Sun（1 筆）", exact: true })).not.toBeChecked();
	await expect(all(page)).not.toBeChecked();
	await expect(all(page)).toHaveJSProperty("indeterminate", false);
	const create = "依匯入時的建議（目前建議新增聯絡人）";
	const draft = "依匯入時的建議（目前建議保留名片待確認）";
	await expect(page.locator("article option:checked")).toHaveText([
		create,
		draft,
		"依匯入時的建議（可能重複，建議暫不匯入）",
		create,
		draft,
	]);
	await expect(select(page, 2).locator("option")).toHaveText([draft, "保留名片待確認", "略過"]);
	await expect(select(page, 5).locator("option")).toHaveText([
		draft,
		"保留名片待確認",
		"新增聯絡人",
		"略過",
	]);
	// A record without a picture cannot wait as a card, and only such a record can be merged here.
	await expect(select(page, 1).locator("option")).toHaveText([
		create,
		"保留名片待確認",
		"新增聯絡人",
		"略過",
	]);
	await expect(select(page, 3).locator("option")).toHaveText([
		"依匯入時的建議（可能重複，建議暫不匯入）",
		"新增聯絡人",
		`合併到 ${name}`,
		"略過",
	]);
	await expect(select(page, 4).locator("option")).toHaveText([create, "新增聯絡人", "略過"]);
	const hint = "請將名片存為草稿，再到「名片」選擇現有聯絡人。";
	await expect(text(row(page, 5), hint)).toBeVisible();
	for (const n of [1, 3]) await expect(text(row(page, n), hint)).toHaveCount(0);
	await expect(row(page, 1).getByText(/可能重複/)).toHaveCount(0);
	await row(page, 1).scrollIntoViewIfNeeded();
	await loaded(row(page, 1));
	await expectNoHorizontalOverflow(page);
	const request = page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/apply?"));
	await apply(page, "有 5 筆新資料，你已為 0 筆選擇處理方式。其餘紀錄依照匯入時的建議處理。");
	expect((await request).postDataJSON()).toEqual({
		expectedRun: 0,
		rest: "suggested",
		decisions: [],
	});
	await expect(page.locator("dl dd")).toHaveText([
		"1",
		"2",
		"1",
		"0",
		"0",
		"0",
		"0",
		"0",
		"0",
		"1",
		"0",
	]);
	await expectNoHorizontalOverflow(page);
	// Every waiting card is listed, so nothing is said about more of them.
	await expect(page.getByText(/另有 \d+ 筆未列出/)).toHaveCount(0);
	const link = page.getByRole("link", { name: "第 2 筆", exact: true });
	const href = await link.getAttribute("href");
	expect(href).toMatch(/^\/cards\/[^?]+\?status=draft$/);
	await expect(page.locator('main a[href="/cards?status=draft"]')).toBeVisible();
	await link.click();
	await expect(page).toHaveURL(href ?? "");
	await expect(heading(page, "名片詳情")).toBeVisible();
	await page.locator('a[href="/cards"]:visible').first().click();
	await expect(page.locator('main a[href^="/cards/"]')).toHaveCount(3);
	await page.locator('a[href="/people"]:visible').first().click();
	await expect(text(page, "NoPhoto Fiction").first()).toBeVisible();
	await expect(text(page, "Paper New").first()).toBeVisible();
	expect(mock.control.requests).toHaveLength(0);
});

test("explicit decisions merge, force new and skip, then read the changed rows", async ({
	page,
	installation: { api },
}) => {
	const seed = await addPerson(api, person({ latin: name }));
	await stage(page);
	await only(page).check();
	await expect(start(page)).toBeDisabled();
	// Going back to the suggestion takes the decision away again.
	await select(page, 1).selectOption("skip");
	await expect(start(page)).toBeEnabled();
	await select(page, 1).selectOption("");
	await expect(start(page)).toBeDisabled();
	await select(page, 1).selectOption("skip");
	await select(page, 3).selectOption(seed.id);
	await select(page, 5).selectOption("new");
	await apply(page, "有 5 筆新資料，你已為 3 筆選擇處理方式。其餘紀錄不匯入。");
	await expect(page.locator("dl dd")).toHaveText([
		"1",
		"0",
		"0",
		"1",
		"3",
		"0",
		"0",
		"0",
		"0",
		"0",
		"0",
	]);
	const card = await stored(api);
	expect(card.personId).not.toBe(seed.id);
	expect(card.name.latin).toBe(name);
	expect(personListSchema.parse(await (await api.get("/api/people")).json()).total).toBe(2);
	expect(
		personDetailSchema.parse(await (await api.get(`/api/people/${seed.id}`)).json()).note,
	).toContain("extra");
	const refresh = page.waitForRequest(
		(r) => r.url().includes("/rows?") && r.url().includes("cursor=0"),
	);
	await button(page, "繼續檢視這份預覽").click();
	await expect(select(page, 1)).toHaveValue("");
	await refresh;
	await expect(row(page, 5).getByRole("link", { name: "已匯入", exact: true })).toHaveAttribute(
		"href",
		`/cards/${card.id}`,
	);
	// The backup still matches what was imported, so nothing is said about a difference.
	await expect(row(page, 5).locator("p").filter({ hasText: "已匯入" })).toHaveText("已匯入");
	await expect(select(page, 5)).toHaveCount(0);
	await expect(select(page, 3)).toHaveValue("");
	await fact(page, "新資料", 4);
	// Row 5 became a card and has nothing left to decide. Row 3 can still be merged.
	for (const line of ["可能重複的聯絡人", "與預覽中第 3 筆可能重複"])
		await expect(text(row(page, 5), line)).toHaveCount(0);
	for (const line of ["可能重複的聯絡人", "與預覽中第 5 筆可能重複"])
		await expect(text(row(page, 3), line)).toBeVisible();
	// One record is here now. The question counts the records that are still new.
	await select(page, 3).selectOption("skip");
	await start(page).click();
	await expect(page.getByRole("dialog")).toContainText(
		"有 4 筆新資料，你已為 1 筆選擇處理方式。其餘紀錄不匯入。",
	);
	await button(page.getByRole("dialog"), "取消").click();
	await expect(select(page, 3)).toHaveValue("skip");
});

test("back to the report keeps a choice for the next import", async ({
	page,
	installation: { api },
}) => {
	const seed = await addPerson(api, person({ latin: name }));
	await stage(page);
	const back = button(page, "回到匯入結果");
	await expect(back).toHaveCount(0);
	await apply(page);
	await expect(back).toHaveCount(0);
	const counts = await page.locator("dl dd").allTextContents();
	// While rows are on their way, nothing on the screen starts something else.
	let gate = hold();
	await page.route("**/rows?*", async (route) => {
		await gate.promise;
		await route.continue();
	});
	try {
		await button(page, "第 3 筆").click();
		for (const label of ["第 3 筆", "繼續檢視這份預覽", "完成並移除預覽檔"])
			await expect(button(page, label)).toBeDisabled();
	} finally {
		gate.resolve();
	}
	await expect(row(page, 1).getByRole("heading").first()).toHaveText(`第 3 筆 · ${name}`);
	await select(page, 1).selectOption(seed.id);
	gate = hold();
	try {
		await button(page, "顯示").click();
		for (const control of [
			back,
			date(page),
			page.getByRole("spinbutton"),
			select(page, 1),
			start(page),
			button(page, "取消這份預覽"),
		])
			await expect(control).toBeDisabled();
		// The owner moves on while the rows are on their way. Focus stays where they put it.
		await page.locator('main a[href="/export"]').focus();
	} finally {
		gate.resolve();
	}
	await expect(back).toBeEnabled();
	await expect(page.locator('main a[href="/export"]')).toBeFocused();
	const read = page.waitForRequest((r) => r.method() === "GET" && r.url().includes("/apply?"));
	await back.click();
	await read;
	await expect(heading(page, "匯入結果")).toBeFocused();
	await expect(page.locator("dl dd")).toHaveText(counts);
	await expect(page.getByRole("article")).toHaveCount(0);
	await button(page, "第 3 筆").click();
	await expect(select(page, 1)).toHaveValue(seed.id);
	await only(page).check();
	await apply(page);
	await fact(page, "合併聯絡人", 1);
	await fact(page, "等你決定", 0);
	// How to treat the remaining records is the owner's setting: it stays for the next import of
	// this preview.
	await button(page, "繼續檢視這份預覽").click();
	await expect(only(page)).toBeChecked();
	await expect(back).toBeVisible();
	// A rows read that fails leaves the rows open. Only a running import takes the screen over.
	await page.route("**/rows?*", (route) => route.abort(), { times: 1 });
	await button(page, "顯示").click();
	await expect(text(page, "無法完成")).toBeVisible();
	await expect(back).toBeEnabled();
	await expect(page.getByRole("article")).toHaveCount(5);
	// Another preview starts over: no report to go back to, and the default again.
	await pick(page).setInputFiles(await zip(records));
	await button(page, "重新預覽").click();
	await expect(back).toHaveCount(0);
	await expect(only(page)).not.toBeChecked();
	await expect(start(page)).toBeEnabled();
});

test("a reattached preview needs the file again before another preview", async ({
	page,
	installation: _installation,
}) => {
	await stage(page, [records[0]]);
	const hint = text(page, "要重新預覽，請再選一次備份檔。");
	await expect(hint).toHaveCount(0);
	await page.reload();
	await expect(start(page)).toBeEnabled();
	await expect(hint).toBeVisible();
	await date(page).check();
	await expect(start(page)).toHaveCount(0);
	await expect(button(page, "重新預覽")).toBeDisabled();
	await pick(page).setInputFiles(await zip([records[0]]));
	await expect(hint).toHaveCount(0);
	await button(page, "重新預覽").click();
	await expect(text(page, "收到名片的日期 · 2025-01-02")).toBeVisible();
	await expect(start(page)).toBeEnabled();
	// The button that was pressed gave way to the progress bar: focus goes to the new preview.
	await expect(heading(page, "檢視匯入資料")).toBeFocused();
});

for (const every of [false, true])
	test(`date and ${every ? "all categories" : "one category"} become stored card fields`, async ({
		page,
		installation: { api },
	}) => {
		await stage(page, [records[0]]);
		await date(page).check();
		const moon = page.getByRole("checkbox", { name: "Moon（1 筆）", exact: true });
		if (every) {
			await all(page).check();
			await expect(moon).toBeChecked();
			// Unchecking it leaves no category selected.
			await all(page).uncheck();
			await expect(moon).not.toBeChecked();
			await expect(all(page)).toHaveJSProperty("indeterminate", false);
			await all(page).check();
		} else {
			// One category is ticked on its own. The one after it stays as it was.
			const sun = page.getByRole("checkbox", { name: "Sun（1 筆）", exact: true });
			await sun.check();
			await expect(moon).not.toBeChecked();
			await sun.uncheck();
			await moon.check();
		}
		await expect(all(page)).toBeChecked({ checked: every });
		await expect(all(page)).toHaveJSProperty("indeterminate", !every);
		const request = page.waitForRequest((r) => r.method() === "POST" && r.url().includes(root));
		await button(page, "重新預覽").click();
		expect(new URL((await request).url()).search).toBe(
			every ? "?useCreationDate=1&allCategories=1" : "?useCreationDate=1&category=Moon",
		);
		await expect(text(page, "收到名片的日期 · 2025-01-02")).toBeVisible();
		await expect(text(page, every ? "標籤 · Sun · Moon" : "標籤 · Moon")).toBeVisible();
		// A reload shows the options this preview was made with, and it can still be imported.
		await page.reload();
		await expect(date(page)).toBeChecked();
		await expect(moon).toBeChecked();
		await expect(all(page)).toBeChecked({ checked: every });
		await apply(page);
		const card = await stored(api);
		expect(card.receivedDate).toBe("2025-01-02");
		expect(card.draft.tags.map((tag) => tag.name)).toEqual(every ? ["Sun", "Moon"] : ["Moon"]);
		// Removing the preview takes its options along.
		await button(page, "完成並移除預覽檔").click();
		await expect(button(page, "預覽")).toBeDisabled();
		await expect(date(page)).not.toBeChecked();
		await expect(all(page)).not.toBeChecked();
		await expect(page.getByRole("checkbox")).toHaveCount(2);
	});

for (const skip of [true, false])
	test(`long notes require a second preview to ${skip ? "skip" : "omit background"}`, async ({
		page,
		installation: { api },
	}) => {
		await stage(page, [
			{
				...picture,
				fn: "Fiction Note",
				note: "keep",
				background: "b".repeat(4001),
				createdAt: "9999-12-31T23:00:00Z",
			},
		]);
		await expect(start(page)).toHaveCount(0);
		const pending = text(page, "請選擇如何處理過長的備註，再重新預覽。");
		const changed = text(page, "選項或檔案已變更，請重新預覽後再匯入。");
		await expect(pending).toBeVisible();
		await expect(
			page.getByRole("group", { name: "有 1 筆備註過長", exact: true }).locator("input:checked"),
		).toHaveCount(0);
		// Every line of the row but the note itself. A warning of another kind keeps its own text,
		// and the note that is too long is counted for the owner.
		const lines = row(page, 1).locator("p").filter({ hasNotText: "keep" });
		const undated = "建立時間換算成當地日期後無法儲存，收到日期會留白。";
		const ask = "完整備註過長，請選擇略過背景資料或跳過這筆資料。";
		const over = ["這個欄位超過長度或項目數量上限。", "備註有 4039，上限為 4000。"];
		await expect(lines).toHaveText(["建立日期 · —", undated, ask, ...over]);
		// Another option changed first: the long notes still wait for their answer.
		await date(page).check();
		await expect(pending).toBeVisible();
		await expect(changed).toHaveCount(0);
		await date(page).uncheck();
		const radio = (name: string) => page.getByRole("radio", { name, exact: true });
		const omit = radio("略過研究產生的背景資料，保留其餘備註");
		const leave = radio("略過這些紀錄");
		const choice = skip ? leave : omit;
		// The two answers are one group of their own: an arrow key at its end comes round to its
		// other end and does not walk on into the next group.
		await (skip ? omit : leave).focus();
		await page.keyboard.press(skip ? "ArrowUp" : "ArrowDown");
		await expect(choice).toBeChecked();
		await expect(choice).toBeFocused();
		await expect(radio("依照匯入時的建議處理")).toBeChecked();
		// The answer is given. What is left to do is the second preview.
		await expect(changed).toBeVisible();
		await expect(pending).toHaveCount(0);
		await expect(start(page)).toHaveCount(0);
		await expect(text(row(page, 1), ask)).toBeVisible();
		await button(page, "重新預覽").click();
		await expect(start(page)).toBeVisible();
		await expect(choice).toBeChecked();
		await expect(lines).toHaveText(
			skip
				? ["建立日期 · —", undated, "依照你的長備註選擇略過這筆資料。", ...over]
				: ["建立日期 · —", undated, "完整備註過長，已略過研究產生的背景資料。"],
		);
		await apply(page);
		await fact(page, "因備註過長而略過", skip ? 1 : 0);
		if (skip) expect(await cards(api)).toHaveLength(0);
		else expect((await stored(api)).relationship.note).toBe("keep");
	});

test("stale file and options protect choices until confirmed replacement or deletion", async ({
	page,
	installation: { api },
}) => {
	await stage(page, [records[0]]);
	const choice = select(page, 1);
	await choice.selectOption("draft");
	const stale = async () => {
		await expect(text(page, "選項或檔案已變更，請重新預覽後再匯入。")).toBeVisible();
		await expect(start(page)).toHaveCount(0);
		await expect(choice).toBeDisabled();
	};
	await date(page).check();
	await stale();
	await date(page).uncheck();
	await expect(choice).toHaveValue("draft");
	await expect(start(page)).toBeEnabled();
	await pick(page).setInputFiles(await zip([records[0]]));
	await stale();
	await button(page, "重新預覽").click();
	await expect(text(page, "這會清除你對 1 筆資料所做的選擇。")).toBeVisible();
	await confirm(page);
	await expect(choice).toHaveValue("");
	await choice.selectOption("skip");
	await button(page, "取消這份預覽").click();
	await button(page.getByRole("dialog"), "取消").click();
	await expect(choice).toHaveValue("skip");
	await button(page, "取消這份預覽").click();
	await confirm(page);
	await expect(button(page, "預覽")).toBeDisabled();
	expect(await current(api)).toBeNull();
	await expect(pick(page)).toHaveValue("");
	// The choices went with the preview, so the next preview has nothing to ask about.
	await pick(page).setInputFiles(await zip([records[0]]));
	await button(page, "預覽").click();
	await expect(select(page, 1)).toHaveValue("");
});

for (const loseRead of [false, true]) {
	test(`lost pictureless start recovers the accepted report (lost status: ${loseRead})`, async ({
		page,
		installation: { api },
	}) => {
		await stage(page, [{ fn: name }]);
		await select(page, 1).selectOption("new");
		const file = await current(api);
		const url = `/api/import/wallet/${file?.token}/apply?digest=${file?.digest}`;
		const report = async () => (await api.get(url)).json();
		const posts: unknown[] = [];
		let reads = 0;
		await page.route("**/apply?*", async (route) => {
			if (route.request().method() === "GET") {
				reads++;
				if (loseRead && reads === 1) return route.abort();
			} else {
				posts.push(route.request().postDataJSON());
				if (posts.length === 1) {
					expect((await route.fetch()).status()).toBe(202);
					await expect.poll(report).toMatchObject({ state: "done", run: 1 });
					return route.abort();
				}
			}
			await route.continue();
		});
		await start(page).click();
		await confirm(page);
		await expect(heading(page, "匯入結果").or(text(page, "無法完成"))).toBeVisible();
		expect(reads).toBe(1);
		if (loseRead) {
			await expect(text(page, "無法完成")).toBeVisible();
			await expect(select(page, 1)).toHaveValue("new");
			await apply(page);
		}
		await expect(heading(page, "匯入結果")).toBeVisible();
		await fact(page, "新增聯絡人", 1);
		expect(personListSchema.parse(await (await api.get("/api/people")).json()).total).toBe(1);
		expect(await report()).toMatchObject({ state: "done", run: 1 });
		expect(reads).toBe(loseRead ? 2 : 1);
		expect(posts).toEqual(
			Array(loseRead ? 2 : 1).fill({
				expectedRun: 0,
				rest: "suggested",
				decisions: [{ position: 1, action: "new" }],
			}),
		);
		await button(page, "繼續檢視這份預覽").click();
		await expect(select(page, 1)).toHaveValue("");
	});
}

test("a refused pictureless start keeps the choices when the run has not advanced", async ({
	page,
	installation: { api, dataDir },
}) => {
	await stage(page, [mixedWalletFailures(dataDir)[0]]);
	await select(page, 1).selectOption("new");
	let reads = 0;
	page.on("request", (request) => {
		if (request.method() === "GET" && request.url().includes("/apply?")) reads++;
	});
	async function refuse(status: number, expectedReads: number) {
		await page.route("**/apply?*", (route) => route.fulfill({ status, json: {} }), { times: 1 });
		await start(page).click();
		const reply = page.waitForResponse(
			(r) => r.request().method() === "POST" && r.url().includes("/apply?"),
		);
		await confirm(page);
		expect((await reply).status()).toBe(status);
		// Wait for the request to settle, whether the client kept the review or showed a report.
		await expect(start(page).or(heading(page, "匯入結果"))).toBeEnabled();
		expect(await text(page, "無法完成").isVisible()).toBe(true);
		await expect(select(page, 1)).toHaveValue("new");
		expect(reads).toBe(expectedReads);
	}
	await refuse(400, 0);
	await refuse(500, 1);
	await apply(page);
	await button(page, "檢視未儲存的 1 筆").click();
	await select(page, 1).selectOption("new");
	await refuse(500, reads + 1);
	allowWalletInserts(dataDir);
	// Even a truncated success reply should lead back to the accepted retry.
	await page.route(
		"**/apply?*",
		async (route) => {
			expect((await route.fetch()).status()).toBe(202);
			await route.fulfill({ status: 202, body: "{" });
		},
		{ times: 1 },
	);
	await apply(page);
	await fact(page, "新增聯絡人", 1);
	expect(personListSchema.parse(await (await api.get("/api/people")).json()).total).toBe(1);
});

test("an old tab cannot repeat a finished pictureless start but a fresh review can", async ({
	page,
	installation: { api },
}) => {
	await stage(page, [{ fn: name }]);
	const other = await page.context().newPage();
	await other.goto(path);
	await select(other, 1).selectOption("new");
	await start(other).click();
	await select(page, 1).selectOption("new");
	await apply(page);
	const response = () =>
		other.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/apply?"));
	const stale = response();
	await confirm(other);
	expect((await stale).status()).toBe(409);
	await expect(heading(other, "匯入結果")).toBeVisible();
	await expect(
		text(other, "匯入結果已更新，請檢視最新結果，再重新選擇要匯入的紀錄。"),
	).toBeVisible();
	await fact(other, "新增聯絡人", 1);
	expect(personListSchema.parse(await (await api.get("/api/people")).json()).total).toBe(1);
	await button(other, "繼續檢視這份預覽").click();
	await expect(select(other, 1)).toHaveValue("");
	await select(other, 1).selectOption("new");
	const fresh = response();
	await apply(other);
	expect((await fresh).request().postDataJSON()).toMatchObject({ expectedRun: 1 });
	expect(personListSchema.parse(await (await api.get("/api/people")).json()).total).toBe(2);
	await other.close();
});

test("reload during import, stop between records and reattach to the same result", async ({
	page,
	installation: _installation,
}) => {
	const count = 1300;
	await page.goto(path);
	await pick(page).setInputFiles(
		await zip(
			Array.from({ length: count }, (_, i) => ({ ...picture, fn: `Fiction${i}`, timestamp: i })),
		),
	);
	// Once the file is sent the server still has to read it, and the screen says so.
	const reading = page.waitForFunction(
		(line) => document.querySelector("main p[aria-live]")?.textContent === line,
		"正在讀取備份…",
		{ timeout: 10_000 },
	);
	await button(page, "預覽").click();
	await reading;
	await expect(heading(page, "檢視匯入資料")).toBeVisible();
	const other = await page.context().newPage();
	await other.goto(path);
	await expect(start(other)).toBeEnabled();
	await start(page).click();
	await confirm(page);
	await expect(heading(page, "正在匯入")).toBeFocused();
	// The other tab still shows the rows. Its own start is refused, and it joins this import.
	await start(other).click();
	await confirm(other);
	await expect(heading(other, "正在匯入")).toBeVisible();
	await expect(button(other, "停止匯入")).toBeEnabled();
	await other.close();
	await page.reload();
	const stop = button(page, "停止匯入");
	await expect(stop).toBeEnabled();
	await expect(page.getByRole("progressbar")).toHaveAttribute("max", "1300");
	await expect(page.locator("main p[aria-live]")).toHaveText(/^已處理 \d+ \/ 1300$/);
	const stopping = text(page, "處理完目前這筆後就會停止。");
	await expect(stopping).toHaveCount(0);
	// This tab's status reads are lost on the way, answered, or held back, by phase.
	let phase: "lost" | "answered" | "held" = "lost";
	let waiting = false;
	let reads = 0;
	const sent = hold();
	const answer = hold();
	await page.route("**/apply?*", async (route) => {
		const read = route.request().method() === "GET";
		if (read) reads++;
		if (read && phase === "lost") return route.abort();
		if (!read) await sent.promise;
		else if (phase === "held") {
			waiting = true;
			await answer.promise;
		}
		await route.continue();
	});
	try {
		// A status read that fails shows the problem, the import stays on screen, and the next
		// read that arrives clears the problem.
		const problem = text(page, "無法完成");
		await expect(problem).toBeVisible();
		await expect(stop).toBeEnabled();
		phase = "answered";
		await expect(problem).toHaveCount(0);
		// A status read that is on its way when the owner stops is dropped: its answer would
		// bring the running state back. Dropping it is nothing to report.
		phase = "held";
		await expect.poll(() => waiting).toBe(true);
		const before = reads;
		const dropped = page.waitForEvent("requestfailed", {
			predicate: (r) => r.method() === "GET" && r.url().includes("/apply?"),
			timeout: 5000,
		});
		await stop.click();
		await dropped;
		// The stop request is on its way: it cannot be sent twice, and nothing says it arrived.
		await expect(stop).toBeDisabled();
		await expect(stopping).toHaveCount(0);
		// Nor is the status read meanwhile: an answer from before the stop could not be told
		// from one after it.
		await page.waitForTimeout(2500);
		expect(reads).toBe(before);
		sent.resolve();
		await expect(stopping).toBeVisible();
		await expect(stop).toBeDisabled();
		await expect(problem).toHaveCount(0);
	} finally {
		sent.resolve();
		answer.resolve();
	}
	await expect(button(page, "完成並移除預覽檔")).toBeVisible();
	const title = await page.locator("main h3").innerText();
	const processed = Number(/^匯入已停止，已處理 (\d+) \/ 1300$/.exec(title)?.[1]);
	expect(processed).toBeGreaterThanOrEqual(0);
	expect(processed).toBeLessThan(count);
	const counts = await page.locator("dd").allTextContents();
	await page.reload();
	await expect(heading(page, title)).toBeVisible();
	await expect(page.locator("dd")).toHaveText(counts);
});

test("four picture slots, release on unmount and manual retry after reconnect", async ({
	page,
	installation: { api },
}) => {
	const rows = Array.from({ length: 30 }, (_, i) => ({
		...picture,
		fn: `Fiction${i}`,
		timestamp: i,
	}));
	const gate = hold();
	const requested: number[] = [];
	await page.route("**/picture?*", async (route) => {
		const position = Number(route.request().url().split("/").at(-2));
		requested.push(position);
		if (position <= 5) await gate.promise;
		await route.continue();
	});
	try {
		await stage(page, rows);
		await row(page, 3).evaluate((el) => el.scrollIntoView({ block: "center" }));
		await expect.poll(() => requested.length).toBeGreaterThanOrEqual(4);
		// Give a fifth eligible request a chance to arrive while the first four are held.
		await page.waitForTimeout(300);
		expect(requested).toHaveLength(4);
		// Rows that scroll far away give up their reads, and rows that come near get the places.
		await row(page, 30).evaluate((el) => el.scrollIntoView({ block: "center" }));
		await loaded(row(page, 30));
	} finally {
		gate.resolve();
	}
	// A read that was given up is not a failure: the picture loads when its row is back.
	for (let i = 1; i <= 5; i++) {
		await row(page, i).scrollIntoViewIfNeeded();
		await loaded(row(page, i));
	}
	await expect(button(page, "重新載入圖片")).toHaveCount(0);
	// Rows that were never near were not asked for, and a picture far away is let go.
	expect(requested).not.toContain(15);
	await expect(row(page, 30).locator("img")).toHaveCount(0);
	await page.unrouteAll({ behavior: "wait" });
	const held = hold();
	let inflight = 0;
	await page.route("**/picture?*", async (route) => {
		const position = Number(route.request().url().split("/").at(-2));
		if (position < 21) {
			inflight++;
			await held.promise;
		}
		await route.continue();
	});
	try {
		await row(page, 14).evaluate((el) => el.scrollIntoView({ block: "center" }));
		await expect.poll(() => inflight).toBeGreaterThanOrEqual(4);
		await page.getByRole("spinbutton").fill("21");
		await button(page, "顯示").click();
		await expect(heading(page, "第 21 筆 · Fiction20")).toBeVisible();
		await row(page, 1).scrollIntoViewIfNeeded();
		await loaded(row(page, 1));
	} finally {
		held.resolve();
	}
	await page.unrouteAll({ behavior: "wait" });
	// A picture that failed waits for the owner: the screen does not ask for it again by itself.
	let tries = 0;
	page.on("request", (r) => {
		if (r.url().includes("/rows/30/picture")) tries++;
	});
	await page.context().setOffline(true);
	await row(page, 10).scrollIntoViewIfNeeded();
	const retry = button(row(page, 10), "重新載入圖片");
	await expect(retry).toBeVisible();
	await page.context().setOffline(false);
	await expect(retry).toBeEnabled();
	expect(tries).toBe(1);
	await retry.click();
	// The button is gone and a picture cannot hold focus, so the record's heading takes it.
	await expect(row(page, 10).getByRole("heading").first()).toBeFocused();
	await loaded(row(page, 10));
	expect(tries).toBe(2);
	// An action that fails leaves its problem on screen until the next action.
	const problem = text(page, "無法完成");
	const show = button(page, "顯示");
	const again = button(row(page, 1), "重新載入圖片");
	await page.context().setOffline(true);
	await show.click();
	await expect(problem).toBeVisible();
	await expect(again).toBeVisible();
	// Reading everything again is offered only when the screen could not be read at all.
	await expect(button(page, "重試")).toHaveCount(0);
	await page.context().setOffline(false);
	await show.click();
	await expect(problem).toHaveCount(0);
	// A picture that finds the preview gone ends the review, and an older problem goes with it.
	await page.context().setOffline(true);
	await show.click();
	await expect(problem).toBeVisible();
	// Back online, the offline notice closes and the rows move up, so a row that comes near reads its
	// picture by itself. Only the retry below may reach the server, or such a read could find the
	// preview gone first and end the review before the click.
	await page.route("**/picture?*", (route) =>
		route.request().url().includes("/rows/21/picture?") ? route.continue() : route.abort(),
	);
	await page.context().setOffline(false);
	const file = await current(api);
	await api.delete(`/api/import/wallet/${file?.token}?digest=${file?.digest}`);
	await again.click();
	await expect(
		text(
			page,
			"伺服器上已沒有這份預覽。已匯入的資料會保留，再次預覽同一份檔案時，已匯入的名片會標示為已匯入。",
		),
	).toBeVisible();
	await expect(problem).toHaveCount(0);
	await expect(page.getByRole("article")).toHaveCount(0);
});

test("expired review keeps the file and options and forgets choices", async ({
	page,
	installation: { api },
}) => {
	await stage(page, [records[0]]);
	await select(page, 1).selectOption("skip");
	const file = await current(api);
	expect(file).toBeTruthy();
	await api.delete(`/api/import/wallet/${file?.token}?digest=${file?.digest}`);
	await button(page, "顯示").click();
	await expect(
		text(
			page,
			"伺服器上已沒有這份預覽。已匯入的資料會保留，再次預覽同一份檔案時，已匯入的名片會標示為已匯入。",
		),
	).toBeVisible();
	await expect(text(page, "wallet.zip")).toBeVisible();
	await expect(page.getByRole("article")).toHaveCount(0);
	await button(page, "預覽").click();
	await expect(select(page, 1)).toHaveValue("");
	await expect(
		text(
			page,
			"伺服器上已沒有這份預覽。已匯入的資料會保留，再次預覽同一份檔案時，已匯入的名片會標示為已匯入。",
		),
	).toHaveCount(0);
	await button(page, "取消這份預覽").click();
	await expect(button(page, "預覽")).toBeDisabled();
	expect(await current(api)).toBeNull();
});

test("undecided position, number field and load more read a fresh window", async ({
	page,
	installation: { api },
}) => {
	await addPerson(api, person({ latin: name }));
	await stage(page, [...records, ...Array.from({ length: 99 }, (_, i) => ({ fn: `Paper${i}` }))]);
	await expect(page.getByRole("article")).toHaveCount(100);
	// The button is disabled while the rows are read and gone afterwards. Focus goes to the
	// first row that was added.
	await enter(page, button(page, "載入更多"));
	await expect(page.getByRole("article")).toHaveCount(104);
	await expect(button(page, "載入更多")).toHaveCount(0);
	await expect(row(page, 101).getByRole("heading").first()).toBeFocused();
	await apply(page);
	await button(page, "第 3 筆").click();
	await expect(row(page, 1).getByRole("heading").first()).toHaveText(`第 3 筆 · ${name}`);
	// Coming from the report, focus is on the step, and the field says where the rows start.
	await expect(heading(page, "檢視匯入資料")).toBeFocused();
	const from = page.getByRole("spinbutton");
	await expect(from).toHaveValue("3");
	// The field takes the positions of this backup and no others.
	const refused = async (value: string) => {
		await from.fill(value);
		return from.evaluate((el) => el instanceof HTMLInputElement && !el.checkValidity());
	};
	expect(await refused("0")).toBe(true);
	expect(await refused("105")).toBe(true);
	expect(await refused("104")).toBe(false);
	expect(await refused("")).toBe(true);
	await from.fill("2");
	await page.keyboard.press("Enter");
	await expect(row(page, 1).getByRole("heading").first()).toHaveText("第 2 筆 · 未命名");
	await expect(row(page, 1).getByRole("heading").first()).toBeFocused();
	await expect(row(page, 1).getByRole("link", { name: "已匯入", exact: true })).toBeVisible();
	await expect(page.getByRole("article")).toHaveCount(100);
	// Another preview starts at the first record again, whatever the field said.
	await button(page, "重新預覽").click();
	await expect(row(page, 1).getByRole("heading").first()).toHaveText("第 1 筆 · Paper New");
	await expect(from).toHaveValue("1");
});

test("held upload is aborted by cancel and by navigating away", async ({
	page,
	installation: { api },
}) => {
	await page.goto(path);
	await pick(page).setInputFiles(await zip(records));
	for (const leave of [false, true]) {
		const gate = hold();
		await page.route(
			"**/wallet/preview",
			async (route) => {
				await gate.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		const failed = page.waitForEvent("requestfailed", {
			predicate: (r) => r.method() === "POST" && r.url().endsWith(root),
			timeout: 5000,
		});
		try {
			await button(page, "預覽").click();
			await expect(page.getByRole("progressbar")).toBeVisible();
			// Nothing about the upload can be changed or sent again while it is on its way.
			await expect(date(page)).toBeDisabled();
			await expect(pick(page)).toBeDisabled();
			await expect(button(page, "預覽")).toHaveCount(0);
			await expect(page.locator("main p[aria-live]")).toHaveText(/^上傳中 \d+%$/);
			if (leave) await page.locator('main a[href="/export"]').click();
			else await button(page, "取消").click();
			await failed;
		} finally {
			gate.resolve();
		}
		if (!leave) {
			await expect(button(page, "預覽")).toBeEnabled();
			// Cancelling is the owner's own action, not a failure.
			await expect(text(page, "無法完成")).toHaveCount(0);
		}
		expect(await current(api)).toBeNull();
	}
});

test("overlong selection disables preview until all categories are selected", async ({
	page,
	installation: _installation,
}) => {
	await page.goto(path);
	const categories = Array.from({ length: 40 }, (_, i) => `${"紙".repeat(20)}${i}`).join("、");
	await pick(page).setInputFiles(await zip([{ fn: "Test", categories }]));
	await all(page).check();
	await button(page, "預覽").click();
	await expect(button(page, "重新預覽")).toBeEnabled();
	await page.getByRole("checkbox").last().uncheck();
	await expect(button(page, "重新預覽")).toBeDisabled();
	await expect(text(page, "選取的分類名稱合計過長，請全選或減少分類。")).toBeVisible();
	await all(page).check();
	await expect(button(page, "重新預覽")).toBeEnabled();
});

for (const language of LANGUAGES) {
	test(`keyboard filters wallet decisions and keeps hidden choices in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const en = language === "en";
		const existing = await addPerson(api, person({ latin: name }));
		await setUiLanguage(page, language);
		await page.goto(path);
		const chooser = page.waitForEvent("filechooser");
		await enter(page, pick(page));
		await (await chooser).setFiles(
			await zip([
				{ fn: "Paper Hidden" },
				{ fn: name, note: "Merged paper" },
				{ fn: "Paper Twin" },
				{ fn: "Paper Twin" },
			]),
		);
		await enter(page, button(page, en ? "Preview" : "預覽"));
		const filter = page.getByRole("switch", {
			name: en ? "Show only rows that need your decision (2)" : "只顯示需要你決定的項目 (2)",
			exact: true,
		});
		const rows = page.getByRole("article");
		await expect(filter).not.toBeChecked();
		await expect(rows).toHaveCount(4);
		await select(page, 1).press("End");
		await expect(select(page, 1)).toHaveValue("skip");
		await filter.press("Space");
		await expect(filter).toBeChecked();
		await expect(filter).toBeFocused();
		await expect(page.getByRole("spinbutton")).toHaveCount(0);
		await expect(rows.locator("h4")).toHaveText(
			en ? [`#2 · ${name}`, "#4 · Paper Twin"] : [`第 2 筆 · ${name}`, "第 4 筆 · Paper Twin"],
		);
		await expect(row(page, 1).locator("strong")).toHaveText(
			en ? `Match 1 · ${name}` : `可能對象 1 · ${name}`,
		);
		await select(page, 1).press("ArrowDown");
		await select(page, 1).press("ArrowDown");
		await expect(select(page, 1)).toHaveValue(existing.id);
		await expectNoHorizontalOverflow(page);
		await filter.press("Space");
		await expect(filter).not.toBeChecked();
		await expect(rows).toHaveCount(4);
		await expect(page.getByRole("spinbutton")).toHaveValue("1");
		await expect(select(page, 1)).toHaveValue("skip");
		await expect(select(page, 2)).toHaveValue(existing.id);
		await filter.press("Space");
		await expect(rows).toHaveCount(2);
		await enter(page, button(page, en ? "Start import" : "開始匯入"));
		await enter(page, button(page.getByRole("dialog"), en ? "Confirm" : "確認"));
		await fact(page, en ? "Contacts merged" : "合併聯絡人", 1);
		await fact(page, en ? "Skipped by choice" : "依選擇略過", 1);
		await fact(page, en ? "Contacts created" : "新增聯絡人", 1);
		await enter(page, button(page, en ? "Record 4" : "第 4 筆"));
		await expect(page.getByRole("switch")).not.toBeChecked();
		await expect(page.getByRole("spinbutton")).toHaveValue("4");
		await expect(rows.locator("h4")).toHaveText([en ? "#4 · Paper Twin" : "第 4 筆 · Paper Twin"]);
		await expectNoHorizontalOverflow(page);
	});
}

test("an empty wallet filter keeps focus without taking it back from another control", async ({
	page,
	installation: _installation,
}) => {
	await stage(page, [{ fn: "Paper Single" }]);
	await page.reload();
	const filter = page.getByRole("switch", { name: "只顯示需要你決定的項目 (0)" });
	await expect(filter).not.toBeChecked();
	await filter.press("Space");
	await expect(filter).toBeChecked();
	await expect(page.getByRole("article")).toHaveCount(0);
	await expect(filter).toBeFocused();
	const elsewhere = page.locator('main a[href="/export"]').first();
	await page.route("**/rows?**", async (route) => {
		await elsewhere.focus();
		await route.continue();
	});
	await page.keyboard.press("Space");
	await expect(page.getByRole("article")).toHaveCount(1);
	await expect(filter).not.toBeChecked();
	await expect(elsewhere).toBeFocused();
});

test("filtered wallet pages append in order and a new preview resets the switch", async ({
	page,
	installation: { api },
}) => {
	await addPerson(api, person({ latin: name }));
	await stage(
		page,
		Array.from({ length: 101 }, (_, i) => [{ fn: `Paper ${i}` }, { fn: name }]).flat(),
	);
	const filter = page.getByRole("switch", { name: "只顯示需要你決定的項目 (101)" });
	await filter.press("Space");
	await expect(filter).toBeChecked();
	await enter(page, button(page, "載入更多"));
	await expect(page.getByRole("article").locator("h4")).toHaveText(
		Array.from({ length: 101 }, (_, i) => `第 ${2 * i + 2} 筆 · ${name}`),
	);
	await expect(button(page, "載入更多")).toHaveCount(0);
	await enter(page, button(page, "重新預覽"));
	await expect(filter).not.toBeChecked();
	await expect(page.getByRole("article")).toHaveCount(100);
	await expect(page.getByRole("spinbutton")).toHaveValue("1");
});

test("English keyboard flow, focused results and removal", async ({
	page,
	installation: { api },
}) => {
	await setUiLanguage(page, "en");
	await page.goto(path);
	await expect(heading(page, "Import a 名片快手 backup")).toBeVisible();
	const chooser = page.waitForEvent("filechooser");
	await enter(page, pick(page));
	await (await chooser).setFiles(await zip([records[0]]));
	await enter(page, button(page, "Preview"));
	await expect(heading(page, "Review records")).toBeFocused();
	await expectNoHorizontalOverflow(page);
	const choice = select(page, 1);
	await expect(choice.locator("option")).toHaveText([
		"Follow suggestion at import (now create a contact)",
		"Keep a card to confirm",
		"Create a contact",
		"Skip",
	]);
	await choice.focus();
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(choice).toHaveValue("draft");
	await enter(page, button(page, "Start import"));
	await enter(page, button(page.getByRole("dialog"), "Confirm"));
	await expect(heading(page, "Import report")).toBeFocused();
	await fact(page, "Cards waiting for confirmation", 1);
	await expectNoHorizontalOverflow(page);
	await enter(page, button(page, "Finish and remove the preview file"));
	await expect(heading(page, "Choose a backup file")).toBeFocused();
	await expect(button(page, "Preview")).toBeDisabled();
	expect(await current(api)).toBeNull();
});

test("idle and finished previews attach once without polling", async ({
	page,
	installation: _installation,
}) => {
	let reads = 0;
	page.on("request", (r) => {
		if (r.method() === "GET" && r.url().includes("/apply?")) reads++;
	});
	await stage(page, [{ fn: "Paper Fiction" }]);
	await page.reload();
	await expect(start(page)).toBeEnabled();
	await expect(button(page, "重新預覽")).toBeDisabled();
	await page.waitForTimeout(1250);
	expect(reads).toBe(1);
	await apply(page);
	await page.reload();
	await expect(heading(page, "匯入結果")).toBeVisible();
	const attached = reads;
	await page.waitForTimeout(1250);
	expect(reads).toBe(attached);
});

test("read-only details, blocked fields, changed and permanently deleted cards", async ({
	page,
	installation: { api },
}) => {
	const original = {
		...picture,
		firstName: "Fiction",
		lastName: "Paper",
		createdAt: "2025-01-07T01:00:00Z",
		orgName: "Test Paper",
		orgUnit: "Team",
		title: "Artist",
		emails: [{ value: "paper@example.test" }],
		note: "Details",
		emailSubject: "ignored",
		photoEnhanced: true,
		unmapped: 1,
	};
	await stage(page, [original, { fn: "X".repeat(501) }, { fn: " " }]);
	await fact(page, "無法匯入", 2);
	await fact(page, "unmapped", 1);
	await expect(
		text(page, "有 1 筆曾增強圖片。匯入時使用原圖，不套用名片快手的增強效果。"),
	).toBeVisible();
	await expect(text(page, "不匯入 1 筆郵件草稿。")).toBeVisible();
	await text(page, "已略過 1 個檔案").click();
	await expect(text(page, "other")).toBeVisible();
	for (const line of [
		"Test Paper · Team · Artist",
		"電子郵件 · paper@example.test",
		"姓名由不同欄位組合而成，請確認排列順序。",
	])
		await expect(text(row(page, 1), line)).toBeVisible();
	await text(row(page, 1), "備註").click();
	await expect(
		text(row(page, 1), "Details\n— 名片快手 —\n姓氏：Paper\n名字：Fiction"),
	).toBeVisible();
	await expect(text(row(page, 2), "姓名 · 拉丁字母有 501，上限為 500。")).toBeVisible();
	await expect(text(row(page, 3), "聯絡人至少要有姓名、組織或一項聯絡方式。")).toBeVisible();
	// Neither record was left out by a long-note choice, and neither says so.
	await expect(text(page, "依照你的長備註選擇略過這筆資料。")).toHaveCount(0);
	await expect(select(page, 2)).toHaveCount(0);
	await expect(select(page, 3)).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
	await apply(page);
	await fact(page, "無法匯入", 2);
	const first = await stored(api);
	await button(page, "完成並移除預覽檔").click();
	await expect(button(page, "預覽")).toBeDisabled();
	await stage(page, [{ ...original, note: "Change" }]);
	await expect(
		text(row(page, 1), "已匯入 備份與先前匯入的內容不同，匯入時不會變更現有名片。"),
	).toBeVisible();
	await expect(select(page, 1)).toHaveCount(0);
	expect((await api.delete(`/api/cards/${first.id}`)).status()).toBe(204);
	await button(page, "顯示").click();
	await expect(text(row(page, 1), "你已永久刪除這張名片，不會再次匯入。")).toBeVisible();
	await expect(select(page, 1)).toHaveCount(0);
	await fact(page, "已永久刪除", 1);
});

test("a category too long for a tag blocks its record once selected", async ({
	page,
	installation: _installation,
}) => {
	await stage(page, [{ fn: "Paper Fiction", categories: "紙".repeat(61) }]);
	await expect(select(page, 1)).toBeVisible();
	await all(page).check();
	await button(page, "重新預覽").click();
	await expect(row(page, 1).locator("p").filter({ hasText: "上限為" })).toHaveText([
		"標籤有 61，上限為 60。",
	]);
	await expect(select(page, 1)).toHaveCount(0);
	await fact(page, "無法匯入", 1);
});

test("a vanished merge target fails separately and the report counts unlisted matches", async ({
	page,
	installation: { api },
}) => {
	const before = await addPerson(api, person({ latin: name }));
	await addPerson(api, person({ latin: "Moth Paper" }));
	await stage(page, [
		{ fn: name, note: "extra" },
		...Array.from({ length: 201 }, () => ({ fn: "Moth Paper" })),
	]);
	await select(page, 1).selectOption(before.id);
	expect((await api.delete(`/api/people/${before.id}`)).status()).toBe(200);
	await apply(page);
	await fact(page, "匯入失敗", 1);
	await fact(page, "等你決定", 201);
	await expect(text(page, "第 1 筆 · 未儲存。請檢視未儲存的紀錄，再決定是否重試。")).toBeVisible();
	await expect(button(page, "第 201 筆")).toBeVisible();
	await expect(button(page, "第 202 筆")).toHaveCount(0);
	await expect(text(page, "另有 1 筆未列出。")).toBeVisible();
	// The one failed record is listed in full.
	await expect(page.getByText(/另有 \d+ 筆未列出/)).toHaveCount(1);
});

test("role, home phone, extension and Latin address lines beside the contact of the same name", async ({
	page,
	installation: { api },
}) => {
	await addPerson(
		api,
		person(
			{ latin: name },
			{
				identities: [
					identity({ latin: "Paper Guild" }, [{ latin: "Keeper" }], { isPrimary: true }),
				],
			},
		),
	);
	await stage(page, [
		{
			fn: name,
			orgName: "Test Paper",
			title: "Artist",
			phones: [
				{ type: "home", value: "02 5550 0101" },
				{ type: "work", value: "02 5550 0102", ext: "12" },
			],
			streetAddress: "1 Paper Street",
			locality: "Paper City",
			country: "Testland",
		},
	]);
	// A role without a department has no empty part. The home phone is not the role's, and it
	// comes first. An address in Latin letters only is still an address.
	await expect(row(page, 1).locator("p")).toHaveText([
		"Test Paper · Artist",
		"電話 · 住家 · 02 5550 0101",
		"電話 · 02 5550 0102 · 分機 12",
		"地址 · 1 Paper Street, Paper City, Testland",
		"建立日期 · —",
		"Paper Guild Keeper",
		"姓名相同",
	]);
	await expect(row(page, 1).locator("strong")).toHaveText(["可能對象 1 · Papertest Fiction"]);
});

interface Late {
	on: boolean;
	deliver: Array<() => void>;
	seen: Map<Element, boolean[]>;
}

test("a row that came near and left before the screen heard of it asks for no picture", async ({
	page,
	installation: _installation,
}) => {
	// A browser that is busy reports several changes of one element in one call. Stand in for that
	// at the observer: while `on`, the real reports are kept and then delivered together.
	await page.addInitScript(() => {
		const Real = window.IntersectionObserver;
		const late: Late = { on: false, deliver: [], seen: new Map() };
		Object.assign(window, { late });
		window.IntersectionObserver = class extends Real {
			constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
				let kept: IntersectionObserverEntry[] = [];
				super((entries, observer) => {
					if (!late.on) return callback(entries, observer);
					if (!kept.length)
						late.deliver.push(() => {
							const batch = kept;
							kept = [];
							callback(batch, observer);
						});
					kept.push(...entries);
					for (const { target, isIntersecting } of entries)
						late.seen.set(target, [...(late.seen.get(target) ?? []), isIntersecting]);
				}, options);
			}
		};
	});
	const asked: number[] = [];
	page.on("request", (r) => {
		const position = /\/rows\/(\d+)\/picture/.exec(r.url())?.[1];
		if (position) asked.push(Number(position));
	});
	await stage(
		page,
		Array.from({ length: 30 }, (_, i) => ({ ...picture, fn: `Fiction${i}`, timestamp: i })),
	);
	await loaded(row(page, 1));
	const late = () => (window as unknown as { late: Late }).late;
	await page.evaluate(`(${late})().on = true`);
	const seen = (n: number) =>
		page.evaluate((index) => {
			const article = document.querySelectorAll("main article")[index];
			const { seen } = (window as unknown as { late: Late }).late;
			for (const [target, values] of seen) if (article?.contains(target)) return values;
			return null;
		}, n - 1);
	await row(page, 30).evaluate((el) => el.scrollIntoView({ block: "center" }));
	await expect.poll(() => seen(30)).toEqual([true]);
	await row(page, 1).evaluate((el) => el.scrollIntoView({ block: "center" }));
	await expect.poll(() => seen(30)).toEqual([true, false]);
	await expect.poll(() => seen(1)).toEqual([false, true]);
	expect(asked).not.toContain(30);
	await page.evaluate(() => {
		const { late } = window as unknown as { late: Late };
		late.on = false;
		for (const deliver of late.deliver.splice(0)) deliver();
	});
	// The last report of each row counts: the first row is near and keeps its picture, the last
	// row is far away and asks for none.
	await page.waitForTimeout(1000);
	expect(asked).not.toContain(30);
	await expect(row(page, 30).locator("img")).toHaveCount(0);
	await loaded(row(page, 1));
});

for (const language of LANGUAGES) {
	test(`preview names the invalid category and imports after deselection in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const en = language === "en";
		await setUiLanguage(page, language);
		await page.goto(path);
		await pick(page).setInputFiles(
			await zip([
				{
					...picture,
					fn: "歐陽娜娜",
					lastName: "歐陽",
					firstName: "娜娜",
					categories: "R&D、---",
				},
			]),
		);
		const every = page.getByRole("checkbox", {
			name: en ? "Add every category as a tag" : "將所有分類加為標籤",
		});
		await every.check();
		await enter(page, button(page, en ? "Preview" : "預覽"));
		const warning = text(
			row(page, 1),
			en
				? "--- · This category cannot be used as a tag. Deselect it and preview again."
				: "--- · 這個分類無法作為標籤，請取消勾選後重新預覽。",
		);
		await expect(warning).toBeVisible();
		await fact(page, en ? "Blocked" : "無法匯入", 1);
		await expect(select(page, 1)).toHaveCount(0);
		await enter(page, row(page, 1).locator("summary"));
		const note = "— 名片快手 —\n姓氏：歐陽\n名字：娜娜";
		await expect(text(row(page, 1), note)).toBeVisible();
		await expectNoHorizontalOverflow(page);
		expect(await cards(api)).toEqual([]);
		const bad = page.getByRole("checkbox", { name: en ? "--- (1)" : "---（1 筆）", exact: true });
		await bad.press("Space");
		await expect(bad).not.toBeChecked();
		await enter(page, button(page, en ? "Preview again" : "重新預覽"));
		await expect(select(page, 1)).toBeVisible();
		await expect(warning).toHaveCount(0);
		await enter(page, button(page, en ? "Start import" : "開始匯入"));
		await enter(page, button(page.getByRole("dialog"), en ? "Confirm" : "確認"));
		await fact(page, en ? "Cards with a new contact" : "新增名片和聯絡人", 1);
		const card = await stored(api);
		expect(card.relationship.note).toBe(note);
		expect(card.draft.tags.map((tag) => tag.name)).toEqual(["R&D"]);
	});
}

test("a failed confirmation leaves the card waiting and the report links to it", async ({
	page,
	installation: { api, dataDir },
}) => {
	await stage(page, [{ ...picture, fn: "Paper New" }]);
	refuseWalletContacts(dataDir);
	await apply(page);
	await fact(page, "匯入失敗", 1);
	const list = await cards(api);
	expect(list).toHaveLength(1);
	const failure = page.locator("main p").filter({ hasText: "第 1 筆" });
	await expect(failure).toHaveText(
		"第 1 筆 · 已儲存名片草稿，未能確認聯絡人。請開啟草稿完成確認。若名片備註列有姓氏和名字，請在聯絡人資料中補上缺少的部分。",
	);
	await expect(page.getByRole("link", { name: "開啟第 1 筆的草稿", exact: true })).toHaveAttribute(
		"href",
		`/cards/${list[0]?.id}`,
	);
});

test("a staged backup that changed on disk fails its record and says why", async ({
	page,
	installation: { api, dataDir },
}) => {
	await stage(page, [{ ...picture, fn: "Paper New" }]);
	// The backup stores its pictures as they are, so one byte of the picture can be changed in place.
	const staged = (await readdir(dataDir)).find((entry) => entry.startsWith(".my-network-wallet-"));
	expect(staged).toBeDefined();
	const file = join(dataDir, staged ?? "", "upload");
	const bytes = await readFile(file);
	const at = bytes.indexOf("IDAT") + 6;
	expect(at).toBeGreaterThan(6);
	bytes[at] = (bytes[at] ?? 0) ^ 0xff;
	await writeFile(file, bytes);
	await apply(page);
	await fact(page, "匯入失敗", 1);
	const failure = page.locator("main ol li").filter({ hasText: "第 1 筆" });
	await expect(failure).toContainText("暫存的圖片已變更，請重新上傳檔案。");
	await expect(failure.getByRole("link")).toHaveCount(0);
	expect(await cards(api)).toHaveLength(0);
});

for (const language of LANGUAGES)
	test(`pages mixed failures and retries only unsaved rows in ${language}`, async ({
		page,
		installation: { api, dataDir },
	}) => {
		const en = language === "en";
		await setUiLanguage(page, language);
		await page.goto(path);
		await pick(page).setInputFiles(await zip(mixedWalletFailures(dataDir)));
		await enter(page, button(page, en ? "Preview" : "預覽"));
		const submit = button(page, en ? "Start import" : "開始匯入");
		const approve = button(page.getByRole("dialog"), en ? "Confirm" : "確認");
		await enter(page, submit);
		await enter(page, approve);
		const first = heading(
			page,
			en ? "Failed records 1–200 of 202" : "匯入失敗第 1–200 筆，共 202 筆",
		);
		await expect(first).toBeVisible();
		const failures = page.locator("main ol li");
		expect(await failures.count()).toBe(200);
		expect(await failures.getByRole("link").count()).toBe(0);
		await expect(failures.last()).toContainText(
			en ? "Record 200 · Nothing saved" : "第 200 筆 · 未儲存",
		);
		await expectNoHorizontalOverflow(page);
		const next = button(page, en ? "Next failed records" : "下一頁失敗紀錄");
		await enter(page, next);
		await expect(
			heading(page, en ? "Failed records 201–202 of 202" : "匯入失敗第 201–202 筆，共 202 筆"),
		).toBeFocused();
		expect(await failures.count()).toBe(2);
		expect(await next.count()).toBe(0);
		await expect(failures.first()).toContainText(en ? "Draft saved" : "已儲存名片草稿");
		await expect(failures.last()).toContainText(en ? "Draft saved" : "已儲存名片草稿");
		await expect(failures.last()).toContainText(en ? "card note" : "名片備註");
		const saved = await cards(api);
		expect(saved).toHaveLength(2);
		for (const card of saved) {
			expect(card.status).toBe("draft");
			await expect(
				(card.name.latin === "Refused Draft" ? failures.first() : failures.last()).getByRole(
					"link",
				),
			).toHaveAttribute("href", `/cards/${card.id}`);
		}
		await expectNoHorizontalOverflow(page);
		await enter(page, button(page, en ? "Previous failed records" : "上一頁失敗紀錄"));
		await expect(first).toBeFocused();
		const contacts = async () =>
			personListSchema.parse(await (await api.get("/api/people")).json()).items;
		const before = await contacts();
		expect(before).toHaveLength(1);
		allowWalletInserts(dataDir);
		await enter(page, button(page, en ? "Review unsaved records (200)" : "檢視未儲存的 200 筆"));
		await expect(page.getByRole("article")).toHaveCount(100);
		expect(await submit.isDisabled()).toBe(true);
		expect(await select(page, 1).locator("option:checked").innerText()).toBe(en ? "Skip" : "略過");
		expect(await page.getByRole("main").getByRole("radio").count()).toBe(0);
		await select(page, 1).selectOption("new");
		await enter(page, button(page, en ? "Load more" : "載入更多"));
		await expect(page.getByRole("article")).toHaveCount(200);
		await select(page, 200).selectOption("new");
		await enter(page, submit);
		await expect(page.getByRole("dialog")).toContainText(
			en ? "replace the previous report" : "取代上次的結果清單",
		);
		expect(await contacts()).toEqual(before);
		const request = page.waitForRequest(
			(r) => r.method() === "POST" && r.url().includes("/apply?"),
		);
		await enter(page, approve);
		expect((await request).postDataJSON()).toEqual({
			rest: "skip",
			retryRun: 1,
			decisions: [
				{ position: 1, action: "new" },
				{ position: 200, action: "new" },
			],
		});
		await fact(page, en ? "Failed" : "匯入失敗", 0);
		expect(await failures.count()).toBe(0);
		const after = await contacts();
		expect(after).toHaveLength(3);
		expect(after.map((c) => c.id)).toEqual(expect.arrayContaining(before.map((c) => c.id)));
		expect(await cards(api)).toHaveLength(2);
		await enter(page, button(page, en ? "Finish and remove the preview file" : "完成並移除預覽檔"));
		await expect(heading(page, en ? "Choose a backup file" : "選擇備份檔")).toBeVisible();
		expect(await current(api)).toBeNull();
	});

test("keeps other choices out of retry and rejects a retry already completed elsewhere", async ({
	page,
	installation: { api, dataDir },
}) => {
	const inputs = mixedWalletFailures(dataDir);
	await stage(page, [inputs.at(-1), inputs[0]]);
	await apply(page);
	await fact(page, "匯入失敗", 1);
	await button(page, "繼續檢視這份預覽").click();
	await select(page, 1).selectOption("new");
	await button(page, "回到匯入結果").click();
	await button(page, "檢視未儲存的 1 筆").click();
	await expect(page.getByRole("dialog").or(row(page, 1))).toBeVisible();
	expect(await page.getByRole("dialog").count()).toBe(1);
	await confirm(page);
	await expect(row(page, 1)).toBeVisible();
	expect(await page.getByRole("article").count()).toBe(1);
	expect(await start(page).isDisabled()).toBe(true);
	expect(await page.getByRole("switch").count()).toBe(0);
	expect(await page.getByRole("spinbutton").count()).toBe(0);
	expect(await page.getByRole("main").getByRole("radio").count()).toBe(0);
	expect(await select(page, 1).locator("option:checked").innerText()).toBe("略過");
	expect(await select(page, 1).locator("option[value=skip]").count()).toBe(0);
	expect(await page.getByRole("main").innerText()).toContain("未選擇的紀錄都會略過");
	await select(page, 1).selectOption("new");
	await start(page).click();
	await expect(page.getByRole("dialog")).toBeVisible();
	expect(await page.getByRole("dialog").innerText()).toContain("取代上次的結果清單");

	allowWalletInserts(dataDir);
	const file = await current(api);
	expect(file).not.toBeNull();
	const url = `/api/import/wallet/${file?.token}/apply?digest=${file?.digest}`;
	const other = await api.post(url, {
		data: { rest: "skip", retryRun: 1, decisions: [{ position: 2, action: "new" }] },
	});
	expect(other.status()).toBe(202);
	await expect.poll(async () => (await (await api.get(url)).json()).state).toBe("done");
	const reply = page.waitForResponse(
		(r) => r.request().method() === "POST" && r.url().endsWith(url),
	);
	await confirm(page);
	expect((await reply).status()).toBe(409);
	await expect(
		text(page, "匯入結果已更新，請檢視最新結果，再重新選擇要匯入的紀錄。"),
	).toBeVisible();
	await fact(page, "匯入失敗", 0);
	expect(await page.getByRole("article").count()).toBe(0);
	expect(personListSchema.parse(await (await api.get("/api/people")).json()).items).toHaveLength(2);
	await button(page, "繼續檢視這份預覽").click();
	await expect(page.getByRole("article")).toHaveCount(2);
	expect(await select(page, 2).inputValue()).toBe("");
});
