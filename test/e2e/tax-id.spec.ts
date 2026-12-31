import type { Locator, Page } from "@playwright/test";
import { cardDetailSchema } from "../../src/shared/api.ts";
import type { PersonEdit } from "../../src/shared/edit.ts";
import { type CardExtraction, emptyExtraction } from "../../src/shared/extraction.ts";
import { cardContact, draft, draftIdentity } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const button = (page: Page | Locator, name: string) =>
	page.getByRole("button", { name, exact: true });

async function uploadCard({ api, mock }: Installation, reading: CardExtraction) {
	mock.control.enqueue({ value: reading });
	const response = await api.post("/api/cards", {
		multipart: {
			front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
		},
	});
	expect(response.status()).toBe(201);
	const path = `/cards/${(await response.json()).id}`;
	const read = async () => cardDetailSchema.parse(await (await api.get(`/api${path}`)).json());
	await expect.poll(async () => (await read()).extractionStatus, { timeout: 20000 }).toBe("done");
	return { path, read };
}

async function createPerson({ api }: Installation, edit: PersonEdit) {
	const result = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
	expect(result.status(), await result.text()).toBe(201);
	return `/people/${(await result.json()).id}`;
}

for (const en of [false, true]) {
	const language = en ? "en" : "zh-TW";
	const taxName = en ? "Tax ID (統一編號)" : "統一編號";
	const addTax = en ? "Add tax ID" : "新增統一編號";
	const useService = en ? "Suggested label – Customer service" : "建議標籤：客服專線";
	const labelName = en ? "Label" : "標示";
	async function typeTax(page: Page) {
		const field = page.getByRole("textbox", { name: taxName, exact: true }).first();
		await field.fill("０４５");
		await field.blur();
		await expect(field).toHaveValue("045");
		await expect(page.getByText(en ? /8 digits expected/ : /應為 8 位數字/)).toBeVisible();
		await field.fill("０４５９-５ ２５３");
		await field.blur();
		await expect(field).toHaveValue("04595253");
		await expect(
			page.getByText(en ? /does not pass the tax authority/ : /未通過財政部/),
		).toBeVisible();
	}
	async function phoneLabel(page: Page) {
		const hint = button(page, useService);
		await hint.click();
		const label = page.getByRole("textbox", { name: labelName, exact: true });
		await expect(label).toHaveValue(en ? "Customer service" : "客服專線");
		await expect(hint).toHaveCount(0);
		await button(page, en ? "Work" : "公司").click();
		await expect(label).toHaveValue(en ? "Work" : "公司");
		await label.fill("Studio");
		await expect(label).toHaveValue("Studio");
	}

	test(`both editors name detail removal buttons and dialogs alike in ${language}`, async ({
		page,
		installation,
	}) => {
		await page.addInitScript((l) => localStorage.setItem("my-network.language", l), language);
		const contacts = [
			contact("other", "04595253", { label: "統一編號" }),
			contact("phone", "0800-000-000"),
			contact("line", "kite_test"),
			contact("wechat", "kite_test"),
		];
		const name = { latin: "Kite Tester" };
		const org = { latin: "Paper Kite" };
		const reading = emptyExtraction();
		reading.person.name.latin = name.latin;
		reading.identities = [
			draftIdentity(org, [], {
				contacts: contacts.map(({ kind, value, label }) => cardContact(kind, value, { label })),
			}),
		];
		const card = await uploadCard(installation, reading);
		const path = await createPerson(
			installation,
			person(name, {
				identities: [identity(org, [], { contacts })],
			}),
		);
		for (const url of [card.path, `${path}/edit`]) {
			await page.goto(url);
			for (const label of [
				en ? "Remove Tax ID (統一編號)" : "移除統一編號",
				en ? "Remove Phone" : "移除電話",
				en ? "Remove LINE" : "移除 LINE",
				en ? "Remove WeChat" : "移除 WeChat",
			]) {
				await checkRemoval(page, label);
				await page.keyboard.press("Escape");
				await expect(button(page, label)).toBeFocused();
			}
		}
	});

	test(`assign printed tax ID, save an uncertain value and add print to the card note in ${language}`, async ({
		page,
		installation,
	}) => {
		await page.addInitScript((l) => localStorage.setItem("my-network.language", l), language);
		const { api, mock } = installation;
		const reading = emptyExtraction();
		reading.person.name.latin = "Kite Tester";
		reading.identities = [
			draftIdentity({ latin: "Cloud Loom" }, [], {
				contacts: [cardContact("phone", "0800-000-000")],
			}),
			draftIdentity({ latin: "Paper Kite" }, []),
		];
		reading.otherText = ["統編：０４５９-５２５７", "Test prints", "Sky"];
		const { path, read } = await uploadCard(installation, reading);
		await page.goto(path);
		await page
			.getByRole("button", { name: en ? /Use as tax ID of Role 2/ : /用作「身分 2/ })
			.click();
		await expect(page.getByRole("textbox", { name: taxName, exact: true })).toHaveValue("04595257");
		if (en) {
			await button(page, "Add contact detail").first().click();
			await page
				.getByRole("combobox", { name: "Contact type" })
				.nth(1)
				.selectOption({ label: taxName });
		} else await button(page, addTax).click();
		await typeTax(page);
		await expect(button(page, en ? "Looks right" : "確認無誤")).toBeVisible();
		await phoneLabel(page);
		const add = button(page, en ? "Add to the card’s note" : "加入名片備註");
		const note = page.getByRole("textbox", { name: en ? "Note" : "備註", exact: true });
		const alreadyAdded = page.getByText(en ? /already in the card’s note/ : /名片備註已有這行文字/);
		await expect(add).toHaveCount(2);
		await note.fill("a".repeat(4000));
		await add.first().click();
		await expect(
			page.getByText(en ? "Up to 4000 characters" : "最多 4000 個字元", { exact: true }),
		).toBeVisible();
		await expect(alreadyAdded).toHaveCount(0);
		await expect(note).toHaveValue("a".repeat(4000));
		await note.fill("Meet");
		await add.first().click();
		await add.first().click();
		await expect(alreadyAdded.first()).toBeVisible();
		await expect(note).toHaveValue("Meet\nTest prints");
		await expectNoHorizontalOverflow(page);
		await button(page, en ? "Add other printed text" : "新增其他印刷文字").click();
		await expect(add).toHaveCount(3);
		await expect(add.last()).toBeDisabled();
		const line = page
			.getByRole("textbox", { name: en ? "Other printed text" : "其他印刷文字", exact: true })
			.last();
		await line.fill("New");
		await expect(add.last()).toBeEnabled();
		await line.clear();
		const save = button(page, en ? "Save draft" : "儲存草稿");
		await save.click();
		await expect(save).toBeDisabled();
		await expect.poll(async () => (await read()).relationship.note).toBe("Meet\nTest prints");
		const stored = await read();
		expect(stored.draft).toMatchObject({
			otherText: ["Test prints", "Sky", ""],
			uncertain: [{ path: "identities[0].contacts[1].value", reason: "@invalid_tax_id" }],
			identities: [
				{ contacts: [{ label: "Studio" }, { value: "04595253" }] },
				{ contacts: [{ label: "統一編號", value: "04595257" }] },
			],
		});
		const result = await api.post(`/api${path}/confirm`, {
			data: {
				draft: stored.draft,
				relationship: stored.relationship,
				isSelf: false,
				personId: null,
				baseUpdatedAt: null,
				faceIds: [],
			},
		});
		expect(result.ok(), await result.text()).toBeTruthy();
		await page.reload();
		await expect(add).toHaveCount(2);
		await add.last().click();
		await add.last().click();
		await expect(note).toHaveValue("Meet\nTest prints\nSky");
		await button(page, en ? "Save how you met" : "儲存認識經過").click();
		await expect.poll(async () => (await read()).relationship.note).toBe("Meet\nTest prints\nSky");
		expect(mock.control.requests).toHaveLength(1);
	});

	test(`edit and copy a role tax ID with a phone preset in ${language}`, async ({
		page,
		context,
		installation,
	}) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await page.addInitScript((l) => localStorage.setItem("my-network.language", l), language);
		const edit = person(
			{ latin: "Kite Tester" },
			{ identities: [identity({ latin: "Paper Kite" }, [])] },
		);
		const path = await createPerson(installation, edit);
		await page.goto(`${path}/edit`);
		if (en) {
			const role = page.getByRole("region", { name: "Role 1", exact: true });
			await role.getByRole("button", { name: "Add contact detail", exact: true }).click();
			await role.getByRole("combobox", { name: "Contact type" }).selectOption({ label: taxName });
		} else await button(page, addTax).click();
		await typeTax(page);
		const role = page.getByRole("region", { name: en ? "Role 1" : "身分 1", exact: true });
		await role
			.getByRole("button", { name: en ? "Add contact detail" : "新增聯絡方式", exact: true })
			.click();
		await role
			.getByRole("textbox", { name: en ? "Value" : "內容", exact: true })
			.fill("0809-000-000");
		await phoneLabel(page);
		await expectNoHorizontalOverflow(page);
		if (en) {
			const field = page.getByRole("textbox", { name: taxName, exact: true });
			await field.fill("０４５９-５２５３");
			await field.press("Enter");
		} else await button(page, "儲存").click();
		await expect(page).toHaveURL(new RegExp(`${path}$`));
		const row = page.locator("dd").filter({ hasText: "04595253" });
		await expect(row).toBeVisible();
		await expect(row.getByRole("link")).toHaveCount(0);
		const copy = button(row, en ? "Copy" : "複製");
		await expect(copy).toBeVisible();
		await copy.press("Enter");
		await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("04595253");
		await page.goto(`${path}/edit`);
		await expect(page.getByRole("textbox", { name: taxName, exact: true })).toHaveValue("04595253");
		await expect(page.getByRole("textbox", { name: labelName, exact: true })).toHaveValue("Studio");
		await expect(button(page, useService)).toHaveCount(0);
		expect(installation.mock.control.requests).toHaveLength(0);
	});
}

