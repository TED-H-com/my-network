import { join } from "node:path";
import type { Page } from "@playwright/test";
import { openSqlite } from "../../src/server/db/connect.ts";
import { googleDeleteKey } from "../../src/server/domain/merge.ts";
import { editFromDetail } from "../../src/shared/edit.ts";
import { personDetailSchema, tagSchema } from "../../src/shared/model.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({ google: true });

// Hold the same lease or reservation as a running Google request.
async function withGoogleLease(dataDir: string, check: () => Promise<void>, key = "google_busy") {
	const store = openSqlite(join(dataDir, "my-network.db"));
	const owner = "browser-test";
	try {
		await store.db
			.insertInto("auth_secret")
			.values({ key, value_json: owner, updated_at: new Date().toISOString() })
			.execute();
		await check();
	} finally {
		await store.db
			.deleteFrom("auth_secret")
			.where("key", "=", key)
			.where("value_json", "=", owner)
			.execute();
		await store.close();
	}
}

for (const reason of ["sync", "deletion"] as const)
	test(`explains why undo and permanent erasure wait for Google ${reason} in both languages`, async ({
		installation,
		page,
	}) => {
		const { api, dataDir } = installation;
		async function add(latin: string) {
			const result = await api.post("/api/people", {
				data: { edit: person({ latin }), baseUpdatedAt: null },
			});
			return personDetailSchema.parse(await result.json());
		}
		const kept = await add("Alex");
		const source = await add("Taylor");
		expect(
			(await api.post(`/api/people/${kept.id}/merge`, { data: { mergedId: source.id } })).ok(),
		).toBe(true);
		await page.goto(`/people/${source.id}`);
		await withGoogleLease(
			dataDir,
			async () => {
				for (const [undo, confirm, deleting] of [
					["取消合併", "確認", "Google 正在刪除這筆聯絡人，請等刪除完成後再試一次。"],
					[
						"Undo merge",
						"Confirm",
						"Google is deleting this contact. Try again when deletion finishes.",
					],
				] as const) {
					const zh = undo === "取消合併";
					const message =
						reason === "deletion"
							? deleting
							: zh
								? "正在同步 Google 聯絡人，請等同步完成後再試一次。"
								: "Google Contacts sync is running. Try again when it finishes.";
					await page.getByRole("button", { name: undo, exact: true }).click();
					await page
						.getByRole("dialog")
						.getByRole("button", { name: confirm, exact: true })
						.click();
					await expect(page.getByText(message)).toBeVisible();
					await expectNoHorizontalOverflow(page);
					await page.goto(`/people/${kept.id}`);
					await page.getByRole("button", { name: zh ? "更多操作" : "More actions" }).click();
					const erase = zh ? "永久刪除聯絡人" : "Delete contact permanently";
					await page.getByRole("menuitem", { name: erase }).click();
					const dialog = page.getByRole("dialog");
					await dialog.getByRole("button", { name: erase }).click();
					await dialog.getByRole("button", { name: confirm, exact: true }).click();
					await expect(page.getByText(message)).toBeVisible();
					await expectNoHorizontalOverflow(page);
					if (zh) {
						await page.goto(`/people/${source.id}`);
						await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
						await page.reload();
					}
				}
			},
			reason === "deletion" ? googleDeleteKey(source.id) : "google_busy",
		);
	});

test("role undo explains Google sync and succeeds on retry", async ({
	installation: { api, dataDir },
	page,
}) => {
	const edit = person(
		{ latin: "Taylor" },
		{ identities: [identity({ latin: "North" }, []), identity({ latin: "South" }, [])] },
	);
	const saved = personDetailSchema.parse(
		await (await api.post("/api/people", { data: { edit, baseUpdatedAt: null } })).json(),
	);
	const [kept, merged] = saved.identities;
	if (!kept || !merged) throw new Error("Expected two roles");
	const result = await api.post(`/api/people/${saved.id}/identities/${kept.id}/merge`, {
		data: { mergedId: merged.id, baseUpdatedAt: saved.updatedAt },
	});
	expect(result.ok()).toBeTruthy();
	const { mergeId } = await result.json();
	await page.goto(`/people/${saved.id}?mergedRole=${merged.id}&mergeId=${mergeId}`);
	const undo = async () => {
		await page.getByRole("button", { name: "取消合併", exact: true }).click();
		await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
	};
	await withGoogleLease(dataDir, async () => {
		await undo();
		await expect(page.getByText("正在同步 Google 聯絡人，請等同步完成後再試一次。")).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});
	await undo();
	await expect(page).toHaveURL(`/people/${saved.id}`);
});

