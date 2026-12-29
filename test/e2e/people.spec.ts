import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { cardSummarySchema, dashboardSchema, photoResultSchema } from "../../src/shared/api.ts";
import { confirmResultSchema } from "../../src/shared/confirm.ts";
import { editFromDetail } from "../../src/shared/edit.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { cardContact, draft, draftIdentity, relationship } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person, wangDaming } from "../helpers/people.ts";
import { withSqliteWriter } from "../helpers/sqlite.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
import { expectImagesLoaded, expectNoHorizontalOverflow } from "./support/layout.ts";

const address = "臺北市測試區星光路三段１２３號８樓";
const button = (root: Page | Locator, name: string) =>
	root.getByRole("button", { name, exact: true });
const pair = (root: Page | Locator, name: string) => root.getByRole("group", { name, exact: true });
const role = (page: Page, n: number) =>
	page.getByRole("region", { name: `身分 ${n}`, exact: true });
async function layout(page: Page) {
	await expectNoHorizontalOverflow(page);
	await expectImagesLoaded(page);
}
async function seed(installation: Installation, local: string, isSelf = false) {
	const response = await installation.api.post("/api/people", {
		data: {
			edit: person(
				{ local },
				{
					isSelf,
					identities: [
						identity({ local: "雲朵測試協會" }, [{ local: "會員" }], {
							organizationKind: "association",
						}),
					],
				},
			),
			baseUpdatedAt: null,
		},
	});
	expect(response.ok(), await response.text()).toBeTruthy();
	return personDetailSchema.parse(await response.json());
}

test("typing leaves unrelated role fields untouched and keeps the caret", async ({
	page,
	installation: { api },
}) => {
	const created = await api.post("/api/people", {
		data: { baseUpdatedAt: null, edit: wangDaming() },
	});
	expect(created.status()).toBe(201);
	await page.goto(`/people/${(await created.json()).id}/edit`);

	// React reads a controlled text input's value when reconciling the field. Count those
	// reads on untouched fields without adding instrumentation to the editor.
	function watchReads(field: Locator) {
		return field.evaluateHandle((input) => {
			const value = Object.getOwnPropertyDescriptor(input, "value");
			if (!value?.get) throw new Error("Expected a controlled input");
			const read = value.get;
			// Limit counting to input dispatch, since Playwright also reads values for traces.
			let typing = false;
			document.addEventListener(
				"input",
				() => {
					typing = true;
				},
				true,
			);
			document.addEventListener("input", () => {
				typing = false;
			});
			let reads = 0;
			Object.defineProperty(input, "value", {
				...value,
				get() {
					if (typing) reads++;
					return read.call(this);
				},
			});
			return () => reads;
		});
	}
	const department = (n: number) => pair(role(page, n), "部門").getByLabel("中文／原文");
	const first = await watchReads(department(1));
	const second = await watchReads(department(2));
	const personal = page
		.locator("section")
		.filter({ has: page.getByRole("heading", { name: "個人聯絡方式" }) });
	const mobile = await watchReads(personal.getByLabel("內容", { exact: true }));
	const nickname = page.getByLabel("暱稱");
	await nickname.pressSequentially("Ada");
	await expect(nickname).toBeFocused();
	await expect(nickname).toHaveValue("Ada");
	expect(await first.evaluate((reads) => reads())).toBe(0);
	expect(await second.evaluate((reads) => reads())).toBe(0);
	expect(await mobile.evaluate((reads) => reads())).toBe(0);

	const title = pair(role(page, 1), "職稱").first().getByLabel("中文／原文");
	await title.press("Home");
	await title.pressSequentially("AB");
	await expect(title).toBeFocused();
	await expect(title).toHaveValue("AB董事長");
	await expect(title).toHaveJSProperty("selectionStart", 2);
	expect(await second.evaluate((reads) => reads())).toBe(0);
});

test("Save follows blank titles and the title history limit while typing in English", async ({
	page,
	installation: { api },
}) => {
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	const titles = Array.from({ length: 50 }, (_, i) => ({ local: `Title ${i}` }));
	const edit = person({ local: "Ada" }, { identities: [identity({ local: "Shop" }, titles)] });
	const created = await api.post("/api/people", { data: { baseUpdatedAt: null, edit } });
	expect(created.status()).toBe(201);
	await page.goto(`/people/${(await created.json()).id}/edit`);
	const title = pair(page, "Title").first().getByLabel("Local script");
	const save = button(page, "Save");
	await expect(save).toBeEnabled();
	const original = await title.inputValue();
	await title.fill("");
	await expect(
		page.getByText("Fill in each title and contact detail or remove blank entries."),
	).toBeVisible();
	await expect(save).toBeDisabled();
	await title.press("A");
	const limit = page.getByText(/up to 50 titles including past titles/);
	await expect(limit).toBeVisible();
	await expect(save).toBeDisabled();
	await page.getByLabel("Nickname").fill("A");
	await expect(save).toBeDisabled();
	await title.fill(` ${original} `);
	await expect(limit).toHaveCount(0);
	await expect(save).toBeEnabled();
});