const contactTypes = (scope: Page | Locator) => scope.getByRole("combobox", { name: "聯絡類型" });
const taxOption = (type: Locator) => type.getByRole("option", { name: "統一編號", exact: true });

async function checkPersonalDetails(page: Page) {
	// Both editors list personal details after the roles. Only the personal detail has a type list so far.
	const types = contactTypes(page);
	await expect(types).toHaveValue("other");
	await expect(page.getByRole("textbox", { name: "內容", exact: true })).toHaveValue("04595253");
	await expect(page.getByRole("textbox", { name: "標示", exact: true })).toHaveValue("統一編號");
	await button(page, "新增聯絡方式").last().click();
	await expect(types).toHaveCount(2);
	await expect(taxOption(types.last())).toHaveCount(0);
}

async function checkRemoval(page: Page, name: string) {
	const remove = button(page, name);
	await expect(remove).toBeVisible();
	await remove.press("Enter");
	await expect(page.getByRole("dialog", { name, exact: true })).toBeVisible();
}

test("a draft offers a printed tax ID only to a role without one and keeps personal labels separate", async ({
	page,
	installation,
}) => {
	const reading = emptyExtraction();
	reading.person.name.latin = "Kite Tester";
	reading.sharedContacts = [cardContact("other", "04595253", { label: "統一編號" })];
	reading.identities = [
		draftIdentity({ latin: "Paper Kite" }, [], {
			contacts: [cardContact("other", "04595257", { label: "統一編號" })],
		}),
		draftIdentity({ latin: "Cloud Loom" }, []),
	];
	reading.otherText = ["統編：０４５９-５２５３"];
	const { path } = await uploadCard(installation, reading);
	await page.goto(path);
	await checkPersonalDetails(page);
	await expect(page.getByRole("textbox", { name: "統一編號", exact: true })).toHaveValue(
		"04595257",
	);
	await expect(button(page, "用作「身分 1 · Paper Kite」的統一編號")).toBeDisabled();
	await expect(button(page, "用作「身分 2 · Cloud Loom」的統一編號")).toBeEnabled();
	await button(page, "新增聯絡方式").first().click();
	const types = contactTypes(page);
	await expect(types).toHaveCount(3);
	await expect(taxOption(types.first())).toHaveCount(0);
	await checkRemoval(page, "移除統一編號");
});

