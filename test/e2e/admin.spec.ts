import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import SqliteDatabase from "better-sqlite3";
import { createRuntime } from "../../src/server/bootstrap.ts";
import { loadConfig } from "../../src/server/config.ts";
import { openSqlite, schemaVersion } from "../../src/server/db/connect.ts";
import { enqueueJob } from "../../src/server/jobs/queue.ts";
import {
	blobUrl,
	cardDetailSchema,
	cardSummarySchema,
	faceStatusSchema,
	settingsSchema,
	storageInfoSchema,
} from "../../src/shared/api.ts";
import { organizationDetailSchema, personDetailSchema } from "../../src/shared/model.ts";
import { MOCK_API_KEY } from "../../tools/mock-upstream/server.ts";
import { seedCalibration } from "../helpers/calibration.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectImagesLoaded, expectNoHorizontalOverflow } from "./support/layout.ts";
import { startE2EServer } from "./support/server.ts";

async function check(page: Page) {
	await expectImagesLoaded(page);
	await expectNoHorizontalOverflow(page);
}
function button(page: Page, name: string) {
	return page.getByRole("button", { name, exact: true });
}
async function confirm(page: Page) {
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
}
async function settings(page: Page, name: string) {
	await page.goto("/settings");
	await page.getByRole("link", { name, exact: true }).click();
	await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
	await check(page);
}
const address = "台北市測試區範例路八號";
const name = "範例小星";
async function seed({ api }: Installation) {
	const edit = person(
		{ local: name },
		{
			identities: [
				identity({ local: "測試工坊" }, [{ local: "研究員" }], {
					isPrimary: true,
					contacts: [contact("address", address), contact("email", "star@example.test")],
				}),
			],
		},
	);
	const result = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
	expect(result.status(), await result.text()).toBe(201);
	return personDetailSchema.parse(await result.json()).id;
}
test("AI uses the configured mock and displays latency, device, face models and storage", async ({
	page,
	installation,
}) => {
	await settings(page, "AI 名片辨識");
	await expect(page.getByText(/伺服器環境變數已指定/)).toBeVisible();
	await expect(page.getByLabel("服務供應商")).toBeDisabled();
	const section = page.getByRole("region", { name: "AI 名片辨識" });
	const model = section.getByLabel("模型", { exact: true });
	await expect(model).toBeDisabled();
	await button(page, "列出可用模型").click();
	const available = section.getByRole("list", { name: "可用模型" });
	await expect(available.getByText("mock-gemini-small")).toBeVisible();
	await expect(available.getByRole("button")).toHaveCount(0);
	await expect(model).toHaveValue("mock-gemini-large");
	await check(page);
	await button(page, "測試連線").click();
	await expect(page.getByText(/Gemini · mock-gemini-large · 延遲 \d+ ms/)).toBeVisible();
	await check(page);
	await settings(page, "LINE");
	await settings(page, "登入裝置");
	await expect(page.getByText("這部裝置", { exact: true })).toBeVisible();
	await settings(page, "人臉辨識");
	await expect(page.getByText("模型資料夾", { exact: true })).toBeVisible();
	await settings(page, "儲存空間");
	const storage = storageInfoSchema.parse(
		await (await installation.api.get("/api/settings/storage")).json(),
	);
	await expect(page.getByText(storage.database.location, { exact: true })).toBeVisible();
	await check(page);
	await settings(page, "語言與地區");
	await page.getByLabel("預設電話地區").fill("US");
	await page
		.getByRole("region", { name: "語言與地區" })
		.getByRole("button", { name: "儲存" })
		.click();
	await expect(page.getByText("已儲存", { exact: true })).toBeVisible();
	await page.reload();
	await expect(page.getByLabel("預設電話地區")).toHaveValue("US");
});
test("measure confirmed contacts and explicitly apply face thresholds", async ({
	page,
	installation,
}) => {
	const { dataDir, api } = installation;
	const read = async () => settingsSchema.parse(await (await api.get("/api/settings")).json());
	const { faceModels, face } = await read();
	test.skip(faceModels.state === "off", "The local face models are not installed");
	if (!faceModels.model) throw new Error("Expected the installed face model");
	await settings(page, "人臉辨識");
	await button(page, "用我的聯絡人量測").click();
	await expect(page.getByText(/資料不足。至少需要 5 人/)).toBeVisible();
	await expect(button(page, "套用建議值")).toHaveCount(0);
	const runtime = await createRuntime(loadConfig({}, { dataDir, faceModels: "off" }));
	try {
		await seedCalibration(runtime.ctx, faceModels.model);
	} finally {
		await runtime.close();
	}
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await button(page, "Measure on my contacts").click();
	await expect(page.getByText("Suggested candidate 0.5 · Prompt 0.56")).toBeVisible();
	await expect(page.getByRole("region", { name: "Face recognition" }).getByRole("row")).toHaveCount(
		32,
	);
	await check(page);
	expect((await read()).face).toEqual(face);
	// The candidate already matches the suggestion when the owner applies the pair.
	const path = "/api/settings/face";
	const candidate = page.getByLabel("Candidate threshold");
	const base = { ...face, suggestThreshold: 0.5 };
	expect((await api.put(path, { data: { ...base, base: face } })).ok()).toBeTruthy();
	await expect(candidate).toHaveValue("0.5");
	// Another session changes the prompt between the owner's choice and the write.
	const changed = { ...base, strongThreshold: 0.65 };
	await page.route(
		`**${path}`,
		async (route) => {
			expect(route.request().postDataJSON().base).toEqual(base);
			expect((await api.put(path, { data: { ...changed, base } })).ok()).toBeTruthy();
			await route.continue();
		},
		{ times: 1 },
	);
	await button(page, "Use suggested values").click();
	await expect(page.getByText(/Settings changed elsewhere/)).toBeVisible();
	await expect(page.getByLabel("Prompt threshold")).toHaveValue("0.56");
	await expect(page.getByLabel("Prompt threshold")).toHaveAccessibleDescription(/0.65/);
	expect((await read()).face).toEqual(changed);
	await check(page);
	const latest = { ...changed, suggestThreshold: 0.42 };
	expect((await api.put(path, { data: { ...latest, base: changed } })).ok()).toBeTruthy();
	await expect(candidate).toHaveAccessibleDescription("The saved value is now 0.42.");
	await expect(candidate).toHaveValue("0.5");
	const retry = page.waitForResponse((r) => r.url().endsWith(path));
	await button(page, "Apply mine over these").click();
	expect((await retry).request().postDataJSON().base).toEqual(latest);
	await expect(page.getByText(/Settings changed elsewhere/)).toHaveCount(0);
	await page.reload();
	await expect(candidate).toHaveValue("0.5");
	expect((await read()).face).toEqual({ suggestThreshold: 0.5, strongThreshold: 0.56 });
	await check(page);
});