test("reviews just the differing Google subfields and a deleted contact in both languages", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const edit = person({ latin: "Local Contact", local: "測試聯絡人" });
	const first = personDetailSchema.parse(
		await (await api.post("/api/people", { data: { edit, baseUpdatedAt: null } })).json(),
	);
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await expect(section.getByLabel("授權重新導向 URI", { exact: true })).toHaveValue(
		`${installation.url}/api/google/callback`,
	);
	await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await expectNoHorizontalOverflow(page);
	await button("連結 Google").click();
	await expect(section.getByText("已連結", { exact: true })).toBeVisible();
	await button("立即傳送").click();
	await expect(section.getByText(/新增 1 · 更新 0/)).toBeVisible();
	const resource = [...mock.control.google.contacts.keys()][0];
	if (!resource) throw new Error("Expected a Google contact");
	// An independent Google edit now appears in Review on Send, before any Receive.
	mock.control.google.edit(resource, { phoneNumbers: [{ value: "555-0111" }] });
	await button("立即傳送").click();
	await section.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	await expect(page.getByRole("heading", { name: "Google 聯絡人有變更" })).toBeVisible();
	await expect(page.getByText(/555-0111/).first()).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await button("採用 Google 的變更").click();
	await expect(button("採用 Google 的變更")).toHaveCount(0);
	const saved = personDetailSchema.parse(await (await api.get(`/api/people/${first.id}`)).json());
	expect(saved.contacts).toMatchObject([{ value: "555-0111" }]);

	await page.goto("/settings?section=google");
	mock.control.google.edit(resource, {
		names: [
			{
				familyName: "測試聯絡人 Local Contact",
				phoneticFamilyName: "Remote reading",
				phoneticGivenName: "Unchanged reading",
			},
		],
		biographies: [{ value: "Google edit" }],
	});
	const response = await api.put(`/api/people/${first.id}`, {
		data: {
			edit: { ...editFromDetail(saved), reading: "Local reading", note: "My edit" },
			baseUpdatedAt: saved.updatedAt,
		},
	});
	expect(response.status(), await response.text()).toBe(200);
	await button("立即傳送").click();
	await section.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	await expect(page.getByText("My edit", { exact: true })).toBeVisible();
	await expect(page.getByText("Google edit", { exact: true })).toBeVisible();
	await expect(page.locator("fieldset dt")).toHaveText(["姓名", "備註", "姓名", "備註"]);
	await expect(page.getByText("姓的讀音 · Local reading")).toBeVisible();
	await expect(page.getByText("姓的讀音 · Remote reading")).toBeVisible();
	await expect(page.locator("fieldset:has(dt)")).not.toContainText(
		/Unchanged reading|phonetic|familyName/,
	);
	await expect(page.getByText("555-0111")).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(page.locator("fieldset dt")).toHaveText(["Name", "Notes", "Name", "Notes"]);
	await expect(page.getByText("Phonetic family name · Local reading")).toBeVisible();
	await expect(page.getByText("Phonetic family name · Remote reading")).toBeVisible();
	await expect(page.locator("fieldset:has(dt)")).not.toContainText(
		/Unchanged reading|phonetic|familyName/,
	);
	await withGoogleLease(installation.dataDir, async () => {
		await button("Send mine").click();
		await expect(
			page.getByText("Google Contacts sync is running. Try again when it finishes."),
		).toBeVisible();
	});
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "zh-TW"));
	await page.reload();
	await button("稍後決定").click();
	await expect(page.getByText("已保留在待確認清單中。")).toBeVisible();
	await button("傳送我的版本").click();
	await expect(button("傳送我的版本")).toHaveCount(0);
	expect(mock.control.google.contacts.get(resource)).toMatchObject({
		names: [
			{
				familyName: "測試聯絡人 Local Contact",
				phoneticFamilyName: "Local reading",
				phoneticGivenName: "Unchanged reading",
			},
		],
		biographies: [{ value: "My edit" }],
		phoneNumbers: [{ value: "555-0111" }],
	});
	mock.control.google.deleteContact(resource);
	await page.goto("/settings?section=google");
	await button("立即傳送").click();
	await section.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	await expect(page.getByRole("heading", { name: "Google 聯絡人已刪除" })).toBeVisible();
	await expect(button("保留在這裡並停止傳送")).toBeVisible();
	await expect(button("下次傳送時重新建立")).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(page.getByRole("heading", { name: "Contact deleted in Google" })).toBeVisible();
	await expect(button("Keep here and stop sending")).toBeVisible();
	await expect(button("Create again at the next send")).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await button("Keep here and stop sending").click();
	await expect(button("Keep here and stop sending")).toHaveCount(0);
});

