import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Page, Route } from "@playwright/test";
import { openSqlite } from "../../src/server/db/connect.ts";
import { CARD_JOBS } from "../../src/server/domain/card-queue.ts";
import { claimJob, enqueueJob } from "../../src/server/jobs/queue.ts";
import {
	cardDetailSchema,
	cardSummarySchema,
	dashboardSchema,
	photoResultSchema,
	tagListSchema,
} from "../../src/shared/api.ts";
import { confirmResultSchema, emptyRelationship } from "../../src/shared/confirm.ts";
import { editFromDetail, type PersonEdit } from "../../src/shared/edit.ts";
import { emptyDraft, emptyExtraction } from "../../src/shared/extraction.ts";
import { organizationDetailSchema, personDetailSchema } from "../../src/shared/model.ts";
import { cardContact, draftIdentity, draft as makeDraft } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { liveRecords, recordLiveRegions, setUiLanguage } from "./support/a11y.ts";
import { expect, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
import { expectImagesLoaded, expectNoHorizontalOverflow } from "./support/layout.ts";
import { REPO_ROOT, startE2EServer } from "./support/server.ts";

const noAI = test.extend({
	server: async ({ browserName: _browser }, use) => {
		const server = await startE2EServer({
			env: {
				MYNETWORK_AI_PROVIDER: "",
				MYNETWORK_FACE_MODELS: "off",
				MYNETWORK_AI_API_KEY: "",
				MYNETWORK_AI_MODEL: "",
				MYNETWORK_AI_BASE_URL: "",
			},
		});
		try {
			await use(server);
		} finally {
			await server.stop();
		}
	},
});
async function layout(page: Page) {
	await expectNoHorizontalOverflow(page);
	await expectImagesLoaded(page);
}
async function add(api: APIRequestContext, edit: PersonEdit) {
	const response = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
	expect(response.status(), await response.text()).toBe(201);
	return personDetailSchema.parse(await response.json());
}
async function load(api: APIRequestContext, id: string) {
	return personDetailSchema.parse(await (await api.get(`/api/people/${id}`)).json());
}
async function dashboard(api: APIRequestContext) {
	return dashboardSchema.parse(await (await api.get("/api/dashboard")).json());
}
async function organization(api: APIRequestContext, local: string, kind = "company") {
	return organizationDetailSchema.parse(
		await (
			await api.post("/api/organizations", {
				data: { name: { local, latin: "" }, kind, note: "", website: "", baseUpdatedAt: null },
			})
		).json(),
	);
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const accept = async (page: Page, name = "確認") =>
	page.getByRole("dialog").getByRole("button", { name, exact: true }).click();
const clear = async (page: Page) => expect(page.getByText("沒有待確認的項目")).toBeVisible();

noAI("fresh dashboard offers capture and explains manual entry", async ({ page, installation }) => {
	expect((await dashboard(installation.api)).aiConfigured).toBe(false);
	await page.goto("/");
	await expect(page.getByRole("link", { name: /尚未設定 AI 供應商/ })).toHaveAttribute(
		"href",
		"/settings",
	);
	const capture = page.getByRole("main").getByRole("button", { name: "新增名片" });
	await expect(capture).toBeVisible();
	await layout(page);
	await capture.click();
	await expect(page).toHaveURL(/\/capture$/);
	await page.goto("/search");
	await expect(page.getByRole("link", { name: /已關閉人臉辨識/ })).toHaveAttribute(
		"href",
		"/settings",
	);
	await expect(button(page, "上傳照片")).toHaveCount(0);
	await layout(page);
});

test("today's follow-up and its note clear in one write, preserving roles", async ({
	page,
	installation: { api },
}) => {
	const { today } = await dashboard(api);
	const entry = await add(
		api,
		person(
			{ local: "測試追蹤甲" },
			{
				nextFollowupDate: today,
				nextFollowupNote: "確認研討會日期",
				identities: [identity({ local: "測試追蹤組織" }, [{ local: "秘書" }])],
			},
		),
	);
	await page.goto("/");
	await expect(page.getByRole("link", { name: /測試追蹤甲.*確認研討會日期/ })).toBeVisible();
	await layout(page);
	const writes: string[] = [];
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (path.startsWith(`/api/people/${entry.id}`) && request.method() !== "GET")
			writes.push(`${request.method()} ${path}`);
	});
	await button(page, "今天聯絡過").click();
	await expect(button(page, "今天聯絡過")).toHaveCount(0);
	expect(await load(api, entry.id)).toMatchObject({
		nextFollowupDate: null,
		nextFollowupNote: "",
		lastContactedDate: today,
		identities: [{ id: entry.identities[0]?.id }],
	});
	expect(writes).toEqual([`POST /api/people/${entry.id}/contacted`]);
});

async function seedPair(api: APIRequestContext) {
	const contacts = [contact("email", "pair@example.test")];
	const first = await add(api, person({ local: "測試甲", latin: "Test Alpha" }, { contacts }));
	const second = await add(api, person({ local: "測試乙", latin: "Test Beta" }, { contacts }));
	return { first, second };
}

async function duplicates(api: APIRequestContext) {
	const pair = await seedPair(api);
	expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
	await expect.poll(async () => (await dashboard(api)).review.total).toBe(1);
	return pair;
}