test("two bilingual roles, title history, digital cards and verbatim vCard address", async ({
	installation,
	page,
}) => {
	await page.goto("/people");
	await expect(page.getByText("尚無聯絡人")).toBeVisible();
	await button(page.getByRole("main"), "手動新增聯絡人").click();
	await pair(page, "姓名").getByLabel("中文／原文").fill("星光測試員");
	await pair(page, "姓名").getByLabel("英文／拉丁字母").fill("Starlight Test");
	await pair(role(page, 1), "組織").getByLabel("中文／原文").fill("測試星球公司");
	await pair(role(page, 1), "組織").getByLabel("英文／拉丁字母").fill("Sample Planet");
	await expect(role(page, 1).getByLabel("開始日期")).toHaveCount(0);
	await button(role(page, 1), "更多欄位").click();
	await role(page, 1).getByLabel("開始日期").fill("2021-04-10");
	await button(role(page, 1), "新增職稱").click();
	await pair(role(page, 1), "職稱").getByLabel("中文／原文").fill("設計師");
	await button(role(page, 1), "新增聯絡方式").click();
	await role(page, 1).getByLabel("聯絡類型").selectOption("address");
	await pair(role(page, 1), "地址").getByLabel("中文／原文").fill(address);
	await button(page, "新增身分").click();
	await pair(role(page, 2), "組織").getByLabel("中文／原文").fill("星雲測試基金會");
	await role(page, 2).getByLabel("組織類型").selectOption("foundation");
	await button(role(page, 2), "新增職稱").click();
	await pair(role(page, 2), "職稱").getByLabel("中文／原文").fill("理事");
	await layout(page);
	await button(page, "儲存").click();
	await expect(page.getByRole("link", { name: address })).toBeVisible();
	await page.goto("/people");
	const row = page.getByRole("button", { name: /星光測試員.*Starlight Test/ });
	await expect(row).toBeVisible();
	await layout(page);
	await row.click();
	const detail = page.getByRole("region", { name: "聯絡人詳情" });
	await expect(detail.getByRole("article")).toHaveCount(2);
	await expect(detail.getByText("星雲測試基金會")).toBeVisible();
	await expect(detail.getByText("Sample Planet")).toBeVisible();
	await expect(detail.getByRole("link", { name: address })).toHaveText(address);
	await layout(page);
	await button(page, "編輯聯絡人").click();
	await pair(role(page, 1), "職稱").getByLabel("中文／原文").fill("總設計師");
	await button(page, "儲存").click();
	await expect(detail.getByText("總設計師", { exact: true })).toBeVisible();
	await expect(detail.getByText("設計師", { exact: true })).toBeVisible();
	await expect(detail.getByText("過去")).toBeVisible();
	const vcard = page.waitForEvent("download");
	await page.getByRole("link", { name: "下載完整 vCard" }).click();
	expect((await readFile(await (await vcard).path(), "utf8")).replace(/\r?\n /g, "")).toContain(
		address,
	);
	await button(page, "數位名片").first().click();
	const dialog = page.getByRole("dialog");
	const preview = dialog.getByRole("img", { name: "數位名片預覽" });
	await expect(preview).toHaveAttribute("src", /card\.svg.*template=classic/);
	await dialog.getByLabel("版型").selectOption("modern");
	await expect(preview).toHaveAttribute("src", /template=modern/);
	await dialog.getByLabel("文字").selectOption("local");
	await expect(preview).toHaveAttribute("src", /script=local/);
	await dialog.getByLabel("主色", { exact: true }).fill("#123");
	await expect(dialog.getByRole("alert")).toBeVisible();
	await dialog.getByLabel("主色", { exact: true }).fill("#123456");
	await expect(preview).toHaveAttribute("src", /accent=%23123456/);
	await layout(page);
	const png = page.waitForEvent("download");
	await dialog.getByRole("link", { name: "下載 PNG" }).click();
	expect((await readFile(await (await png).path())).subarray(1, 4).toString()).toEqual("PNG");
	expect((await installation.api.get("/api/people")).ok()).toBeTruthy();
});

test("Cancel asks before discarding edits and leaves an untouched contact immediately", async ({
	installation,
	page,
}) => {
	const p = await seed(installation, "編輯測試員");
	const path = `/people/${p.id}`;
	await page.goto(`${path}/edit`);
	const nickname = page.getByLabel("暱稱");
	const cancel = button(page, "取消");
	const discard = page.getByRole("dialog", { name: "放棄尚未儲存的變更？", exact: true });
	await nickname.fill("我的輸入");
	await cancel.click();
	await expect(discard).toBeVisible();
	await button(discard, "取消").click();
	await expect(discard).toBeHidden();
	await expect(page).toHaveURL(`${path}/edit`);
	await expect(nickname).toHaveValue("我的輸入");

	await cancel.click();
	await button(discard, "確認").click();
	await expect(page).toHaveURL(path);
	await button(page, "編輯聯絡人").click();
	await expect(nickname).toHaveValue("");
	await cancel.click();
	await expect(discard).toBeHidden();
	await expect(page).toHaveURL(path);
});

test("title history follows the saved version reloaded after a conflict", async ({
	page,
	installation: { api },
}) => {
	const edit = person(
		{ latin: "Ada" },
		{ identities: [identity({ latin: "Shop" }, [{ latin: "Manager" }])] },
	);
	const created = await api.post("/api/people", { data: { baseUpdatedAt: null, edit } });
	expect(created.status()).toBe(201);
	const original = personDetailSchema.parse(await created.json());
	const path = `/people/${original.id}`;
	await page.goto(`${path}/edit`);
	const title = pair(role(page, 1), "職稱").first().getByLabel("英文／拉丁字母");
	await expect(title).toHaveValue("Manager");

	// Another device promotes Manager to Director, retaining the old title as past.
	const remote = editFromDetail(original);
	const job = remote.identities[0];
	const manager = job?.titles[0];
	if (!job || !manager) throw new Error("Expected a role with a current title");
	job.titles = [
		{ id: null, title: { local: "", latin: "Director" }, isCurrent: true },
		{ ...manager, isCurrent: false },
	];
	const updated = await api.put(`/api${path}`, {
		data: { baseUpdatedAt: original.updatedAt, edit: remote },
	});
	expect(updated.status(), await updated.text()).toBe(200);

	await page.getByLabel("暱稱").fill("Local");
	await button(page, "儲存").click();
	await expect(page.getByRole("alert")).toContainText("這筆資料已在其他地方變更");
	await button(page, "重新載入最新版本").click();
	await expect(title).toHaveValue("Director");
	await title.fill("VP");
	await button(page, "儲存").click();
	await expect(page).toHaveURL(path);
	const saved = personDetailSchema.parse(await (await api.get(`/api${path}`)).json());
	expect(saved.identities[0]?.titles).toMatchObject([
		{ title: { latin: "VP" }, isCurrent: true },
		{ title: { latin: "Director" }, isCurrent: false },
		{ title: { latin: "Manager" }, isCurrent: false },
	]);
});

test("a busy save keeps the draft for a manual retry", async ({ installation, page }) => {
	const p = await seed(installation, "儲存測試員");
	await page.goto(`/people/${p.id}/edit`);
	const nickname = page.getByLabel("暱稱");
	await nickname.fill("我的輸入");
	await withSqliteWriter(join(installation.dataDir, "my-network.db"), async () => {
		await button(page, "儲存").click();
		await expect(page.getByRole("alert")).toHaveText(
			"另一個「我的人脈」程序正在寫入資料庫，請稍後再試。",
		);
		await expect(nickname).toHaveValue("我的輸入");
		await expect(button(page, "重新載入最新版本")).toHaveCount(0);
		await layout(page);
	});
	await button(page, "儲存").click();
	await expect(page).toHaveURL(`/people/${p.id}`);
	const saved = await installation.api.get(`/api/people/${p.id}`);
	expect(personDetailSchema.parse(await saved.json()).nickname).toBe("我的輸入");
});