test("editing a person offers phone labels for phone numbers and one tax ID per role", async ({
	page,
	installation,
}) => {
	const edit = person(
		{ latin: "Kite Tester" },
		{
			contacts: [contact("other", "04595253", { label: "統一編號" })],
			identities: [identity({ latin: "Paper Kite" }, [])],
		},
	);
	const path = await createPerson(installation, edit);
	await page.goto(`${path}/edit`);
	await checkPersonalDetails(page);
	const role = page.getByRole("region", { name: "身分 1", exact: true });
	const add = button(role, "新增聯絡方式");
	const addTax = button(role, "新增統一編號");
	await expect(addTax).toBeVisible();
	await add.click();
	const type = contactTypes(role);
	const value = role.getByRole("textbox", { name: "內容", exact: true });
	const suggestion = button(role, "建議標籤：客服專線");
	const presets = ["公司", "住家", "客服專線"];
	await expect(taxOption(type)).toHaveCount(1);
	await type.selectOption({ label: "電話" });
	await value.fill("0800-000-000");
	await expect(taxOption(type)).toHaveCount(0);
	await expect(suggestion).toBeVisible();
	await button(role, "更多欄位").last().click();
	for (const name of presets) await expect(button(role, name)).toBeVisible();
	const extension = role.getByRole("textbox", { name: "分機" });
	await extension.fill("12");
	await expect(suggestion).toHaveCount(0);
	await extension.clear();
	await expect(suggestion).toBeVisible();
	await type.selectOption({ label: "電子郵件" });
	await expect(value).toHaveValue("0800-000-000");
	await expect(suggestion).toHaveCount(0);
	await expect(role.getByRole("textbox", { name: "標示", exact: true })).toBeVisible();
	for (const name of presets) await expect(button(role, name)).toHaveCount(0);

	await value.clear();
	await expect(taxOption(type)).toHaveCount(1);
	await type.selectOption({ label: "統一編號" });
	await expect(role.getByRole("textbox", { name: "統一編號", exact: true })).toHaveValue("");
	await expect(role.getByText(/應為 8 位數字|未通過財政部/)).toHaveCount(0);
	await expect(addTax).toHaveCount(0);
	await add.click();
	await expect(type).toBeVisible();
	await expect(taxOption(type)).toHaveCount(0);
	await checkRemoval(page, "移除統一編號");
});

