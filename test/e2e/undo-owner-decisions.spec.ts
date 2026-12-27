import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openSqlite } from "../../src/server/db/connect.ts";
import { photoResultSchema } from "../../src/shared/api.ts";
import { editFromDetail, type PersonEdit } from "../../src/shared/edit.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { renderTestCard } from "../helpers/images.ts";
import { legacyMergeRecord } from "../helpers/legacy-merge.ts";
import { fillRoleCards } from "../helpers/merge-cards.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

async function add(api: Installation["api"], latin: string, fields: Partial<PersonEdit>) {
	const response = await api.post("/api/people", {
		data: { edit: person({ latin }, fields), baseUpdatedAt: null },
	});
	expect(response.status()).toBe(201);
	return personDetailSchema.parse(await response.json());
}

for (const language of ["en", "zh-TW"] as const) {
	const en = language === "en";
	test(`undo explains the newer profile and edited note in ${language}`, async ({
		installation: { api },
		page,
	}) => {
		const a = await add(api, "Source", { isSelf: true, note: "one" });
		const b = await add(api, "Keeper", { note: "base" });
		const path = `/api/people/${b.id}`;
		expect((await api.post(`${path}/merge`, { data: { mergedId: a.id } })).ok()).toBeTruthy();
		const merged = personDetailSchema.parse(await (await api.get(path)).json());
		const edit = { ...editFromDetail(merged), isSelf: false, note: "Checked by owner" };
		expect(
			(await api.put(path, { data: { edit, baseUpdatedAt: merged.updatedAt } })).ok(),
		).toBeTruthy();
		await add(api, "Profile", { isSelf: true });
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${a.id}`);
		await page.getByRole("button", { name: en ? "Undo merge" : "取消合併", exact: true }).click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.click();
		await expect(
			page.getByText(en ? "Another contact is now your profile" : "已有其他聯絡人設為本人"),
		).toBeVisible();
		await expect(
			page.getByText(
				en ? "Please check the note on the contact you kept" : "請檢查保留的聯絡人備註",
			),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});
	test(`the contact and Review previews explain the note limit in ${language}`, async ({
		installation: { api },
		page,
	}) => {
		const contacts = [contact("email", "same@example.org")];
		const a = await add(api, "Source", { contacts, note: "A".repeat(10000) });
		await add(api, "Keeper", { contacts, note: "B".repeat(10000) });
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${a.id}`);
		await page.getByRole("button", { name: en ? "More actions" : "更多操作" }).click();
		await page
			.getByRole("menuitem", { name: en ? "Merge with another contact" : "與其他聯絡人合併" })
			.click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("button", { name: /Keeper/ }).click();
		const warning = en ? "20000 characters in the note" : "備註字數會超過上限（20000）";
		await expect(dialog.getByText(warning)).toBeVisible();
		await expect(
			dialog.getByRole("button", { name: en ? "Confirm merge" : "確認合併" }),
		).toBeDisabled();
		await expectNoHorizontalOverflow(page);
		expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
		await expect
			.poll(async () => (await (await api.get("/api/dashboard")).json()).review.total)
			.toBe(1);
		await page.goto("/review");
		await expect(page.getByText(warning)).toBeVisible();
		await expect(
			page.getByRole("button", { name: en ? "Merge" : "合併", exact: true }),
		).toBeDisabled();
		await expectNoHorizontalOverflow(page);
	});

	test(`merge explains role, title, contact and tag limits in ${language}`, async ({
		installation: { api, dataDir },
		page,
	}) => {
		const many = <T>(n: number, make: (i: number) => T) =>
			Array.from({ length: n }, (_, i) => make(i));
		const fields = (id: string) => ({
			identities: [
				identity(
					{ latin: "Shared" },
					many(50, (i) => ({ latin: `Title ${i % 49}` })),
					{ contacts: many(51, (i) => contact("email", `${id}${i}@example.org`)) },
				),
				...many(51, (i) => identity({ latin: id + i }, [])),
			],
			contacts: many(51, (i) => contact("email", `${id}${i}@example.test`)),
			tags: many(101, (i) => ({
				name: id + i,
				source: "user" as const,
				category: "custom" as const,
			})),
		});
		const keep = await add(api, "Keeper", fields("K"));
		const other = fields("S");
		const shared = other.identities[0];
		if (!shared) throw new Error("Missing shared role");
		await add(api, "Roles", { identities: other.identities.slice(1) });
		// All the keeper's titles are present, including a repeated one. The past
		// version of the first title needs a separate row on the combined role.
		const titles = shared.titles.map((title, i) => ({ ...title, isCurrent: i !== 49 }));
		await add(api, "Titles", { identities: [{ ...shared, titles, contacts: [] }] });
		await add(api, "Details", { contacts: other.contacts });
		await add(api, "Office", { identities: [{ ...shared, titles: [] }] });
		await add(api, "Tags", { tags: other.tags });
		const cards = await add(api, "Linked", { identities: [identity({ latin: "Shared" }, [])] });
		const upload = await api.post("/api/cards", {
			multipart: {
				front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
			},
		});
		const store = openSqlite(join(dataDir, "my-network.db"));
		try {
			await fillRoleCards(store.db, (await upload.json()).id, [keep.id, cards.id]);
		} finally {
			await store.close();
		}
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${keep.id}`);
		await page.getByRole("button", { name: en ? "More actions" : "更多操作" }).click();
		await page
			.getByRole("menuitem", { name: en ? "Merge with another contact" : "與其他聯絡人合併" })
			.click();
		const dialog = page.getByRole("dialog");
		for (const [name, english, chinese] of [
			["Roles", "100 roles", "身分數量"],
			["Titles", "50 titles per role", "單一身分的職稱數量"],
			["Details", "100 personal contact details", "個人聯絡方式筆數"],
			["Office", "100 contact details per role", "單一身分的聯絡方式筆數"],
			["Tags", "200 tags", "標籤數量"],
			["Linked", "500 cards per role", "單一身分的名片數量"],
		] as const) {
			await dialog.getByRole("button", { name: new RegExp(name) }).click();
			await expect(dialog.getByRole("alert")).toContainText(en ? english : chinese);
			await expect(
				dialog.getByRole("button", { name: en ? "Confirm merge" : "確認合併" }),
			).toBeDisabled();
			await expectNoHorizontalOverflow(page);
			await dialog.getByRole("button", { name: en ? "Back" : "返回", exact: true }).click();
		}
	});

	test(`undo reports erased fields and uncertain older associations in ${language}`, async ({
		installation: { api, dataDir },
		page,
	}) => {
		const keeper = await add(api, "Keeper", {});
		const first = await add(api, "First", { lastContactedDate: "2024-01-01" });
		const second = await add(api, "Second", {
			lastContactedDate: "2025-01-01",
			tags: [{ name: "Partner", source: "user", category: "custom" }],
		});
		const path = `/api/people/${keeper.id}`;
		const upload = await api.post(`${path}/photos`, {
			multipart: {
				photo: {
					name: "portrait.jpg",
					mimeType: "image/jpeg",
					buffer: await readFile("test/fixtures/faces/amelia-earhart-1.jpg"),
				},
			},
		});
		const [face] = photoResultSchema.parse(await upload.json()).photo.faces;
		if (!face) throw new Error("Expected a portrait face");
		const store = openSqlite(join(dataDir, "my-network.db"));
		try {
			await store.db
				.insertInto("face_rejection")
				.values({
					face_id: face.id,
					person_id: second.id,
					created_at: new Date().toISOString(),
					copied_by_merge: null,
				})
				.execute();
			for (const source of [first, second])
				expect(
					(await api.post(`${path}/merge`, { data: { mergedId: source.id } })).ok(),
				).toBeTruthy();
			// Reproduce a legacy backup whose associations have ambiguous timestamps.
			await legacyMergeRecord(store.db, second.id);
			for (const table of ["person_tag", "face_rejection"] as const)
				await store.db
					.updateTable(table)
					.set({ copied_by_merge: null, created_at: new Date().toISOString() })
					.where("person_id", "=", keeper.id)
					.execute();
		} finally {
			await store.close();
		}
		expect((await api.post(`/api/people/${first.id}/unmerge`, { data: {} })).ok()).toBeTruthy();
		expect(
			(await api.delete(`/api/people/${first.id}`, { data: { deleteCards: true } })).ok(),
		).toBeTruthy();
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${second.id}`);
		await page.getByRole("button", { name: en ? "Undo merge" : "取消合併", exact: true }).click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.click();
		const notice = page.getByText(en ? "Those fields were left unchanged" : "這些欄位維持現況");
		await expect(notice).toContainText(en ? "Undo kept these tags" : "無法確認下列標籤");
		await expect(notice).toContainText("Partner");
		await expect(notice).toContainText(
			en ? "Undo kept these face rejections" : "無法確認下列人臉排除",
		);
		await expect(notice).toContainText(face.id);
		await expectNoHorizontalOverflow(page);
	});

	test(`archive and backup restore explain conflicting profiles in ${language}`, async ({
		installation: { api, dataDir },
		page,
	}) => {
		const a = await add(api, "Former profile", {});
		const b = await add(api, "Current profile", { isSelf: true });
		expect((await api.post(`/api/people/${a.id}/archive`)).ok()).toBeTruthy();
		const store = openSqlite(join(dataDir, "my-network.db"));
		try {
			// Recreate the invalid pair that an older undo could leave behind.
			await store.db.updateTable("person").set({ is_self: 1 }).where("id", "=", a.id).execute();
		} finally {
			await store.close();
		}
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${a.id}`);
		await page.getByRole("button", { name: en ? "More actions" : "更多操作" }).click();
		const restore = en ? "Restore" : "還原";
		await page.getByRole("menuitem", { name: restore }).click();
		const text = en
			? "more than one contact would be marked as your profile"
			: "還原後會有多位聯絡人設為本人";
		await expect(page.getByText(text)).toBeVisible();
		const backup = await api.get("/api/backup?photos=1");
		expect(backup.ok()).toBeTruthy();
		for (const id of [a.id, b.id])
			expect(
				(await api.delete(`/api/people/${id}`, { data: { deleteCards: true } })).ok(),
			).toBeTruthy();
		await page.goto("/export");
		await page.getByLabel(en ? "Choose backup ZIP" : "選擇備份 ZIP").setInputFiles({
			name: "profiles.zip",
			mimeType: "application/zip",
			buffer: await backup.body(),
		});
		await page
			.getByRole("button", { name: en ? "Inspect backup" : "檢查備份", exact: true })
			.click();
		await page.getByRole("button", { name: restore, exact: true }).click();
		const result = page.waitForResponse("**/api/backup/restore");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.click();
		expect((await result).status()).toBe(200);
		const warning = page.getByText(en ? "All profile marks were cleared" : "已全部取消標記");
		await expect(warning).toContainText("Former profile");
		await expect(warning).toContainText("Current profile");
		await expectNoHorizontalOverflow(page);
		await page.goto(`/people/${b.id}/edit`);
		const mark = page.getByRole("checkbox", { name: en ? "My profile" : "我的資料", exact: true });
		await expect(mark).not.toBeChecked();
		await mark.check();
		await page.getByRole("button", { name: en ? "Save" : "儲存", exact: true }).click();
		await expect(page).toHaveURL(/\/me$/);
		expect((await (await api.get(`/api/people/${b.id}`)).json()).isSelf).toBe(true);
		await expectNoHorizontalOverflow(page);
	});
}