test("reviews a job change, a removed phone and a paired phone edit in both languages", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const edit = person(
		{ latin: "David" },
		{
			identities: [identity({ latin: "North" }, [{ latin: "Director" }])],
			contacts: [contact("phone", "0912345678"), contact("phone", "0933333333")],
		},
	);
	const first = personDetailSchema.parse(
		await (await api.post("/api/people", { data: { edit, baseUpdatedAt: null } })).json(),
	);
	await page.goto("/settings?section=google");
	const settings = page.getByRole("region", { name: "Google 聯絡人" });
	await settings.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await settings.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await settings.getByRole("button", { name: "連結 Google", exact: true }).click();
	const send = settings.getByRole("button", { name: "立即傳送" });
	await send.click();
	await expect(settings.getByText(/新增 1 · 更新 0/)).toBeVisible();
	const google = mock.control.google;
	const [resource] = google.contacts.keys();
	if (!resource) throw new Error("Expected a Google contact");
	google.edit(resource, {
		organizations: [{ name: "North", title: "VP", metadata: { primary: true } }],
		phoneNumbers: [
			{ type: "Office", value: "+886912345678" },
			{ type: "Work", value: "+886933333333" },
		],
	});
	const updated = await api.put(`/api/people/${first.id}`, {
		data: {
			edit: {
				...edit,
				identities: [identity({ latin: "South" }, [{ latin: "Chair" }])],
				contacts: [contact("phone", "0933333333", { label: "Office" })],
			},
			baseUpdatedAt: first.updatedAt,
		},
	});
	expect(updated.status(), await updated.text()).toBe(200);
	await send.click();
	await settings.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	const card = page.locator("fieldset:has(dt)");
	await expect(card.locator("dd")).toHaveText([
		"將新增 名稱 · South 職稱 · Chair",
		"內容 · +886933333333 類型 · Office",
		"將移除 名稱 · North 職稱 · VP",
		"內容 · +886933333333 類型 · Work 將移除 類型 · Office 內容 · +886912345678",
	]);
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(card.locator("dd")).toHaveText([
		"Will add Name · South Title · Chair",
		"Value · +886933333333 Type · Office",
		"Will remove Name · North Title · VP",
		"Value · +886933333333 Type · Work Will remove Type · Office Value · +886912345678",
	]);
	await expectNoHorizontalOverflow(page);
	await page.getByRole("button", { name: "Send mine" }).click();
	await expect(card).toHaveCount(0);
	expect(google.contacts.get(resource)?.organizations).toEqual([
		{ name: "South", title: "Chair", department: "" },
	]);
	expect(google.contacts.get(resource)?.phoneNumbers).toEqual([
		{ type: "Office", value: "+886933333333" },
	]);
});

test("explains missing email access and confirms starting over with another account", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const google = mock.control.google;
	google.emailVerified = false;
	await api.post("/api/people", {
		data: { edit: person({ latin: "Selected" }), baseUpdatedAt: null },
	});
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	const button = (name: string) => section.getByRole("button", { name, exact: true });
	const connect = async () => {
		await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
		await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
		await button("連結 Google").click();
	};
	await withGoogleLease(installation.dataDir, async () => {
		await connect();
		await expect(
			section.getByText("正在同步 Google 聯絡人，請等同步完成後再試一次。"),
		).toBeVisible();
	});
	await connect();
	await expect(section.getByText(/資料存取權.*email/)).toBeVisible();
	google.emailVerified = true;
	await connect();
	await expect(section.getByText(google.email, { exact: true })).toBeVisible();
	await button("立即傳送").click();
	await expect(section.getByText(/新增 1 · 更新 0/)).toBeVisible();
	await button("中斷連結").click();
	google.email = "another-google-account-for-contacts@example.com";
	await button("連結 Google").click();
	await expect(section.getByText(google.email, { exact: true })).toBeVisible();
	await expect(section.getByText(/原本的聯絡人連結屬於 me@example.com/)).toBeVisible();
	await expect(button("立即傳送")).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
	const reset = "使用新帳戶重新開始";
	await button(reset).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText(/原帳戶的 Google 聯絡人會保留/)).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await dialog.getByRole("button", { name: "取消", exact: true }).click();
	await button(reset).click();
	await dialog.getByRole("button", { name: reset }).click();
	await button("立即傳送").click();
	await expect(section.getByText(/新增 1 · 更新 0/)).toBeVisible();
	expect(google.contacts.size).toBe(2);
});