for (const language of ["zh-TW", "en"]) {
	test(`a detached second contact does not leave a disabled pair in ${language}`, async ({
		page,
		installation,
	}) => {
		const { api } = installation;
		await add(api, person({ latin: "Ana Green" }));
		const upload = await api.post("/api/cards", {
			multipart: {
				front: { name: "front.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
			},
		});
		const card = cardSummarySchema.parse(await upload.json());
		const confirmed = await api.post(`/api/cards/${card.id}/confirm`, {
			data: {
				draft: makeDraft({ latin: "Ana Green" }, []),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				faceIds: [],
				relationship: emptyRelationship(),
			},
		});
		const result = confirmResultSchema.parse(await confirmed.json());
		expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
		await expect.poll(async () => (await dashboard(api)).review.byKind.duplicate_person).toBe(1);
		await page.addInitScript(
			(value) => localStorage.setItem("my-network.language", value),
			language,
		);
		await page.goto("/review?kind=duplicate_person");
		const article = page.getByRole("article");
		await expect(article.locator(`a[href="/people/${result.personId}"]`)).toBeVisible();
		const detached = await api.post(`/api/cards/${card.id}/detach`, {
			data: { removeAdded: true },
		});
		expect(await detached.json()).toMatchObject({
			personId: result.personId,
			personRemoved: true,
		});
		await page.reload();
		await expect(
			page.getByText(language === "en" ? "Nothing to review" : "沒有待確認的項目"),
		).toBeVisible();
		await expect(article).toHaveCount(0);
	});

	test(`Review scans contacts and shows the new pair without a reload in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		await seedPair(api);
		await page.addInitScript(
			(value) => localStorage.setItem("my-network.language", value),
			language,
		);
		await page.goto("/review");
		const en = language === "en";
		const finishTime = en
			? / · [A-Z][a-z]{2} \d{1,2}, \d{4} \d{2}:\d{2} Asia\/Taipei$/
			: /（\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2} Asia\/Taipei）$/;
		const result = (message: string) =>
			page.getByText(new RegExp(`^${message}${finishTime.source}`));
		await expect(page.getByText(en ? "Nothing to review" : "沒有待確認的項目")).toBeVisible();
		const start = button(
			page,
			en ? "Scan all contacts for duplicates" : "掃描所有聯絡人，找出可能重複的人",
		);
		await layout(page);
		await start.click();
		await expect(
			result(en ? "Scan complete · New questions: 1" : "掃描完成，新增 1 個問題"),
		).toBeVisible();
		await expect(page.getByText("pair@example.test")).toHaveCount(2);
		await layout(page);
		await start.click();
		await expect(
			result(
				en ? "Scan complete · No new duplicate questions" : "掃描完成，沒有新的重複聯絡人問題",
			),
		).toBeVisible();
		await expect(page.getByRole("article")).toHaveCount(1);
	});
}

test("Review rejoins and cancels a running duplicate scan", async ({
	page,
	installation: { api, dataDir },
}) => {
	await seedPair(api);
	// Hold a real claim in this process so the browser need not race a two-person scan.
	const store = openSqlite(join(dataDir, "my-network.db"));
	const at = new Date(Date.now() + 60_000).toISOString();
	const kind = CARD_JOBS.duplicates;
	try {
		const { id } = await enqueueJob(store.db, at, {
			kind,
			dedupeKey: kind,
			payload: { scanned: 0, total: 2, opened: 0 },
		});
		const claim = await claimJob(store, at, { workerId: "review", leaseMs: 60_000, kinds: [kind] });
		expect(claim?.id).toBe(id);
		await page.goto("/review");
		await expect(page.getByText("已掃描 0／2 位聯絡人，新增 0 個問題")).toBeVisible();
		await layout(page);
		await button(page, "取消").click();
		await expect(page.getByText("已取消掃描，保留 0 個新增的問題")).toBeVisible();
		expect(await (await api.get("/api/people/duplicates/scan")).json()).toMatchObject({
			id,
			state: "cancelled",
		});
		await layout(page);
	} finally {
		await store.close();
	}
});

test("review badge, dashboard filter and rejecting a duplicate", async ({
	page,
	installation: { api },
}, info) => {
	const { first, second } = await duplicates(api);
	await page.goto("/");
	await expect(page.getByRole("link", { name: /可能是同一人/ })).toBeVisible();
	if (info.project.name === "phone") await button(page, "更多 有待確認的項目").click();
	const nav = page.getByRole("link", { name: /待確認/ });
	await expect(nav).toHaveText(/待確認\s*1/);
	if (info.project.name === "phone") await page.keyboard.press("Escape");
	await page.getByRole("link", { name: /可能是同一人/ }).click();
	await expect(page.getByRole("combobox", { name: "問題類別" })).toHaveValue("duplicate_person");
	await expect(page.getByText("pair@example.test")).toHaveCount(2);
	await layout(page);
	const answer = page.waitForRequest("**/api/review/*/answer");
	await button(page, "不是同一人").click();
	await accept(page);
	expect((await answer).postDataJSON()).toEqual({
		action: "different",
		personIds: [first.id, second.id],
	});
	await clear(page);
	expect((await dashboard(api)).review.total).toBe(0);
});

test("Review dismisses only the pair shown", async ({ page, installation: { api } }) => {
	const { first, second } = await duplicates(api);
	await page.goto("/review");
	const answer = page.waitForRequest("**/api/review/*/answer");
	await button(page, "略過並關閉").click();
	await accept(page);
	expect((await answer).postDataJSON()).toEqual({
		action: "dismiss",
		personIds: [first.id, second.id],
	});
	await clear(page);
});

test("review merges a pair, the merged id resolves to the kept contact and undo restores it", async ({
	page,
	installation: { api },
}) => {
	const { first, second } = await duplicates(api);
	await page.goto("/review");
	const answer = page.waitForRequest("**/api/review/*/answer");
	await button(page, "合併").click();
	await accept(page, "合併");
	expect((await answer).postDataJSON()).toEqual({
		action: "merge",
		keepPersonId: first.id,
		personIds: [first.id, second.id],
	});
	await clear(page);
	expect((await load(api, second.id)).id).toBe(first.id);
	const merged = page.getByRole("link", { name: "已合併" });
	await expect(merged).toHaveAttribute("href", `/people/${second.id}`);
	// The person page is registered by the contacts area in the integrated client.
	if (await page.getByRole("navigation").getByRole("link", { name: "聯絡人" }).count()) {
		await merged.click();
		await expect(page.getByRole("main").getByText(/合併/).first()).toBeVisible();
		await layout(page);
	}
	const undo = page.waitForRequest(`**/people/${second.id}/unmerge`);
	await button(page, "復原合併").first().click();
	expect((await undo).postDataJSON()).toEqual({ mergeId: expect.any(String) });
	await expect.poll(async () => (await load(api, second.id)).id).toBe(second.id);
});

for (const language of ["zh-TW", "en"]) {
	test(`an old review toast cannot undo a later merge of the same pair in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const { first, second } = await duplicates(api);
		const en = language === "en";
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto("/review");
		await button(page, en ? "Merge" : "合併").click();
		await accept(page, en ? "Merge" : "合併");
		const undo = button(page, en ? "Undo merge" : "復原合併");
		await expect(undo).toBeVisible();
		const { mergeId } = await load(api, second.id);
		expect(mergeId).toBeTruthy();
		const path = `/api/people/${second.id}/unmerge`;
		expect((await api.post(path, { data: { mergeId } })).ok()).toBeTruthy();
		expect(
			(await api.post(`/api/people/${first.id}/merge`, { data: { mergedId: second.id } })).ok(),
		).toBeTruthy();
		const replay = page.waitForResponse(`**${path}`);
		await undo.click();
		expect((await replay).status()).toBe(409);
		await expect(
			page.getByText(
				en
					? "This undo belongs to a different merge. Reload the contact."
					: "這個復原按鈕對應的是另一次合併。請重新載入聯絡人。",
			),
		).toBeVisible();
		await layout(page);
		expect((await load(api, second.id)).id).toBe(first.id);
	});
}
test("only checked suggestions are attached", async ({ page, installation: { api, mock } }) => {
	const entry = await add(
		api,
		person(
			{ local: "測試建議甲" },
			{ identities: [identity({ local: "測試研發社" }, [{ local: "工程師" }])] },
		),
	);
	mock.control.enqueue({
		value: {
			tags: [
				{ category: "industry", name: "光電" },
				{ category: "function", name: "研發" },
			],
		},
	});
	const response = await api.post(`/api/people/${entry.id}/tag-suggestions`);
	expect(response.ok(), await response.text()).toBe(true);
	await page.goto("/tags");
	await expect(page.getByText("排隊中 0 · 失敗 0")).toBeVisible();
	await page.getByRole("link", { name: "待你確認 1 ›" }).click();
	await page.getByRole("checkbox", { name: "光電" }).check();
	await layout(page);
	await button(page, "加入勾選的標籤").click();
	await accept(page);
	await clear(page);
	expect((await load(api, entry.id)).tags).toMatchObject([{ name: "光電", source: "ai" }]);
});

