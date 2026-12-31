import { cardDetailSchema } from "../../src/shared/api.ts";
import { emptyExtraction } from "../../src/shared/extraction.ts";
import { cardContact, draft } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({ google: true });

for (const action of ["ordinary confirm", "imported confirm", "reset"] as const) {
	test(`another device saves after the final GET before ${action}`, async ({
		page,
		request,
		installation,
	}) => {
		const {
			api,
			mock: { control },
			url,
		} = installation;
		const headers = { Origin: url };
		expect(
			(await request.post("/api/login", { headers, data: { passphrase: PASSPHRASE } })).ok(),
		).toBe(true);
		const confirming = action !== "reset";
		const imported = action === "imported confirm";
		const en = confirming;
		await setUiLanguage(page, en ? "en" : "zh-TW");
		const original = draft({ local: "紙測試" }, [], {
			sharedContacts: [cardContact("email", "old@example.org")],
		});
		const reading = emptyExtraction();
		reading.person.name.local = "辨識原本";
		const later = emptyExtraction();
		later.person.name.local = "辨識新版";
		control.enqueue({ value: reading }, { value: later, hold: "again" });
		const upload = await api.post("/api/cards", {
			multipart: {
				front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
				...(imported && { draft: JSON.stringify(original) }),
			},
		});
		expect(upload.status()).toBe(201);
		const path = `/cards/${(await upload.json()).id}`;
		const card = `/api${path}`;
		const detail = async () => cardDetailSchema.parse(await (await api.get(card)).json());
		await expect.poll(async () => (await detail()).processStatus, { timeout: 20000 }).toBe("ready");
		if (!imported) {
			await expect.poll(async () => (await detail()).extractionStatus).toBe("done");
			expect((await api.put(`${card}/draft`, { data: { draft: original } })).ok()).toBe(true);
		}
		if (!confirming) {
			expect(
				(
					await api.post(`${card}/reprocess`, { data: { replaceDraft: true, base: original } })
				).ok(),
			).toBe(true);
			await expect.poll(() => control.requests.at(-1)?.hold).toBe("again");
		}
		const opened = cardDetailSchema.parse(await (await request.get(card)).json());
		expect(opened.draft).toEqual(original);
		const corrected = { ...original, sharedContacts: [cardContact("email", "fixed@example.org")] };
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		await page.goto(path);
		const field = page
			.getByRole("group", { name: en ? "Name" : "姓名", exact: true })
			.getByLabel(en ? "Local script" : "中文／原文", { exact: true });
		await field.fill("本機修改");
		const target = `${card}/${confirming ? "confirm" : "draft"}`;
		const previews: string[] = [];
		page.on("request", (r) => {
			if (r.url().endsWith(`${card}/preview`)) previews.push(r.postDataJSON().cardBase);
		});
		if (confirming) await button("New contact").click();
		await button(confirming ? "Confirm card" : "還原為辨識結果").click();
		let checked = false;
		page.on("response", (r) => {
			if (r.url().endsWith(card) && r.request().method() === "GET" && r.ok()) checked = true;
		});
		await page.route(
			`**${target}*`,
			async (route) => {
				expect(checked).toBe(true);
				const saved = await request.put(`${card}/draft`, {
					headers,
					data: { draft: corrected, base: opened.draft },
				});
				expect(saved.status()).toBe(200);
				await route.continue();
			},
			{ times: 1 },
		);
		const response = page.waitForResponse((r) => new URL(r.url()).pathname === target);
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		const result = await response;
		if (!confirming) {
			control.release("again");
			await expect
				.poll(async () => (await detail()).extraction?.person.name.local)
				.toBe("辨識新版");
		}
		expect(result.status()).toBe(409);
		const sent = confirming
			? result.request().postDataJSON().cardBase
			: new URL(result.url()).searchParams.get("cardBase");
		expect(sent).toBe(opened.cardBase);
		expect(await detail()).toMatchObject({
			status: "draft",
			draft: corrected,
			draftSource: "owner",
		});
		expect((await (await api.get("/api/people")).json()).items).toEqual([]);
		await expect(page.getByText(en ? /The card changed/ : /名片已有變更/).first()).toBeVisible();
		await expect(field).toHaveValue("本機修改");
		await expectNoHorizontalOverflow(page);
		expect(previews).toEqual(confirming ? [opened.cardBase] : []);
		if (confirming) {
			const accept = page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true });
			await button("Load latest version").click();
			await accept.click();
			await expect(field).toHaveValue("紙測試");
			await expect(page.locator('input[value="fixed@example.org"]')).toBeVisible();
			await field.fill("重新核對");
			await button("New contact").click();
			await button("Confirm card").click();
			await accept.click();
			await expect(page).toHaveURL(/\/people\/[^/]+$/);
			expect((await (await api.get("/api/people")).json()).items).toHaveLength(1);
			expect((await api.post(`${card}/detach`, { data: { removeAdded: true } })).status()).toBe(
				200,
			);
			expect(await detail()).toMatchObject({
				status: "draft",
				draft: { ...corrected, person: { name: { local: "重新核對" } } },
			});
			expect((await (await api.get("/api/people")).json()).items).toEqual([]);
		}
		expect(control.requests.map((r) => r.operation)).toEqual(
			imported ? [] : confirming ? ["generate"] : ["generate", "generate"],
		);
	});
}

test("a live update retires the preview and cannot rebase an open imported reset", async ({
	page,
	installation,
}) => {
	const {
		api,
		mock: { control },
	} = installation;
	const original = draft({ local: "紙測試" }, []);
	const uploaded = await api.post("/api/cards", {
		multipart: {
			front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
			draft: JSON.stringify(original),
		},
	});
	expect(uploaded.status()).toBe(201);
	const path = `/cards/${(await uploaded.json()).id}`;
	const card = `/api${path}`;
	const detail = async () => cardDetailSchema.parse(await (await api.get(card)).json());
	await expect.poll(async () => (await detail()).processStatus, { timeout: 20000 }).toBe("ready");
	const opened = await detail();
	await page.goto(path);
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await button("新聯絡人").click();
	await expect(button("確認名片")).toBeVisible();
	const relationship = { ...opened.relationship, note: "會後再聯絡" };
	expect(
		(
			await api.put(`${card}/relationship`, {
				data: { ...relationship, base: opened.relationship },
			})
		).status(),
	).toBe(200);
	await expect(page.getByLabel("備註")).toHaveValue(relationship.note);
	await expect(button("確認名片")).toHaveCount(0);
	const before = await detail();
	await button("還原為匯入的欄位資料").click();
	const newer = draft({ local: "保留修改" }, []);
	expect(
		(await api.put(`${card}/draft`, { data: { draft: newer, base: original } })).status(),
	).toBe(200);
	await expect(page.locator('input[value="保留修改"]')).toHaveCount(1);
	const pending = page.waitForResponse((r) => r.request().method() === "DELETE");
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
	const refused = await pending;
	expect(new URL(refused.url()).searchParams.get("cardBase")).toBe(before.cardBase);
	expect(refused.status()).toBe(409);
	expect(await detail()).toMatchObject({ draft: newer, relationship });
	expect(control.requests).toHaveLength(0);
});
