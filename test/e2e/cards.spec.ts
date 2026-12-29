import { join } from "node:path";
import type { Page } from "@playwright/test";
import { openSqlite } from "../../src/server/db/connect.ts";
import { cardDetailSchema, cardListSchema, cardSummarySchema } from "../../src/shared/api.ts";
import { bilingual } from "../../src/shared/bilingual.ts";
import { type CardExtraction, emptyExtraction } from "../../src/shared/extraction.ts";
import { organizationDetailSchema, personDetailSchema } from "../../src/shared/model.ts";
import { draft } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { insertLegacyTag } from "../helpers/legacy-tags.ts";
import { personWithTags } from "../helpers/people.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectImagesLoaded, expectNoHorizontalOverflow } from "./support/layout.ts";

const mobile = "+1 202 555 0137";
function reading(org: string, uncertain = false): CardExtraction {
	return {
		...emptyExtraction(),
		person: { name: bilingual(uncertain ? "林測式" : "林測試", "Test Lin"), reading: "" },
		identities: [
			{
				organization: bilingual(org),
				organizationKind: "company",
				department: bilingual(),
				titles: [bilingual("主任")],
				contacts: [{ kind: "mobile", label: "", value: mobile, valueLatin: "", extension: "" }],
			},
		],
		uncertain: uncertain ? [{ path: "person.name.local", reason: "字跡模糊" }] : [],
	};
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const nameField = (page: Page) =>
	page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");
async function layout(page: Page) {
	await expectNoHorizontalOverflow(page);
	await expectImagesLoaded(page);
}
async function start(page: Page, both = false) {
	await page.goto("/capture");
	await captureFront(page, both);
}

async function captureFront(page: Page, both = false) {
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeVisible();
	const file = {
		name: "front.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Test Lin", mobile] }),
	};
	await page.locator("input[capture]").setInputFiles(file);
	await expect(page.getByRole("img", { name: "名片正面" })).toBeVisible();
	await layout(page);
	await button(page, "下一步").click();
	if (both) {
		await page.locator("input[type=file]:not([capture])").setInputFiles({
			...file,
			name: "back.jpg",
			buffer: await renderTestCard({ lines: ["Test Studio"] }),
		});
		await button(page, "下一步").click();
		await page
			.locator("input[type=file]:not([capture])")
			.setInputFiles("test/fixtures/faces/amelia-earhart-1.jpg");
		await expect(page.getByRole("img", { name: "拍下這個人" })).toBeVisible();
		await layout(page);
		await button(page, "下一步").click();
	} else {
		await button(page, "略過").click();
		await button(page, "略過").click();
	}
	await page.getByLabel("場合").fill("測試交流會");
	await button(page, "儲存").click();
}
async function confirmCard(page: Page) {
	await expect(page.getByRole("heading", { name: "確認前預覽" })).toBeVisible();
	await button(page, "確認名片").click();
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
}
async function list(installation: Installation) {
	return cardListSchema.parse(await (await installation.api.get("/api/cards")).json()).items;
}
for (const language of ["zh-TW", "en"] as const) {
	test(`Match explains the tag limit at preview and confirmation in ${language}`, async ({
		page,
		installation,
	}) => {
		const { api } = installation;
		const created = await api.post("/api/people", {
			data: { edit: personWithTags("Ana", 200), baseUpdatedAt: null },
		});
		expect(created.status()).toBe(201);
		installation.mock.control.defaultValue = reading("紙鳶測試社");
		await start(page);
		await expect
			.poll(async () => (await list(installation))[0]?.extractionStatus, { timeout: 20000 })
			.toBe("done");
		const en = language === "en";
		if (en) await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
		const path = `/cards/${(await list(installation))[0]?.id}`;
		await page.goto(path);
		await button(page, en ? "Add tag" : "新增標籤").click();
		const field = page.getByRole("textbox", { name: en ? "Tag" : "標籤", exact: true });
		// An unfinished blank draft field is still editable and can be saved for later.
		await expect(button(page, en ? "Save draft" : "儲存草稿")).toBeEnabled();
		await field.fill("★");
		await expect(field).toHaveAccessibleDescription(
			en
				? "A tag name cannot contain only symbols or punctuation."
				: "標籤名稱不能只有符號或標點。",
		);
		await expect(button(page, en ? "Save draft" : "儲存草稿")).toBeDisabled();
		await expect(button(page, en ? "Other contacts…" : "其他聯絡人…")).toBeDisabled();
		await page
			.getByRole("link", { name: en ? "Contacts" : "聯絡人", exact: true })
			.first()
			.click();
		await expect(button(page, en ? "Save and leave" : "儲存並離開")).toBeDisabled();
		await page.keyboard.press("Escape");
		await field.fill("Optics");
		await expect(button(page, en ? "Save draft" : "儲存草稿")).toBeEnabled();
		const search = button(page, en ? "Other contacts…" : "其他聯絡人…");
		const pick = button(page, en ? "Choose Ana" : "是這位：Ana");
		const confirm = button(page, en ? "Confirm card" : "確認名片");
		const explanation = page.getByText(
			en
				? "Nothing was saved. One contact would exceed the limit of 200 tags."
				: "這次未儲存任何變更，因為有一位聯絡人的標籤會超過 200 個。",
		);
		await search.click();
		const refused = page.waitForResponse(`**/api${path}/preview`);
		await pick.click();
		const response = await refused;
		expect(response.status()).toBe(409);
		await expect(explanation).toBeVisible();
		await expect(confirm).toHaveCount(0);
		await layout(page);

		// Preview an existing tag, then replay the same refusal at write time.
		await field.fill("Group 1");
		await search.click();
		await pick.click();
		await expect(confirm).toBeVisible();
		async function submit() {
			await confirm.click();
			await page
				.getByRole("dialog")
				.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
				.click();
		}
		// A stale contact triggers a fresh preview. Its notice must not mask a later refusal.
		const { id } = personDetailSchema.parse(await created.json());
		const changed = await api.post(`/api/people/${id}/contacted`, { data: { date: "2026-01-02" } });
		expect(changed.ok()).toBe(true);
		const refreshed = page.waitForResponse(`**/api${path}/preview`);
		await submit();
		expect((await refreshed).status()).toBe(200);
		const notice = page.getByText(en ? /The contact changed/ : /聯絡人已變更/);
		await expect(notice).toBeVisible();
		const refusal = await response.json();
		await page.route(`**/api${path}/confirm`, (route) =>
			route.fulfill({ status: 409, json: refusal }),
		);
		let previews = 0;
		page.on("request", (request) => {
			if (request.url().endsWith(`/api${path}/preview`)) previews++;
		});
		await submit();
		await expect(notice).toHaveCount(0);
		await expect(explanation).toBeVisible();
		expect(previews).toBe(0);
		await layout(page);
	});
}

