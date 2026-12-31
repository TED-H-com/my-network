import { personDetailSchema } from "../../src/shared/model.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

for (const en of [false, true]) {
	test(`moves a contact detail by keyboard, undoes, saves and discards in ${en ? "en" : "zh-TW"}`, async ({
		page,
		installation: { api },
	}) => {
		if (en) await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
		const phone = contact("phone", "+1 202 555 0143", {
			label: "Office",
			extension: "43",
			status: "retired",
			isPrimary: true,
		});
		const edit = person(
			{ latin: "Casey" },
			{
				contacts: [contact("email", "desk@example.test"), phone],
				identities: [
					identity({ latin: "Quill" }, [], {
						isPrimary: true,
						contacts: [{ ...phone, label: "Desk", isPrimary: false }],
					}),
					identity({ latin: "Fable" }, []),
				],
			},
		);
		const created = personDetailSchema.parse(
			await (await api.post("/api/people", { data: { edit, baseUpdatedAt: null } })).json(),
		);
		const path = `/people/${created.id}`;
		const read = async () => personDetailSchema.parse(await (await api.get(`/api${path}`)).json());
		const move = page.getByRole("button", {
			name: en ? /Move contact detail.*Office/ : /移動聯絡方式.*Office/,
		});
		const undo = page.getByRole("button", { name: en ? "Undo move" : "復原移動", exact: true });
		const save = page.getByRole("button", { name: en ? "Save" : "儲存", exact: true });
		const dialog = page.getByRole("dialog");
		const fable = dialog.getByRole("button", { name: /Fable/ });
		const personal = dialog.getByRole("button", {
			name: en ? "Personal contact details" : "個人聯絡方式",
			exact: true,
		});
		const role = page.getByRole("region", { name: en ? "Role 2" : "身分 2", exact: true });
		await page.goto(`${path}/edit`);
		await move.press("Enter");
		await expect(dialog.getByRole("button", { name: /Quill/ })).toBeDisabled();
		await expect(
			dialog.getByText(en ? "This detail is already here." : "這裡已有相同的聯絡方式。"),
		).toBeVisible();
		await expect(personal).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Escape");
		await expect(move).toBeFocused();
		await move.press("Enter");
		await fable.press("Enter");
		await expect(dialog).toHaveCount(0);
		expect(
			await role
				.getByRole("button", { name: /Office/ })
				.evaluate((button) => button === document.activeElement),
		).toBe(true);
		const nickname = page.getByLabel(en ? "Nickname" : "暱稱", { exact: true });
		await nickname.fill("Clover");
		await undo.press("Enter");
		await expect(move).toBeFocused();
		await expect(role.getByRole("button", { name: /Office/ })).toHaveCount(0);
		await expect(nickname).toHaveValue("Clover");
		await move.press("Enter");
		await fable.press("Enter");
		await expect(undo).toBeVisible();
		await expectNoHorizontalOverflow(page);
		expect(await read()).toEqual(created);
		await save.click();
		await expect(page).toHaveURL(path);
		const saved = await read();
		expect(saved.nickname).toBe("Clover");
		expect(saved.contacts).toEqual([created.contacts[0]]);
		expect(saved.identities[0]?.contacts).toEqual(created.identities[0]?.contacts);
		expect(saved.identities[1]?.contacts).toEqual([
			{ ...created.contacts[1], identityId: saved.identities[1]?.id },
		]);
		await page.goto(`${path}/edit`);
		await move.press("Enter");
		await personal.press("Enter");
		await expect(move).toBeFocused();
		// A second edit must not expose an old Undo that would erase the new value.
		await expect(role.getByLabel(en ? "Value" : "內容", { exact: true })).toHaveCount(0);
		await page.locator('input[value="desk@example.test"]').fill("changed@example.test");
		expect(await undo.count()).toBe(0);
		await move.press("Enter");
		await fable.press("Enter");
		await expect(undo).toBeVisible();
		const first = page.getByRole("region", { name: en ? "Role 1" : "身分 1", exact: true });
		await first.getByLabel(en ? "Value" : "內容", { exact: true }).fill("2025550123");
		expect(await undo.count()).toBe(0);
		await expect(page.locator('input[value="changed@example.test"]')).toHaveCount(1);
		await page.getByRole("button", { name: en ? "Cancel" : "取消", exact: true }).click();
		await dialog.getByRole("button", { name: en ? "Confirm" : "確認", exact: true }).click();
		await expect(page).toHaveURL(path);
		expect(await read()).toEqual(saved);
		await page.goto(`${path}/edit`);
		await move.click();
		await personal.click();
		await save.click();
		await expect(page).toHaveURL(path);
		const restored = await read();
		expect(restored.contacts).toEqual(created.contacts);
		expect(restored.identities).toEqual(created.identities);
	});
}