test("organization filter, roles, stale edit recovery and rename", async ({
	page,
	installation: { api },
}) => {
	const org = await organization(api, "測試學會", "association");
	await organization(api, "測試工廠");
	for (const isCurrent of [true, false]) {
		await add(
			api,
			person(
				{ local: isCurrent ? "現任甲" : "過去乙" },
				{
					identities: [
						identity(org.name, [{ local: isCurrent ? "會長" : "顧問" }], {
							organizationId: org.id,
							isCurrent,
						}),
					],
				},
			),
		);
	}
	await page.goto("/organizations");
	await expect(page.getByRole("link", { name: /測試工廠/ })).toBeVisible();
	await page.getByRole("combobox", { name: "組織類型" }).selectOption("association");
	await expect(page.getByRole("link", { name: /測試工廠/ })).toHaveCount(0);
	await expect(page.getByRole("link", { name: /測試學會/ })).toBeVisible();
	await layout(page);
	await page.getByRole("link", { name: /測試學會/ }).click();
	await expect(page.getByRole("heading", { name: "現任" })).toBeVisible();
	await expect(page.getByRole("heading", { name: "過去" })).toBeVisible();
	await expect(page.getByRole("link", { name: /現任甲.*會長/ })).toBeVisible();
	await expect(page.getByRole("link", { name: /過去乙.*顧問/ })).toBeVisible();
	await layout(page);
	await button(page, "編輯").click();
	const field = page.getByRole("textbox", { name: "中文／原文" });
	await field.fill("新測試學會");
	expect(
		(
			await api.put(`/api/organizations/${org.id}`, {
				data: { ...org, note: "外部編輯", baseUpdatedAt: null },
			})
		).ok(),
	).toBe(true);
	await button(page, "儲存").click();
	await expect(page.getByRole("alert")).toBeVisible();
	await expect(field).toHaveValue("新測試學會");
	await button(page, "重新載入最新資料").click();
	await accept(page, "重新載入最新資料");
	await expect(page.getByText("外部編輯")).toBeVisible();
	await button(page, "編輯").click();
	await field.fill("新測試學會");
	await button(page, "儲存").click();
	await expect(page.getByText("新測試學會")).toBeVisible();
});

test("organization undo explains a later merge and a missing role", async ({
	page,
	installation: { api },
}) => {
	const first = await organization(api, "第一組織");
	const middle = await organization(api, "第二組織");
	const last = await organization(api, "第三組織");
	const member = await add(
		api,
		person({ latin: "Pat" }, { identities: [identity(first.name, [])] }),
	);
	for (const [kept, source] of [
		[middle, first],
		[last, middle],
	] as const) {
		expect(
			(
				await api.post(`/api/organizations/${kept.id}/merge`, { data: { mergedId: source.id } })
			).ok(),
		).toBe(true);
	}
	await page.goto(`/organizations/${first.id}`);
	await button(page, "復原合併").click();
	await expect(page.getByText(/請先復原後一次合併/)).toBeVisible();
	await layout(page);
	const current = await load(api, member.id);
	expect(
		(
			await api.put(`/api/people/${member.id}`, {
				data: { edit: person(current.name), baseUpdatedAt: current.updatedAt },
			})
		).ok(),
	).toBe(true);
	await page.goto(`/organizations/${middle.id}`);
	await button(page, "復原合併").click();
	await expect(page.getByText(/身分已刪除或改隸其他組織/)).toBeVisible();
	await layout(page);
});

test("a late organization merge stays on People and links to the kept organization", async ({
	page,
	installation: { api },
}) => {
	const kept = await organization(api, "第一組織");
	await organization(api, "第二組織");
	const path = `/organizations/${kept.id}`;
	await page.goto(path);
	await button(page, "合併組織").click();
	await page.getByRole("button", { name: /第二組織/ }).click();
	const merge = await holdReply(
		page,
		`${path}/merge`,
		page.getByRole("dialog").getByRole("button", { name: "合併", exact: true }),
	);
	await page.locator('a[href="/people"]:visible').first().click();
	await expect(page.getByRole("searchbox")).toBeVisible();
	merge.release();
	const link = page.getByRole("status").getByRole("link", { name: "查看儲存結果" });
	await expect(link).toHaveAttribute("href", path);
	await expect(page).toHaveURL("/people");
});

test("create, merge, undo and delete an empty organization", async ({
	page,
	installation: { api },
}) => {
	await organization(api, "第二組織");
	await page.goto("/organizations");
	await button(page, "新增組織").click();
	await page.getByRole("textbox", { name: "中文／原文" }).fill("第一組織");
	await button(page, "儲存").click();
	await button(page, "合併組織").click();
	await page.getByRole("button", { name: /第二組織/ }).click();
	await accept(page, "合併");
	await expect(page.getByText(/這個組織已合併至/)).toBeVisible();
	await layout(page);
	const undo = page.waitForRequest("**/organizations/*/unmerge");
	await button(page, "復原合併").click();
	expect((await undo).postDataJSON()).toEqual({ mergeId: expect.any(String) });
	await expect(page.getByText("第二組織")).toBeVisible();
	await button(page, "刪除").click();
	await accept(page, "刪除");
	await expect(page.getByRole("link", { name: /第一組織/ })).toBeVisible();
	await expect(page.getByRole("link", { name: /第二組織/ })).toHaveCount(0);
});

test("create, rename, recategorize, merge and delete tags", async ({
	page,
	installation: { api },
}) => {
	const entry = await add(
		api,
		person(
			{ local: "測試標籤甲" },
			{ tags: [{ name: "舊組別", category: "custom", source: "user" }] },
		),
	);
	await page.goto("/tags");
	await button(page, "新增標籤").click();
	const field = page.getByRole("textbox", { name: /標籤名稱/ });
	await field.fill("新組別");
	await button(page, "儲存").click();
	await button(page, "編輯「新組別」").click();
	await field.fill("設計");
	await page.getByRole("combobox", { name: "分類" }).selectOption("function");
	await button(page, "儲存").click();
	await expect(button(page, "編輯「設計」")).toBeVisible();
	await layout(page);
	const kept = tagListSchema
		.parse(await (await api.get("/api/tags")).json())
		.items.find((tag) => tag.name === "設計");
	if (!kept) throw new Error("Missing renamed tag");
	await expect(page.getByRole("link", { name: /設計/ })).toHaveAttribute(
		"href",
		`/people?tagIds=${kept.id}`,
	);
	await button(page, "編輯「舊組別」").click();
	await page.getByRole("combobox", { name: "要保留的標籤" }).selectOption(kept.id);
	await button(page, "合併標籤").click();
	await expect(page.getByRole("dialog")).toContainText("1 位聯絡人");
	await accept(page, "合併");
	await expect(button(page, "編輯「舊組別」")).toHaveCount(0);
	expect((await load(api, entry.id)).tags).toMatchObject([{ id: kept.id, name: "設計" }]);
	await button(page, "編輯「設計」").click();
	await button(page, "刪除").click();
	await expect(page.getByRole("dialog")).toContainText("1 位聯絡人");
	await accept(page, "刪除");
	await expect(button(page, "編輯「設計」")).toHaveCount(0);
	expect((await load(api, entry.id)).tags).toEqual([]);
});

test("keyword and billed search handoff, organization matches and removable history", async ({
	page,
	installation: { api },
}) => {
	await organization(api, "測試工廠");
	await page.goto("/search");
	await page.getByRole("searchbox", { name: "關鍵字" }).fill("测试");
	await expect(page.getByRole("link", { name: /測試工廠/ })).toBeVisible();
	await layout(page);
	await button(page, "搜尋聯絡人").click();
	await expect(page).toHaveURL(/\/people\?q=/);
	expect(new URL(page.url()).searchParams.get("q")).toBe("测试");
	await page.goto("/search");
	await button(page, "移除 测试").click();
	await expect(page.getByText("最近搜尋")).toHaveCount(0);
	await page.getByRole("textbox", { name: "用一句話找人" }).fill("測試工廠有誰");
	await button(page, "詢問 AI").click();
	await expect(page.getByRole("dialog")).toContainText("gemini");
	await accept(page, "詢問 AI");
	await expect(page).toHaveURL(/\/people\?ask=/);
	expect(new URL(page.url()).searchParams.get("ask")).toBe("測試工廠有誰");
});

