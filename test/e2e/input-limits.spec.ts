import type { Locator } from "@playwright/test";
import { personDetailSchema } from "../../src/shared/model.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { addPerson, draftCard } from "./support/a11y-seed.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

async function pasteText(field: Locator, text: string) {
	const page = field.page();
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await field.focus();
	await field.press("Control+a");
	await page.evaluate((value) => navigator.clipboard.writeText(value), text);
	await field.press("Control+v");
	expect(await field.inputValue()).toBe(text);
}

async function paste(field: Locator, limit: number, en: boolean) {
	const page = field.page();
	const text = `${"a".repeat(limit - 1)}🪪`;
	await pasteText(field, text);
	await expect(field).toHaveAttribute("aria-invalid", "true");
	await expect(field).toHaveAccessibleDescription(
		new RegExp(en ? `${limit + 1} characters.*${limit}` : `${limit + 1} 個字元.*${limit}`),
	);
	await expectNoHorizontalOverflow(page);
	return text.slice(1);
}

for (const language of ["zh-TW", "en"] as const) {
	const en = language === "en";
	test(`paste into a name part in ${language}`, async ({ page, installation: { api } }) => {
		await setUiLanguage(page, language);
		const { id } = await addPerson(api, person({ latin: "Test Quill" }));
		const path = `/api/people/${id}`;
		const writes: string[] = [];
		page.on("request", (r) => {
			if (r.method() === "PUT") writes.push(r.url());
		});
		await page.goto(`/people/${id}`);
		const edit = page.getByRole("button", {
			name: en ? "Edit contact" : "編輯聯絡人",
			exact: true,
		});
		await edit.click();
		const field = page.getByLabel(en ? "Family name (Latin)" : "英文姓", { exact: true });
		const corrected = await paste(field, 500, en);
		const save = page.getByRole("button", { name: en ? "Save" : "儲存", exact: true });
		await save.click();
		expect(await field.evaluate((element) => element === document.activeElement)).toBe(true);
		expect(writes).toEqual([]);
		await field.fill(corrected);
		await expect(field).not.toHaveAttribute("aria-invalid", "true");
		await save.click();
		await expect(edit).toBeVisible();
		expect(personDetailSchema.parse(await (await api.get(path)).json()).familyName.latin).toBe(
			corrected,
		);
	});
	test(`paste into the card wall search in ${language}`, async ({
		page,
		installation: _installation,
	}) => {
		await setUiLanguage(page, language);
		await page.clock.install();
		await page.goto("/cards?q=Quill");
		const field = page.getByRole("searchbox", { name: en ? "Search cards" : "搜尋名片" });
		await expect(field).toHaveValue("Quill");
		const queries: string[] = [];
		page.on("request", (r) => {
			const url = new URL(r.url());
			if (url.pathname === "/api/cards" && url.searchParams.get("q") !== "Quill")
				queries.push(url.search);
		});
		const corrected = await paste(field, 200, en);
		await field.press("Enter");
		await page.clock.runFor(500);
		expect(new URL(page.url()).search).toBe("?q=Quill");
		await expect(field).toHaveAccessibleDescription(en ? /Search paused/ : /暫停搜尋/);
		expect(queries).toEqual([]);
		await field.fill(corrected);
		await expect(page).toHaveURL(`/cards?q=${encodeURIComponent(corrected)}`);
	});
	test(`paste into the card introducer in ${language}`, async ({ page, installation }) => {
		await setUiLanguage(page, language);
		const path = `/cards/${await draftCard(installation)}`;
		await page.goto(path);
		const field = page.getByLabel(en ? "Introduced by" : "介紹人", { exact: true });
		const save = page.getByRole("button", {
			name: en ? "Save how you met" : "儲存認識經過",
			exact: true,
		});
		const writes: string[] = [];
		page.on("request", (r) => {
			if (r.url().endsWith("/relationship")) writes.push(r.url());
		});
		const corrected = await paste(field, 200, en);
		await save.click();
		expect(await field.evaluate((element) => element === document.activeElement)).toBe(true);
		expect(writes).toEqual([]);
		await field.fill(corrected);
		const response = page.waitForResponse("**/relationship");
		await save.click();
		expect((await response).status()).toBe(200);
		await page.reload();
		await expect(field).toHaveValue(corrected);
	});
}