for (const writer of ["bulk", "legacy"] as const) {
	test(`Match handles a real refusal after a ${writer} addition fills the last slot`, async ({
		page,
		installation,
	}) => {
		const { api, dataDir } = installation;
		const { id } = personDetailSchema.parse(
			await (
				await api.post("/api/people", {
					data: { edit: personWithTags("Ana", 199), baseUpdatedAt: null },
				})
			).json(),
		);
		const extraction = emptyExtraction();
		extraction.person.name.latin = "Bo";
		installation.mock.control.defaultValue = extraction;
		const upload = await api.post("/api/cards", {
			multipart: {
				front: {
					name: "front.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard(),
				},
			},
		});
		const path = `/cards/${cardSummarySchema.parse(await upload.json()).id}`;
		const card = async () => cardDetailSchema.parse(await (await api.get(`/api${path}`)).json());
		await expect.poll(async () => (await card()).extractionStatus, { timeout: 20000 }).toBe("done");
		await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
		await page.goto(path);
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		await button("Add tag").click();
		await page.getByRole("textbox", { name: "Tag", exact: true }).fill("Optics");
		await button("Other contacts…").click();
		await button("Choose Ana").click();
		await expect(button("Confirm card")).toBeVisible();
		if (writer === "bulk") {
			const result = await api.post("/api/tags/bulk", {
				data: { personIds: [id], tag: { name: "Last", category: "custom" }, action: "add" },
			});
			expect(result.ok()).toBe(true);
		} else {
			// Simulate a historical link without changing updatedAt so the real writer check runs.
			const store = openSqlite(join(dataDir, "my-network.db"));
			try {
				await insertLegacyTag(store.db, id, "Last");
			} finally {
				await store.close();
			}
		}
		let previews = 0;
		page.on("request", (r) => {
			if (r.url().endsWith(`/api${path}/preview`)) previews++;
		});
		const refusal = page.waitForResponse(`**/api${path}/confirm`);
		await button("Confirm card").click();
		await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
		const response = await refusal;
		expect(response.status()).toBe(409);
		if (writer === "legacy")
			expect(await response.json()).toMatchObject({ error: { details: { reason: "tag_limit" } } });
		await expect(
			page.getByText("Nothing was saved. One contact would exceed the limit of 200 tags."),
		).toBeVisible();
		expect(previews).toBe(writer === "bulk" ? 1 : 0);
		expect((await card()).person).toBeNull();
		await expectNoHorizontalOverflow(page);
	});
}

async function reviewQueue(page: Page, installation: Installation, names: string[]) {
	await setUiLanguage(page, "en");
	const ids: string[] = [];
	// Oldest first, so the list shows the names in the order given.
	for (const name of names.toReversed()) {
		const response = await installation.api.post("/api/cards", {
			multipart: {
				front: {
					name: "card.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard({ lines: [name] }),
				},
				draft: JSON.stringify(draft({ local: name }, [])),
			},
		});
		expect(response.status()).toBe(201);
		ids.unshift(cardSummarySchema.parse(await response.json()).id);
	}
	await expect
		.poll(async () => (await list(installation)).map((card) => card.processStatus))
		.toEqual(names.map(() => "ready"));
	return ids;
}
async function threeDrafts(page: Page, installation: Installation) {
	const [first = "", middle = "", last = ""] = await reviewQueue(page, installation, [
		"Test Ash",
		"Test Birch",
		"Test Cedar",
	]);
	return { first, middle, last };
}

const draftUrl = (id: string) => `/cards/${id}?status=draft`;
const step = (page: Page, direction: "Next" | "Previous") =>
	page.getByRole("link", { name: `${direction} card`, exact: true });

test("card neighbours follow the filtered wall by keyboard through reload and Back", async ({
	page,
	installation,
}) => {
	const { first, middle, last } = await threeDrafts(page, installation);
	const filter = page.getByRole("radio", { name: "Needs review" });
	const requests: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname.endsWith("/neighbours")) requests.push(url.pathname + url.search);
	});
	await page.goto("/cards");
	await filter.press("Space");
	await expect(filter).toBeChecked();
	await page.getByRole("link", { name: /Test Ash/ }).press("Enter");
	await expect(page).toHaveURL(draftUrl(first));
	const next = step(page, "Next");
	const previous = step(page, "Previous");
	await expect(next).toHaveAttribute("href", draftUrl(middle));
	await expect(previous).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
	expect(requests).toEqual([`/api/cards/${first}/neighbours?status=draft`]);
	// From the page heading, tab past the shell actions and the unavailable previous card.
	for (let i = 0; i < 10 && !(await next.evaluate((el) => el === document.activeElement)); i++) {
		await page.keyboard.press("Tab");
	}
	await expect(next).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(draftUrl(middle));
	await expect(previous).toHaveAttribute("href", draftUrl(first));
	await page.reload();
	await expect(previous).toHaveAttribute("href", draftUrl(first));
	await expect(next).toHaveAttribute("href", draftUrl(last));
	await next.press("Enter");
	await expect(page).toHaveURL(draftUrl(last));
	await expect(previous).toHaveAttribute("href", draftUrl(middle));
	await expect(next).toHaveCount(0);
	await page.goBack();
	await expect(page).toHaveURL(draftUrl(middle));
	await page.goBack();
	await expect(page).toHaveURL(draftUrl(first));
	await page.goForward();
	await expect(page).toHaveURL(draftUrl(middle));
	await previous.press("Enter");
	await expect(page).toHaveURL(draftUrl(first));
	await button(page, "Back").press("Enter");
	await expect(page).toHaveURL("/cards?status=draft");
	await expect(filter).toBeChecked();
});

test("deep links without a wall filter show no card neighbours and make no lookup", async ({
	page,
	installation,
}) => {
	const { middle } = await threeDrafts(page, installation);
	const requests: string[] = [];
	page.on("request", (request) => {
		if (request.url().includes("/neighbours")) requests.push(request.url());
	});
	for (const query of ["", "?from=bookmark", "?status=invalid"]) {
		await page.goto(`/cards/${middle}${query}`);
		await expect(button(page, "Save draft")).toBeVisible();
		await expect(page.getByText(/^(Previous|Next) card$/)).toHaveCount(0);
		expect(requests).toEqual([]);
	}
});