test("a failed preview clears when the owner chooses another face photo", async ({
	page,
	installation: { api },
}) => {
	const state = (await dashboard(api)).faceState;
	test.skip(state === "off" || state === "missing", "The local face models are not installed");
	await page.goto("/search");
	const picker = page.locator("input[capture]");
	const preview = page.getByRole("img", { name: "比對照片" });
	await picker.setInputFiles("test/fixtures/faces/sun-yat-sen-1.jpg");
	// Only the browser preview failed. The server can still recognize the photo.
	await preview.dispatchEvent("error");
	const error = page.getByText("瀏覽器無法顯示照片，請選擇其他檔案。");
	await expect(error).toBeVisible();
	await picker.setInputFiles("test/fixtures/faces/sun-yat-sen-2.jpg");
	await expect(error).toBeHidden();
	await expect(preview).toBeVisible();
	await preview.evaluate((image: HTMLImageElement) => image.decode());
	await expect(page.getByRole("heading", { name: "人臉 1" })).toBeVisible();
});

test("find an assigned face with a different portrait", async ({ page, installation: { api } }) => {
	const state = (await dashboard(api)).faceState;
	test.skip(state === "off" || state === "missing", "The local face models are not installed");
	expect(state).toBe("ready");
	const entry = await add(api, person({ local: "測試肖像甲" }));
	const portrait = (n: number) => join(REPO_ROOT, "test/fixtures/faces", `sun-yat-sen-${n}.jpg`);
	const uploaded = await api.post(`/api/people/${entry.id}/photos`, {
		multipart: {
			photo: { name: "photo.jpg", mimeType: "image/jpeg", buffer: await readFile(portrait(1)) },
		},
	});
	const face = photoResultSchema.parse(await uploaded.json()).photo.faces[0];
	if (!face) throw new Error("No face detected on fixture");
	expect(
		(await api.post(`/api/faces/${face.id}/assign`, { data: { personId: entry.id } })).status(),
	).toBe(204);
	await page.goto("/search");
	const chooser = page.waitForEvent("filechooser");
	await button(page, "上傳照片").click();
	await (await chooser).setFiles(portrait(2));
	await expect(page.getByRole("heading", { name: "人臉 1" })).toBeVisible();
	await expect(page.getByRole("link", { name: /測試肖像甲/ })).toHaveAttribute(
		"href",
		`/people/${entry.id}`,
	);
	await layout(page);
	const group = await readFile(join(REPO_ROOT, "test/fixtures/faces/group-1.jpg"));
	const uploadGroup = async () =>
		photoResultSchema.parse(
			await (
				await api.post(`/api/people/${entry.id}/photos`, {
					multipart: { photo: { name: "group.jpg", mimeType: "image/jpeg", buffer: group } },
				})
			).json(),
		).photo;
	const first = await uploadGroup();
	const chosen = first.faces[0];
	if (!chosen || first.faces.length < 2) throw new Error("Expected group portrait");
	expect(
		(await api.post(`/api/faces/${chosen.id}/assign`, { data: { personId: entry.id } })).status(),
	).toBe(204);
	const second = await uploadGroup();
	await page.goto("/review?kind=face_match");
	await expect(page.getByRole("img", { name: "照片中的人臉" }).first()).toBeVisible();
	await layout(page);
	await button(page, "是").first().click();
	await accept(page, "是");
	await expect
		.poll(async () =>
			(await load(api, entry.id)).faces.some((item) => item.personPhotoId === second.id),
		)
		.toBe(true);
});

test("card thumbnail, uncertain field correction and confirmation", async ({
	page,
	installation: { api, mock },
}) => {
	const extraction = emptyExtraction();
	extraction.person.name.local = "測式甲";
	extraction.uncertain = [{ path: "person.name.local", reason: "字跡模糊" }];
	mock.control.enqueue({ value: extraction });
	const upload = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "card.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: ["測試甲"] }),
			},
		},
	});
	const { id } = cardSummarySchema.parse(await upload.json());
	await expect
		.poll(
			async () =>
				cardDetailSchema.parse(await (await api.get(`/api/cards/${id}`)).json()).extractionStatus,
		)
		.toBe("done");
	await page.goto("/");
	await expect(page.getByRole("img", { name: "名片影像" })).toBeVisible();
	await layout(page);
	const draft = emptyDraft();
	draft.person.name = extraction.person.name;
	draft.uncertain = extraction.uncertain;
	const saved = confirmResultSchema.parse(
		await (
			await api.post(`/api/cards/${id}/confirm`, {
				data: {
					draft,
					relationship: emptyRelationship(),
					isSelf: false,
					personId: null,
					baseUpdatedAt: null,
					faceIds: [],
				},
			})
		).json(),
	);
	await expect(page.getByRole("link", { name: /待確認的欄位/ })).toBeVisible();
	await page.getByRole("link", { name: /待確認的欄位/ }).click();
	await expect(page.getByText("字跡模糊")).toBeVisible();
	await button(page, "修改內容").click();
	await page.getByRole("textbox", { name: /更正後的值/ }).fill("測試甲");
	await button(page, "儲存").click();
	await expect(page.getByRole("link", { name: /測試甲/ })).toBeVisible();
	await expect(page.getByText("更正後的值 · 測試甲")).toBeVisible();
	await layout(page);
	await button(page, "內容正確").click();
	await clear(page);
	expect((await load(api, saved.personId)).name.local).toBe("測試甲");
});

test("card duplicates lead to confirmation and newer titles replace old ones", async ({
	page,
	installation: { api, mock },
}) => {
	const email = "newer@example.test";
	const entry = await add(
		api,
		person(
			{ local: "測試職稱甲" },
			{
				identities: [identity({ local: "測試職稱組織" }, [{ local: "組長" }])],
				contacts: [contact("email", email)],
			},
		),
	);
	const role = entry.identities[0];
	if (!role?.organization) throw new Error("Expected role");
	const block = draftIdentity(role.organization.name, [{ local: "部長" }], {
		identityId: role.id,
		organizationId: role.organization.id,
	});
	const draft = makeDraft(entry.name, [block], { sharedContacts: [cardContact("email", email)] });
	mock.control.enqueue({
		value: {
			...emptyExtraction(),
			person: draft.person,
			identities: draft.identities,
			sharedContacts: draft.sharedContacts,
		},
	});
	const upload = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "role.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: ["測試職稱甲", "測試職稱組織 部長"] }),
			},
		},
	});
	const { id } = cardSummarySchema.parse(await upload.json());
	await expect.poll(async () => (await dashboard(api)).review.byKind.duplicate_person).toBe(1);
	await page.goto("/review?kind=duplicate_person");
	await expect(page.getByRole("link", { name: "開啟名片並選擇聯絡人" })).toHaveAttribute(
		"href",
		`/cards/${id}`,
	);
	await layout(page);
	const response = await api.post(`/api/cards/${id}/confirm`, {
		data: {
			draft,
			relationship: emptyRelationship(),
			isSelf: false,
			personId: entry.id,
			baseUpdatedAt: entry.updatedAt,
			faceIds: [],
		},
	});
	expect(response.ok(), await response.text()).toBe(true);
	await page.goto("/review?kind=title_history");
	await expect(page.getByText("組長", { exact: true })).toBeVisible();
	await expect(page.getByText("部長", { exact: true })).toBeVisible();
	await layout(page);
	await button(page, "名片較新").click();
	await accept(page);
	await clear(page);
	const titles = (await load(api, entry.id)).identities[0]?.titles;
	expect(titles?.find((item) => item.title.local === "組長")?.isCurrent).toBe(false);
	expect(titles?.find((item) => item.title.local === "部長")?.isCurrent).toBe(true);
});