test("shows stopped contacts, previews both outcomes and resumes from Settings and the person page", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const { google } = mock.control;
	async function add(latin: string) {
		const result = await api.post("/api/people", {
			data: { edit: person({ latin }), baseUpdatedAt: null },
		});
		return personDetailSchema.parse(await result.json());
	}
	const first = await add("Alex");
	const second = await add("Taylor");
	const settings = "/settings?section=google";
	await page.goto(settings);
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await section.getByRole("button", { name: "連結 Google", exact: true }).click();
	const send = section.getByRole("button", { name: "立即傳送" });
	await send.click();
	await expect(section.getByText(/新增 2 · 更新 0/)).toBeVisible();
	const saved = new Map(google.contacts);
	for (const key of saved.keys()) google.deleteContact(key);
	await send.click();
	await section.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	const stop = page.getByRole("button", { name: "保留在這裡並停止傳送" });
	await expect(stop).toHaveCount(2);
	await stop.first().click();
	await expect(stop).toHaveCount(1);
	await stop.click();
	await expect(stop).toHaveCount(0);
	await page.goto(settings);
	await expect(section.getByText("已停止傳送 2 人")).toBeVisible();
	await expect(section.getByText(/上次傳送於 .*Asia\/Taipei/)).toHaveCount(2);
	const again = section.getByRole("button", { name: "恢復傳送「Alex」" });
	await again.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText(/下次傳送時會在 Google 新增/)).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await dialog.getByRole("button", { name: "取消", exact: true }).click();
	await expect(again).toBeVisible();
	await section.getByRole("link", { name: "Alex", exact: true }).click();
	await expect(page).toHaveURL(`/people/${first.id}`);
	await expect(page.getByText("已停止將這位聯絡人傳送到 Google。")).toBeVisible();
	await expect(page.getByRole("button", { name: "恢復傳送「Alex」" })).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.goto(settings);
	await expect(page.getByText("Stopped 2", { exact: true })).toBeVisible();
	await expect(page.getByText(/Last sent .*Asia\/Taipei/)).toHaveCount(2);
	await page.getByRole("button", { name: "Send again for Alex" }).click();
	await expect(dialog.getByText(/next send will create a new contact/)).toBeVisible();
	await dialog.getByRole("button", { name: "Send again", exact: true }).click();
	await expect(page.getByText("Stopped 1", { exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "Send again for Alex" })).toHaveCount(0);
	expect(google.contacts.size).toBe(0);
	await expectNoHorizontalOverflow(page);
	const kept = await add("Kept");
	const merged = await api.post(`/api/people/${kept.id}/merge`, { data: { mergedId: second.id } });
	expect(merged.status()).toBe(200);
	await page.goto(`/people/${second.id}`);
	await expect(page.getByText(/Sending to Google stays stopped for the kept person/)).toBeVisible();
	await page.getByRole("link", { name: "Kept", exact: true }).click();
	const stopped = page.getByText("Sending to Google is stopped for this person.");
	await expect(stopped).toBeVisible();
	for (const [key, value] of saved) google.edit(key, value);
	await page.getByRole("button", { name: "Send again for Kept" }).click();
	await expect(dialog.getByText(/Google still has this contact.*compare changes/)).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await dialog.getByRole("button", { name: "Send again", exact: true }).click();
	await expect(stopped).toHaveCount(0);
	await page.goto(settings);
	await expect(page.getByText("Stopped 0", { exact: true })).toBeVisible();
});