test("a stale contact keeps its typed nickname without recreating a deleted tag", async ({
	page,
	installation: { api },
}) => {
	const owner = personDetailSchema.parse(
		await (
			await api.post("/api/people", { data: { baseUpdatedAt: null, edit: wangDaming() } })
		).json(),
	);
	const tag = owner.tags.find((t) => t.name === "半導體");
	if (!tag) throw new Error("Expected industry tag");
	const path = `/people/${owner.id}`;
	await page.goto(`${path}/edit`);
	const nickname = page.getByLabel("暱稱");
	await nickname.fill("Local");
	expect((await api.delete(`/api/tags/${tag.id}`)).ok()).toBeTruthy();
	await button(page, "儲存").click();
	await expect(page.getByText(/這筆資料已在其他地方變更/)).toBeVisible();
	await expect(nickname).toHaveValue("Local");
	const saved = personDetailSchema.parse(await (await api.get(`/api${path}`)).json());
	expect(saved.tags.some((t) => t.name === tag.name)).toBe(false);
	expect(saved.nickname).toBe(owner.nickname);
});

test("a live edit never clobbers the local draft, tags and follow-up can be changed", async ({
	installation,
	page,
}) => {
	const p = await seed(installation, "衝突測試員");
	await page.goto(`/people/${p.id}/edit`);
	const nickname = page.getByLabel("暱稱");
	await nickname.fill("我的輸入");
	expect(
		(
			await installation.api.post(`/api/people/${p.id}/contacted`, { data: { date: "2020-01-01" } })
		).ok(),
	).toBeTruthy();
	await button(page, "儲存").click();
	await expect(page.getByText(/這筆資料已在其他地方變更/)).toBeVisible();
	await expect(page.getByText(/已變更的欄位.*上次聯絡/)).toBeVisible();
	await expect(nickname).toHaveValue("我的輸入");
	await button(page, "重新載入最新版本").click();
	await expect(nickname).toHaveValue("");
	await expect(page.getByLabel("上次聯絡")).toHaveValue("2020-01-01");
	await button(page, "取消").click();
	await button(page, "加入標籤").click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("標籤名稱").fill("測試組別");
	await button(dialog, "加入標籤").click();
	await button(page, "移除 測試組別").click();
	await button(dialog, "確認").click();
	await expect(button(page, "移除 測試組別")).toHaveCount(0);
	await button(page, "設定提醒").click();
	await dialog.getByLabel("下次聯絡日期").fill("2030-01-02");
	await dialog.getByLabel("下次聯絡事項").fill("寄送樣本");
	await button(dialog, "儲存").click();
	await expect(page.getByText("寄送樣本")).toBeVisible();
	const contacted = page.waitForResponse(
		(response) => response.url().endsWith("/contacted") && response.ok(),
	);
	await button(page, "今天聯絡過").click();
	const updated = personDetailSchema.parse(await (await contacted).json());
	expect(updated.lastContactedDate).not.toEqual("2020-01-01");
	expect(updated.nextFollowupDate).toBe("2030-01-02");
	expect(updated.tags).toHaveLength(0);
	await layout(page);
});

test("merging two records leaves a link and an undo action on the original URL", async ({
	installation,
	page,
}) => {
	const keep = await seed(installation, "合併甲測試員");
	const other = await seed(installation, "合併乙測試員");
	await page.goto(`/people/${keep.id}`);
	await button(page, "更多操作").click();
	await page.getByRole("menuitem", { name: "與其他聯絡人合併" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: /合併乙測試員/ }).click();
	await expect(dialog.getByText("合併甲測試員")).toBeVisible();
	await button(dialog, "確認合併").click();
	await expect(page).toHaveURL(`/people/${other.id}`);
	await expect(page.getByText(/已合併到/)).toBeVisible();
	await expect(page.getByRole("link", { name: "合併甲測試員" })).toHaveAttribute(
		"href",
		`/people/${keep.id}`,
	);
	const undo = page.waitForRequest(`**/people/${other.id}/unmerge`);
	await button(page, "取消合併").click();
	await button(dialog, "確認").click();
	expect((await undo).postDataJSON()).toEqual({ mergeId: expect.any(String) });
	await expect(page.getByRole("heading", { name: "合併乙測試員" })).toBeVisible();
});

test("owner creates a profile, previews and opens the digital card", async ({
	installation,
	page,
}) => {
	await page.goto("/me");
	await expect(button(page, "從名片建立")).toBeVisible();
	await layout(page);
	await button(page, "建立我的資料").click();
	await pair(page, "姓名").getByLabel("中文／原文").fill("測試擁有者");
	await pair(page, "組織").getByLabel("中文／原文").fill("測試室");
	await button(page, "儲存").click();
	await expect(page).toHaveURL("/me");
	await expect(page.getByRole("img", { name: "數位名片預覽" })).toBeVisible();
	await layout(page);
	await button(page, "數位名片").click();
	await expect(page.getByRole("dialog").getByRole("img")).toBeVisible();
	expect((await installation.api.get("/api/self/cards")).ok()).toBeTruthy();
});

test("the phone list remembers no implicit contact when the first row changes", async ({
	page,
	installation,
}, info) => {
	test.skip(info.project.name !== "phone");
	await seed(installation, "Beta");
	await page.goto("/people");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	const first = list.getByRole("listitem").first();
	await expect(first).toContainText("Beta");
	await seed(installation, "Alpha");
	await expect(first).toContainText("Alpha");
	await expect(list.locator('[aria-current="page"]')).toHaveCount(0);
	await expect(page.getByRole("region", { name: "聯絡人詳情" })).toHaveCount(0);

	// Only widening the same list reveals whether the phone silently pinned Beta.
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect(list.locator('[aria-current="page"]')).toContainText("Alpha");
});

function answerAssociationQuestion(installation: Installation) {
	installation.mock.control.enqueue({
		value: {
			isSearch: true,
			understood: "所有測試協會成員",
			organizationKinds: ["association"],
			keywords: [],
			tags: [],
			receivedFrom: "",
			receivedTo: "",
			contactedFrom: "",
			contactedTo: "",
			notContactedSince: "",
			followup: "any",
			face: "any",
			sort: "name",
		},
	});
}

async function askFromList(page: Page) {
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	await list.getByRole("switch", { name: "用一句話找人" }).click();
	const question = list.getByRole("searchbox", { name: "用一句話找人" });
	await question.fill("誰在協會");
	await button(list, "搜尋").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("一次付費請求");
	return button(dialog, "確認");
}

test("confirming after Back leaves People sends no AI request", async ({ page, installation }) => {
	const asks: string[] = [];
	page.on("request", (request) => {
		if (request.url().endsWith("/api/search/ask")) asks.push(request.url());
	});
	await page.goto("/cards");
	await page.locator('a[href="/people"]:visible').first().click();
	const confirm = await askFromList(page);
	await page.goBack();
	await expect(page).toHaveURL("/cards");
	await confirm.click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "名片", exact: true })).toBeVisible();
	expect(asks).toHaveLength(0);
	expect(installation.mock.control.requests).toHaveLength(0);
});