const emails = Array.from({ length: 99 }, (_, i) => `kite${i}@example.test`);

async function addHundredthDetail(page: Page) {
	const addTax = button(page, "新增統一編號");
	await expect(contactTypes(page)).toHaveCount(99);
	await expect(addTax).toBeEnabled();
	await button(page, "新增聯絡方式").first().click();
	await expect(contactTypes(page)).toHaveCount(100);
	await expect(addTax).toBeDisabled();
}

test("a draft disables Add tax ID when a role reaches 100 details", async ({
	page,
	installation,
}) => {
	const reading = emptyExtraction();
	reading.person.name.latin = "Kite Tester";
	const { path } = await uploadCard(installation, reading);
	// The reading keeps only 50 contacts per role. Save the larger list as a draft.
	const role = draftIdentity({ latin: "Paper Kite" }, [], {
		contacts: emails.map((email) => cardContact("email", email)),
	});
	const saved = await installation.api.put(`/api${path}/draft`, {
		data: { draft: draft(reading.person.name, [role]) },
	});
	expect(saved.status(), await saved.text()).toBe(200);
	await page.goto(path);
	await addHundredthDetail(page);
});

test("the person editor disables Add tax ID when a role reaches 100 details", async ({
	page,
	installation,
}) => {
	const role = identity({ latin: "Paper Kite" }, [], {
		contacts: emails.map((email) => contact("email", email)),
	});
	const path = await createPerson(
		installation,
		person({ latin: "Kite Tester" }, { identities: [role] }),
	);
	await page.goto(`${path}/edit`);
	await addHundredthDetail(page);
});

test("vCard preview counts both tax details and the editor keeps the second as printed", async ({
	page,
	installation,
}) => {
	await page.goto("/export");
	const selection = page.waitForEvent("filechooser");
	await page.getByLabel("選擇 vCard 或 CSV").press("Enter");
	await (await selection).setFiles({
		name: "kite.vcf",
		mimeType: "text/vcard",
		buffer: Buffer.from(
			"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Kite Tester\r\nORG:Paper Kite\r\nX-TAX-ID:０４５９-５２５３\r\nX-TAX-ID:10458575\r\nEND:VCARD\r\n",
		),
	});
	await button(page, "預覽匯入").click();
	await expect(page.getByText(/身分 1 · 聯絡方式 2 · 標籤 0/)).toBeVisible();
	await button(page, "確認匯入").click();
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
	const href = await page.getByRole("link", { name: /已新增/ }).getAttribute("href");
	await page.goto(`${href}/edit`);
	await expect(page.getByRole("textbox", { name: "統一編號", exact: true })).toHaveValue(
		"04595253",
	);
	await expect(page.getByText(/未通過財政部/)).toBeVisible();
	await expect(page.getByRole("textbox", { name: "標示", exact: true })).toHaveValue("統一編號");
	await expect(page.getByRole("textbox", { name: "內容", exact: true })).toHaveValue("10458575");
	await expectNoHorizontalOverflow(page);
	expect(installation.mock.control.requests).toHaveLength(0);
});