test("card neighbours ask before leaving and honour Stay, Discard and Save", async ({
	page,
	installation,
}) => {
	const { first, middle } = await threeDrafts(page, installation);
	await page.goto(draftUrl(first));
	const field = page.getByLabel("Nickname", { exact: true });
	const next = step(page, "Next");
	const question = page.getByRole("dialog", { name: "Save changes before leaving?" });
	await field.fill("Discard this");
	await next.press("Enter");
	await expect(question).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(next).toBeFocused();
	await expect(field).toHaveValue("Discard this");
	await next.press("Enter");
	await button(page, "Discard changes and leave").press("Enter");
	await expect(page).toHaveURL(draftUrl(middle));
	await expect(field).toHaveValue("");
	await field.fill("Keep this");
	await step(page, "Previous").press("Enter");
	await button(page, "Save and leave").press("Enter");
	await expect(page).toHaveURL(draftUrl(first));
	await expect(field).toHaveValue("");
	await page.goBack();
	await expect(page).toHaveURL(draftUrl(middle));
	await expect(field).toHaveValue("Keep this");
	const saved = cardDetailSchema.parse(
		await (await installation.api.get(`/api/cards/${middle}`)).json(),
	);
	expect(saved.draft.person.nickname).toBe("Keep this");
});

test("card neighbours refresh on confirmation and continue among remaining drafts", async ({
	page,
	installation,
}) => {
	const { first, middle, last } = await threeDrafts(page, installation);
	await page.goto(draftUrl(middle));
	const next = step(page, "Next");
	await expect(next).toHaveAttribute("href", draftUrl(last));
	await page.getByLabel("Nickname", { exact: true }).fill("Confirmed");
	await page.getByLabel("Occasion", { exact: true }).fill("Test event");
	await button(page, "New contact").click();
	await button(page, "Confirm card").click();
	const refreshed = page.waitForResponse((r) =>
		r.url().endsWith(`/${middle}/neighbours?status=draft`),
	);
	await button(page, "Confirm").click();
	expect(await (await refreshed).json()).toEqual({ previous: first, next: last });
	await expect(button(page, "Save draft")).toHaveCount(0);
	await expect(page).toHaveURL(draftUrl(middle));
	await next.press("Enter");
	await expect(page).toHaveURL(draftUrl(last));
	await expect(step(page, "Previous")).toHaveAttribute("href", draftUrl(first));
	await expect(page.getByRole("dialog")).toHaveCount(0);
	expect(installation.mock.control.requests).toHaveLength(0);
});

test("card neighbours refresh on archive and restore and deletion returns to the filtered wall", async ({
	page,
	installation,
}) => {
	const { middle, last } = await threeDrafts(page, installation);
	await page.goto(draftUrl(middle));
	const next = step(page, "Next");
	await expect(next).toHaveAttribute("href", draftUrl(last));
	for (const action of ["Archive card", "Restore card"]) {
		const refreshed = page.waitForResponse((r) =>
			r.url().endsWith(`/${middle}/neighbours?status=draft`),
		);
		await button(page, action).click();
		if (action === "Archive card") await button(page, "Confirm").click();
		expect(await (await refreshed).json()).toMatchObject({ next: last });
		await expect(next).toHaveAttribute("href", draftUrl(last));
	}
	await button(page, "Delete card permanently").click();
	await button(page, "Confirm").click();
	await expect(page).toHaveURL("/cards?status=draft");
	await expect(page.getByRole("radio", { name: "Needs review" })).toBeChecked();
	await expect(page.getByRole("link", { name: /Test Cedar/ })).toBeVisible();
	await expect(page.getByRole("link", { name: /Test Birch/ })).toHaveCount(0);
});

test("confirmation keeps a card open while its list has another card, at either end, and then opens the contact", async ({
	page,
	installation,
}) => {
	const { first, middle, last } = await threeDrafts(page, installation);
	const next = step(page, "Next");
	const previous = step(page, "Previous");
	async function confirm() {
		await page.getByLabel("Occasion", { exact: true }).fill("Test event");
		await button(page, "New contact").click();
		await button(page, "Confirm card").click();
		await button(page, "Confirm").click();
		await expect(button(page, "Save draft")).toHaveCount(0);
	}
	// Only a next card.
	await page.goto(draftUrl(first));
	await expect(next).toHaveAttribute("href", draftUrl(middle));
	await expect(previous).toHaveCount(0);
	await confirm();
	await expect(page).toHaveURL(draftUrl(first));
	await expect(next).toHaveAttribute("href", draftUrl(middle));
	// Only a previous card.
	await page.goto(draftUrl(last));
	await expect(previous).toHaveAttribute("href", draftUrl(middle));
	await expect(next).toHaveCount(0);
	await confirm();
	await expect(page).toHaveURL(draftUrl(last));
	// The last card waiting in this list: nothing is left to continue with.
	await previous.click();
	await expect(page).toHaveURL(draftUrl(middle));
	for (const label of ["Previous card", "Next card"])
		await expect(page.getByText(label, { exact: true })).toHaveAttribute("aria-disabled", "true");
	await page.getByLabel("Occasion", { exact: true }).fill("Test event");
	await button(page, "New contact").click();
	await button(page, "Confirm card").click();
	await button(page, "Confirm").click();
	await expect(page).toHaveURL(/\/people\/[0-9a-f-]{36}$/);
	await expect(page.getByRole("heading", { name: "Test Birch" })).toBeVisible();
	await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the dashboard list of cards awaiting confirmation opens the wall with that filter", async ({
	page,
	installation,
}) => {
	const { middle } = await threeDrafts(page, installation);
	expect((await installation.api.post(`/api/cards/${middle}/archive`)).ok()).toBe(true);
	await page.goto("/");
	await page.locator('main a[href="/cards?status=draft"]').first().click();
	await expect(page).toHaveURL("/cards?status=draft");
	await expect(page.getByRole("radio", { name: "Needs review" })).toBeChecked();
	await expect(page.getByRole("link", { name: /Test Ash/ })).toBeVisible();
	await expect(page.getByRole("link", { name: /Test Birch/ })).toHaveCount(0);
	// All shows the same cards here, so the chosen filter is what the address carries.
	await page.getByRole("radio", { name: "Archived" }).press("Space");
	await expect(page).toHaveURL("/cards?status=archived");
	await expect(page.getByRole("link", { name: /Test Birch/ })).toBeVisible();
	await page.getByRole("radio", { name: "All" }).press("Space");
	await expect(page).toHaveURL("/cards");
	// Choosing a filter replaces the entry, so Back leaves the wall in one step.
	await page.goBack();
	await expect(page).toHaveURL("/");
});