test("reviews extra Google contacts in both languages, keeps one and confirms deleting the other", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const { google } = mock.control;
	async function add(latin: string) {
		const result = await api.post("/api/people", {
			data: { edit: person({ latin }), baseUpdatedAt: null },
		});
		return personDetailSchema.parse(await result.json());
	}
	const kept = await add("Alex");
	const first = await add("Taylor");
	const second = await add("Sam");
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await section.getByRole("button", { name: "連結 Google", exact: true }).click();
	const send = section.getByRole("button", { name: "立即傳送" });
	await send.click();
	await expect(section.getByText(/新增 3 · 更新 0/)).toBeVisible();
	for (const person of [first, second]) {
		const result = await api.post(`/api/people/${kept.id}/merge`, {
			data: { mergedId: person.id },
		});
		expect(result.status()).toBe(200);
	}
	const entry = [...google.contacts].find(([, fields]) =>
		JSON.stringify(fields.names).includes("Taylor"),
	);
	if (!entry) throw new Error("Missing Taylor");
	google.edit(entry[0], {
		phoneNumbers: [{ value: "555-0199" }],
		biographies: [{ value: "Google-only details" }],
	});
	await send.click();
	await section.getByRole("link", { name: "查看 Google 待確認項目（2）" }).click();
	const card = page.getByRole("article").filter({ hasText: "Google-only details" });
	const dialog = page.getByRole("dialog");
	await expect(card).toContainText("「Taylor」已併入「Alex」");
	await expect(card).toContainText("內容 · 555-0199");
	await expect(card.getByRole("button", { name: "在 Google 保留這筆聯絡人" })).toBeVisible();
	await expect(card.getByRole("button", { name: "稍後決定" })).toBeVisible();
	await withGoogleLease(
		installation.dataDir,
		async () => {
			await card.getByRole("button", { name: "稍後決定" }).click();
			await expect(
				card.getByText("Google 正在刪除這筆聯絡人，請等刪除完成後再試一次。"),
			).toBeVisible();
		},
		googleDeleteKey(first.id),
	);
	await expectNoHorizontalOverflow(page);
	await card.getByRole("button", { name: "在 Google 刪除這筆聯絡人" }).click();
	await expect(dialog).toContainText(
		"這會刪除 Google 中多出來的那筆聯絡人。「我的人脈」會保留所有資料。",
	);
	await expectNoHorizontalOverflow(page);
	await dialog.getByRole("button", { name: "取消", exact: true }).click();
	expect(google.contacts.size).toBe(3);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(card).toContainText("You merged “Taylor” into “Alex”");
	await expect(card).toContainText("Value · 555-0199");
	await withGoogleLease(
		installation.dataDir,
		async () => {
			await card.getByRole("button", { name: "Decide later" }).click();
			await expect(
				card.getByText("Google is deleting this contact. Try again when deletion finishes."),
			).toBeVisible();
		},
		googleDeleteKey(first.id),
	);
	await card.getByRole("button", { name: "Decide later" }).click();
	await expect(card.getByText("Kept in Review for later.")).toBeVisible();
	await page
		.getByRole("article")
		.filter({ hasText: "“Sam”" })
		.getByRole("button", { name: "Keep it in Google" })
		.click();
	await expect(page.getByRole("article")).toHaveCount(1);
	expect(google.contacts.size).toBe(3);
	await expectNoHorizontalOverflow(page);
	const remove = "Delete it in Google";
	await card.getByRole("button", { name: remove }).click();
	await expect(dialog).toContainText(
		"This deletes the extra contact in Google. My Network keeps all its data.",
	);
	await expectNoHorizontalOverflow(page);
	await dialog.getByRole("button", { name: remove }).click();
	await expect(card).toHaveCount(0);
	expect(google.contacts.has(entry[0])).toBe(false);
	expect(google.contacts.size).toBe(2);
	await page.goto(`/people/${first.id}`);
	await page.getByRole("button", { name: "Undo merge" }).click();
	await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
	await expect(
		page.getByText(/The next send that includes this person will create a new Google contact/),
	).toBeVisible();
	await expectNoHorizontalOverflow(page);
});