test("review and remove an unmatched face after a model change", async ({ page, installation }) => {
	const { api, dataDir } = installation;
	const status = async () =>
		faceStatusSchema.parse(await (await api.get("/api/settings/face-models")).json());
	test.skip((await status()).state === "off", "The local face models are not installed");
	const personId = await seed(installation);
	const front = { name: "front.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() };
	const card = cardSummarySchema.parse(
		await (
			await api.post("/api/cards", {
				multipart: {
					front,
					portrait: {
						...front,
						name: "portrait.jpg",
						buffer: await readFile("test/fixtures/faces/sun-yat-sen-1.jpg"),
					},
				},
			})
		).json(),
	);
	const path = `/api/cards/${card.id}`;
	const detail = async () => cardDetailSchema.parse(await (await api.get(path)).json());
	await expect.poll(async () => (await detail()).processStatus).toBe("ready");
	const photo = (await detail()).photos[0];
	const face = photo?.faces[0];
	if (!photo || !face?.cropSha) throw new Error("Expected a portrait on the card");
	expect((await api.post(`/api/faces/${face.id}/assign`, { data: { personId } })).status()).toBe(
		204,
	);

	// The harness has one installed engine. Simulate its predecessor finding a different
	// box in this test's private database, then let the real prepare job rescan the photo.
	const db = new SqliteDatabase(join(dataDir, "my-network.db"));
	try {
		db.transaction(() => {
			db.prepare("UPDATE person_photo SET faces_model = ? WHERE id = ?").run("previous", photo.id);
			db.prepare("UPDATE face SET model = ?, box_json = ? WHERE id = ?").run(
				"previous",
				JSON.stringify({ x: 0, y: 0, width: 40, height: 40 }),
				face.id,
			);
		})();
	} finally {
		db.close();
	}
	expect((await status()).confirmed.pending).toBe(1);
	expect((await api.put(`${path}/sides/back`, { multipart: { image: front } })).status()).toBe(200);
	await expect.poll(async () => (await status()).confirmed.unmatched).toBe(1);
	await settings(page, "人臉辨識");
	await button(page, "查看未找到的人臉").click();
	const list = page.getByRole("list", { name: "重新掃描後未找到" });
	await expect(list.getByRole("link", { name })).toHaveAttribute("href", `/people/${personId}`);
	await expect(list.getByRole("img", { name })).toHaveAttribute("src", blobUrl(face.cropSha));
	await check(page);
	await button(page, "收合人臉清單").click();
	expect((await status()).confirmed.unmatched).toBe(1);
	await button(page, "查看未找到的人臉").click();
	await button(page, "移除人臉").click();
	await confirm(page);
	await expect(list).toHaveCount(0);
	expect((await status()).confirmed.unmatched).toBe(0);
	await check(page);
});

test("read token and MCP configuration are shown once, then revoke and delete", async ({
	page,
	installation,
}) => {
	await settings(page, "API 權杖");
	await page.getByLabel("權杖名稱").fill("測試助理");
	await expect(page.getByLabel("權限", { exact: true })).toHaveValue("read");
	await button(page, "建立權杖").click();
	const token = await page.getByLabel("新權杖", { exact: true }).inputValue();
	expect(token.length).toBeGreaterThan(20);
	const config = await page.getByLabel("MCP 用戶端設定", { exact: true }).inputValue();
	expect(JSON.parse(config)).toMatchObject({
		mcpServers: {
			"my-network": {
				url: `${installation.url}/api/mcp`,
				headers: { Authorization: `Bearer ${token}` },
			},
		},
	});
	await check(page);
	await button(page, "已保存，隱藏內容").click();
	await page.reload();
	await expect(page.getByText("測試助理", { exact: true })).toBeVisible();
	await expect(page.getByLabel("新權杖")).toHaveCount(0);
	await expect(page.getByText(token)).toHaveCount(0);
	await button(page, "撤銷權杖").click();
	await confirm(page);
	await expect(page.getByText("已撤銷", { exact: true })).toBeVisible();
	await button(page, "刪除權杖").click();
	await confirm(page);
	await expect(page.getByText("尚無權杖")).toBeVisible();
});

test("change passphrase, sign out and sign in again", async ({ page, installation }) => {
	await settings(page, "通行密語");
	const next = `${PASSPHRASE} test 2`;
	await page.getByLabel("目前的通行密語").fill(PASSPHRASE);
	await page.getByLabel("新的通行密語").fill(next);
	await page.getByLabel("再輸入一次通行密語").fill(next);
	await button(page, "變更通行密語").click();
	await confirm(page);
	await expect(page.getByText("已儲存", { exact: true })).toBeVisible();
	await page.goto(`${installation.url}/settings`);
	await button(page, "登出").click();
	await confirm(page);
	await expect(page).toHaveURL(/\/login/);
	await page.getByLabel("通行密語").fill(next);
	await button(page, "登入").click();
	await expect(page).toHaveURL("/");
	await check(page);
});

test("calendar subscriptions work without cookies and stop on rotation or disable", async ({
	page,
	installation,
	request,
}) => {
	await seed(installation);
	await settings(page, "聯絡提醒日曆");
	await button(page, "啟用日曆").click();
	const field = page.getByLabel("私人日曆網址", { exact: true });
	const first = await field.inputValue();
	await check(page);
	const ics = await request.get(first);
	expect(ics.status()).toBe(200);
	expect(await ics.text()).toContain("BEGIN:VCALENDAR");
	await button(page, "更換連結").click();
	await confirm(page);
	await expect(field).not.toHaveValue(first);
	const next = await field.inputValue();
	expect((await request.get(first)).status()).toBe(404);
	expect((await request.get(next)).status()).toBe(200);
	await button(page, "關閉日曆").click();
	await confirm(page);
	await expect(field).toHaveCount(0);
	expect((await request.get(next)).status()).toBe(404);
});

test("download all five contact formats with Chinese addresses", async ({ page, installation }) => {
	await seed(installation);
	await page.goto("/export");
	await expect(page.getByText("已有資料，無法還原")).toBeVisible();
	await check(page);
	for (const [format, ext] of [
		["vCard 3.0", "vcf"],
		["vCard 4.0", "vcf"],
		["CSV", "csv"],
		["Google 聯絡人 CSV", "csv"],
		["JSON", "json"],
	] as const) {
		const download = page.waitForEvent("download");
		await button(page, `下載 ${format}`).click();
		const file = await download;
		expect(file.suggestedFilename()).toMatch(new RegExp(`^my-network-\\d{8}\\.${ext}$`));
		const content = await readFile(await file.path(), "utf8");
		if (format === "vCard 3.0") expect(content.replaceAll("\r\n ", "")).toContain(address);
		if (ext === "vcf") expect(content).toContain(`VERSION:${format.slice(-3)}`);
		if (ext === "csv") expect(content).toContain(address);
		if (ext === "json") expect(content).toContain(name);
	}
});

test("shows the v0.1.0 schema upgrade before restore and lists the restored people", async ({
	installation: _installation,
	page,
}) => {
	await page.goto("/export");
	await page.getByLabel("選擇備份 ZIP").setInputFiles("test/fixtures/backups/v0.1.0.zip");
	await button(page, "檢查備份").click();
	await expect(
		page.getByText(`還原時會自動升級資料庫版本（0001_initial → ${schemaVersion("sqlite")}）。`),
	).toBeVisible();
	await check(page);
	await button(page, "還原").click();
	await confirm(page);
	await expect(page.getByRole("heading", { name: "還原完成" })).toBeVisible();
	await check(page);
	await page.goto("/people");
	await expect(page.getByText("沐知嶼", { exact: true })).toBeVisible();
	await expect(page.getByText("榆映澗", { exact: true })).toBeVisible();
	await check(page);
});

test("backup, inspect and restore on a second installation", async ({
	page,
	installation,
	context,
}) => {
	await seed(installation);
	await page.goto("/export");
	const download = page.waitForEvent("download");
	await button(page, "下載備份 ZIP").click();
	const zip = await download;
	expect(zip.suggestedFilename()).toMatch(/^my-network-backup-\d{8}-\d{4}\.zip$/);
	const fresh = await startE2EServer();
	try {
		const setup = await context.request.post(`${fresh.url}/api/setup`, {
			headers: { Origin: fresh.url },
			data: { code: fresh.setupCode, passphrase: PASSPHRASE },
		});
		expect(setup.status(), await setup.text()).toBe(200);
		await page.goto(`${fresh.url}/export`);
		await page.getByLabel("選擇備份 ZIP").setInputFiles(await zip.path());
		await button(page, "檢查備份").click();
		await expect(page.getByRole("heading", { name: "備份內容" })).toBeVisible();
		await check(page);
		// Another tab successfully inspects a ZIP before this tab confirms.
		const newer = await context.request.post(`${fresh.url}/api/backup/inspect`, {
			headers: { Origin: fresh.url, "Content-Type": "application/zip" },
			data: await readFile(await zip.path()),
		});
		expect(newer.status()).toBe(200);
		await button(page, "還原").click();
		await confirm(page);
		await expect(page.getByText("較新的檢查已取代這次上傳的檔案，請重新檢查備份。")).toBeVisible();
		await expect(button(page, "還原")).toHaveCount(0);
		await check(page);
		await button(page, "檢查備份").click();
		await button(page, "還原").click();
		await confirm(page);
		await expect(page.getByRole("heading", { name: "還原完成" })).toBeVisible();
		await check(page);
		const people = await context.request.get(`${fresh.url}/api/people`);
		expect(await people.json()).toMatchObject({ items: [{ name: { local: name } }] });
	} finally {
		await fresh.stop();
	}
});

test("import shows the match, skips by default and creates only when chosen", async ({
	page,
	installation,
}) => {
	await seed(installation);
	await page.goto("/export");
	await expect(page.getByText("尚未選擇檔案")).toBeVisible();
	const selection = page.waitForEvent("filechooser");
	await page.getByLabel("選擇 vCard 或 CSV").press("Enter");
	await (await selection).setFiles({
		name: "sample.vcf",
		mimeType: "text/vcard",
		buffer: Buffer.from(
			`BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${name}\r\nEMAIL:star@example.test\r\nEND:VCARD\r\n`,
		),
	});
	await expect(page.getByText("sample.vcf")).toBeVisible();
	await button(page, "預覽匯入").click();
	await expect(page.getByRole("heading", { name: "可能重複的聯絡人" })).toBeVisible();
	await expect(page.getByText("測試工坊 研究員")).toBeVisible();
	const choice = page.getByRole("combobox", { name: /處理方式/ });
	await expect(choice).toHaveValue("skip");
	await check(page);
	await choice.selectOption("new");
	await button(page, "確認匯入").click();
	await confirm(page);
	await expect(page.getByText(/新增 1 筆 · 更新 0 筆/)).toBeVisible();
	await expect(page.getByRole("link", { name: /已新增/ })).toHaveAttribute("href", /^\/people\//);
	await check(page);
});

test("import shows the final organization and lets the owner change it", async ({
	page,
	installation: { api },
}) => {
	async function organization(latin: string) {
		const result = await api.post("/api/organizations", {
			data: {
				name: { local: "", latin },
				kind: "company",
				website: "",
				note: "",
				baseUpdatedAt: null,
			},
		});
		expect(result.status()).toBe(201);
		return organizationDetailSchema.parse(await result.json()).id;
	}
	const first = await organization("Alpha");
	const middle = await organization("Bravo");
	const last = await organization("Charlie");
	const chosen = await organization("Delta");
	for (const [id, mergedId] of [
		[middle, first],
		[last, middle],
	]) {
		const response = await api.post(`/api/organizations/${id}/merge`, { data: { mergedId } });
		expect(response.ok()).toBe(true);
	}
	await page.goto("/export");
	await page.getByLabel("選擇 vCard 或 CSV").setInputFiles({
		name: "members.csv",
		mimeType: "text/csv",
		buffer: Buffer.from("Name,Company\nAlex,Alpha\nPat,Bay"),
	});
	await button(page, "預覽匯入").click();
	await expect(page.getByText("匯入至組織 · Charlie")).toBeVisible();
	await expect(page.getByText("將新增組織 · Bay")).toBeVisible();
	await check(page);
	async function choose() {
		await button(page, "搜尋現有組織").first().click();
		await page.getByRole("dialog").getByRole("button", { name: /Delta/ }).click();
		await expect(page.getByText("匯入至組織 · Delta")).toBeVisible();
	}
	await choose();
	await button(page, "恢復原先選擇").click();
	await expect(page.getByText("匯入至組織 · Charlie")).toBeVisible();
	await choose();
	await check(page);
	await button(page, "確認匯入").click();
	await confirm(page);
	const href = await page.getByRole("link", { name: /已新增.*Alex/ }).getAttribute("href");
	const detail = await api.get(`/api${href}`);
	expect(personDetailSchema.parse(await detail.json()).identities[0]?.organization?.id).toBe(
		chosen,
	);
});

test("print a card scan and preview a digital role", async ({ page, installation, context }) => {
	await seed(installation);
	const card = await installation.api.post("/api/cards", {
		multipart: {
			front: {
				name: "scan.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: [name] }),
			},
		},
	});
	expect(card.status(), await card.text()).toBe(201);
	await page.goto("/print");
	await expect(page.getByText("請先選擇名片")).toBeVisible();
	await page.getByRole("checkbox", { name: "未填姓名" }).check();
	await expect(page.getByText("已選 1 張（上限 200 張）")).toBeVisible();
	await check(page);
	const pdf = context.waitForEvent("response", (r) => r.url().includes("scan-sheet.pdf"));
	await button(page, "開啟列印 PDF").click();
	expect((await pdf).headers()["content-type"]).toContain("application/pdf");
	await page.getByText("數位名片列印", { exact: true }).click();
	await page.getByRole("searchbox").fill(name);
	await page.getByRole("button", { name: new RegExp(name) }).click();
	await expect(page.getByRole("img", { name: "數位名片預覽" })).toBeVisible();
	await check(page);
	await page.getByLabel("版型").selectOption("modern");
	await expect(page.getByLabel("版型")).toHaveValue("modern");
	await check(page);
});

test("editable AI settings store a write-only key and test a compatible provider", async ({
	context,
	page,
	installation,
}) => {
	const fresh = await startE2EServer({
		env: {
			MYNETWORK_AI_PROVIDER: "",
			MYNETWORK_AI_MODEL: "",
			MYNETWORK_AI_API_KEY: "",
			MYNETWORK_AI_BASE_URL: "",
		},
	});
	try {
		const setup = await context.request.post(`${fresh.url}/api/setup`, {
			headers: { Origin: fresh.url },
			data: { code: fresh.setupCode, passphrase: PASSPHRASE },
		});
		expect(setup.status()).toBe(200);
		await page.goto(`${fresh.url}/settings?section=ai`);
		const section = page.getByRole("region", { name: "AI 名片辨識" });
		const provider = section.getByLabel("服務供應商");
		const model = section.getByLabel("模型", { exact: true });
		await provider.selectOption("gemini");
		await expect(model).toHaveValue("gemini-helium");
		await expect(section.getByText(/Google 建議新專案/)).toBeVisible();
		await provider.selectOption("anthropic");
		await expect(model).toHaveValue("claude-opus-5-5");
		await section.getByRole("button", { name: /claude-sonnet-5-6/ }).click();
		await expect(model).toHaveValue("claude-sonnet-5-6");
		await model.fill("my-custom-id");
		await provider.selectOption("openai");
		await expect(model).toHaveValue("my-custom-id");
		await check(page);
		await model.clear();
		await provider.selectOption("openai-compatible");
		await expect(model).toHaveValue("");
		await expect(section.getByText("模型 ID 依伺服器而定。")).toBeVisible();
		await section.getByLabel("服務網址").fill(installation.mock.url);
		const field = section.getByLabel("API 金鑰", { exact: true });
		const list = button(page, "列出可用模型");
		await field.fill("invalid-test-key");
		await list.click();
		await expect(
			section.getByRole("alert").filter({ hasText: /請檢查 API 金鑰和存取權限/ }),
		).toBeVisible();
		await expect(field).toHaveValue("invalid-test-key");
		await field.fill(MOCK_API_KEY);
		await list.click();
		const search = section.getByRole("searchbox", { name: "搜尋模型 ID" });
		await search.fill("SMALL");
		await expect(button(page, "mock-gpt-large")).toHaveCount(0);
		await button(page, "mock-gpt-small").click();
		await expect(model).toHaveValue("mock-gpt-small");
		await check(page);
		await model.fill("mock-openai");
		await section.getByRole("button", { name: "儲存" }).click();
		await expect(section.getByText("已設定", { exact: true })).toBeVisible();
		await expect(field).toHaveValue("");
		await list.click();
		await expect(button(page, "mock-gpt-large")).toBeVisible();
		await button(page, "測試連線").click();
		await expect(page.getByText(/mock-openai · 延遲 \d+ ms/)).toBeVisible();
		const address = section.getByLabel("服務網址");
		const warning = section.getByText(/儲存新網址會移除原有的 API 金鑰/);
		await address.fill(`${installation.mock.url}/`);
		await expect(warning).toHaveCount(0);
		await address.fill(`${installation.mock.url}/other`);
		await expect(warning).toBeVisible();
		await check(page);
		await section.getByRole("button", { name: "儲存" }).click();
		await confirm(page);
		await expect(warning).toHaveCount(0);
		await expect(section.getByText("未設定", { exact: true })).toBeVisible();
		// Without live events only the post-conflict refresh can reveal a newly saved key.
		await page.route("**/api/events", (route) => route.abort());
		await page.reload();
		await expect(field).toHaveAccessibleDescription("未設定");
		await model.fill("model-edit");
		const base = {
			provider: "openai-compatible",
			model: "mock-openai",
			baseUrl: `${installation.mock.url}/other`,
		};
		const changed = { ...base, baseUrl: installation.mock.url };
		const remote = await context.request.put(`${fresh.url}/api/settings/ai`, {
			headers: { Origin: fresh.url },
			data: { ...changed, apiKey: MOCK_API_KEY, base },
		});
		expect(remote.status()).toBe(200);
		const refused = page.waitForResponse((r) => r.url().endsWith("/api/settings/ai"));
		await section.getByRole("button", { name: "儲存", exact: true }).click();
		const conflict = await refused;
		expect(conflict.status()).toBe(409);
		expect(conflict.request().postDataJSON().base).toEqual(base);
		await expect(section.getByText(/設定已在別處變更/)).toBeVisible();
		await expect(field).toHaveAccessibleDescription("已設定");
		await expect(model).toHaveValue("model-edit");
		await expect(model).toHaveAccessibleDescription(/mock-openai/);
		await expect(address).toHaveValue(changed.baseUrl);
		await expect(address).toHaveAccessibleDescription(/目前儲存的值/);
		await check(page);
		const retry = page.waitForResponse((r) => r.url().endsWith("/api/settings/ai"));
		await section.getByRole("button", { name: "套用我的變更" }).click();
		const response = await retry;
		expect(response.status()).toBe(200);
		expect(response.request().postDataJSON()).toEqual({
			...changed,
			model: "model-edit",
			apiKey: null,
			base: changed,
		});
		// Turning the provider off elsewhere must not hide or silently discard the model.
		await model.fill("unsaved-id");
		await page.route(
			"**/api/settings/ai",
			async (route) => {
				const off = await context.request.put(`${fresh.url}/api/settings/ai`, {
					headers: { Origin: fresh.url },
					data: {
						provider: null,
						model: "",
						baseUrl: null,
						apiKey: null,
						base: { ...changed, model: "model-edit" },
					},
				});
				expect(off.ok()).toBeTruthy();
				await route.continue();
			},
			{ times: 1 },
		);
		await section.getByRole("button", { name: "儲存", exact: true }).click();
		await expect(section.getByText(/設定已在別處變更/)).toBeVisible();
		await expect(provider).toHaveValue("");
		await expect(model).toHaveValue("unsaved-id");
		await expect(section.getByRole("button", { name: "套用我的變更" })).toBeDisabled();
		await section.getByRole("button", { name: "使用已儲存的值" }).click();
		await expect(model).toHaveCount(0);
		await check(page);
	} finally {
		await fresh.stop();
	}
});

test("face threshold validation, narrow English screens and offline actions", async ({
	page,
	context,
	installation,
}) => {
	await settings(page, "人臉辨識");
	const section = page.getByRole("region", { name: "人臉辨識" });
	const threshold = section.getByLabel("列為候選的相似度");
	await threshold.fill("0.75");
	const save = section.getByRole("button", { name: "儲存" });
	await expect(save).toBeDisabled();
	await threshold.fill("0.4");
	await save.click();
	await expect(page.getByText("已儲存", { exact: true })).toBeVisible();
	await page.reload();
	await expect(threshold).toHaveValue("0.4");
	await page.setViewportSize({ width: 320, height: 730 });
	await settings(page, "語言與地區");
	await page
		.getByRole("region", { name: "語言與地區" })
		.getByRole("radio", { name: "English" })
		.press("Space");
	await expect(page.getByLabel("Default phone region")).toBeVisible();
	await check(page);
	await settings(page, "AI card reading");
	await expect(
		page.getByText("Default. The model Google recommends for new projects."),
	).toBeVisible();
	const list = button(page, "List available models");
	await list.click();
	await expect(page.getByText("mock-gemini-small", { exact: true })).toBeVisible();
	await check(page);
	await context.setOffline(true);
	await expect(list).toBeDisabled();
	await context.setOffline(false);
	await page.goto(`${installation.url}/export`);
	const download = button(page, "Download backup ZIP");
	await expect(download).toBeEnabled();
	await check(page);
	await context.setOffline(true);
	await expect(download).toBeDisabled();
	await context.setOffline(false);
	await page.goto("/print");
	await expect(page.getByRole("heading", { name: "Print scans" })).toBeVisible();
	await check(page);
});

test("device sessions can be ended individually or in bulk", async ({
	page,
	request,
	installation,
}) => {
	const signIn = async () =>
		expect(
			(
				await request.post("/api/login", {
					headers: { Origin: installation.url },
					data: { passphrase: PASSPHRASE },
				})
			).ok(),
		).toBeTruthy();
	await signIn();
	await settings(page, "登入裝置");
	const end = button(page, "登出此裝置");
	await expect(end).toHaveCount(2);
	await button(page, "登出其他所有裝置").click();
	await confirm(page);
	await expect(end).toHaveCount(1);
	await expect(page.getByText("這部裝置", { exact: true })).toBeVisible();
	await signIn();
	await page.reload();
	await expect(end).toHaveCount(2);
	await page
		.getByRole("article")
		.filter({ hasNotText: "這部裝置" })
		.getByRole("button", { name: "登出此裝置" })
		.click();
	await confirm(page);
	await expect(end).toHaveCount(1);
	await check(page);
});

test("CSV preview shows unmapped columns and can add to an existing person", async ({
	page,
	installation,
}) => {
	await seed(installation);
	await page.goto("/export");
	await page.getByLabel("選擇 vCard 或 CSV").setInputFiles({
		name: "sample.csv",
		mimeType: "text/csv",
		buffer: Buffer.from("Name,Email,Phone,Mystery\r\nExample,star@example.test,5550100,abc\r\n"),
	});
	await page.getByLabel("文字編碼").selectOption("utf-8");
	await button(page, "預覽匯入").click();
	await expect(page.getByText(/無法對應的欄位.*Mystery/)).toBeVisible();
	const choice = page.getByRole("combobox", { name: /處理方式/ });
	await expect(choice).toHaveValue("skip");
	await choice.selectOption({ label: `加入可能對象 1 · ${name}` });
	await button(page, "確認匯入").click();
	await confirm(page);
	await expect(page.getByText(/新增 0 筆 · 更新 1 筆/)).toBeVisible();
	await check(page);
});

test("AI usage shows tokens, warns on the dashboard and lets the owner raise or clear limits", async ({
	page,
	installation,
}) => {
	await settings(page, "AI 名片辨識");
	const panel = page.getByRole("region", { name: "用量與額度", exact: true });
	await expect(panel.getByLabel("提醒比例（%）")).toHaveValue("80");
	await panel.getByLabel("每月次數上限").fill("2");
	await panel.getByLabel("每月 Token 上限").fill("100000");
	await panel.getByLabel("提醒比例（%）").fill("50");
	await button(page, "套用額度").click();
	await expect(panel.getByRole("progressbar")).toHaveCount(2);
	await button(page, "測試連線").click();
	await expect(panel.getByText("接近上限")).toBeVisible();
	await expect(panel.getByRole("progressbar", { name: "計費次數" })).toHaveAttribute(
		"aria-valuenow",
		"50",
	);
	await expect(panel.getByText(/輸入 [1-9].*輸出 [1-9]/)).toBeVisible();
	await panel.getByText("最近 12 個月").click();
	await expect(panel.getByRole("table").last().getByRole("row")).toHaveCount(13);
	await check(page);
	await page.goto("/");
	await expect(page.getByText(/本月 AI 用量已達額度的 50%/)).toBeVisible();
	await page.getByRole("link", { name: "用量與額度" }).click();
	await expect(panel.getByRole("heading", { name: "用量與額度" })).toBeInViewport();
	await button(page, "測試連線").click();
	await expect(panel.getByText("已達上限")).toBeVisible();
	await button(page, "測試連線").click();
	await expect(page.getByText(/本月 AI 額度已用完/)).toBeVisible();
	await page.goto("/");
	await expect(page.getByText(/本月 AI 額度已用完/)).toBeVisible();
	await page.getByRole("link", { name: "用量與額度" }).click();
	await button(page, "清空上限").click();
	await button(page, "套用額度").click();
	await expect(panel.getByRole("progressbar")).toHaveCount(0);
	await check(page);
	const result = await (await installation.api.get("/api/settings/ai/usage")).json();
	expect(result).toMatchObject({
		totals: { calls: 2 },
		limits: { monthlyCalls: null, monthlyTokens: null, warningPercent: 50 },
	});
});

for (const language of LANGUAGES) {
	test(`restore names a delayed scan and keeps the inspection in ${language}`, async ({
		page,
		installation: { api, dataDir },
	}) => {
		const en = language === "en";
		await setUiLanguage(page, language);
		const backup = await api.get("/api/backup");
		expect(backup.ok()).toBeTruthy();
		await page.goto("/export");
		await page.getByLabel(en ? "Choose backup ZIP" : "選擇備份 ZIP").setInputFiles({
			name: "contacts.zip",
			mimeType: "application/zip",
			buffer: await backup.body(),
		});
		await button(page, en ? "Inspect backup" : "檢查備份").click();
		const restore = button(page, en ? "Restore" : "還原");
		await expect(restore).toBeVisible();
		const store = openSqlite(join(dataDir, "my-network.db"));
		try {
			const job = await enqueueJob(store.db, new Date().toISOString(), {
				kind: "people.duplicates",
				payload: { scanned: 0, total: 0, opened: 0 },
				runAfter: new Date(Date.now() + 86400000).toISOString(),
			});
			async function submit() {
				await restore.press("Enter");
				const result = page.waitForResponse("**/api/backup/restore");
				await page
					.getByRole("dialog")
					.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
					.press("Enter");
				return (await result).status();
			}
			expect(await submit()).toBe(409);
			await expect(
				page.getByText(
					en
						? "Duplicate scan is pending. Wait for it to finish or cancel it, then try again."
						: "「掃描重複聯絡人」尚未完成。請等工作完成或取消工作後再試。",
				),
			).toBeVisible();
			await expectNoHorizontalOverflow(page);
			await store.db.updateTable("job").set({ status: "done" }).where("id", "=", job.id).execute();
			expect(await submit()).toBe(200);
		} finally {
			await store.close();
		}
	});

	test(`keyboard filters import decisions and keeps choices across pages in ${language}`, async ({
		page,
		installation,
	}) => {
		const en = language === "en";
		const id = await seed(installation);
		await setUiLanguage(page, language);
		await page.goto("/export");
		const chooser = page.waitForEvent("filechooser");
		await page.getByLabel(en ? "Choose vCard or CSV" : "選擇 vCard 或 CSV").press("Enter");
		await (await chooser).setFiles({
			name: "paper.csv",
			mimeType: "text/csv",
			buffer: Buffer.from(
				[
					"Name,Email",
					...Array.from({ length: 30 }, (_, i) => `Paper ${i},paper${i}@example.test`),
					"Paper Match,star@example.test",
					"Paper Twin,one@example.test",
					"Paper Twin,two@example.test",
				].join("\r\n"),
			),
		});
		await button(page, en ? "Preview import" : "預覽匯入").press("Enter");
		const filter = page.getByRole("switch", {
			name: en ? "Show only rows that need your decision" : "只顯示需要你決定的項目",
			exact: true,
		});
		const rows = page.getByRole("article");
		const more = button(page, en ? "Load more" : "載入更多");
		const choice = (i: number) => rows.nth(i).getByRole("combobox");
		await expect(filter).not.toBeChecked();
		await expect(rows).toHaveCount(30);
		await choice(0).press("Home");
		await expect(choice(0)).toHaveValue("skip");
		await filter.press("Space");
		await expect(filter).toBeChecked();
		await expect(rows).toHaveCount(3);
		await expect(more).toHaveCount(0);
		await expect(rows.locator("h3")).toHaveText(
			en
				? ["#31 · Paper Match", "#32 · Paper Twin", "#33 · Paper Twin"]
				: ["第 31 筆 · Paper Match", "第 32 筆 · Paper Twin", "第 33 筆 · Paper Twin"],
		);
		await expect(rows.locator("strong")).toHaveText(
			en ? `Match 1 · ${name}` : `可能對象 1 · ${name}`,
		);
		await expect(choice(0).locator("option").last()).toHaveText(
			en ? `Add to match 1 · ${name}` : `加入可能對象 1 · ${name}`,
		);
		await expect(choice(0)).toHaveValue("skip");
		await choice(0).press("End");
		await expect(choice(0)).toHaveValue(id);
		const pending = en
			? "Create 29, add to existing contacts 1, skip 3."
			: "將新增 29 筆、加入既有聯絡人 1 筆、略過 3 筆。";
		await expect(page.getByText(pending, { exact: true })).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await filter.press("Space");
		await expect(filter).not.toBeChecked();
		await expect(rows).toHaveCount(30);
		await expect(choice(0)).toHaveValue("skip");
		await more.press("Enter");
		await expect(rows).toHaveCount(33);
		await expect(choice(30)).toHaveValue(id);
		await filter.press("Space");
		await expect(rows).toHaveCount(3);
		await button(page, en ? "Apply import" : "確認匯入").press("Enter");
		const dialog = page.getByRole("dialog");
		await expect(dialog).toContainText(pending);
		await dialog.getByRole("button", { name: en ? "Confirm" : "確認", exact: true }).press("Enter");
		await expect(
			page.getByText(
				en
					? "Created 29 · Updated 1 · Skipped 3 · Errors 0"
					: "新增 29 筆 · 更新 1 筆 · 略過 3 筆 · 錯誤 0 筆",
			),
		).toBeVisible();
		await expect(page.getByRole("link", { name: /Paper Match/ })).toHaveAttribute(
			"href",
			`/people/${id}`,
		);
		await expectNoHorizontalOverflow(page);
	});

	test(`vCard preview shows Latin-only fields and both tag names in ${language}`, async ({
		page,
		installation,
	}) => {
		await page.addInitScript(
			(value) => localStorage.setItem("my-network.language", value),
			language,
		);
		const en = language === "en";
		await page.goto("/export");
		await page.getByLabel(en ? "Choose vCard or CSV" : "選擇 vCard 或 CSV").setInputFiles({
			name: "roles.vcf",
			mimeType: "text/vcard",
			buffer: Buffer.from(
				[
					"BEGIN:VCARD",
					"VERSION:3.0",
					"FN;CHARSET=UTF-8:月小舟",
					"X-COMPANY-ENGLISH-NAME:Moon Raft",
					"X-DEPARTMENT-ENGLISH:Sails",
					"X-TITLE-ENGLISH:Maker",
					"CATEGORIES:名片快手,客戶",
					"END:VCARD",
				].join("\r\n"),
			),
		});
		await button(page, en ? "Preview import" : "預覽匯入").press("Enter");
		await expect(page.getByText("Moon Raft Sails Maker", { exact: true })).toBeVisible();
		await expect(
			page.getByText(en ? "Tags · 名片快手 · 客戶" : "標籤 · 名片快手 · 客戶"),
		).toBeVisible();
		await check(page);
		await button(page, en ? "Apply import" : "確認匯入").press("Enter");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		await expect(page.getByRole("link", { name: /月小舟/ })).toBeVisible();
		expect(installation.mock.control.requests).toHaveLength(0);
		await check(page);
	});

	test(`import reports a deleted override in ${language} and saves automatic matches`, async ({
		page,
		installation: { api },
	}) => {
		await page.addInitScript(
			(value) => localStorage.setItem("my-network.language", value),
			language,
		);
		const en = language === "en";
		async function create(latin: string) {
			const result = await api.post("/api/organizations", {
				data: {
					name: { local: "", latin },
					kind: "company",
					note: "",
					website: "",
					baseUpdatedAt: null,
				},
			});
			return organizationDetailSchema.parse(await result.json()).id;
		}
		const picked = await create("Delta");
		const automatic = await create("Grove");
		await page.goto("/export");
		await page.getByLabel(en ? "Choose vCard or CSV" : "選擇 vCard 或 CSV").setInputFiles({
			name: "members.csv",
			mimeType: "text/csv",
			buffer: Buffer.from("Name,Company\nAlex,Bay\nPat,Grove"),
		});
		await button(page, en ? "Preview import" : "預覽匯入").click();
		await button(page, en ? "Find existing organization" : "搜尋現有組織")
			.first()
			.click();
		await page.getByRole("dialog").getByRole("button", { name: /Delta/ }).click();
		await expect(page.getByText(/· Delta/)).toBeVisible();
		expect((await api.delete(`/api/organizations/${picked}`)).ok()).toBe(true);
		await button(page, en ? "Apply import" : "確認匯入").click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.click();
		await expect(
			page.getByText(en ? /selected organization no longer exists/ : /所選的組織已不存在/),
		).toBeVisible();
		const link = page.getByRole("link", { name: /Pat/ });
		await expect(link).toBeVisible();
		const detail = await api.get(`/api${await link.getAttribute("href")}`);
		expect(personDetailSchema.parse(await detail.json()).identities[0]?.organization?.id).toBe(
			automatic,
		);
		await check(page);
	});
}

test("an oversized matched contact leaves the other import decisions usable", async ({
	page,
	installation,
}) => {
	await seed(installation);
	await page.goto("/export");
	await page.getByLabel("選擇 vCard 或 CSV").setInputFiles({
		name: "members.vcf",
		mimeType: "text/vcard",
		buffer: Buffer.from(
			[
				"BEGIN:VCARD",
				"VERSION:3.0",
				"FN:Many",
				...Array(101).fill("ORG:測試工坊"),
				"END:VCARD",
				"BEGIN:VCARD",
				"VERSION:3.0",
				"FN:Valid",
				"ORG:River",
				"END:VCARD",
				"",
			].join("\r\n"),
		),
	});
	await button(page, "預覽匯入").click();
	await expect(page.getByText("匯入至組織 · 測試工坊")).toHaveCount(101);
	await expect(button(page, "搜尋現有組織")).toHaveCount(1);
	await button(page, "確認匯入").click();
	await confirm(page);
	await expect(page.getByRole("link", { name: /已新增.*Valid/ })).toBeVisible();
	await expect(page.getByText(/新增 1 筆 · 更新 0 筆 · 略過 0 筆 · 錯誤 1 筆/)).toBeVisible();
	await check(page);
});