test("capture both sides and a face, review, then add a second role by mobile", async ({
	page,
	installation,
}) => {
	installation.mock.control.enqueue({ value: reading("紙鳶測試社", true) });
	await start(page, true);
	await expect(button(page, "查看這張名片")).toBeEnabled();
	await page.goto("/cards");
	const tile = page.getByRole("link", { name: /林測式/ });
	await expect(tile).toBeVisible({ timeout: 20000 });
	await layout(page);
	await tile.click();
	await expect(page.getByRole("tab", { name: "名片背面" })).toBeVisible();
	await expect(page.getByRole("img", { name: "拍下這個人" })).toBeVisible();
	await expect(page.locator("#main-content").getByText("待確認", { exact: true })).toBeVisible();
	await expect(nameField(page)).toHaveValue("林測式");
	await expect(button(page, "確認名片")).toHaveCount(0);
	await expect(page.getByLabel("分機")).toHaveCount(0);
	await button(page, "更多欄位").last().click();
	await expect(page.getByLabel("分機")).toBeVisible();
	await page.getByLabel("聯絡類型").selectOption("email");
	await expect(page.getByLabel("分機")).toHaveCount(0);
	await page.getByLabel("聯絡類型").selectOption("mobile");
	await layout(page);
	await nameField(page).fill("林測試");
	await button(page, "確認無誤").click();
	await button(page, "儲存草稿").click();
	await expect(button(page, "儲存草稿")).toBeDisabled();
	const [summary] = await list(installation);
	const card = cardDetailSchema.parse(
		await (await installation.api.get(`/api/cards/${summary?.id}`)).json(),
	);
	expect(card.images).toHaveLength(2);
	expect(card.photos).toHaveLength(1);
	expect(card.relationship.occasion).toBe("測試交流會");
	await expect
		.poll(
			async () =>
				cardDetailSchema.parse(
					await (await installation.api.get(`/api/cards/${summary?.id}`)).json(),
				).draft.uncertain,
		)
		.toEqual([]);
	const face = page.getByRole("checkbox", { name: /照片中的人臉/ }).first();
	if (await face.count()) await face.check();
	await button(page, "新聯絡人").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
	const path = new URL(page.url()).pathname;
	installation.mock.control.enqueue({ value: reading("藍星測試社") });
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(page.getByText(/手機相同/)).toBeVisible({ timeout: 20000 });
	await page.getByRole("button", { name: /是這位：林測試/ }).click();
	await expect(page.getByText(/新增身分 藍星測試社/)).toBeVisible();
	const changed = await installation.api.post(`/api${path}/contacted`, {
		data: { date: "2026-01-02" },
	});
	expect(changed.ok()).toBe(true);
	await confirmCard(page);
	await expect(page.getByText(/聯絡人已變更/)).toBeVisible();
	await confirmCard(page);
	await expect(page).toHaveURL(path);
	const person = personDetailSchema.parse(await (await installation.api.get(`/api${path}`)).json());
	expect(person.identities).toHaveLength(2);
	expect(person.name.local).toBe("林測試");
});
test("failed reading allows manual entry and saving before leaving", async ({
	page,
	installation,
}) => {
	installation.mock.control.enqueue(...Array.from({ length: 8 }, () => ({ status: 400 })));
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(page.getByText("辨識失敗", { exact: true }).first()).toBeVisible({ timeout: 20000 });
	await nameField(page).fill("方測試");
	await button(page, "新增身分").click();
	await page
		.getByRole("group", { name: "組織名稱", exact: true })
		.getByLabel("中文／原文")
		.fill("測試學會");
	await button(page, "返回").click();
	await button(page, "儲存並離開").click();
	await page.getByRole("link", { name: /方測試/ }).click();
	await button(page, "新聯絡人").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
});
test("an offline capture uploads on the people screen and appears on the card wall", async ({
	page,
	context,
	installation,
}, info) => {
	installation.mock.control.defaultValue = reading("測試離線社");
	// Visit the lazy-loaded people screen while online so it can open offline.
	await page.goto("/people");
	const people = page.getByRole("region", { name: "聯絡人", exact: true });
	await expect(people).toBeVisible();
	const add =
		info.project.name === "phone"
			? page.getByRole("link", { name: "新增名片", exact: true })
			: page.getByRole("complementary").getByRole("button", { name: "新增名片", exact: true });
	await add.click();
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeVisible();
	const waiting = page.getByRole("link", { name: "1 張名片等待上傳" });
	await expect(waiting).toHaveCount(0);
	await context.setOffline(true);
	await expect(page.getByText(/目前處於離線狀態/)).toBeVisible();
	await captureFront(page);
	await expect(waiting).toHaveAttribute("href", "/cards");
	await expect(waiting).toHaveText("1");
	await layout(page);
	await page.getByRole("link", { name: "聯絡人", exact: true }).click();
	await expect(people).toBeVisible();
	await expect(waiting).toBeVisible();
	await layout(page);
	expect(await list(installation)).toHaveLength(0);
	await context.setOffline(false);
	await expect(page.getByText("名片已上傳", { exact: true })).toBeVisible();
	await expect(waiting).toHaveCount(0);
	await expect(page).toHaveURL("/people");
	expect(await list(installation)).toHaveLength(1);
	await page.getByRole("link", { name: "名片", exact: true }).click();
	await expect(page.getByRole("link", { name: /林測試/ })).toBeVisible({ timeout: 20000 });
	await layout(page);
});

const cacheSizes = (page: Page) =>
	page.evaluate(() =>
		(
			window as Window & typeof globalThis & { ownerCacheSizes(): [number, number] }
		).ownerCacheSizes(),
	);

async function cachedPersonalData(page: Page) {
	return page.evaluate(async () => {
		const entries: string[] = [];
		for (const name of await caches.keys()) {
			const cache = await caches.open(name);
			for (const request of await cache.keys()) {
				const path = new URL(request.url).pathname;
				if (
					path.startsWith("/api/") ||
					(await cache.match(request))?.headers.get("content-type")?.startsWith("image/")
				)
					entries.push(path);
			}
		}
		return { entries, searches: localStorage.getItem("my-network.recent-searches") };
	});
}