test("identifies the other person sharing a Google contact in both languages", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const { google } = mock.control;
	let alexId = "";
	for (const latin of ["Alex", "Taylor"]) {
		const result = await api.post("/api/people", {
			data: { edit: person({ latin }), baseUpdatedAt: null },
		});
		expect(result.ok()).toBe(true);
		if (latin === "Alex") alexId = personDetailSchema.parse(await result.json()).id;
	}
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await section.getByRole("button", { name: "連結 Google", exact: true }).click();
	const send = section.getByRole("button", { name: "立即傳送" });
	await send.click();
	await expect(section.getByText(/新增 2 · 更新 0/)).toBeVisible();
	function resource(name: string) {
		const entry = [...google.contacts].find(([, fields]) =>
			JSON.stringify(fields.names).includes(name),
		);
		if (!entry) throw new Error(`Missing ${name}`);
		return entry[0];
	}
	const taylor = resource("Taylor");
	const alex = resource("Alex");
	google.fold(taylor, alex);
	await send.click();
	await section.getByRole("link", { name: /查看 Google 待確認項目/ }).click();
	const card = page.getByRole("article");
	await expect(card.getByRole("heading")).toHaveText("兩人連結到同一筆 Google 聯絡人");
	await expect(card.getByRole("link", { name: /Taylor/ })).toBeVisible();
	await expect(card).toContainText("Google 現在將這位聯絡人列在「Alex」的聯絡人資料中");
	await expect(card.getByRole("button", { name: "保留在這裡並停止傳送" })).toBeVisible();
	await expect(card.getByRole("button", { name: "下次傳送時重新建立" })).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(card.getByRole("heading")).toHaveText("Two people share one Google contact");
	await expect(card).toContainText(
		"Google now lists this person under the contact linked to “Alex”",
	);
	await expect(card.getByRole("button", { name: "Keep here and stop sending" })).toBeVisible();
	await expectNoHorizontalOverflow(page);
	const answer = page.waitForRequest("**/api/review/*/answer");
	await card.getByRole("button", { name: "Create again at the next send" }).click();
	expect((await answer).postDataJSON()).toEqual({
		action: "google_deleted",
		decision: "recreate",
		resourceName: taylor,
		mergedWith: { personId: alexId, resourceName: alex },
	});
	await expect(card).toHaveCount(0);
	expect(google.contacts.size).toBe(1);
});

async function connectGoogle(page: Page) {
	await page.goto("/settings?section=google");
	const section = page.getByRole("region", { name: "Google 聯絡人" });
	await section.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await section.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await section.getByRole("button", { name: "連結 Google", exact: true }).click();
	return section;
}

test("an Everyone draft names a newly selected Google tag in the live hint", async ({
	page,
	installation: { api },
}) => {
	const path = "/api/google/options";
	const createTag = async (name: string) =>
		tagSchema.parse(
			await (await api.post("/api/tags", { data: { name, category: "custom" } })).json(),
		);
	const first = await createTag("Team");
	const base = { daily: false, tagIds: [first.id] };
	expect((await api.put(path, { data: { ...base, base: null } })).ok()).toBeTruthy();
	const section = await connectGoogle(page);
	await expect(section.getByLabel(first.name, { exact: true })).toBeChecked();
	const everyone = section.getByLabel("所有使用中的聯絡人");
	await everyone.check();
	const second = await createTag("Partners");
	const data = { daily: false, tagIds: [second.id], base };
	expect((await api.put(path, { data })).ok()).toBeTruthy();
	await expect(section.getByText(`目前儲存的值為「${second.name}」。`)).toBeVisible();
	await expect(everyone).toBeChecked();
	await expectNoHorizontalOverflow(page);
});