async function confirmTitleQuestion(api: APIRequestContext, titles: string[]) {
	const company = { local: "星河公司" };
	const role = identity(company, [{ local: "組長" }], {
		department: { local: "業務部", latin: "" },
	});
	const entry = await add(api, person({ local: "王小明" }, { identities: [role] }));
	const [saved] = entry.identities;
	if (!saved) throw new Error("Expected role");
	const upload = await api.post("/api/cards", {
		multipart: {
			front: { name: "front.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
		},
	});
	const card = cardSummarySchema.parse(await upload.json());
	const printed = draftIdentity(
		company,
		titles.map((local) => ({ local })),
		{
			identityId: saved.id,
			department: { local: "行銷部", latin: "" },
		},
	);
	const confirmed = await api.post(`/api/cards/${card.id}/confirm`, {
		data: {
			draft: makeDraft(entry.name, [printed]),
			relationship: emptyRelationship(),
			personId: entry.id,
			baseUpdatedAt: entry.updatedAt,
			isSelf: false,
			faceIds: [],
		},
	});
	expect(confirmed.ok(), await confirmed.text()).toBe(true);
	return entry;
}

test("Review refreshes the comparison after another tab edits a role and accepts the second answer", async ({
	page,
	context,
	installation: { api },
}) => {
	const entry = await confirmTitleQuestion(api, ["部長"]);
	// Only the refused answer can trigger a reload in this tab.
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.goto("/review?kind=title_history");
	const article = page.getByRole("article");
	const value = (text: string) => article.getByText(text, { exact: true });
	await expect(value("組長")).toBeVisible();
	await expect(value("業務部")).toBeVisible();

	const other = await context.newPage();
	await other.goto(`/people/${entry.id}/edit`);
	await other.locator('input[value="業務部"]').fill("研究部");
	await other.locator('input[value="組長"]').fill("總經理");
	const saving = other.waitForResponse(
		(res) => res.request().method() === "PUT" && res.url().endsWith(`/api/people/${entry.id}`),
	);
	await button(other, "儲存").click();
	expect((await saving).status()).toBe(200);
	await other.close();

	const decide = async () => {
		await button(page, "名片較新").click();
		const pending = page.waitForResponse("**/api/review/*/answer");
		await accept(page);
		return pending;
	};
	await expect(value("組長")).toBeVisible();
	const refused = await decide();
	expect(refused.status()).toBe(409);
	await expect(page.getByText("資料已有變更，請先核對最新版本再試。")).toBeVisible();
	for (const text of ["研究部", "總經理", "行銷部", "部長"])
		await expect(value(text)).toBeVisible();
	await expect(value("組長")).toHaveCount(0);
	await expect(value("業務部")).toHaveCount(0);
	await layout(page);
	const retried = await decide();
	expect(retried.status()).toBe(200);
	expect(retried.request().postDataJSON().revision).not.toBe(
		refused.request().postDataJSON().revision,
	);
	await clear(page);
	const after = (await load(api, entry.id)).identities[0];
	expect(after?.department.local).toBe("行銷部");
	expect(after?.titles.find((t) => t.title.local === "總經理")?.isCurrent).toBe(false);
	expect(after?.titles.find((t) => t.title.local === "部長")?.isCurrent).toBe(true);
});

test("Review labels every unchanged title on both sides in both languages", async ({
	page,
	installation: { api },
}) => {
	const entry = await confirmTitleQuestion(api, ["部長", "經理"]);
	const detail = await load(api, entry.id);
	const edit = editFromDetail(detail);
	const [role] = edit.identities;
	if (!role) throw new Error("Expected confirmed role");
	for (const row of role.titles) {
		if (row.title.local === "部長") row.title.local = "主任";
		if (row.title.local === "經理") row.title.local = "主管";
	}
	const saved = await api.put(`/api/people/${entry.id}`, {
		data: { edit, baseUpdatedAt: detail.updatedAt },
	});
	expect(saved.ok(), await saved.text()).toBe(true);
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.goto("/review?kind=title_history");
	const article = page.getByRole("article");
	for (const note of ["回答後仍維持原狀。", "Your answer leaves this title unchanged."]) {
		if (note.startsWith("Your")) {
			await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
			await page.reload();
		}
		await expect(article.getByText(note, { exact: true })).toHaveCount(4);
		for (const name of ["部長", "經理", "主任", "主管"]) {
			const row = article.getByText(name, { exact: true }).locator("../..");
			await expect(row.getByText(note, { exact: true })).toBeVisible();
		}
		await layout(page);
	}
	// The next comparison drops the first two rows. Reusing an empty key can
	// leave the first protected row on screen after React reconciles the list.
	const current = await load(api, entry.id);
	const updated = editFromDetail(current);
	for (const row of updated.identities[0]?.titles ?? []) {
		if (row.title.local !== "主管") row.isCurrent = false;
	}
	const changed = await api.put(`/api/people/${entry.id}`, {
		data: { edit: updated, baseUpdatedAt: current.updatedAt },
	});
	expect(changed.ok(), await changed.text()).toBe(true);
	await button(page, "Card is newer").click();
	const refused = page.waitForResponse("**/api/review/*/answer");
	await accept(page, "Confirm");
	expect((await refused).status()).toBe(409);
	await expect(article.getByText("主任", { exact: true })).toHaveCount(0);
	await expect(article.getByText("Your answer leaves this title unchanged.")).toHaveCount(3);
	await button(page, "Card is newer").click();
	await accept(page, "Confirm");
	await expect(page.getByText("Nothing to review")).toBeVisible();
	const after = (await load(api, entry.id)).identities[0];
	expect(after?.titles.filter((row) => row.isCurrent).map((row) => row.title.local)).toEqual([
		"主管",
	]);
});

test("Review removes an erased tag question and keeps the conflict notice without events", async ({
	page,
	installation: { api, mock },
}) => {
	const entry = await add(
		api,
		person(
			{ latin: "Ana Green" },
			{
				identities: [identity({ latin: "North Studio" }, [{ latin: "Engineer" }])],
			},
		),
	);
	mock.control.enqueue({ value: { tags: [{ name: "Ceramics", category: "industry" }] } });
	expect((await api.post(`/api/people/${entry.id}/tag-suggestions`)).ok()).toBe(true);
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.goto("/review");
	await page.getByRole("checkbox", { name: "Ceramics" }).check();
	expect((await api.delete(`/api/people/${entry.id}`, { data: { deleteCards: false } })).ok()).toBe(
		true,
	);
	const pending = page.waitForResponse("**/api/review/*/answer");
	await button(page, "加入勾選的標籤").click();
	expect((await pending).status()).toBe(409);
	await clear(page);
	await expect(page.getByText("資料已有變更，請先核對最新版本再試。")).toBeVisible();
	await expect(page.getByRole("checkbox", { name: "Ceramics" })).toHaveCount(0);
});

test("failed tag suggestions show the cause and can be cleared", async ({
	page,
	installation: { api, mock },
}) => {
	const entry = await add(
		api,
		person(
			{ local: "測試失敗甲" },
			{ identities: [identity({ local: "測試工坊" }, [{ local: "技師" }])] },
		),
	);
	mock.control.enqueue({ status: 401 });
	expect((await api.post("/api/tags/suggestions", { data: { personIds: [entry.id] } })).ok()).toBe(
		true,
	);
	await page.goto("/tags");
	await expect(button(page, "清除失敗紀錄")).toBeVisible({ timeout: 20000 });
	await expect(
		page
			.getByRole("link")
			.filter({ hasText: /401|API|provider/i })
			.first(),
	).toBeVisible();
	await layout(page);
	await button(page, "清除失敗紀錄").click();
	await accept(page, "清除失敗紀錄");
	await expect(page.getByText(/失敗 0/)).toBeVisible();
});

test("narrow English layout, paging and offline controls", async ({
	page,
	installation: { api },
}) => {
	await page.setViewportSize({ width: 320, height: 780 });
	for (let i = 0; i < 21; i++) await organization(api, `Narrow organization ${i}`);
	await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
	await page.goto("/organizations");
	await expect(page.getByRole("link", { name: /Narrow organization/ })).toHaveCount(20);
	await button(page, "Load more").click();
	await expect(page.getByRole("link", { name: /Narrow organization/ })).toHaveCount(21);
	await layout(page);
	await page.goto("/search");
	const keyword = page.getByRole("searchbox", { name: "Keywords" });
	await keyword.fill("Narrow");
	await expect(page.getByRole("link", { name: /Narrow organization/ }).first()).toBeVisible();
	await layout(page);
	await page.context().setOffline(true);
	await expect(button(page, "Search contacts")).toBeDisabled();
	await page.context().setOffline(false);
	await expect(button(page, "Search contacts")).toBeEnabled();
});

test("a failed reading is retried only after the billing confirmation", async ({
	page,
	installation: { api, mock },
}) => {
	mock.control.enqueue({ status: 401 }, { value: emptyExtraction() });
	const upload = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "card.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: ["測試重試甲"] }),
			},
		},
	});
	expect(upload.status()).toBe(201);
	await expect.poll(async () => (await dashboard(api)).drafts.unread.failed).toBe(1);
	await page.goto("/");
	const read = button(page, "讀取所有未讀及失敗的名片");
	await read.click();
	await expect(page.getByRole("dialog")).toContainText("gemini");
	await accept(page, "取消");
	expect(mock.control.requests).toHaveLength(1);
	await read.click();
	await accept(page, "讀取所有未讀及失敗的名片");
	await expect(read).toHaveCount(0);
	await expect.poll(() => mock.control.requests.length).toBe(2);
	await layout(page);
});