test("a late AI answer cannot navigate a reused People search", async ({ page, installation }) => {
	answerAssociationQuestion(installation);
	// Both paths match the same route. Unmounting SearchBar would drop its mutation callback.
	await page.goto("/people/");
	const confirm = await askFromList(page);
	const answer = await holdReply(page, "/search/ask", confirm);
	await page.locator('a[href="/people"]:visible').first().click();
	await expect(page).toHaveURL("/people");
	const question = page.getByRole("searchbox", { name: "用一句話找人" });
	await expect(question).toBeDisabled();
	answer.release();
	await expect(question).toBeEnabled();
	await expect(page).toHaveURL("/people");
	expect(installation.mock.control.requests).toHaveLength(1);
});

test("AI link asks once, shows filters, pages and navigates without rebilling", async ({
	installation,
	page,
}) => {
	await seed(installation, "雲朵測試甲");
	await seed(installation, "雲朵測試乙");
	answerAssociationQuestion(installation);
	await page.goto("/people?limit=1&ask=誰在協會");
	await expect(page.getByText(/一次付費請求/)).toBeVisible();
	expect(installation.mock.control.requests).toHaveLength(0);
	await button(page.getByRole("dialog"), "確認").click();
	await expect(page.getByText(/我理解.*所有測試協會成員/)).toBeVisible();
	await expect(page.getByRole("listitem")).toHaveCount(1);
	await button(page, "載入更多").click();
	await expect(page.getByRole("listitem")).toHaveCount(2);
	await button(page, "移除 協會").click();
	await expect(page).not.toHaveURL(/orgKinds/);
	await page.goBack();
	await expect(page).toHaveURL(/orgKinds=association/);
	await page.reload();
	await expect(button(page, "移除 協會")).toBeVisible();
	expect(installation.mock.control.requests).toHaveLength(1);
	await layout(page);
});

test("a Simplified query finds a Traditional name and preserves the spelling", async ({
	installation,
	page,
}) => {
	await seed(installation, "張偉");
	await seed(installation, "李明");
	await page.goto("/people");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	await expect(list.getByText("李明", { exact: true })).toBeVisible();
	await list.getByRole("searchbox").fill("张伟");
	await button(list, "搜尋").click();
	await expect(page).toHaveURL(/q=/);
	await expect(list.getByText("李明", { exact: true })).toHaveCount(0);
	await expect(list.getByText("張偉", { exact: true })).toBeVisible();
	await layout(page);
});

test("keyword search, filter chips, selection, bulk tagging and canceling a billed operation", async ({
	installation,
	page,
}, testInfo) => {
	const a = await seed(installation, "星團甲");
	const b = await seed(installation, "星團乙");
	await page.goto("/people");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	await list.getByRole("searchbox").fill("星團");
	await button(list, "搜尋").click();
	await expect(page).toHaveURL(/q=/);
	await button(list, "篩選").click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("協會", { exact: true }).check();
	await dialog.getByLabel("人臉").selectOption("without");
	await button(dialog, "套用篩選").click();
	await expect(button(list, "移除 協會")).toBeVisible();
	await button(list, "移除 無人臉").click();
	await expect(page).not.toHaveURL(/face=/);
	const one = list.getByRole("button", { name: /星團甲/ });
	if (testInfo.project.name === "phone") {
		await one.dispatchEvent("pointerdown", { pointerType: "touch" });
		await expect(list.getByText("已選取 1 人")).toBeVisible();
		await one.dispatchEvent("pointerup", { pointerType: "touch" });
	} else await list.getByRole("checkbox", { name: "選取 星團甲" }).check();
	await list.getByRole("checkbox", { name: "選取 星團乙" }).check();
	await expect(list.getByText("已選取 2 人")).toBeVisible();
	await button(list, "加入標籤").click();
	await dialog.getByLabel("標籤名稱").fill("群組測試");
	await button(dialog, "加入標籤").click();
	await expect(list.getByText("群組測試")).toHaveCount(2);
	await button(list, "AI 建議標籤").click();
	await expect(dialog.getByText(/每人一次付費請求.*2 人/)).toBeVisible();
	await button(dialog, "取消").click();
	expect(installation.mock.control.requests).toHaveLength(0);
	await button(list, "移除標籤").click();
	const tag = personDetailSchema.parse(
		await (await installation.api.get(`/api/people/${a.id}`)).json(),
	).tags[0];
	if (!tag) throw new Error("Missing tag");
	await dialog.getByLabel("選擇標籤").selectOption(tag.id);
	await button(dialog, "移除標籤").click();
	await button(dialog, "確認").click();
	await expect(list.getByText("群組測試")).toHaveCount(0);
	expect(
		personDetailSchema.parse(await (await installation.api.get(`/api/people/${b.id}`)).json()).tags,
	).toHaveLength(0);
	await layout(page);
});

async function selectContacts(list: Locator, phone: boolean, names: string[]) {
	if (phone) await button(list, "批次操作").click();
	for (const name of names) await list.getByRole("checkbox", { name: `選取 ${name}` }).check();
	await expect(list.getByText(`已選取 ${names.length} 人`)).toBeVisible();
}

async function downloadSelection(page: Page, list: Locator, label = "匯出所選聯絡人") {
	const download = page.waitForEvent("download");
	await button(list, label).click();
	const text = await readFile(await (await download).path(), "utf8");
	// The button stays busy until the export has settled, so any left-out notice is already shown.
	await expect(button(list, label)).toBeEnabled();
	return text;
}

test("exports only the selected archived contacts including my profile", async ({
	page,
	installation,
}, info) => {
	const first = await seed(installation, "星雲甲");
	const profile = await seed(installation, "星雲乙", true);
	const unselected = await seed(installation, "星雲丙");
	for (const { id } of [first, profile, unselected]) {
		expect((await installation.api.post(`/api/people/${id}/archive`)).ok()).toBeTruthy();
	}
	await seed(installation, "星雲丁");
	await page.goto("/people");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	const phone = info.project.name === "phone";
	await selectContacts(list, phone, ["星雲丁"]);
	await button(list, "篩選").click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("我的資料").selectOption("include");
	await dialog.getByLabel("已封存").check();
	await button(dialog, "套用篩選").click();
	await expect(button(list, "移除 已封存")).toBeVisible();
	await expect(button(list, "匯出所選聯絡人")).toHaveCount(0);
	await selectContacts(list, phone, ["星雲甲", "星雲乙"]);
	const text = await downloadSelection(page, list);
	expect(text.match(/BEGIN:VCARD/g)).toHaveLength(2);
	expect(text).toContain("星雲甲");
	expect(text).toContain("星雲乙");
	expect(text).not.toContain("星雲丙");
	expect(text).not.toContain("星雲丁");
	// A notice closes by itself within the assertion timeout, so count once after the export settled.
	expect(await page.getByText(/人未匯出/).count()).toBe(0);
	await layout(page);
});