test("a stale Google schedule cannot restore everyone and both review actions work", async ({
	page,
	installation: { api },
}) => {
	const path = "/api/google/options";
	const tag = await (
		await api.post("/api/tags", { data: { name: "Team", category: "custom" } })
	).json();
	await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
	const section = await connectGoogle(page);
	const button = (name: string) => section.getByRole("button", { name, exact: true });
	const daily = section.getByLabel("每天自動先接收再傳送");
	const everyone = section.getByLabel("所有使用中的聯絡人");
	await expect(everyone).toBeChecked();
	const initial = { daily: false, tagIds: null };
	const limited = { daily: false, tagIds: [tag.id] };
	expect((await api.put(path, { data: { ...limited, base: initial } })).ok()).toBeTruthy();
	await daily.check();
	const submit = async (label: string, status: number) => {
		const reply = page.waitForResponse(
			(r) => r.url().endsWith(path) && r.request().method() === "PUT",
		);
		await button(label).click();
		const response = await reply;
		expect(response.status()).toBe(status);
		return response.request().postDataJSON();
	};
	expect(await submit("儲存", 409)).toEqual({ ...initial, daily: true, base: initial });
	await expect(section.getByRole("alert")).toContainText("設定已在別處變更");
	await expect(everyone).not.toBeChecked();
	await expect(section.getByLabel("Team", { exact: true })).toBeChecked();
	await expect(daily).toBeChecked();
	await expect(section.getByText("目前儲存的值為「Team」。")).toBeVisible();
	await expect(section.getByText("目前儲存的值為「已關閉」。")).toBeVisible();
	await expect(button("立即傳送")).toBeDisabled();
	await expect(button("立即接收")).toBeDisabled();
	await expectNoHorizontalOverflow(page);
	const applied = { ...limited, daily: true };
	expect(await submit("套用我的變更", 200)).toEqual({ ...applied, base: limited });
	await expect(button("立即傳送")).toBeEnabled();
	await expect(button("立即接收")).toBeEnabled();
	const read = async () => (await (await api.get("/api/google/status")).json()).options;
	expect(await read()).toEqual(applied);
	await everyone.check();
	expect((await api.put(path, { data: { ...limited, base: applied } })).ok()).toBeTruthy();
	await submit("儲存", 409);
	await expect(everyone).toBeChecked();
	await expect(daily).not.toBeChecked();
	await button("使用已儲存的值").click();
	await expect(everyone).not.toBeChecked();
	await expect(section.getByLabel("Team", { exact: true })).toBeChecked();
	await expect(button("立即傳送")).toBeEnabled();
	expect(await read()).toEqual(limited);
});

test("previews unlinked Google contacts, merges a match and reports the remaining count", async ({
	installation,
	page,
}) => {
	const { api, mock } = installation;
	const edit = person(
		{ latin: "Juniper Kite" },
		{ contacts: [contact("email", "juniper@example.test")] },
	);
	const original = personDetailSchema.parse(
		await (await api.post("/api/people", { data: { edit, baseUpdatedAt: null } })).json(),
	);
	const { google } = mock.control;
	google.edit("people/kite", {
		names: [{ givenName: "Juniper", familyName: "Kite" }],
		emailAddresses: [{ value: "juniper@example.test" }],
	});
	google.edit("people/fern", { names: [{ givenName: "Orbit", familyName: "Fern" }] });
	google.edit("people/wisp", { names: [{ givenName: "Amber", familyName: "Wisp" }] });
	await page.goto("/settings?section=google");
	const panel = page.getByRole("region", { name: "Google 聯絡人" });
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await panel.getByLabel("OAuth 用戶端 ID").fill("browser-client");
	await panel.getByLabel("OAuth 用戶端密鑰").fill("browser-secret");
	await button("連結 Google").click();
	await button("立即接收").click();
	await expect(panel.getByText(/有 3 筆聯絡人尚未連結/)).toBeVisible();
	await button("預覽匯入").click();
	await panel.getByRole("link", { name: /預覽已就緒 · 檢視 3 筆/ }).click();
	const match = page.getByRole("combobox", { name: /Juniper Kite/ });
	await expect(match).toHaveValue("skip");
	await match.selectOption(original.id);
	await page.getByRole("combobox", { name: /Amber Wisp/ }).selectOption("skip");
	await expectNoHorizontalOverflow(page);
	await button("確認匯入").click();
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
	await expect(page.getByText("新增 1 筆 · 更新 1 筆 · 略過 1 筆 · 錯誤 0 筆")).toBeVisible();
	await expect(page.getByRole("link", { name: /已更新.*Juniper/ })).toHaveAttribute(
		"href",
		`/people/${original.id}`,
	);
	await expectNoHorizontalOverflow(page);
	await page.getByRole("link", { name: "Google 聯絡人", exact: true }).click();
	await expect(panel.getByText(/有 1 筆聯絡人尚未連結/)).toBeVisible();
	await expect(panel.getByRole("link", { name: /預覽已就緒/ })).toHaveCount(0);
});