test("organization undo explains why the keeper needs a name", async ({
	page,
	installation: { api },
}) => {
	const source = await add(
		api,
		person({ latin: "Pat" }, { identities: [identity({ latin: "Alpha" }, [])] }),
	);
	const id = source.identities[0]?.organization?.id;
	const kept = await organization(api, "乙方");
	const path = `/api/organizations/${kept.id}`;
	expect((await api.post(`${path}/merge`, { data: { mergedId: id } })).ok()).toBe(true);
	const current = organizationDetailSchema.parse(await (await api.get(path)).json());
	expect(
		(
			await api.put(path, {
				data: {
					name: { local: "", latin: "Alpha" },
					kind: "company",
					website: "",
					note: "",
					baseUpdatedAt: current.updatedAt,
				},
			})
		).ok(),
	).toBe(true);
	await page.goto(`/organizations/${id}`);
	await button(page, "復原合併").click();
	await expect(page.getByText(/復原後保留的組織會沒有名稱/)).toBeVisible();
	await layout(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await button(page, "Undo merge").click();
	await expect(page.getByText(/without a name/)).toBeVisible();
	await layout(page);
});

test("a retry started without focus on Reload latest leaves focus where the owner put it", async ({
	page,
	installation: { api },
}) => {
	const { first } = await duplicates(api);
	await page.clock.install();
	await page.route(`**/api/people/${first.id}`, () => {});
	await page.goto("/review?kind=duplicate_person");
	const article = page.getByRole("article");
	await expect(article.getByRole("status")).toHaveText("聯絡人詳情 · 載入中…");
	await page.clock.fastForward(120_000);
	const retry = article.getByRole("button", { name: "重新載入最新資料", exact: true });
	await expect(retry).toBeVisible();
	const filter = page.getByRole("combobox");
	await filter.focus();
	// Assistive technology can activate a control without focusing it.
	await retry.evaluate((node: HTMLButtonElement) => node.click());
	await expect(retry).toHaveCount(0);
	await expect(filter).toBeFocused();
});

for (const language of ["en", "zh-TW"] as const) {
	const en = language === "en";
	const merge = en ? "Merge" : "合併";
	const different = en ? "Different people" : "不是同一人";
	const dismiss = en ? "Dismiss" : "略過並關閉";
	const reload = en ? "Reload latest" : "重新載入最新資料";
	const loading = en ? "Contact details · Loading…" : "聯絡人詳情 · 載入中…";

	test(`Review announces a pending pair once and lets the owner retry a stalled contact in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const { first, second } = await duplicates(api);
		await setUiLanguage(page, language);
		await recordLiveRegions(page);
		await page.clock.install();
		// Let Review mount, then freeze time before it receives the pair.
		await page.route(
			"**/api/review?*",
			async (route) => {
				await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
				await route.continue();
			},
			{ times: 1 },
		);
		await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
		const path = `/api/people/${second.id}`;
		const reads: Route[] = [];
		await page.route(`**${path}`, (route) => {
			reads.push(route);
		});
		await page.goto("/review?kind=duplicate_person");
		const article = page.getByRole("article");
		const actions = [merge, different, dismiss].map((name) =>
			article.getByRole("button", { name, exact: true }),
		);
		const retry = article.getByRole("button", { name: reload, exact: true });
		const status = article.getByRole("status");
		const heading = article.getByRole("heading", { level: 2 });
		// Flush query notifications without advancing the pair's clock.
		await expect
			.poll(async () => {
				await page.clock.runFor(0);
				return article.locator(`a[href="/people/${first.id}"]`).isVisible();
			})
			.toBe(true);
		await expect.poll(() => reads.length).toBe(1);
		await expect(status).toHaveText(loading);
		await expect(retry).toHaveCount(0);
		for (const action of actions) await expect(action).toBeDisabled();
		await page.clock.fastForward(119_999);
		await expect(status).toHaveText(loading);
		await expect(retry).toHaveCount(0);
		await page.clock.runFor(1);
		await expect(status).toHaveText(
			en
				? "Contact details are taking longer than usual. You can wait or reload."
				: "載入聯絡人資料的時間比平常久。你可以繼續等候或重新載入。",
		);
		expect((await liveRecords(page)).filter((record) => record.text === loading)).toMatchObject([
			{ kind: "changed", role: "status" },
		]);
		await expect(retry).toBeVisible();
		await page.clock.resume();
		await expect(article.locator(".animate-pulse[aria-hidden=true]")).toHaveCount(1);
		for (const action of actions) await expect(action).toBeDisabled();
		await layout(page);

		// Keep the original reply until the retry has shown the edited contact.
		const [stalled] = reads;
		if (!stalled) throw new Error("Missing initial contact request");
		const original = await stalled.fetch();
		const edit = person({ latin: "Updated Beta" }, { contacts: second.contacts });
		const saved = await api.put(path, { data: { edit, baseUpdatedAt: second.updatedAt } });
		expect(saved.ok(), await saved.text()).toBeTruthy();
		await retry.click();
		await expect.poll(() => reads.length).toBe(2);
		await expect(heading).not.toBeFocused();
		await expect(status).toHaveText(loading);
		await expect(retry).toHaveCount(0);
		for (const action of actions) await expect(action).toBeDisabled();
		// A second wait also offers recovery, but the fresh read can still finish on its own.
		await page.clock.fastForward(120_000);
		await expect(retry).toBeVisible();
		await reads[1]?.continue();
		const link = article.locator(`a[href="/people/${second.id}"]`);
		await expect(link).toContainText("Updated Beta");
		await stalled.fulfill({ response: original });
		await expect.poll(() => stalled.request().failure()?.errorText).toContain("ERR_ABORTED");
		await expect(link).toContainText("Updated Beta");
		await expect(status).toHaveCount(0);
		await expect(retry).toHaveCount(0);
		for (const action of actions) await expect(action).toBeEnabled();
		await expect(heading).not.toBeFocused();
	});

	test(`Review keeps keyboard focus in the question while retrying a stalled pair in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const { first, second } = await duplicates(api);
		await setUiLanguage(page, language);
		await recordLiveRegions(page);
		await page.clock.install();
		const reads: Route[] = [];
		for (const person of [first, second])
			await page.route(`**/api/people/${person.id}`, (route) => {
				reads.push(route);
			});
		await page.goto("/review?kind=duplicate_person");
		const article = page.getByRole("article");
		const status = article.getByRole("status");
		const heading = article.getByRole("heading", { level: 2 });
		await expect.poll(() => reads.length).toBe(2);
		await expect(status).toHaveText(loading);
		await page.clock.fastForward(60_000);
		await reads[0]?.continue();
		await expect(article.locator('a[href^="/people/"]')).toBeVisible();
		await page.clock.fastForward(60_000);
		const retry = button(page, reload);
		await expect(retry).toBeVisible();
		expect((await liveRecords(page)).filter((record) => record.text === loading)).toHaveLength(1);

		await retry.press("Enter");
		await expect.poll(() => reads.length).toBe(4);
		await expect(status).toHaveText(loading);
		expect((await liveRecords(page)).filter((record) => record.text === loading)).toHaveLength(2);
		await expect(heading).toBeFocused();
		await reads[2]?.continue();
		await reads[3]?.continue();
		await expect(button(page, different)).toBeEnabled();
		await expect(status).toHaveCount(0);
		await expect(heading).toBeFocused();
	});

	test(`Review disables Merge, Different and Dismiss until both details match after a redirect and undo in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const { first, second } = await duplicates(api);
		const keeper = await add(api, person({ latin: "Cal" }));
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));

		// Hold the refresh until another client undoes the merge while Cal is still visible.
		let release!: () => void;
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		let loadSecond!: () => void;
		const compare = new Promise<void>((resolve) => {
			loadSecond = resolve;
		});
		const reads = { list: 0, first: 0, second: 0 };
		let mergeId: string | undefined;
		await page.route("**/api/review?*", async (route) => {
			if (++reads.list > 1) await wait;
			await route.continue();
		});
		await page.route(`**/api/people/${first.id}`, async (route) => {
			if (++reads.first > 1) await wait;
			await route.continue();
		});
		await page.route(`**/api/people/${second.id}`, async (route) => {
			if (++reads.second === 1) {
				await compare;
				const result = await api.post(`/api/people/${keeper.id}/merge`, {
					data: { mergedId: second.id },
				});
				expect(result.status()).toBe(200);
				mergeId = (await result.json()).mergeId;
			} else await wait;
			await route.continue();
		});
		const article = page.getByRole("article");
		const link = (id: string) => article.locator(`a[href="/people/${id}"]`);
		const actions = [merge, different, dismiss].map((name) =>
			article.getByRole("button", { name, exact: true }),
		);
		try {
			await page.goto("/review");
			await expect(link(first.id)).toBeVisible();
			for (const action of actions) await expect(action).toBeDisabled();
			loadSecond();
			await expect(link(keeper.id)).toBeVisible();
			expect(mergeId).toBeTruthy();
			const undo = await api.post(`/api/people/${second.id}/unmerge`, { data: { mergeId } });
			expect(undo.status()).toBe(200);
			await expect(link(keeper.id)).toBeVisible();
			await expect(link(second.id)).toHaveCount(0);
			for (const action of actions) await expect(action).toBeDisabled();
			await expect(article.getByText(en ? /This person was merged/ : /此人已合併/)).toBeVisible();
			await expect.poll(() => reads).toEqual({ list: 2, first: 2, second: 2 });
			await layout(page);
		} finally {
			loadSecond();
			release();
		}
		await expect(link(second.id)).toBeVisible();
		await expect(link(keeper.id)).toHaveCount(0);
		for (const action of actions) await expect(action).toBeEnabled();
		expect((await dashboard(api)).review.total).toBe(1);
	});

	test(`Review clears selected tags when undo changes the recipient during delivery in ${language}`, async ({
		page,
		installation: { api, mock },
	}) => {
		const ana = await add(
			api,
			person(
				{ latin: "Ana Green" },
				{ identities: [identity({ latin: "North Studio" }, [{ latin: "Engineer" }])] },
			),
		);
		const ben = await add(api, person({ latin: "Ben Blue" }));
		mock.control.enqueue({ value: { tags: [{ name: "Ceramics", category: "industry" }] } });
		expect((await api.post(`/api/people/${ana.id}/tag-suggestions`)).ok()).toBe(true);
		const merged = await api.post(`/api/people/${ben.id}/merge`, { data: { mergedId: ana.id } });
		expect(merged.ok()).toBe(true);
		const { mergeId } = await merged.json();
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		// The refusal must refresh the list even if the event stream is offline.
		await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
		await page.goto("/review");
		await expect(page.locator(`article a[href="/people/${ben.id}"]`)).toBeVisible();
		const checkbox = page.getByRole("checkbox", { name: "Ceramics" });
		await checkbox.check();
		let attempts = 0;
		await page.route("**/api/review/*/answer", async (route) => {
			if (++attempts === 1) {
				const undo = await api.post(`/api/people/${ana.id}/unmerge`, { data: { mergeId } });
				expect(undo.status()).toBe(200);
			}
			await route.continue();
		});
		const pending = page.waitForResponse("**/api/review/*/answer");
		const submit = button(page, en ? "Add selected tags" : "加入勾選的標籤");
		await submit.click();
		expect((await pending).status()).toBe(409);
		await expect(
			page.getByText(
				en
					? "The data changed. Check the latest version before trying again."
					: "資料已有變更，請先核對最新版本再試。",
			),
		).toBeVisible();
		await expect(page.locator(`article a[href="/people/${ana.id}"]`)).toBeVisible();
		await expect(checkbox).not.toBeChecked();
		await expect(submit).toBeDisabled();
		await layout(page);
		expect((await load(api, ben.id)).tags).toEqual([]);
		expect((await load(api, ana.id)).tags).toEqual([]);
		expect(attempts).toBe(1);
	});

	test(`Review refreshes both contacts when Different people conflicts with a merge in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const { first, second } = await duplicates(api);
		const keeper = await add(api, person({ latin: "Cal" }));
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
		await page.goto("/review");
		await expect(button(page, different)).toBeEnabled();
		expect(
			(
				await api.post(`/api/people/${keeper.id}/merge`, { data: { mergedId: second.id } })
			).status(),
		).toBe(200);
		await button(page, different).click();
		const pending = page.waitForResponse("**/api/review/*/answer");
		await accept(page, en ? "Confirm" : "確認");
		const response = await pending;
		expect(response.request().postDataJSON()).toEqual({
			action: "different",
			personIds: [first.id, second.id],
		});
		expect(response.status()).toBe(409);
		await expect(
			page.getByText(
				en
					? "The data changed. Check the latest version before trying again."
					: "資料已有變更，請先核對最新版本再試。",
			),
		).toBeVisible();
		await expect(page.locator(`article a[href="/people/${keeper.id}"]`)).toBeVisible();
		await expect(page.locator(`article a[href="/people/${second.id}"]`)).toHaveCount(0);
		await expect(button(page, different)).toBeEnabled();
	});
}