test("reports contacts deleted after selection when the download finishes", async ({
	page,
	installation,
}, info) => {
	await seed(installation, "月光甲");
	const deleted = await seed(installation, "月光乙");
	await page.goto("/people");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	await selectContacts(list, info.project.name === "phone", ["月光甲", "月光乙"]);
	const removal = await installation.api.delete(`/api/people/${deleted.id}`, {
		data: { deleteCards: false },
	});
	expect(removal.ok()).toBeTruthy();
	const text = await downloadSelection(page, list);
	expect(text).toContain("月光甲");
	expect(text).not.toContain("月光乙");
	await expect(
		page.getByText("所選聯絡人中有 1 人未匯出（已刪除、已合併或不再符合篩選條件）。"),
	).toBeVisible();
	await layout(page);
});

test("reports both contacts in English when the entire selection stops matching", async ({
	page,
	installation,
}, info) => {
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	const contacts = [
		await seed(installation, "Orbit Alpha"),
		await seed(installation, "Orbit Beta"),
	];
	await page.goto("/people");
	const list = page.getByRole("region", { name: "Contacts", exact: true });
	if (info.project.name === "phone") await button(list, "Bulk actions").click();
	for (const contact of contacts) {
		await list.getByRole("checkbox", { name: `Select ${contact.name.local}` }).check();
	}
	for (const { id } of contacts) {
		expect((await installation.api.post(`/api/people/${id}/archive`)).ok()).toBeTruthy();
	}
	expect(await downloadSelection(page, list, "Export selection")).toBe("");
	await expect(
		page.getByText(
			"2 of the selected contacts were left out (deleted, merged or no longer matching).",
		),
	).toBeVisible();
	await layout(page);
});

test("cancel, take back an avatar face and confirm it again after reload", async ({
	installation,
	page,
}) => {
	const { api } = installation;
	const { faceState } = dashboardSchema.parse(await (await api.get("/api/dashboard")).json());
	test.skip(
		faceState === "off" || faceState === "missing",
		"The local face models are not installed",
	);
	expect(faceState).toBe("ready");
	const name = "照片測試員";
	const p = await seed(installation, name);
	const path = `/api/people/${p.id}`;
	const detail = async () => personDetailSchema.parse(await (await api.get(path)).json());
	const portrait = await readFile("test/fixtures/faces/amelia-earhart-1.jpg");
	const upload = async (id: string) => {
		const response = await api.post(`/api/people/${id}/photos`, {
			multipart: { photo: { name: "portrait.jpg", mimeType: "image/jpeg", buffer: portrait } },
		});
		return photoResultSchema.parse(await response.json()).photo;
	};
	await upload((await seed(installation, "肖像測試員")).id);
	const photo = await upload(p.id);
	const [face] = photo.faces;
	if (!face) throw new Error("Expected a portrait face");
	expect(face.personId).toBe(p.id);
	expect((await api.put(`${path}/avatar`, { data: { faceId: face.id } })).status()).toBe(204);
	await page.goto(`/people/${p.id}`);
	const photos = page.locator("#person-photos");
	const takeBack = button(photos, `不是 ${name}`);
	const confirmAgain = button(photos, `確認是 ${name}`);
	const avatar = photos.getByText("目前的大頭照");
	const automatic = button(photos, "自動選擇大頭照");
	const dialog = page.getByRole("dialog");
	await expect(automatic).toBeVisible();
	await page.context().setOffline(true);
	await expect(takeBack).toBeDisabled();
	await page.context().setOffline(false);
	await takeBack.click();
	await expect(dialog).toContainText("照片或名片會留在原處");
	await layout(page);
	await button(dialog, "取消").click();
	await expect(avatar).toBeVisible();
	await expect(confirmAgain).toHaveCount(0);
	expect(await detail()).toMatchObject({ avatarFaceId: face.id, faces: [face] });
	await takeBack.click();
	await button(dialog, "確認").click();
	const checkUnassigned = async () => {
		await expect(photos.getByRole("img", { name: "照片 1" })).toBeVisible();
		await expect(confirmAgain).toBeVisible();
		await expect(photos.getByText(`這是 ${name} 嗎？`)).toHaveCount(0);
		await expect(takeBack).toHaveCount(0);
		await expect(avatar).toHaveCount(0);
		await expect(automatic).toHaveCount(0);
		expect(await detail()).toMatchObject({
			avatarFaceId: null,
			faces: [],
			photos: [{ ...photo, faces: [{ ...face, personId: null }] }],
		});
		await layout(page);
	};
	await expect(photos.getByText("這是 肖像測試員 嗎？")).toBeVisible();
	await checkUnassigned();
	await page.reload();
	await checkUnassigned();
	await confirmAgain.click();
	await expect(takeBack).toBeVisible();
	await expect(avatar).toBeVisible();
	await expect(automatic).toHaveCount(0);
	await layout(page);

	await page.route(`**/api/faces/${face.id}/unassign`, (route) => route.abort(), { times: 1 });
	await takeBack.click();
	await button(dialog, "確認").click();
	await expect(photos.getByRole("alert")).toBeVisible();
	await expect(takeBack).toBeEnabled();
	await expect(avatar).toBeVisible();
});