test("an IME candidate is neither judged nor searched until committed", async ({
	page,
	installation: _installation,
}) => {
	await page.clock.install();
	await page.goto("/cards?q=Quill");
	const field = page.getByRole("searchbox", { name: "搜尋名片" });
	await expect(field).toHaveValue("Quill");
	const cdp = await page.context().newCDPSession(page);
	await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 60000)));
	await field.fill("字".repeat(199));
	await field.press("End");
	await cdp.send("Input.imeSetComposition", { text: "注音", selectionStart: 2, selectionEnd: 2 });
	expect(await field.inputValue()).toBe(`${"字".repeat(199)}注音`);
	await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
	await field.dispatchEvent("keydown", { key: "Escape", isComposing: true });
	await page.clock.runFor(500);
	expect(await field.getAttribute("aria-invalid")).toBeNull();
	expect(new URL(page.url()).search).toBe("?q=Quill");
	await cdp.send("Input.insertText", { text: "注音" });
	await page.clock.runFor(500);
	expect(await field.getAttribute("aria-invalid")).toBe("true");
	expect(new URL(page.url()).search).toBe("?q=Quill");
	await field.press("Backspace");
	await page.clock.runFor(500);
	const previous = `${"字".repeat(199)}注`;
	expect(new URL(page.url()).searchParams.get("q")).toBe(previous);

	// Cancelling the candidate must resume the pending search for the prior edit.
	await field.fill("候選");
	await field.press("End");
	await cdp.send("Input.imeSetComposition", { text: "字", selectionStart: 1, selectionEnd: 1 });
	await page.clock.runFor(500);
	expect(new URL(page.url()).searchParams.get("q")).toBe(previous);
	await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
	await page.clock.runFor(500);
	expect(await field.inputValue()).toBe("候選");
	expect(new URL(page.url()).searchParams.get("q")).toBe("候選");
});

test("a native submit stops at the first overlong field and then the text area", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/organizations");
	await page.getByRole("button", { name: "新增組織" }).click();
	await page.getByRole("textbox", { name: "中文／原文" }).fill("測試組織甲");
	const site = page.getByRole("textbox", { name: "網站" });
	const notes = page.getByRole("textbox", { name: "備註" });
	const save = page.getByRole("button", { name: "儲存", exact: true });
	await notes.fill("字".repeat(4001));
	await site.fill("a".repeat(501));
	await save.click();
	expect(await site.evaluate((e) => e === document.activeElement)).toBe(true);
	await site.fill("");
	await save.click();
	expect(await notes.evaluate((e) => e === document.activeElement)).toBe(true);
	await expect(notes).toHaveAccessibleDescription(/4001 個字元.*4000/);
	await notes.fill("字".repeat(4000));
	const response = page.waitForResponse(
		(r) => r.url().endsWith("/api/organizations") && r.request().method() === "POST",
	);
	await save.click();
	expect((await response).ok()).toBe(true);
});

test("draft save checks every field in document order and blocks save and leave", async ({
	page,
	installation,
}) => {
	const path = `/cards/${await draftCard(installation)}`;
	await page.goto(path);
	const intro = page.getByLabel("介紹人", { exact: true });
	await intro.fill("甲".repeat(201));
	expect(await page.getByText("請輸入有效日期", { exact: true }).count()).toBe(0);
	await page.getByRole("button", { name: "新增其他印刷文字" }).click();
	const other = page.getByRole("textbox", { name: "其他印刷文字", exact: true }).last();
	await other.fill("乙".repeat(4001));
	const save = page.getByRole("button", { name: "儲存草稿", exact: true });
	await save.click();
	expect(await other.evaluate((e) => e === document.activeElement)).toBe(true);
	await other.fill("乙".repeat(4000));
	await save.click();
	expect(await intro.evaluate((e) => e === document.activeElement)).toBe(true);
	await intro.fill("甲".repeat(200));
	await other.fill("乙".repeat(4001));
	expect(await page.getByRole("button", { name: "新聯絡人", exact: true }).isDisabled()).toBe(true);
	await page.getByRole("button", { name: "返回", exact: true }).first().click();
	const leave = page.getByRole("dialog").getByRole("button", { name: /儲存/ });
	expect(await leave.isDisabled()).toBe(true);
});