test("sign-out clears private data in both tabs and keeps unsent captures for the next sign-in", async ({
	page,
	context,
	installation,
}, info) => {
	const { api } = installation;
	const created = await api.post("/api/cards", {
		multipart: {
			front: { name: "original.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
		},
	});
	expect(created.status()).toBe(201);
	await page.goto("/people");
	await expect(page.getByRole("region", { name: "聯絡人", exact: true })).toBeVisible();
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
	});
	await page.getByRole("link", { name: "名片", exact: true }).click();
	await page.locator('#main-content a[href^="/cards/"]').first().click();
	const front = page.locator('#main-content img[src^="/api/blobs/"]').first();
	await front.click();
	const photo = page.getByRole("dialog").getByRole("img");
	await expect(photo).toBeVisible();
	await layout(page);
	// Simulate responses left by an older worker, including an image with no file extension.
	await photo.evaluate(async (image) => {
		const cache = await caches.open("my-network-previous");
		const url = (image as HTMLImageElement).src;
		await cache.addAll(["/api/people", url]);
		await cache.put("/preview", await fetch(url));
		localStorage.setItem(
			"my-network.recent-searches",
			JSON.stringify([{ mode: "q", text: "王大明" }]),
		);
	});
	expect((await cachedPersonalData(page)).entries).toContain("/preview");
	await page.keyboard.press("Escape");
	const other = await context.newPage();
	await other.goto("/people");
	await expect(other.getByRole("region", { name: "聯絡人", exact: true })).toBeVisible();
	expect((await cacheSizes(other))[0]).toBeGreaterThan(0);
	await context.route("**/api/cards", (route) =>
		route.request().method() === "POST" ? route.fulfill({ status: 503 }) : route.continue(),
	);
	const phone = info.project.name === "phone";
	await (phone
		? page.getByRole("link", { name: "新增名片", exact: true })
		: page.getByRole("complementary").getByRole("button", { name: "新增名片", exact: true })
	).click();
	await captureFront(page);
	await expect(page.getByRole("link", { name: "1 張名片等待上傳" })).toBeVisible();
	if (phone) await button(page, "更多").click();
	await page.getByRole("link", { name: "設定", exact: true }).click();
	expect((await cacheSizes(page))[0]).toBeGreaterThan(2);
	await button(page, "登出").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("尚有 1 張名片未上傳");
	await expectNoHorizontalOverflow(page);
	await dialog.getByRole("button", { name: "確認", exact: true }).click();
	for (const tab of [page, other]) {
		// Settings labels its own passphrase section and fields the same way, and a strict-mode
		// clash fails at once instead of retrying, so wait for the sign-in screen first.
		await expect(tab.getByRole("heading", { level: 1, name: "登入" })).toBeVisible();
		await expect(tab.getByLabel("通行密語")).toBeVisible();
		expect(await cacheSizes(tab)).toEqual([0, 0]);
	}
	await expect.poll(() => cachedPersonalData(page)).toEqual({ entries: [], searches: null });
	await other.close();
	await context.unroute("**/api/cards");
	await page.reload();
	await page.getByLabel("通行密語").fill(PASSPHRASE);
	await button(page, "登入").click();
	await expect(page.getByText("名片已上傳", { exact: true })).toBeVisible();
	expect(
		cardListSchema.parse(await (await context.request.get("/api/cards")).json()).items,
	).toHaveLength(2);
});

test("a capture rejected by an expired session resumes after signing back in", async ({
	page,
	context,
	installation,
}) => {
	await page.goto("/capture");
	await expect(page.getByRole("heading", { name: "名片正面" })).toBeVisible();
	const expired = page.waitForResponse((r) => r.url().endsWith("/api/cards") && r.status() === 401);
	await page.evaluate(() => localStorage.setItem("my-network.recent-searches", "[]"));
	await context.clearCookies();
	await captureFront(page);
	await expired;
	await expect(page).toHaveURL(/\/login\?/);
	expect((await cacheSizes(page))[0]).toBeGreaterThan(0);
	await expect.poll(() => cachedPersonalData(page)).toEqual({ entries: [], searches: null });
	expect(await list(installation)).toHaveLength(0);
	await page.getByLabel(/^通行密語/).fill(PASSPHRASE);
	await button(page, "登入").click();
	await expect(page.getByText("名片已上傳", { exact: true })).toBeVisible();
	expect(await list(installation)).toHaveLength(1);
});

test("stale draft and relationship saves keep the typed values until confirmed reload", async ({
	page,
	installation,
}) => {
	// Exercise the PUT conflict even when the event stream cannot warn the editor first.
	await page.route("**/api/events", (route) => route.abort());
	installation.mock.control.defaultValue = reading("測試編輯社");
	await start(page);
	await expect
		.poll(async () => (await list(installation))[0]?.extractionStatus, { timeout: 20000 })
		.toBe("done");
	await button(page, "查看這張名片").click();
	await expect(nameField(page)).toHaveValue("林測試", { timeout: 20000 });
	const path = `/api${new URL(page.url()).pathname}`;
	const opened = cardDetailSchema.parse(await (await installation.api.get(path)).json());
	const draft = structuredClone(opened.draft);
	draft.person.name.local = "另一台修改";
	for (const [part, field, save, body, latest] of [
		["draft", nameField(page), "儲存草稿", { draft }, "另一台修改"],
		[
			"relationship",
			page.getByLabel("場合"),
			"儲存認識經過",
			{ ...opened.relationship, occasion: "另一場會議" },
			"另一場會議",
		],
	] as const) {
		await field.fill("本機修改");
		const url = `${path}/${part}`;
		expect((await installation.api.put(url, { data: body })).ok()).toBe(true);
		const rejected = page.waitForResponse(
			(r) => r.url().endsWith(url) && r.request().method() === "PUT",
		);
		await button(page, save).click();
		expect((await rejected).status()).toBe(409);
		await expect(page.getByRole("main").getByText(/名片已有變更，已保留你的輸入/)).toBeVisible();
		await expect(field).toHaveValue("本機修改");
		await layout(page);
		await button(page, "載入最新版本").click();
		await accept(page);
		await expect(field).toHaveValue(latest);
		await expect(button(page, "載入最新版本")).toHaveCount(0);
	}
});

test("the English waiting count opens the queue and disappears on confirmed discard", async ({
	page,
	installation,
}, info) => {
	await page.route("**/api/cards", (route) =>
		route.fulfill({
			status: 415,
			json: { error: { code: "unsupported_media", message: "Image rejected" } },
		}),
	);
	await start(page);
	await expect(page.getByText(/不支援這個檔案格式/)).toBeVisible();
	await page.unroute("**/api/cards");
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 780 });
	await page.goto("/people");
	const waiting = page.getByRole("link", { name: "Unsent cards · 1" });
	await expect(waiting).toBeVisible();
	await layout(page);
	await waiting.click();
	await expect(page).toHaveURL("/cards");
	await expect(page.getByText(/This file format is unsupported/)).toBeVisible();
	await layout(page);
	await button(page, "Discard").click();
	await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
	await expect(waiting).toHaveCount(0);
	expect(await list(installation)).toHaveLength(0);
});

