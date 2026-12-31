import type { Locator, Page } from "@playwright/test";
import QRCode from "qrcode";
import { cardDetailSchema } from "../../src/shared/api.ts";
import { bilingual } from "../../src/shared/bilingual.ts";
import { emptyExtraction } from "../../src/shared/extraction.ts";
import { cardContact, draft, draftIdentity } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

async function capture({ api }: Installation) {
	const result = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "ink.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: ["Ink Test"] }),
			},
		},
	});
	expect(result.status()).toBe(201);
	return `/cards/${(await result.json()).id}`;
}

async function tabTo(page: Page, target: Locator, reverse = false) {
	await expect(target).toBeVisible();
	for (let i = 0; i < 90; i++) {
		if (await target.evaluate((node) => node === document.activeElement)) return;
		await page.keyboard.press(reverse ? "Shift+Tab" : "Tab");
	}
	await expect(target).toBeFocused();
}

for (const language of LANGUAGES) {
	const en = language === "en";
	const title = en ? "The AI reading can fill empty fields" : "AI 讀到的內容可補上空白欄位";
	const fill = en ? "Fill selected fields" : "補上勾選的欄位";
	const save = en ? "Save draft" : "儲存草稿";
	const local = en ? "Local script" : "中文／原文";
	const latin = en ? "Latin script (English)" : "英文／拉丁字母";
	const name = en ? "Name" : "姓名";
	const button = (page: Page, label: string) =>
		page.getByRole("button", { name: label, exact: true });

	test(`sends the displayed ordinary draft when another device saves after the check in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		const { api, mock } = installation;
		mock.control.enqueue({ value: emptyExtraction() });
		const path = await capture(installation);
		const url = `/api${path}`;
		await page.goto(path);
		await expect(page.getByText(en ? "Card read" : "辨識完成", { exact: true })).toBeVisible({
			timeout: 20000,
		});
		const field = page.getByRole("group", { name, exact: true }).getByLabel(local, { exact: true });
		await field.fill("紙測試");
		await button(page, save).click();
		const again = button(page, en ? "Read again" : "重新辨識");
		await expect(again).toBeEnabled();
		const { draft: base } = cardDetailSchema.parse(await (await api.get(url)).json());
		expect(base.person.name.local).toBe("紙測試");
		const newer = structuredClone(base);
		newer.person.name.local = "紙測試乙";
		await page.route(
			`**${url}/reprocess`,
			async (route) => {
				// The browser has already checked the card. Commit the correction before the POST lands.
				const saved = await api.put(`${url}/draft`, { data: { draft: newer, base } });
				expect(saved.status()).toBe(200);
				await route.continue();
			},
			{ times: 1 },
		);
		await page
			.getByRole("checkbox", {
				name: en ? "Replace the edited draft with the new reading" : "以新結果取代編輯過的草稿",
			})
			.check();
		await again.press("Enter");
		const response = page.waitForResponse((r) => r.url().endsWith(`${url}/reprocess`));
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		const rejected = await response;
		expect(rejected.request().postDataJSON()).toEqual({ replaceDraft: true, base });
		expect(rejected.status()).toBe(409);
		expect(await rejected.json()).toMatchObject({
			error: { details: { reason: "draft_changed" } },
		});
		await expect(page.getByText(en ? /The card changed/ : /名片已有變更/).first()).toBeVisible();
		await expect(button(page, en ? "Load latest version" : "載入最新版本")).toBeEnabled();
		expect((await (await api.get(url)).json()).draft).toEqual(newer);
		expect(mock.control.requests).toHaveLength(1);
		await expectNoHorizontalOverflow(page);
	});

	test(`refuses whole first, repeat and comparison readings in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		const {
			api,
			mock: { control },
		} = installation;
		const long = `MECARD:N:${"A".repeat(501)};EMAIL:discard@example.org;;`;
		const note = en
			? "Name has more than about 500 characters. The reading skipped this entire QR code. The full text is below."
			: "姓名超過約 500 字。辨識時略過這整個 QR 碼。下方保留完整原文。";
		const first = emptyExtraction();
		first.person.name.local = `${"林".repeat(499)}𠮷`;
		first.uprightRotation = "90";
		first.uncertain = [{ path: "person.name.local", reason: "Light ink" }];
		const next = {
			...emptyExtraction(),
			otherText: Array.from({ length: 31 }, (_, i) => `Line ${i}`),
		};
		control.enqueue(
			{ value: first, hold: "first" },
			{ value: next },
			{ value: first },
			{ value: emptyExtraction() },
		);
		const response = await api.post("/api/cards", {
			multipart: {
				front: {
					name: "code.png",
					mimeType: "image/png",
					buffer: await QRCode.toBuffer(long, { width: 720 }),
				},
			},
		});
		expect(response.status()).toBe(201);
		const { id } = await response.json();
		const path = `/cards/${id}`;
		const detail = async () => cardDetailSchema.parse(await (await api.get(`/api${path}`)).json());
		const content = async () => {
			const { draft, images, codes, extraction, draftSource } = await detail();
			return JSON.stringify({ draft, images, codes, extraction, draftSource });
		};
		const again = button(page, en ? "Read again" : "重新辨識");
		const field = en ? "Name has more than about 500 characters." : "姓名超過約 500 字。";
		const list = en ? "Other printed text (more than 30 entries)." : "其他印刷文字超過 30 項。";
		let before: string;
		try {
			await expect.poll(() => control.requests[0]?.hold).toBe("first");
			before = await content();
		} finally {
			control.release("first");
		}
		await page.goto(path);
		const failure = (why: string) =>
			page.getByText(why + (en ? " This reading was not used." : "這次辨識結果未採用。"), {
				exact: false,
			});
		await expect(failure(field)).toBeVisible();
		await expect(page.getByText(note, { exact: true })).toBeVisible();
		await expect(page.getByText(long, { exact: true })).toBeVisible();
		await expect(again).toBeEnabled();
		expect(await content()).toBe(before);
		expect(control.requests).toHaveLength(1);
		await expectNoHorizontalOverflow(page);

		const owner = draft({ local: "範例甲" }, []);
		expect((await api.put(`/api${path}/draft`, { data: { draft: owner } })).ok()).toBe(true);
		await page.reload();
		before = await content();
		const retry = page.waitForRequest((r) => r.url().endsWith(`/api${path}/reprocess`));
		await again.press("Enter");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		expect((await retry).postDataJSON()).toEqual({ replaceDraft: false });
		await expect(failure(list)).toBeVisible();
		await expect(again).toBeEnabled();
		expect(await content()).toBe(before);
		expect(control.requests).toHaveLength(2);
		await expectNoHorizontalOverflow(page);

		async function compare() {
			const result = await api.post("/api/cards/readings/compare", { data: { cardIds: [id] } });
			expect(result.status()).toBe(202);
			await page.goto(`/cards/compare/${(await result.json()).comparisonId}`);
		}
		const card = await detail();
		await compare();
		await expect(failure(field)).toBeVisible();
		await expect(page.getByRole("checkbox")).toHaveCount(0);
		expect(await detail()).toEqual(card);
		expect(control.requests).toHaveLength(3);
		await expectNoHorizontalOverflow(page);
		await compare();
		const summary = page.getByText(note, { exact: true });
		await expect(summary).toBeVisible();
		await summary.press("Enter");
		expect(await page.locator("details p").innerText()).toBe(long);
		await expectNoHorizontalOverflow(page);
	});

	test(`marks only the omitted plain QR text and shows both full codes in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		const exact = `${"a".repeat(498)}🌿`;
		const long = `${"b".repeat(499)}🌿`;
		const image = async (text: string) => ({
			name: "code.png",
			mimeType: "image/png",
			buffer: await QRCode.toBuffer(text, { width: 720 }),
		});
		installation.mock.control.enqueue({ value: emptyExtraction() });
		const response = await installation.api.post("/api/cards", {
			multipart: { front: await image(exact), back: await image(long) },
		});
		expect(response.status()).toBe(201);
		const { id } = await response.json();
		const api = installation.api;
		await expect
			.poll(async () => (await (await api.get(`/api/cards/${id}`)).json()).extractionStatus)
			.toBe("done");
		await page.goto(`/cards/${id}`);
		const note = en
			? "This QR text is too long (more than about 500 characters), so the reading did not use it. The full text is below."
			: "這段 QR 碼文字太長（超過約 500 字），辨識時沒有使用。下方保留完整原文。";
		const raw = page.getByText(long, { exact: true });
		await expect(raw).toBeVisible();
		await expect(page.getByText(exact, { exact: true })).toBeVisible();
		expect(await raw.locator("..").innerText()).toContain(note);
		expect(await page.getByText(note, { exact: true }).count()).toBe(1);
		await expectNoHorizontalOverflow(page);

		installation.mock.control.enqueue({ value: emptyExtraction() });
		const comparison = await api.post("/api/cards/readings/compare", { data: { cardIds: [id] } });
		expect(comparison.status()).toBe(202);
		await page.goto(`/cards/compare/${(await comparison.json()).comparisonId}`);
		const summary = page.getByText(note, { exact: true });
		await expect(summary).toBeVisible();
		await summary.press("Enter");
		await expect(page.locator("details strong")).toBeVisible();
		expect(await page.locator("details p").innerText()).toBe(long);
		await expectNoHorizontalOverflow(page);
	});

	test(`chooses two late reading fields by keyboard before saving and confirming in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		const { control } = installation.mock;
		const reading = emptyExtraction();
		reading.person.name = bilingual("誤讀測試", "Ink Test");
		const first = "+1 202 555 0112";
		const second = "+1 202 555 0113";
		reading.identities = [
			{
				organization: bilingual("紙鳶測試社"),
				organizationKind: "company",
				department: bilingual("測試部"),
				titles: [],
				contacts: [cardContact("phone", first), cardContact("phone", second)],
			},
			{
				organization: bilingual("藍星測試社"),
				organizationKind: "company",
				department: bilingual(),
				titles: [bilingual("主任")],
				contacts: [cardContact("email", "ink@example.org")],
			},
		];
		reading.otherText = ["Ink".repeat(48)];
		control.enqueue({ value: reading, hold: "late" });
		const path = await capture(installation);
		const api = `/api${path}`;
		const detail = async () =>
			cardDetailSchema.parse(await (await installation.api.get(api)).json());
		const owner = draft({}, [draftIdentity(bilingual("紙鳶測試社"), [], { isPrimary: true })]);
		const group = page.getByRole("group", { name, exact: true });
		const ownName = group.getByLabel(local, { exact: true });
		const panel = page.getByRole("region", { name: title });
		try {
			await expect.poll(() => control.requests[0]?.hold).toBe("late");
			const stored = await installation.api.put(`${api}/draft`, { data: { draft: owner } });
			expect(stored.status()).toBe(200);
			await page.goto(path);
			await ownName.pressSequentially("Owner");
			await expect(panel).toHaveCount(0);
		} finally {
			control.release("late");
		}
		await expect(panel).toBeVisible({ timeout: 20000 });
		await expect(ownName).toHaveValue("Owner");
		await expect(panel).not.toContainText("誤讀測試");
		await expect(panel).toContainText("ink@example.org");
		const choices = panel.getByRole("checkbox");
		await expect(choices).toHaveCount(6);
		await expect(choices.nth(0)).toHaveAccessibleName(`${name} · ${latin} · Ink Test`);
		await expect(choices.nth(1)).toHaveAccessibleName(
			en ? /Department · Local script · 測試部/ : /部門 · 中文／原文 · 測試部/,
		);
		await expect(choices.nth(2)).toHaveAccessibleName(/0112$/);
		await expect(choices.nth(3)).toHaveAccessibleName(/0113$/);
		await expect(choices.nth(4)).toHaveAccessibleName(
			en ? /Add role · 藍星測試社 \/ 主任/ : /新增身分 · 藍星測試社 \/ 主任/,
		);
		await expect(panel.locator(":checked")).toHaveCount(0);
		await expect(button(page, fill)).toBeDisabled();
		expect(
			await panel.locator("label,button").evaluateAll((nodes) =>
				nodes.every((node) => {
					const rect = node.getBoundingClientRect();
					return rect.height >= 44 && rect.width >= 44 && node.scrollWidth <= node.clientWidth + 1;
				}),
			),
		).toBe(true);
		await expectNoHorizontalOverflow(page);
		await tabTo(page, choices.first(), true);
		await page.keyboard.press("Space");
		await page.keyboard.press("Tab");
		await expect(choices.nth(1)).toBeFocused();
		await page.keyboard.press("Space");
		await tabTo(page, button(page, fill));
		await page.keyboard.press("Enter");
		const status = page
			.getByRole("status")
			.filter({ hasText: en ? "Fields filled · 2" : "已補上 2 個欄位" });
		await expect(status).toBeFocused();
		await expect(status).toHaveAttribute("aria-live", "polite");
		await expect(choices).toHaveCount(4);
		await expect(panel.locator(":checked")).toHaveCount(0);
		await expect(group.getByLabel(latin, { exact: true })).toHaveValue("Ink Test");
		await expect(
			page
				.getByRole("group", { name: en ? "Department" : "部門", exact: true })
				.getByLabel(local, { exact: true }),
		).toHaveValue("測試部");
		await expect(ownName).toHaveValue("Owner");
		expect((await detail()).draft).toEqual(owner);
		const saving = page.waitForResponse(
			(r) => r.url().endsWith(`${api}/draft`) && r.request().method() === "PUT",
		);
		await button(page, save).press("Enter");
		const saved = await saving;
		expect(saved.status()).toBe(200);
		expect(saved.request().postDataJSON().base).toEqual(owner);
		expect((await detail()).draft).toEqual(
			draft(bilingual("Owner", "Ink Test"), [
				draftIdentity(bilingual("紙鳶測試社"), [], {
					isPrimary: true,
					department: bilingual("測試部"),
				}),
			]),
		);
		await expect(choices).toHaveCount(4);
		await button(page, en ? "New contact" : "新聯絡人").press("Enter");
		await button(page, en ? "Confirm card" : "確認名片").press("Enter");
		await tabTo(
			page,
			page.getByRole("dialog").getByRole("button", { name: en ? "Confirm" : "確認", exact: true }),
		);
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(/\/people\//);
		await page.goto(path);
		await expect(button(page, en ? "Undo confirmation" : "取消確認")).toBeVisible();
		await expect(panel).toHaveCount(0);
		expect(control.requests).toHaveLength(1);
	});

	test(`distinguishes complete late roles and saves just the keyboard choice in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		const { control } = installation.mock;
		const reading = emptyExtraction();
		const organization = bilingual("紙鳶測試社", "Kite Test");
		const titles = [bilingual("主任", "Lead"), bilingual("顧問", "Advisor")];
		const roles = [
			{
				department: bilingual("北部", "North"),
				address: bilingual("臺北測試路一號", "1 Test Road"),
			},
			{
				department: bilingual("南部", "South"),
				address: bilingual("臺南測試路二號", "2 Test Road"),
			},
		].map(({ department, address }, i) => ({
			organization,
			organizationKind: "company" as const,
			titles,
			department,
			contacts: [
				cardContact("address", address.local, { label: "Office", valueLatin: address.latin }),
				cardContact("phone", `+1 202 555 011${i}`, { label: "Desk", extension: `7${i}` }),
				cardContact("email", `kite${i}@example.org`),
				cardContact("website", `https://example.org/${"kite".repeat(30)}${i}`),
			],
		}));
		reading.identities = roles;
		reading.uncertain = roles.map((role, i) => ({
			path: `identities[${i}].contacts[0].value`,
			reason: role.department.latin,
		}));
		control.enqueue({ value: reading, hold: "roles" });
		const path = await capture(installation);
		const owner = draft(bilingual("自填測試"), []);
		const panel = page.getByRole("region", { name: title });
		try {
			await expect.poll(() => control.requests[0]?.hold).toBe("roles");
			const stored = await installation.api.put(`/api${path}/draft`, { data: { draft: owner } });
			expect(stored.status()).toBe(200);
			await page.goto(path);
			await expect(button(page, save)).toBeVisible();
			await expect(panel).toHaveCount(0);
		} finally {
			control.release("roles");
		}
		const choices = panel.getByRole("checkbox");
		await expect(choices).toHaveCount(2, { timeout: 20000 });
		for (const [i, role] of roles.entries()) {
			const label = panel.locator("label").nth(i);
			const values = [
				en ? "Add role" : "新增身分",
				organization.local,
				organization.latin,
				en ? "Company" : "公司",
				...titles.flatMap((t) => [t.local, t.latin]),
				en ? "Department" : "部門",
				role.department.local,
				role.department.latin,
				...(en ? ["Address", "Phone", "Email", "Website"] : ["地址", "電話", "電子郵件", "網站"]),
				...role.contacts
					.flatMap((c) => [c.label, c.value, c.valueLatin, c.extension && `#${c.extension}`])
					.filter(Boolean),
			];
			const visible = await label.innerText();
			for (const value of values) expect(visible).toContain(value);
			expect(visible).not.toContain(i ? "North" : "South");
			await expect(choices.nth(i)).toHaveAccessibleName(new RegExp(role.department.latin));
			expect(
				await label.evaluate((node) => {
					const rect = node.getBoundingClientRect();
					return (
						rect.left >= 0 &&
						rect.right <= document.documentElement.clientWidth &&
						node.scrollWidth <= node.clientWidth + 1
					);
				}),
			).toBe(true);
			expect(
				visible.split("\n").filter((line) => role.contacts.some((c) => line.includes(c.value))),
			).toHaveLength(role.contacts.length);
		}
		await expectNoHorizontalOverflow(page);
		await tabTo(page, choices.last());
		await page.keyboard.press("Space");
		await page.keyboard.press("Tab");
		await expect(button(page, fill)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(
			page.getByRole("status").filter({ hasText: en ? "Fields filled · 1" : "已補上 1 個欄位" }),
		).toBeFocused();
		const saving = page.waitForResponse(
			(r) => r.url().endsWith(`/api${path}/draft`) && r.request().method() === "PUT",
		);
		await button(page, save).press("Enter");
		expect((await saving).status()).toBe(200);
		const saved = cardDetailSchema.parse(await (await installation.api.get(`/api${path}`)).json());
		expect(saved.draft).toEqual({
			...owner,
			identities: [draftIdentity(organization, titles, { ...roles[1], isPrimary: true })],
			uncertain: [{ path: "identities[0].contacts[0].value", reason: "South" }],
		});
	});

	test(`hides reading drafts and clears suggestions after typing, dismissing or filling the last field in ${language}`, async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, language);
		const reading = emptyExtraction();
		reading.person = { name: bilingual("字測試"), reading: "ㄗˋ" };
		installation.mock.control.enqueue({ value: reading });
		const path = await capture(installation);
		await page.goto(path);
		const input = page.getByRole("textbox", { name: en ? "Pronunciation" : "讀音", exact: true });
		await expect(input).toHaveValue("ㄗˋ", { timeout: 20000 });
		await tabTo(page, input);
		await page.keyboard.press("Control+a");
		await page.keyboard.press("Backspace");
		const panel = page.getByRole("region", { name: title });
		await expect(panel).toHaveCount(0);
		await button(page, save).press("Enter");
		await expect(panel).toBeVisible();
		await input.pressSequentially("Mine");
		await expect(panel).toHaveCount(0);
		await page.keyboard.press("Control+a");
		await page.keyboard.press("Backspace");
		await tabTo(page, button(page, en ? "Hide suggestions for now" : "暫時隱藏建議"), true);
		await page.keyboard.press("Enter");
		await expect(panel).toHaveCount(0);
		await expect(
			page.getByRole("status").filter({ hasText: en ? "Suggestions hidden" : "已隱藏建議" }),
		).toBeFocused();
		await expect(input).toHaveValue("");
		await page.reload();
		await tabTo(page, panel.getByRole("checkbox"));
		await page.keyboard.press("Space");
		await page.keyboard.press("Tab");
		await expect(button(page, fill)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(input).toHaveValue("ㄗˋ");
		await expect(panel).toHaveCount(0);
		const filled = page
			.getByRole("status")
			.filter({ hasText: en ? "Fields filled · 1" : "已補上 1 個欄位" });
		await expect(filled).toBeFocused();
		// The line reports this fill only until the draft changes again.
		await tabTo(page, input);
		await page.keyboard.press("End");
		await page.keyboard.type("1");
		await expect(input).toHaveValue("ㄗˋ1");
		await expect(filled).toHaveCount(0);
	});
}