test("an overlong search beside a form never holds the form's save", async ({
	page,
	installation,
}) => {
	const path = `/cards/${await draftCard(installation)}`;
	await page.goto(path);
	const intro = page.getByLabel("介紹人", { exact: true });
	await intro.fill("陳小姐");
	const link = page.getByRole("button", { name: "連結聯絡人", exact: true });
	await link.click();
	const picker = page.locator("fieldset").filter({ has: link }).last();
	const search = picker.getByRole("searchbox");
	await search.fill("甲".repeat(201));
	await expect(search).toHaveAccessibleDescription(/暫停搜尋/);
	const saved: number[] = [];
	page.on("response", (r) => {
		if (r.url().endsWith("/relationship")) saved.push(r.status());
	});
	await page.getByRole("button", { name: "儲存認識經過", exact: true }).click();
	await expect(search).not.toBeFocused();
	await expect.poll(() => saved).toEqual([200]);
	await page.reload();
	await expect(intro).toHaveValue("陳小姐");
});

test("tax ID cleanup cannot shorten an overlong value on blur or Enter", async ({
	page,
	installation: { api },
}) => {
	const row = contact("other", "04595253", { label: "統一編號" });
	const { id } = await addPerson(
		api,
		person(
			{ latin: "Test Ash" },
			{ identities: [identity({ latin: "Test Cloud" }, [], { contacts: [row] })] },
		),
	);
	await page.goto(`/people/${id}/edit`);
	const field = page.getByRole("textbox", { name: "統一編號", exact: true });
	const text = `1${"-".repeat(1999)}2`;
	await field.fill(text);
	await field.blur();
	expect(await field.inputValue()).toBe(text);
	await field.press("Enter");
	expect(await field.inputValue()).toBe(text);
	await expect(field).toHaveAccessibleDescription(/2001 個字元.*2000/);
});

test("settings and tag actions focus the offending field before saving", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/settings");
	await page.getByRole("link", { name: "API 權杖", exact: true }).click();
	const token = page.getByLabel("權杖名稱");
	await token.fill("測".repeat(81));
	const create = page.getByRole("button", { name: "建立權杖", exact: true });
	expect(await create.isEnabled()).toBe(true);
	await create.click();
	expect(await token.evaluate((e) => e === document.activeElement)).toBe(true);
	await token.fill("");
	await page.goto("/settings");
	await page.getByRole("link", { name: "語言與地區", exact: true }).click();
	const region = page.getByLabel("預設電話地區");
	await region.fill("ABC");
	const save = page
		.getByRole("region", { name: "語言與地區" })
		.getByRole("button", { name: "儲存", exact: true });
	expect(await save.isEnabled()).toBe(true);
	await save.click();
	expect(await region.evaluate((e) => e === document.activeElement)).toBe(true);
	await page.goto("/tags");
	await page.getByRole("button", { name: "新增標籤", exact: true }).click();
	const tag = page.getByRole("textbox", { name: /標籤名稱/ });
	await tag.fill("測".repeat(61));
	await page.getByRole("button", { name: "儲存", exact: true }).click();
	expect(await tag.evaluate((e) => e === document.activeElement)).toBe(true);
});

test("keyword form buttons cannot navigate to an overlong query", async ({
	page,
	installation: _installation,
}) => {
	await setUiLanguage(page, "en");
	await page.goto("/search");
	const keywords = page.getByRole("searchbox", { name: "Keywords" });
	await keywords.fill("a".repeat(201));
	await page.getByRole("button", { name: "Search contacts", exact: true }).click();
	expect(await keywords.evaluate((e) => e === document.activeElement)).toBe(true);
	expect(new URL(page.url()).pathname).toBe("/search");
	await page.goto("/people?q=Quill");
	const people = page.getByRole("searchbox", { name: "Search", exact: true });
	await people.fill("a".repeat(201));
	await page.locator('form button[type="submit"]').click();
	expect(await people.evaluate((e) => e === document.activeElement)).toBe(true);
	expect(new URL(page.url()).search).toBe("?q=Quill");
});

test("switching contact type keeps an overlong draft extension editable", async ({
	page,
	installation,
}) => {
	await setUiLanguage(page, "en");
	await page.goto(`/cards/${await draftCard(installation)}`);
	const type = page.getByRole("combobox", { name: "Contact type", exact: true });
	await type.selectOption("phone");
	const extension = page.getByRole("textbox", { name: "Extension", exact: true });
	if (!(await extension.count())) {
		for (const more of await page.getByRole("button", { name: "More fields", exact: true }).all())
			await more.click();
	}
	await extension.fill("1".repeat(21));
	await type.selectOption("email");
	expect(await extension.count()).toBe(1);
	await page.getByRole("button", { name: "Save draft", exact: true }).click();
	expect(await extension.evaluate((e) => e === document.activeElement)).toBe(true);
	await extension.fill("");
	await expect(extension).toHaveCount(0);
});