test("an aborted upload survives reload and reconnects once", async ({ page, installation }) => {
	let attempts = 0;
	await page.route("**/api/cards", (route) => {
		attempts++;
		return route.abort();
	});
	await start(page);
	await expect(page.getByText(/稍後自動重試/)).toBeVisible();
	const before = attempts;
	await page.reload();
	await expect(page.getByText("1 張名片等待上傳")).toBeVisible();
	await expect.poll(() => attempts).toBeGreaterThan(before);
	await page.unroute("**/api/cards");
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(page.getByText("名片已上傳", { exact: true })).toBeVisible();
	expect(await list(installation)).toHaveLength(1);
});

async function accept(page: Page) {
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
}

test("edit the outline, add and remove a back, restore and delete", async ({
	page,
	installation,
}) => {
	installation.mock.control.defaultValue = reading("測試連線社");
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(page.getByText("辨識完成")).toBeVisible({ timeout: 20000 });
	await page.setViewportSize({ width: 320, height: 800 });
	await layout(page);
	await button(page, "放大檢視").click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await layout(page);
	await page.keyboard.press("Escape");
	await button(page, "調整外框").click();
	const corner = page.getByRole("button", { name: "角點 1" });
	await corner.press("Shift+ArrowRight");
	await button(page, "向右旋轉 90 度").click();
	const response = page.waitForResponse((r) => r.url().endsWith("/sides/front/adjust"));
	await button(page, "套用調整").click();
	const adjusted = cardDetailSchema.parse(await (await response).json());
	expect(adjusted.images[0]?.rotation).toBe(90);
	expect(adjusted.images[0]?.quad?.[0].x).toBeGreaterThan(0);
	await expect(page.getByText("辨識完成")).toBeVisible();
	await page.getByRole("tab", { name: "名片背面" }).click();
	await page.locator("input[type=file]").setInputFiles({
		name: "second.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Test Lab"] }),
	});
	await accept(page);
	await expect(button(page, "移除背面")).toBeVisible();
	await expect(page.getByText("辨識完成")).toBeVisible();
	await button(page, "移除背面").click();
	await accept(page);
	await expect(page.getByRole("tab", { name: "名片正面" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(page.getByText("辨識完成")).toBeVisible();
	await page.getByLabel("場合").fill("第二場");
	await button(page, "儲存認識經過").click();
	await button(page, "封存名片").click();
	await accept(page);
	await button(page, "還原名片").click();
	await expect(nameField(page)).toHaveValue("林測試");
	await expect(page.getByLabel("場合")).toHaveValue("第二場");
	await button(page, "永久刪除名片").click();
	await accept(page);
	await expect(page).toHaveURL("/cards");
	await expect(page.getByText("這裡還沒有名片")).toBeVisible();
	await layout(page);
});

test("permanent rejection stays queued until retry, with batch fields carried forward", async ({
	page,
	installation,
}) => {
	await page.route("**/api/cards", (route) =>
		route.fulfill({
			status: 415,
			json: { error: { code: "unsupported_media", message: "Image rejected" } },
		}),
	);
	await start(page);
	await expect(page.getByText(/不支援這個檔案格式/)).toBeVisible();
	await button(page, "繼續新增下一張").click();
	await page.locator("input[capture]").setInputFiles({
		name: "batch.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Batch"] }),
	});
	await button(page, "下一步").click();
	await button(page, "略過").click();
	await button(page, "略過").click();
	await expect(page.getByLabel("場合")).toHaveValue("測試交流會");
	await page.unroute("**/api/cards");
	await button(page, "重試").click();
	await expect(page.getByText("名片已上傳", { exact: true })).toBeVisible();
	expect(await list(installation)).toHaveLength(1);
});

test("read failed cards after checking the count, preserve concurrent edits, confirm self and detach", async ({
	page,
	installation,
}) => {
	installation.mock.control.enqueue(...Array.from({ length: 8 }, () => ({ status: 400 })));
	await start(page);
	await expect(button(page, "查看這張名片")).toBeEnabled();
	await page.goto("/cards");
	await page.getByRole("checkbox", { name: "包含先前辨識失敗的名片" }).check();
	installation.mock.control.reset();
	installation.mock.control.defaultValue = reading("測試社");
	await button(page, "辨識等待中的名片").click();
	await expect(page.getByRole("dialog")).toContainText("共 1 張名片");
	await accept(page);
	await page.getByRole("link", { name: /林測試/ }).click();
	await nameField(page).fill("本機修改");
	const path = new URL(page.url()).pathname;
	const card = cardDetailSchema.parse(await (await installation.api.get(`/api${path}`)).json());
	card.draft.person.name.local = "另一台修改";
	const res = await installation.api.put(`/api${path}/draft`, { data: { draft: card.draft } });
	expect(res.ok()).toBe(true);
	await expect(button(page, "載入最新版本")).toBeVisible();
	await expect(nameField(page)).toHaveValue("本機修改");
	await button(page, "載入最新版本").click();
	await accept(page);
	await expect(nameField(page)).toHaveValue("另一台修改");
	await button(page, "還原為辨識結果").click();
	await accept(page);
	await expect(nameField(page)).toHaveValue("林測試");
	await button(page, "這是我自己的名片").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
	const person = personDetailSchema.parse(
		await (await installation.api.get(`/api${new URL(page.url()).pathname}`)).json(),
	);
	expect(person.isSelf).toBe(true);
	await page.goto(path);
	await button(page, "取消確認").click();
	await accept(page);
	await expect(nameField(page)).toHaveValue("林測試");
});

test("search for an existing contact, edit the link and review title history", async ({
	page,
	installation,
}) => {
	const earlier = reading("測試學社");
	const newer = reading("測試學社");
	const title = newer.identities[0]?.titles[0];
	if (!title) throw new Error("Missing test title");
	title.local = "總監";
	installation.mock.control.enqueue({ value: earlier }, { value: newer });
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(nameField(page)).toHaveValue("林測試");
	await button(page, "新聯絡人").click();
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
	const personPath = new URL(page.url()).pathname;
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(nameField(page)).toHaveValue("林測試");
	await button(page, "其他聯絡人…").click();
	const input = page.getByRole("searchbox");
	await input.fill("林測試");
	await input.press("Enter");
	await page
		.getByRole("button", { name: /是這位：林測試/ })
		.last()
		.click();
	const link = page.getByRole("combobox", { name: "連結至身分" });
	const initial = await link.inputValue();
	expect(initial).not.toBe("");
	await link.selectOption("");
	await expect(page.getByText(/新增身分 測試學社/)).toBeVisible();
	await link.selectOption(initial);
	await page.getByRole("combobox", { name: "身分歷程" }).selectOption({ label: "名片較新" });
	await expect(page.getByText(/改列為過去職稱/)).toBeVisible();
	await layout(page);
	await confirmCard(page);
	await expect(page).toHaveURL(personPath);
	const person = personDetailSchema.parse(
		await (await installation.api.get(`/api${personPath}`)).json(),
	);
	expect(person.identities).toHaveLength(1);
	expect(person.identities[0]?.titles.find((t) => t.title.local === "主任")?.isCurrent).toBe(false);
	expect(person.identities[0]?.titles.find((t) => t.title.local === "總監")?.isCurrent).toBe(true);
});