test("upload and delete a photo, archive, restore and delete the contact", async ({
	installation,
	page,
}) => {
	const p = await seed(installation, "照片測試員");
	await page.goto(`/people/${p.id}`);
	await page
		.getByLabel("新增照片", { exact: true })
		.setInputFiles("test/fixtures/faces/amelia-earhart-1.jpg");
	const photo = page.getByRole("img", { name: "照片 1" });
	await expect(photo).toBeVisible();
	await layout(page);
	const current = personDetailSchema.parse(
		await (await installation.api.get(`/api/people/${p.id}`)).json(),
	);
	if (current.faces.some((face) => face.cropSha)) {
		await expect(page.getByText("目前的大頭照")).toBeVisible();
		await expect(button(page, "設為大頭照")).toHaveCount(0);
		await page
			.getByLabel("新增照片", { exact: true })
			.setInputFiles("test/fixtures/faces/amelia-earhart-2.jpg");
		await expect(page.getByRole("img", { name: "照片 2" })).toBeVisible();
		const choose = button(page, "設為大頭照");
		const crop = page.locator("#person-photos div").filter({ has: choose }).locator("> img");
		const src = await crop.evaluate((image: HTMLImageElement) => image.src);
		await page.route(src, (route) => route.abort());
		await page.reload();
		const placeholder = page.locator("#person-photos span[role=img]");
		await page.locator("#person-photos").scrollIntoViewIfNeeded();
		await expect(placeholder).toBeVisible();
		await expect(choose).toHaveCount(0);
		await page.unroute(src);
		await page.reload();
		await choose.click();
		await expect(button(page, "自動選擇大頭照")).toBeVisible();
		await button(page, "刪除照片").first().click();
		await button(page.getByRole("dialog"), "確認").click();
		await expect(button(page, "刪除照片")).toHaveCount(1);
	}
	await button(page, "刪除照片").click();
	const dialog = page.getByRole("dialog");
	await button(dialog, "確認").click();
	await expect(photo).toHaveCount(0);
	await button(page, "更多操作").click();
	await page.getByRole("menuitem", { name: "封存" }).click();
	await button(dialog, "確認").click();
	await expect(page.getByText("已封存", { exact: true })).toBeVisible();
	await button(page, "更多操作").click();
	await page.getByRole("menuitem", { name: "還原" }).click();
	await expect(page.getByText("已封存", { exact: true })).toHaveCount(0);
	await button(page, "更多操作").click();
	await page.getByRole("menuitem", { name: "永久刪除聯絡人" }).click();
	await dialog.getByLabel("也永久刪除名片與照片").check();
	await button(dialog, "永久刪除聯絡人").click();
	await expect(dialog).toHaveAccessibleDescription(/無法復原。名片與照片也會永久刪除。$/);
	await button(dialog, "確認").click();
	await expect(page).toHaveURL("/people");
	await expect(page.getByText("尚無聯絡人")).toBeVisible();
});

test("narrow phone and two-pane breakpoint handle long names, role removal and organization picker", async ({
	installation,
	page,
}, info) => {
	await page.setViewportSize({ width: info.project.name === "phone" ? 320 : 1024, height: 800 });
	const name = "NarrowScreenTest".repeat(10);
	const p = await seed(installation, name);
	await page.goto("/people");
	const row = page.getByRole("button", { name: new RegExp(name) });
	await expect(row).toBeVisible();
	await layout(page);
	await row.click();
	await expect(button(page, "編輯聯絡人")).toBeVisible();
	await layout(page);
	await button(page, "編輯聯絡人").click();
	await button(page, "新增身分").click();
	await button(role(page, 2), "搜尋現有組織").click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("searchbox").fill("雲朵");
	await dialog.getByRole("button", { name: /雲朵測試協會/ }).click();
	await expect(pair(role(page, 2), "組織").getByLabel("中文／原文")).toHaveValue("雲朵測試協會");
	await layout(page);
	await button(role(page, 2), "移除身分 2").click();
	await expect(dialog.getByText(/名片影像仍會保留/)).toBeVisible();
	await button(dialog, "移除").click();
	await expect(role(page, 2)).toHaveCount(0);
	await button(page, "儲存").click();
	await expect(page).toHaveURL(`/people/${p.id}`);
	await button(page, "數位名片").click();
	await expect(dialog.getByRole("img")).toBeVisible();
	await layout(page);
});

test("a manual AI fallback searches literally and tag suggestions stay in review", async ({
	installation,
	page,
}) => {
	const p = await seed(installation, "星光字詞");
	installation.mock.control.enqueue({
		value: {
			isSearch: false,
			understood: "無法理解",
			organizationKinds: [],
			keywords: [],
			tags: [],
			receivedFrom: "",
			receivedTo: "",
			contactedFrom: "",
			contactedTo: "",
			notContactedSince: "",
			followup: "any",
			face: "any",
			sort: "name",
		},
	});
	await page.goto("/people");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	await list.getByRole("switch", { name: "用一句話找人" }).click();
	await list.getByRole("searchbox").fill("星光字詞");
	await button(list, "搜尋").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText(/gemini.*付費請求/)).toBeVisible();
	await button(dialog, "確認").click();
	await expect(list.getByText(/已逐字搜尋/)).toBeVisible();
	await expect(button(list, "移除 星光字詞")).toBeVisible();
	await list.getByRole("listitem").getByRole("button").click();
	installation.mock.control.enqueue({
		value: { tags: [{ category: "region", name: "星雲地區" }] },
	});
	await button(page, "AI 建議標籤").click();
	await expect(dialog.getByText(/gemini.*每人一次付費請求/)).toBeVisible();
	await button(dialog, "確認").click();
	await expect(page.getByRole("link", { name: "查看待確認的標籤" })).toHaveAttribute(
		"href",
		/^\/review\?kind=tag_suggestion&id=.+/,
	);
	// The link opens the review list with that very question marked.
	await page.getByRole("link", { name: "查看待確認的標籤" }).click();
	await expect(page.locator("article[aria-current='true']")).toContainText("星雲地區");
	// Chinese sentences follow each other without a space after the full stop.
	await expect(page.locator("article[aria-current='true']")).toContainText(
		"已選 0 個。請至少選擇一個標籤。未勾選的建議會捨棄。",
	);
	await page.goBack();
	expect(
		personDetailSchema.parse(await (await installation.api.get(`/api/people/${p.id}`)).json()).tags,
	).toHaveLength(0);
	expect(installation.mock.control.requests).toHaveLength(2);
});

async function confirmedPerson(
	installation: Installation,
	extra: ReturnType<typeof draftIdentity>[] = [],
) {
	const name = "試驗人員";
	const organization = "名片試驗所";
	const upload = await installation.api.post("/api/cards", {
		multipart: {
			front: {
				name: "front.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: [name, organization] }),
			},
		},
	});
	expect(upload.ok(), await upload.text()).toBeTruthy();
	const card = cardSummarySchema.parse(await upload.json());
	const confirmed = await installation.api.post(`/api/cards/${card.id}/confirm`, {
		data: {
			draft: draft({ local: name }, [
				draftIdentity({ local: organization }, [{ local: "工程師" }], {
					contacts: [cardContact("address", address)],
				}),
				...extra,
			]),
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
			relationship: relationship({
				receivedDate: "2023-05-03",
				occasion: "測試交流會",
				introducerText: "測試介紹人",
			}),
		},
	});
	expect(confirmed.ok(), await confirmed.text()).toBeTruthy();
	const result = confirmResultSchema.parse(await confirmed.json());
	return { result, card };
}