test("Review keeps all pair actions disabled when a detail is unavailable and allows a retry", async ({
	page,
	installation: { api },
}) => {
	const { first } = await duplicates(api);
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	let attempts = 0;
	await page.route(`**/api/people/${first.id}`, (route) =>
		++attempts <= 2 ? route.fulfill({ status: 404 }) : route.continue(),
	);
	await page.goto("/review");
	await expect.poll(() => attempts).toBe(2);
	const retry = button(page, "重新載入最新資料");
	await expect(retry).toBeVisible();
	for (const name of ["合併", "不是同一人", "略過並關閉"])
		await expect(button(page, name)).toBeDisabled();
	await retry.click();
	await expect(retry).toHaveCount(0);
	await expect(button(page, "略過並關閉")).toBeEnabled();
});

test("Review discards a Dismiss confirmation if another client replaces the pair", async ({
	page,
	installation: { api },
}) => {
	const { second } = await duplicates(api);
	const keeper = await add(api, person({ latin: "Cal" }));
	const answers: string[] = [];
	page.on("request", (request) => {
		if (request.url().endsWith("/answer")) answers.push(request.url());
	});
	await page.goto("/review");
	await button(page, "略過並關閉").click();
	await expect(page.getByRole("dialog")).toBeVisible();
	const merge = await api.post(`/api/people/${keeper.id}/merge`, { data: { mergedId: second.id } });
	expect(merge.status()).toBe(200);
	await expect(page.locator(`article a[href="/people/${keeper.id}"]`)).toBeVisible();
	await accept(page);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(button(page, "略過並關閉")).toBeEnabled();
	expect((await dashboard(api)).review.total).toBe(1);
	expect(answers).toEqual([]);
});