test("capture accepts a dropped front image and offers the appropriate primary action", async ({
	page,
	installation,
}, info) => {
	await page.goto(`${installation.url}/capture`);
	const desktop = info.project.name === "desktop";
	await expect(button(page, desktop ? "選擇檔案" : "拍照")).toHaveClass(/bg-brand-700/);
	const bytes = await renderTestCard({ lines: ["測試工作室"] });
	const drop = await page.evaluateHandle(
		(data) => {
			const transfer = new DataTransfer();
			transfer.items.add(new File([new Uint8Array(data)], "front.jpg", { type: "image/jpeg" }));
			return transfer;
		},
		[...bytes],
	);
	await page
		.getByRole("button", { name: "名片正面" })
		.dispatchEvent("drop", { dataTransfer: drop });
	await drop.dispose();
	await expect(page.getByRole("img", { name: "名片正面" })).toBeVisible();
	await layout(page);
	await button(page, "下一步").click();
	await expect(page.getByRole("heading", { name: /名片背面/ })).toBeVisible();
});

test("a skipped card explains the quota in both languages and can be read again", async ({
	page,
	installation,
}) => {
	const limit = async (monthlyCalls: number) => {
		const response = await installation.api.put("/api/settings/ai/limits", {
			data: { monthlyCalls, monthlyTokens: null, warningPercent: 80, base: null },
		});
		expect(response.status()).toBe(200);
	};
	await limit(0);
	await start(page);
	await button(page, "查看這張名片").click();
	await expect(page.getByText(/已保留名片草稿/)).toBeVisible();
	await expect(button(page, "重新辨識")).toBeEnabled();
	// Whole sentences, with no space after 「。」. The replace option reads as one too.
	for (const [replace, end] of [
		[true, "每張計費一次。以新結果取代手動編輯過的草稿。"],
		[false, "每張計費一次。保留手動編輯過的草稿。"],
	] as const) {
		await page.getByLabel("以新結果取代編輯過的草稿").setChecked(replace);
		await button(page, "重新辨識").click();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toHaveAccessibleDescription(new RegExp(`${end}$`));
		await dialog.getByRole("button", { name: "取消", exact: true }).click();
		await expect(dialog).toHaveCount(0);
	}
	await layout(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(page.getByText(/Your draft is saved/)).toBeVisible();
	expect(installation.mock.control.requests).toHaveLength(0);
	await limit(1);
	installation.mock.control.enqueue({ value: reading("示範") });
	await button(page, "Read again").click();
	await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
	await expect(page.locator('input[value="林測試"]').first()).toBeVisible();
	await layout(page);
});

test("offline first visit to Add card accepts a photo from the signed-in dashboard", async ({
	page,
	context,
	installation,
}, info) => {
	installation.mock.control.defaultValue = reading("離線測試");
	await page.goto("/");
	await page.locator("main").waitFor();
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
	});
	await context.setOffline(true);
	await (info.project.name === "phone"
		? page
				.getByRole("navigation", { name: "主要導覽" })
				.getByRole("link", { name: "新增名片", exact: true })
		: page.getByRole("complementary").getByRole("button", { name: "新增名片", exact: true })
	).click();
	await captureFront(page);
	await expect(page.getByRole("heading", { name: "名片已保存在這台裝置上" })).toBeVisible();
	await expect(button(page, "查看這張名片")).toHaveCount(0);
	await layout(page);
	await context.setOffline(false);
	await expect(page.getByRole("heading", { name: "已將名片上傳至伺服器" })).toBeVisible();
	await expect(button(page, "查看這張名片")).toBeEnabled();
	expect(await list(installation)).toHaveLength(1);
});

test("Reset view retries an uncached route after reconnecting", async ({
	page,
	context,
	installation: _installation,
}) => {
	await page.goto("/");
	await page.locator("main").waitFor();
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
	});
	await context.setOffline(true);
	await page.getByRole("link", { name: "聯絡人", exact: true }).click();
	await expect(page.getByText("畫面發生未預期的錯誤")).toBeVisible();
	// Moving to a page that has loaded clears the error without a reload.
	await page.getByRole("link", { name: "總覽", exact: true }).click();
	await expect(page.getByText("畫面發生未預期的錯誤")).toHaveCount(0);
	await expect(page).toHaveURL("/");
	await page.getByRole("link", { name: "聯絡人", exact: true }).click();
	await expect(page.getByText("畫面發生未預期的錯誤")).toBeVisible();
	await context.setOffline(false);
	await button(page, "重設畫面").click();
	await expect(page.getByRole("region", { name: "聯絡人", exact: true })).toBeVisible();
	await expect(page).toHaveURL("/people");
	await layout(page);
});

test("deleted pending card stays deleted after a lost response", async ({ page, installation }) => {
	installation.mock.control.defaultValue = reading("刪除測試");
	const statuses: number[] = [];
	await page.route("**/api/cards", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		const response = await route.fetch();
		statuses.push(response.status());
		if (statuses.length === 1) {
			const { id } = await response.json();
			expect((await installation.api.delete(`/api/cards/${id}`)).status()).toBe(204);
			return route.abort("failed");
		}
		return route.fulfill({ response });
	});
	await start(page);
	await expect(page.getByRole("heading", { name: "等待上傳名片" })).toBeVisible();
	await expect(page.getByText(/稍後自動重試/)).toBeVisible();
	await expect(page.getByText("這張名片先前已刪除，已從上傳佇列移除。")).toBeVisible();
	expect(statuses).toEqual([201, 409]);
	await expect(page.getByRole("link", { name: "1 張名片等待上傳" })).toHaveCount(0);
	await expect(button(page, "查看這張名片")).toHaveCount(0);
	expect(await list(installation)).toHaveLength(0);
	await layout(page);
});