test("Save focuses a 501-character local name", async ({ page, installation: { api } }) => {
	const { id } = await addPerson(api, person({ local: "測試甲" }));
	await page.goto(`/people/${id}/edit`);
	const local = page.getByRole("textbox", { name: "中文／原文", exact: true }).first();
	await pasteText(local, "字".repeat(501));
	const save = page.getByRole("button", { name: "儲存", exact: true });
	await local.blur();
	await save.evaluate((button) => {
		if (button instanceof HTMLButtonElement) button.click();
	});
	expect({
		disabled: await save.isDisabled(),
		invalid: await local.getAttribute("aria-invalid"),
		focused: await local.evaluate((element) => element === document.activeElement),
	}).toEqual({ disabled: false, invalid: "true", focused: true });
});

for (const language of ["zh-TW", "en"] as const) {
	const en = language === "en";
	for (const screen of ["person", "draft", "organization"] as const) {
		test(`${screen} saves in script order in ${language}`, async ({ page, installation }) => {
			await setUiLanguage(page, language);
			const { api } = installation;
			let path: string;
			if (screen === "person") {
				const { id } = await addPerson(
					api,
					person(
						{ latin: "Test Quill" },
						{
							contacts: [contact("address", "測試路")],
						},
					),
				);
				path = `/people/${id}`;
				await page.goto(`${path}/edit`);
			} else if (screen === "draft") {
				path = `/cards/${await draftCard(installation)}`;
				await page.goto(path);
				await page.getByRole("button", { name: en ? "Add role" : "新增身分", exact: true }).click();
			} else {
				path = "/organizations";
				await page.goto(path);
				await page.getByRole("button", { name: en ? "New organization" : "新增組織" }).click();
			}
			async function stored() {
				const response = await api.get(`/api${path}`);
				expect(response.ok()).toBe(true);
				return response.json();
			}
			const before = await stored();
			const local = page.getByRole("textbox", {
				name: en ? "Local script" : "中文／原文",
				exact: true,
			});
			const latin = page
				.getByRole("textbox", {
					name: en ? "Latin script (English)" : "英文／拉丁字母",
					exact: true,
				})
				.first();
			// The organization form has only one pair. Its next field is a plain website.
			const organization = screen === "organization";
			const later = organization
				? page.getByLabel(en ? "Website" : "網站", { exact: true })
				: local.nth(1);
			const save = page.getByRole("button", {
				name: screen === "draft" ? (en ? "Save draft" : "儲存草稿") : en ? "Save" : "儲存",
				exact: true,
			});
			const writes: string[] = [];
			page.on("request", (r) => {
				if (r.url().includes(`/api${path}`) && r.method() !== "GET") writes.push(r.method());
			});
			// Register the later error first, so insertion order would be wrong.
			const limit = screen === "person" ? 2000 : 500;
			await paste(later, limit, en);
			await paste(latin, 500, en);
			await expect(local.first()).not.toHaveAttribute("aria-invalid", "true");
			if (organization) {
				await paste(local.first(), 500, en);
				await save.click();
				await expect(local.first()).toBeFocused();
				await local.first().fill("測試組織");
			}
			await save.click();
			expect(await latin.evaluate((el) => el === document.activeElement)).toBe(true);
			await latin.fill("a".repeat(500));
			await save.click();
			expect(await later.evaluate((el) => el === document.activeElement)).toBe(true);
			expect(await later.inputValue()).toBe(`${"a".repeat(limit - 1)}🪪`);
			expect(await stored()).toEqual(before);
			expect(writes).toEqual([]);
		});
	}
}

test("a bilingual IME candidate only blocks Save once committed", async ({
	page,
	installation: { api },
}) => {
	const { id } = await addPerson(api, person({ local: "測試乙" }));
	await page.goto(`/people/${id}/edit`);
	const local = page.getByRole("textbox", { name: "中文／原文", exact: true }).first();
	const cdp = await page.context().newCDPSession(page);
	await local.fill("字".repeat(499));
	await local.press("End");
	await cdp.send("Input.imeSetComposition", { text: "注音", selectionStart: 2, selectionEnd: 2 });
	expect(await local.inputValue()).toBe(`${"字".repeat(499)}注音`);
	expect(await local.getAttribute("aria-invalid")).toBeNull();
	await cdp.send("Input.insertText", { text: "注音" });
	await expect(local).toHaveAccessibleDescription(/501 個字元.*500/);
	await page.getByRole("button", { name: "儲存", exact: true }).click();
	await expect(local).toBeFocused();
});