test("a role menu previews a card and organization difference, merges and undoes after reload", async ({
	installation,
	page,
}) => {
	const { result, card } = await confirmedPerson(installation, [
		draftIdentity({ latin: "Card Lab" }, [{ latin: "Engineer" }]),
	]);
	const path = `/people/${result.personId}`;
	const original = personDetailSchema.parse(
		await (await installation.api.get(`/api${path}`)).json(),
	);
	const kept = original.identities.find((r) => r.organization?.name.latin === "Card Lab");
	if (!kept) throw new Error("Expected the second role");
	await page.goto(path);
	const detail = page.getByRole("region", { name: "聯絡人詳情" });
	const roles = detail.getByRole("article");
	await expect(roles).toHaveCount(2);
	await button(roles.filter({ hasText: "名片試驗所" }), "身分操作").click();
	await page.getByRole("menuitem", { name: "併入另一個身分…" }).click();
	const dialog = page.getByRole("dialog");
	await expect(button(dialog, "確認合併")).toBeDisabled();
	await dialog.getByLabel("要保留的身分").selectOption(kept.id);
	await expect(dialog.getByText(/組織不同.*Card Lab/)).toBeVisible();
	await expect(dialog.getByText("工程師 · 現任", { exact: true })).toBeVisible();
	await expect(dialog.getByText(new RegExp(address))).toBeVisible();
	await expect(dialog.getByText(/名片 1.*測試交流會/)).toBeVisible();
	await layout(page);
	await button(dialog, "確認合併").click();
	await expect(roles).toHaveCount(1);
	await expect(roles).toContainText("工程師");
	await expect(roles.getByRole("link", { name: /名片 1/ })).toHaveAttribute(
		"href",
		`/cards/${card.id}`,
	);
	await expect(detail.getByRole("link", { name: "合併組織" })).toHaveAttribute(
		"href",
		`/organizations/${kept.organization?.id}`,
	);
	await layout(page);
	await page.reload();
	const mergeId = new URL(page.url()).searchParams.get("mergeId");
	expect(mergeId).toBeTruthy();
	const undo = page.waitForRequest("**/identities/*/unmerge");
	await button(detail, "取消合併").click();
	await button(dialog, "確認").click();
	expect((await undo).postDataJSON()).toMatchObject({ mergeId });
	await expect(roles).toHaveCount(2);
	await expect(page).toHaveURL(path);
	await layout(page);
	expect(
		personDetailSchema.parse(await (await installation.api.get(`/api${path}`)).json()).identities,
	).toEqual(original.identities);
});