test("oversize photo can be replaced after reload without losing the back or meeting", async ({
	page,
	installation,
}) => {
	installation.mock.control.defaultValue = reading("更換照片測試");
	await page.goto("/capture");
	await page.locator("input[capture]").evaluate(
		(input, base64) => {
			const dt = new DataTransfer();
			dt.items.add(
				new File(
					[Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)), new Uint8Array(26 * 1024 * 1024)],
					"large.jpg",
					{ type: "image/jpeg" },
				),
			);
			(input as HTMLInputElement).files = dt.files;
			input.dispatchEvent(new Event("change", { bubbles: true }));
		},
		(await renderTestCard()).toString("base64"),
	);
	await button(page, "下一步").click();
	await page.locator("input[capture]").setInputFiles({
		name: "back.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard({ lines: ["Back"] }),
	});
	await button(page, "下一步").click();
	await button(page, "略過").click();
	await page.getByLabel("場合").fill("Meeting");
	const rejected = page.waitForResponse(
		(r) => r.url().endsWith("/api/cards") && r.request().method() === "POST",
	);
	await button(page, "儲存").click();
	expect((await rejected).status()).toBe(413);
	await expect(page.getByText(/伺服器拒絕上傳/)).toBeVisible();
	await expect(page.getByText("已儲存", { exact: true })).toHaveCount(0);
	await expect(button(page, "查看這張名片")).toHaveCount(0);
	await expect(button(page, "更換背面照片")).toBeVisible();
	await layout(page);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	await page.reload();
	await expect(page.getByText(/Server refused the upload/)).toBeVisible();
	await expect(page.getByText(/The upload is too large/)).toBeVisible();
	await layout(page);
	const chooser = page.waitForEvent("filechooser");
	await button(page, "Replace front photo").click();
	await (await chooser).setFiles({
		name: "small.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard(),
	});
	await expect(page.getByText("Card uploaded", { exact: true })).toBeVisible();
	await expect(button(page, "Replace front photo")).toHaveCount(0);
	const cards = await list(installation);
	expect(cards).toHaveLength(1);
	const card = cardDetailSchema.parse(
		await (await installation.api.get(`/api/cards/${cards[0]?.id}`)).json(),
	);
	expect(card.images.map((image) => image.side)).toEqual(["front", "back"]);
	expect(card.relationship.occasion).toBe("Meeting");
});

test("a monthly quota stop survives reload and waits for Retry across tabs", async ({
	page,
	context,
	installation,
}) => {
	installation.mock.control.defaultValue = reading("額度測試");
	let attempts = 0;
	await context.route("**/api/cards", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		if (++attempts > 1) return route.continue();
		return route.fulfill({
			status: 429,
			headers: { "Retry-After": "1" },
			json: { error: { code: "quota_exceeded", message: "Monthly quota reached" } },
		});
	});
	await start(page);
	await expect(page.getByText(/本月額度已用完/)).toBeVisible();
	await expect(button(page, "更換正面照片")).toHaveCount(0);
	await page.evaluate(() => localStorage.setItem("my-network.language", "en"));
	const other = await context.newPage();
	await other.goto("/cards");
	await expect(other.getByText(/Monthly quota reached/)).toBeVisible();
	await page.reload();
	await expect(page.getByText(/Monthly quota reached/)).toBeVisible();
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await layout(page);
	expect(attempts).toBe(1);
	await button(other, "Retry").click();
	await expect(page.getByText("Card uploaded", { exact: true })).toBeVisible();
	await expect(other.getByText("Card uploaded", { exact: true })).toBeVisible();
	expect(attempts).toBe(2);
	expect(await list(installation)).toHaveLength(1);
	await other.close();
});

test("reopening a draft keeps its organization through two merges and card matching", async ({
	page,
	installation,
}) => {
	const { api } = installation;
	const ids: string[] = [];
	for (const local of ["甲方", "乙方", "丙方"]) {
		const saved = await api.post("/api/organizations", {
			data: { name: bilingual(local), kind: "company", website: "", note: "", baseUpdatedAt: null },
		});
		expect(saved.status()).toBe(201);
		ids.push(organizationDetailSchema.parse(await saved.json()).id);
	}
	const [first, middle, last] = ids;
	installation.mock.control.defaultValue = reading("甲方");
	await start(page);
	await expect
		.poll(async () => (await list(installation))[0]?.extractionStatus, { timeout: 20000 })
		.toBe("done");
	const path = `/cards/${(await list(installation))[0]?.id}`;
	const { draft } = cardDetailSchema.parse(await (await api.get(`/api${path}`)).json());
	const role = draft.identities[0];
	if (!role || !first) throw new Error("Missing draft organization");
	role.organizationId = first;
	expect((await api.put(`/api${path}/draft`, { data: { draft } })).ok()).toBe(true);
	for (const [id, mergedId] of [
		[middle, first],
		[last, middle],
	]) {
		expect((await api.post(`/api/organizations/${id}/merge`, { data: { mergedId } })).ok()).toBe(
			true,
		);
	}
	await page.goto(path);
	await expect(nameField(page)).toHaveValue("林測試");
	await button(page, "新聯絡人").click();
	await expect(page.getByRole("heading", { name: "確認前預覽" })).toBeVisible();
	await layout(page);
	await confirmCard(page);
	await expect(page).toHaveURL(/\/people\/[^/]+$/);
	const saved = personDetailSchema.parse(
		await (await api.get(`/api${new URL(page.url()).pathname}`)).json(),
	);
	expect(saved.identities[0]?.organization?.id).toBe(last);
});

test("local phone hints leave the printed number in the card draft", async ({
	page,
	installation,
}) => {
	const { api } = installation;
	const created = await api.post("/api/cards", {
		multipart: {
			front: { name: "original.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
		},
	});
	expect(created.status()).toBe(201);
	const path = `/cards/${(await created.json()).id}`;
	const { draft } = cardDetailSchema.parse(await (await api.get(`/api${path}`)).json());
	const number = "00886 912 345 678";
	draft.sharedContacts.push({
		kind: "mobile",
		value: number,
		label: "",
		extension: "",
		valueLatin: "",
	});
	expect((await api.put(`/api${path}/draft`, { data: { draft } })).ok()).toBeTruthy();
	await page.goto(path);
	const input = page.locator(`input[value="${number}"]`);
	await expect(input).toBeVisible();
	const hint = page.getByText("本地格式：0912 345 678");
	await expect(page.getByText("本地格式", { exact: false })).toHaveCount(0);
	await expect(input).toHaveAccessibleDescription("");
	await page.goto("/settings?section=regionTitle");
	await page.getByRole("switch", { name: "以本地格式顯示我所在地區的電話號碼" }).click();
	await page
		.getByRole("region", { name: "語言與地區" })
		.getByRole("button", { name: "儲存" })
		.click();
	await expect(page.getByText("已儲存", { exact: true })).toBeVisible();
	await page.goto(path);
	await expect(hint).toBeVisible();
	await expect(input).toHaveAccessibleDescription("本地格式：0912 345 678");
	await expect(input).toHaveValue(number);
	await expect(button(page, "儲存草稿")).toBeDisabled();
	await layout(page);
});