test("Review refreshes a changed pair before retrying the merge and undoing it", async ({
	page,
	installation: { api },
}) => {
	const { first, second } = await duplicates(api);
	const keeper = await add(api, person({ latin: "New keeper" }));
	// Keep the tab on its original question while another client merges the second contact.
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	await page.goto("/review");
	const secondChoice = page.getByRole("radio", { name: /Test Beta/ });
	await expect(secondChoice).toBeVisible();
	expect(
		(await api.post(`/api/people/${keeper.id}/merge`, { data: { mergedId: second.id } })).ok(),
	).toBeTruthy();
	await expect(secondChoice).toBeVisible();
	const refused = page.waitForResponse("**/api/review/*/answer");
	await button(page, "合併").click();
	await accept(page, "合併");
	expect((await refused).status()).toBe(409);
	await expect(page.getByText("資料已有變更，請先核對最新版本再試。")).toBeVisible();
	await expect(page.getByRole("radio", { name: /New keeper/ })).toBeVisible();
	await expect(secondChoice).toHaveCount(0);
	await expect(page.getByRole("link", { name: /New keeper/ })).toHaveAttribute(
		"href",
		`/people/${keeper.id}`,
	);
	expect((await load(api, second.id)).id).toBe(keeper.id);
	await button(page, "合併").click();
	await accept(page, "合併");
	await expect(page.getByRole("link", { name: "已合併" })).toHaveAttribute(
		"href",
		`/people/${keeper.id}`,
	);
	expect((await load(api, second.id)).id).toBe(first.id);
	const undo = page.waitForResponse(`**/people/${keeper.id}/unmerge`);
	await button(page, "復原合併").click();
	expect((await undo).status()).toBe(200);
	expect((await load(api, second.id)).id).toBe(keeper.id);
	await expect(page.getByRole("radio", { name: /New keeper/ })).toBeVisible();
	await layout(page);
});

for (const language of ["en", "zh-TW"]) {
	test(`Review previews the role decision, combines and undoes in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const en = language === "en";
		const contacts = [contact("email", "department@example.test")];
		const people = [];
		for (const department of ["Sales", "Laboratory"]) {
			const lab = department === "Laboratory";
			people.push(
				await add(
					api,
					person(
						{ latin: lab ? "Source" : "Keeper" },
						{
							contacts,
							identities: [
								identity(
									{ latin: "Acme" },
									lab
										? [{ latin: "Engineer", local: "工程師" }, { latin: "Lab Lead" }]
										: [{ latin: "Engineer" }],
									{
										department: { latin: department, local: "" },
										contacts: [contact("phone", "0223456789", { extension: lab ? "23" : "" })],
									},
								),
								identity({ latin: "Bridge" }, [{ latin: "Lead" }]),
								...(lab ? [identity({ latin: "Atlas" }, [{ latin: "Director" }])] : []),
							],
						},
					),
				),
			);
		}
		const [keeper, source] = people;
		if (!keeper || !source) throw new Error("Missing contacts");
		for (const [holder, introducer] of [
			[source, keeper],
			[keeper, source],
		] as const) {
			const upload = await api.post("/api/cards", {
				multipart: {
					front: { name: "front.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
				},
			});
			const card = cardSummarySchema.parse(await upload.json());
			const confirmed = await api.post(`/api/cards/${card.id}/confirm`, {
				data: {
					draft: makeDraft(holder.name, []),
					personId: holder.id,
					baseUpdatedAt: holder.updatedAt,
					isSelf: false,
					faceIds: [],
					relationship: { ...emptyRelationship(), introducerPersonId: introducer.id },
				},
			});
			expect(confirmed.ok(), await confirmed.text()).toBeTruthy();
			// The merge clears both introductions even when only one card is visible.
			if (holder === source)
				expect((await api.post(`/api/cards/${card.id}/archive`)).ok()).toBe(true);
		}
		await api.post("/api/people/duplicates/scan");
		await expect.poll(async () => (await dashboard(api)).review.total).toBe(1);
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto("/review");
		await expect(
			page.getByText(en ? /Keep the roles separate and ask/ : /先保留兩個身分/),
		).toBeVisible();
		await expect(page.getByText(en ? /Combine with role/ : /併入保留聯絡人的身分/)).toBeVisible();
		await expect(
			page.getByText(en ? /Move as a separate role/ : /移入並保留為獨立身分/),
		).toBeVisible();
		await expect(
			page.getByText(
				en ? /clear the introducer link.*\(2\)/ : /2 張名片.*清除這些名片的介紹人連結/,
			),
		).toBeVisible();
		await layout(page);
		const merge = en ? "Merge" : "合併";
		await button(page, merge).click();
		await accept(page, merge);
		const heading = page.getByRole("heading", {
			name: en ? "Combine these roles?" : "要合併這兩個身分嗎？",
		});
		await expect(heading).toBeVisible();
		await expect(page.getByText(/Laboratory.*Lab Lead/)).toBeVisible();
		await layout(page);
		await button(page, en ? "Merge into another role…" : "併入另一個身分…").click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByText(/0223456789.*23/)).toBeVisible();
		await layout(page);
		await accept(page, en ? "Confirm merge" : "確認合併");
		await expect(page.getByText(en ? "Roles merged." : "已合併身分。")).toBeVisible();
		expect((await dashboard(api)).review.total).toBe(0);
		await page
			.getByRole("main")
			.getByRole("button", { name: en ? "Undo merge" : "取消合併", exact: true })
			.click();
		await accept(page, en ? "Confirm" : "確認");
		await expect.poll(async () => (await dashboard(api)).review.total).toBe(1);
		await page.goto("/review");
		await expect(heading).toBeVisible();
		await button(page, en ? "Keep roles separate" : "保留兩個身分").click();
		await expect(heading).toHaveCount(0);
	});
}