test("an English role preview refuses a stale confirmation", async ({ installation, page }) => {
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	const save = await installation.api.post("/api/people", {
		data: {
			edit: person(
				{ latin: "Jo Chen" },
				{
					identities: [
						identity({ latin: "Acorn" }, [{ latin: "Editor" }]),
						identity({ latin: "Acorn" }, [{ latin: "Publisher" }]),
					],
				},
			),
			baseUpdatedAt: null,
		},
	});
	const saved = personDetailSchema.parse(await save.json());
	const kept = saved.identities[1];
	if (!kept) throw new Error("Expected a second role");
	await page.goto(`/people/${saved.id}`);
	await button(page.getByRole("article").filter({ hasText: "Editor" }), "Role actions").click();
	await layout(page);
	await page.getByRole("menuitem", { name: "Merge into another role…" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Role to keep").selectOption(kept.id);
	await expect(dialog.getByText("Editor · Current", { exact: true })).toBeVisible();
	await expect(dialog.getByText(/organizations differ/)).toHaveCount(0);
	await layout(page);
	const changed = await installation.api.post(`/api/people/${saved.id}/contacted`, {
		data: { date: "2024-01-01" },
	});
	expect(changed.ok()).toBeTruthy();
	await button(dialog, "Confirm merge").click();
	await expect(dialog.getByRole("alert")).toContainText("The record changed");
	await expect(page.getByRole("article")).toHaveCount(2);
	await layout(page);
});

test("confirmed card links, address and relationship survive editing", async ({
	installation,
	page,
}) => {
	const { result, card } = await confirmedPerson(installation);
	await page.goto(`/people/${result.personId}`);
	const links = page.getByRole("link", { name: /名片 1/ });
	await expect(links).toHaveCount(2);
	await expect(links.first()).toHaveAttribute("href", `/cards/${card.id}`);
	await expect(page.getByText(/初次認識.*2023/)).toBeVisible();
	await expect(page.getByText(/介紹人.*測試介紹人/)).toBeVisible();
	await layout(page);
	await button(page, "編輯聯絡人").click();
	await page.getByLabel("暱稱").fill("星際");
	await button(page, "儲存").click();
	await expect(page.getByText("星際", { exact: true })).toBeVisible();
	await expect(page.getByRole("link", { name: address })).toBeVisible();
	await expect(links).toHaveCount(2);
	await layout(page);
});

test("AI search and tag suggestions explain the monthly quota", async ({ page, installation }) => {
	const p = await seed(installation, "星光字詞");
	const response = await installation.api.put("/api/settings/ai/limits", {
		data: { monthlyCalls: 0, monthlyTokens: null, warningPercent: 80, base: null },
	});
	expect(response.status()).toBe(200);
	await page.goto("/people");
	const list = page.getByRole("region", { name: "聯絡人", exact: true });
	await list.getByRole("switch", { name: "用一句話找人" }).click();
	await list.getByRole("searchbox").fill("星光字詞");
	await button(list, "搜尋").click();
	await button(page.getByRole("dialog"), "確認").click();
	await expect(list.getByText(/本月 AI 額度已用完/)).toBeVisible();
	await page.goto(`/people/${p.id}`);
	await button(page, "AI 建議標籤").click();
	await button(page.getByRole("dialog"), "確認").click();
	await expect(page.getByText(/本月 AI 額度已用完/)).toBeVisible();
	expect(installation.mock.control.requests).toHaveLength(0);
	await layout(page);
});

test("contact actions follow kind and status, copy printed values and keep keyboard focus", async ({
	page,
	context,
	installation,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	const fax = "02-2345-6780";
	const old = "0912-345-670";
	const mobile = "+886 912 345 678";
	const phone = "+886 2 2345 6789";
	const edit = person(
		{ latin: "Contact Test" },
		{
			identities: [
				identity({ latin: "Test Switchboard" }, [], {
					contacts: [contact("phone", phone, { extension: "042" })],
				}),
			],
			contacts: [
				contact("fax", fax, { label: "Studio" }),
				contact("mobile", old, { status: "retired", label: "Old SIM" }),
				contact("mobile", mobile),
				contact("email", "retired@example.test", { status: "retired" }),
				contact("website", "javascript:alert(42)"),
				contact("email", "data:text/plain,123"),
				contact("address", "file:///123"),
				contact("website", "http://example.test"),
			],
		},
	);
	const { api } = installation;
	const created = await api.post("/api/people", { data: { baseUpdatedAt: null, edit } });
	expect(created.status()).toBe(201);
	const saved = personDetailSchema.parse(await created.json());
	const path = `/people/${saved.id}`;
	const svg = async () =>
		(await api.get(`/api${path}/identities/${saved.identities[0]?.id}/card.svg`)).text();
	const preview = await svg();
	expect(preview).toContain("<svg");
	const vcard = async () => (await api.get(`/api${path}/contact.vcf`)).text();
	const before = await vcard();
	expect(before).toContain("BEGIN:VCARD");
	await page.goto(path);
	const row = (value: string) => page.locator("dd").filter({ hasText: value });
	const action = (value: string, name: string) =>
		row(value).getByRole("link", { name, exact: true });
	const copy = async (value: string) => {
		const control = button(row(value), "Copy");
		await expect(control).toBeFocused();
		await page.keyboard.press("Enter");
		await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(value);
		await expect(control).toBeFocused();
	};
	await expect(page.locator("dt").filter({ hasText: "Fax Studio" })).toBeVisible();
	await expect(page.locator("dt").filter({ hasText: "Old SIM" })).toContainText("No longer used");
	for (const value of [
		fax,
		old,
		"retired@example.test",
		"javascript:alert(42)",
		"data:text/plain,123",
	]) {
		await expect(row(value)).toBeVisible();
		await expect(row(value).getByRole("link")).toHaveCount(0);
	}
	await expect(row("file:///123").getByRole("link")).toHaveAttribute(
		"href",
		"https://www.google.com/maps/search/?api=1&query=file%3A%2F%2F%2F123",
	);
	await expect(page.getByRole("link", { name: "http://example.test" })).toHaveAttribute(
		"href",
		"http://example.test",
	);
	await expect(row(phone).getByText("Extension 042", { exact: true })).toHaveCount(1);
	await expect(row(mobile).getByText(mobile, { exact: true })).not.toHaveAttribute("title");
	const call = action(phone, "Call");
	const pause = action(phone, "Call, then dial extension 042 after a pause");
	await expect(call).toHaveAttribute("href", "tel:+886223456789;ext=042");
	await expect(pause).toHaveAttribute("href", "tel:+886223456789,042");
	await expect(row(phone).getByRole("link")).toHaveCount(2);
	await call.focus();
	await page.keyboard.press("Tab");
	await expect(pause).toBeFocused();
	await page.keyboard.press("Tab");
	await copy(phone);
	await expect(page.getByRole("status").filter({ hasText: "Copied" }).first()).toBeVisible();
	await button(row(fax), "Copy").focus();
	await copy(fax);
	await page.keyboard.press("Tab");
	await copy(old);
	await page.keyboard.press("Tab");
	await expect(action(mobile, "Call")).toBeFocused();
	await expect(action(mobile, "Call")).toHaveAttribute("href", "tel:+886912345678");
	await page.keyboard.press("Tab");
	await expect(action(mobile, "Message")).toBeFocused();
	await expect(action(mobile, "Message")).toHaveAttribute("href", "sms:+886912345678");
	await page.keyboard.press("Tab");
	await copy(mobile);
	await page.keyboard.press("Tab");
	await copy("retired@example.test");
	await layout(page);

	await page.goto("/settings?section=regionTitle");
	const toggle = page.getByRole("switch", {
		name: "Show phone numbers of my region in local form",
	});
	await expect(toggle).not.toBeChecked();
	await toggle.press("Space");
	await expect(toggle).toBeChecked();
	await button(page.getByRole("region", { name: "Language & region" }), "Save").click();
	await expect(page.getByText("Saved", { exact: true })).toBeVisible();
	await page.reload();
	await expect(toggle).toBeChecked();
	await layout(page);
	await page.goto(path);
	const local = "0912 345 678";
	await expect(row(local).getByText(local, { exact: true })).toHaveAttribute("title", mobile);
	await expect(action(local, "Call")).toHaveAttribute("href", "tel:+886912345678");
	await expect(action(local, "Message")).toHaveAttribute("href", "sms:+886912345678");
	await expect(row("02 2345 6789").getByRole("link").last()).toHaveAttribute(
		"href",
		"tel:+886223456789,042",
	);
	await button(row(local), "Copy").click();
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(mobile);
	await expect(row(fax)).toBeVisible();
	await expect(row(old)).toBeVisible();
	expect(await vcard()).toBe(before);
	expect(await svg()).toBe(preview);
	await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
	await button(row(local), "Copy").press("Enter");
	await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(mobile);
	await expect(page.getByText(/Copy the selected text manually/).first()).toBeVisible();
	await page.keyboard.press("Tab");
	await expect(row(local)).toBeVisible();
	await button(page, "Edit contact").click();
	await expect(page.locator(`input[value="${mobile}"]`)).toBeVisible();
	await expect(page.locator(`input[value="${phone}"]`)).toBeVisible();
	await expect(page.locator('input[value="042"]')).toBeVisible();
	expect(installation.mock.control.requests).toHaveLength(0);
});

test.describe("the number formatter is fetched on demand", () => {
	// A service worker would answer the page's requests for script files out of this test's reach.
	test.use({ serviceWorkers: "block" });

	test("numbers stay as printed while local display is off or its formatter cannot be fetched", async ({
		page,
		installation,
	}) => {
		await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
		const { api } = installation;
		const mobile = "+886 912 345 678";
		const created = await api.post("/api/people", {
			data: {
				baseUpdatedAt: null,
				edit: person({ latin: "Printed Number" }, { contacts: [contact("mobile", mobile)] }),
			},
		});
		expect(created.status()).toBe(201);
		const path = `/people/${personDetailSchema.parse(await created.json()).id}`;
		const fetched: string[] = [];
		let refuse = true;
		await page.route(/\/assets\/phone-format-[^/]*\.js$/, (route) => {
			fetched.push(route.request().url());
			return refuse ? route.abort() : route.continue();
		});
		const printed = page.locator("dd").filter({ hasText: mobile });
		const call = (row: typeof printed) => row.getByRole("link", { name: "Call", exact: true });

		await page.goto(path);
		await expect(call(printed)).toHaveAttribute("href", "tel:+886912345678");
		await page.waitForLoadState("networkidle");
		expect(fetched).toEqual([]);

		const preferences = { language: "en", defaultRegion: "TW", showLocalNumbers: true };
		expect(
			(await api.put("/api/settings/preferences", { data: { ...preferences, base: null } })).ok(),
		).toBeTruthy();
		await page.reload();
		await expect.poll(() => fetched.length).toBe(1);
		await page.waitForLoadState("networkidle");
		await expect(printed.getByText(mobile, { exact: true })).toBeVisible();
		await expect(call(printed)).toHaveAttribute("href", "tel:+886912345678");

		refuse = false;
		await page.reload();
		const local = page.locator("dd").filter({ hasText: "0912 345 678" });
		await expect(local.getByText("0912 345 678", { exact: true })).toHaveAttribute("title", mobile);
		await expect(call(local)).toHaveAttribute("href", "tel:+886912345678");
		expect(fetched).toHaveLength(2);
	});
});
