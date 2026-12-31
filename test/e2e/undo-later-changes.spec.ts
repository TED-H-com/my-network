import { cardSummarySchema, roleMergeResultSchema } from "../../src/shared/api.ts";
import { confirmResultSchema } from "../../src/shared/confirm.ts";
import { editFromDetail } from "../../src/shared/edit.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { draft, draftIdentity, relationship } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

async function mergeIntoKeeper({ api }: Installation, sourceId: string) {
	const edit = person(
		{ latin: "Keeper" },
		{ identities: [identity({ latin: "Beacon" }, [{ latin: "Director" }])] },
	);
	const response = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
	const keeper = personDetailSchema.parse(await response.json());
	const path = `/api/people/${keeper.id}`;
	expect((await api.post(`${path}/merge`, { data: { mergedId: sourceId } })).ok()).toBeTruthy();
	return path;
}

for (const [language, undo, confirm, additions, skipped] of [
	[
		"zh-TW",
		"取消合併",
		"確認",
		"合併後新增的身分資料與名片連結仍留在保留的聯絡人名下。",
		"部分名片的歸屬或連結已變更，這次未還原。",
	],
	[
		"en",
		"Undo merge",
		"Confirm",
		"Role details and card links added after the merge stayed with the contact you kept.",
		"Some cards changed owners or links. Those changes were left in place.",
	],
] as const) {
	test(`undo explains both later additions and changed card links in ${language}`, async ({
		installation,
		page,
	}) => {
		const { api } = installation;
		const upload = await api.post("/api/cards", {
			multipart: {
				front: { name: "front.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
			},
		});
		const card = cardSummarySchema.parse(await upload.json());
		const confirmed = await api.post(`/api/cards/${card.id}/confirm`, {
			data: {
				draft: draft({ latin: "Source" }, [draftIdentity({ latin: "Atlas" }, [{ latin: "Lead" }])]),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				faceIds: [],
				relationship: relationship(),
			},
		});
		const { personId } = confirmResultSchema.parse(await confirmed.json());
		const path = await mergeIntoKeeper(installation, personId);
		expect(
			(await api.post(`/api/cards/${card.id}/detach`, { data: { removeAdded: false } })).ok(),
		).toBeTruthy();
		const combined = personDetailSchema.parse(await (await api.get(path)).json());
		const edit = editFromDetail(combined);
		edit.identities
			.find((role) => role.organization.latin === "Atlas")
			?.contacts.push(contact("email", "keeper@example.org"));
		expect(
			(await api.put(path, { data: { edit, baseUpdatedAt: combined.updatedAt } })).ok(),
		).toBeTruthy();
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${personId}`);
		await page.getByRole("button", { name: undo, exact: true }).click();
		await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).click();
		await expect(page.getByText(additions)).toBeVisible();
		await expect(page.getByText(skipped)).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});

	test(`undo explains how to resolve a full returning role in ${language}`, async ({
		installation,
		page,
	}) => {
		const { api } = installation;
		const source = person(
			{ latin: "Source" },
			{
				identities: [
					identity({ latin: "Atlas" }, [], {
						contacts: Array.from({ length: 100 }, (_, i) =>
							contact("email", `desk${i}@example.org`),
						),
					}),
					identity({ latin: "Bridge" }, [], { contacts: [contact("email", "bridge@example.org")] }),
				],
			},
		);
		const response = await api.post("/api/people", { data: { edit: source, baseUpdatedAt: null } });
		const { id } = personDetailSchema.parse(await response.json());
		const path = await mergeIntoKeeper(installation, id);
		const combined = personDetailSchema.parse(await (await api.get(path)).json());
		const edit = editFromDetail(combined);
		const atlas = edit.identities.find((role) => role.organization.latin === "Atlas");
		const bridge = edit.identities.find((role) => role.organization.latin === "Bridge");
		const personal = atlas?.contacts.pop();
		const moved = bridge?.contacts.pop();
		if (!atlas || !personal || !moved) throw new Error("Missing merged work details");
		edit.contacts.push(personal);
		atlas.contacts.push(moved);
		expect(
			(await api.put(path, { data: { edit, baseUpdatedAt: combined.updatedAt } })).ok(),
		).toBeTruthy();
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${id}`);
		await page.getByRole("button", { name: undo, exact: true }).click();
		await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).click();
		await expect(
			page.getByText(
				language === "en"
					? /Cannot undo this merge.*100 contact details per role.*Edit the merged contact.*try again/
					: /無法取消合併.*單一身分的聯絡方式筆數.*100.*編輯合併後的聯絡人.*再試一次/,
			),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});

	test(`the later contact merge refusal is localized in ${language}`, async ({
		installation,
		page,
	}) => {
		const { api } = installation;
		const created = await api.post("/api/people", {
			data: { edit: person({ latin: "Source" }), baseUpdatedAt: null },
		});
		const source = personDetailSchema.parse(await created.json());
		const path = await mergeIntoKeeper(installation, source.id);
		const keeper = personDetailSchema.parse(await (await api.get(path)).json());
		await mergeIntoKeeper(installation, keeper.id);
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${source.id}`);
		await page.getByRole("button", { name: undo, exact: true }).click();
		await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).click();
		await expect(
			page.getByText(
				language === "en"
					? "The contact you kept was later merged into another contact. Undo that contact merge first."
					: "保留的聯絡人後來又併入其他聯絡人。請先復原該次聯絡人合併。",
			),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});

	test(`undo at the role limit can be retried after editing another role in ${language}`, async ({
		installation: { api },
		page,
	}) => {
		const en = language === "en";
		const edit = person(
			{ latin: "Keeper" },
			{
				identities: Array.from({ length: 100 }, (_, i) => identity({ latin: `Team ${i}` }, [])),
			},
		);
		const created = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
		const owner = personDetailSchema.parse(await created.json());
		const path = `/api/people/${owner.id}`;
		const kept = owner.identities[0];
		const merged = owner.identities.at(-1);
		if (!kept || !merged) throw new Error("Missing roles");
		const fold = await api.post(`${path}/identities/${kept.id}/merge`, {
			data: { mergedId: merged.id, baseUpdatedAt: owner.updatedAt },
		});
		const { mergeId } = roleMergeResultSchema.parse(await fold.json());
		const current = personDetailSchema.parse(await (await api.get(path)).json());
		const full = editFromDetail(current);
		full.identities.push(identity({ latin: "Later" }, []));
		expect(
			(await api.put(path, { data: { edit: full, baseUpdatedAt: current.updatedAt } })).ok(),
		).toBeTruthy();
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const href = `/people/${owner.id}?mergedRole=${merged.id}&mergeId=${mergeId}`;
		await page.goto(href);
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		const dialog = page.getByRole("dialog");
		async function tryUndo() {
			await button(undo).click();
			await dialog.getByRole("button", { name: confirm, exact: true }).click();
		}
		await tryUndo();
		await expect(
			page.getByText(
				en ? /100 roles.*Nothing changed.*position.*retry/ : /100 個身分.*資料未變更.*順序.*重試/,
			),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await button(en ? "Edit contact" : "編輯聯絡人").click();
		await button(en ? "Remove Role 100" : "移除身分 100").click();
		await dialog.getByRole("button", { name: en ? "Remove" : "移除", exact: true }).click();
		await button(en ? "Save" : "儲存").click();
		await expect(page).toHaveURL(`/people/${owner.id}`);
		await page.goBack();
		await expect(page).toHaveURL(href);
		await tryUndo();
		await expect(page).toHaveURL(`/people/${owner.id}`);
		const restored = personDetailSchema.parse(await (await api.get(path)).json());
		expect(editFromDetail(restored).identities.map((role) => role.id)).toEqual(
			owner.identities.map((role) => role.id),
		);
	});

	test(`the conflict opens the specific role merge that has to be undone first in ${language}`, async ({
		installation,
		page,
	}) => {
		const { api } = installation;
		const edit = person(
			{ latin: "Source" },
			{ identities: [identity({ latin: "Atlas" }, [{ latin: "Lead" }])] },
		);
		const created = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
		const source = personDetailSchema.parse(await created.json());
		const path = await mergeIntoKeeper(installation, source.id);
		const combined = personDetailSchema.parse(await (await api.get(path)).json());
		const mergedId = source.identities[0]?.id;
		const keptId = combined.identities.find((role) => role.id !== mergedId)?.id;
		const fold = await api.post(`${path}/identities/${keptId}/merge`, {
			data: { mergedId, baseUpdatedAt: combined.updatedAt },
		});
		const nested = roleMergeResultSchema.parse(await fold.json());
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		await page.goto(`/people/${source.id}`);
		await page.getByRole("button", { name: undo, exact: true }).click();
		await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).click();
		const link = page.getByRole("link", {
			name: language === "en" ? /Undo that role merge first/ : /請先復原該次身分合併/,
		});
		await expect(link).toHaveAttribute(
			"href",
			`/people/${combined.id}?mergedRole=${mergedId}&mergeId=${nested.mergeId}`,
		);
		await link.click();
		await expect(
			page.getByText(language === "en" ? "Roles merged." : "已合併身分。"),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});
}
