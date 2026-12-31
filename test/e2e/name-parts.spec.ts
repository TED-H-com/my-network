import { readFile } from "node:fs/promises";
import { personDetailSchema } from "../../src/shared/model.ts";
import { person } from "../helpers/people.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

for (const language of ["zh-TW", "en"] as const) {
	test(`keyboard editing, preview, downloaded name and stale parts in ${language}`, async ({
		page,
		installation: { api },
	}) => {
		const en = language === "en";
		if (en) await page.addInitScript(() => localStorage.setItem("my-network.language", "en"));
		const created = await api.post("/api/people", {
			data: { edit: person({ latin: "Wang Da-Ming" }), baseUpdatedAt: null },
		});
		const { id } = personDetailSchema.parse(await created.json());
		await page.goto(`/people/${id}`);
		const edit = page.getByRole("button", {
			name: en ? "Edit contact" : "編輯聯絡人",
			exact: true,
		});
		const save = page.getByRole("button", { name: en ? "Save" : "儲存", exact: true });
		const group = page.getByRole("group", {
			name: en ? "Name parts (for exports)" : "姓名拆分（匯出用）",
			exact: true,
		});
		const mismatch = page.getByText(
			en
				? "These name parts do not match the name, so exports do not use them."
				: "姓名拆分與目前的姓名不一致，匯出時不會使用。",
			{ exact: true },
		);
		const latinPreview = page.getByText(
			en
				? "Exports write family name “Wang” and given name “Da-Ming”"
				: "匯出時：姓「Wang」、名「Da-Ming」",
			{ exact: true },
		);
		await expect(mismatch).toHaveCount(0);
		await edit.press("Enter");
		await expect(mismatch).toHaveCount(0);
		const local = group.getByLabel(en ? "Family name (local)" : "中文姓");
		await local.focus();
		await page.keyboard.press("Tab");
		await expect(group.getByLabel(en ? "Given name (local)" : "中文名")).toBeFocused();
		await page.keyboard.press("Tab");
		const family = group.getByLabel(en ? "Family name (Latin)" : "英文姓");
		await expect(family).toBeFocused();
		await expect(family).toHaveAttribute("maxlength", "500");
		await page.keyboard.type("Wang");
		await expect(mismatch).toBeVisible();
		await page.keyboard.press("Tab");
		await expect(group.getByLabel(en ? "Given name (Latin)" : "英文名")).toBeFocused();
		await page.keyboard.type("Da-Ming");
		await expect(latinPreview).toBeVisible();
		await page.keyboard.press("Shift+Tab");
		await expect(family).toBeFocused();
		await page.keyboard.press("Control+a");
		await page.keyboard.press("Backspace");
		await expect(mismatch).toBeVisible();
		await expect(latinPreview).toHaveCount(0);
		await page.keyboard.type("Wang");
		await expect(latinPreview).toBeVisible();
		await expect(mismatch).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
		await save.press("Enter");
		await expect(edit).toBeVisible();
		await expect(latinPreview).toHaveCount(0);
		await expect(mismatch).toHaveCount(0);
		const pending = page.waitForEvent("download");
		await page
			.getByRole("link", { name: en ? "Download full vCard" : "下載完整 vCard" })
			.press("Enter");
		expect(await readFile(await (await pending).path(), "utf8")).toMatch(
			/^N(?:;[^:]*)?:Wang;Da-Ming;;;\r?$/m,
		);
		await edit.press("Enter");
		const name = page.getByRole("group", { name: en ? "Name" : "姓名", exact: true });
		await name.getByLabel(en ? "Latin script (English)" : "英文／拉丁字母").press("End");
		await page.keyboard.type(" II");
		await expect(mismatch).toBeVisible();
		await name.getByLabel(en ? "Local script" : "中文／原文").focus();
		await page.keyboard.insertText("歐陽娜娜");
		await local.focus();
		await page.keyboard.insertText("歐陽");
		await page.keyboard.press("Tab");
		await page.keyboard.insertText("娜娜");
		const localPreview = page.getByText(
			en
				? "Exports with only the local-script name write family name “歐陽” and given name “娜娜”"
				: "只寫中文姓名的匯出：姓「歐陽」、名「娜娜」",
			{ exact: true },
		);
		const whole = page.getByText(
			en
				? "Exports that put both scripts in one field still write the whole name."
				: "把中英文寫在同一欄的匯出，仍會寫入完整姓名。",
			{ exact: true },
		);
		await expect(localPreview).toBeVisible();
		await expect(whole).toBeVisible();
		await expect(mismatch).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await save.press("Enter");
		await expect(edit).toBeVisible();
		await expect(group).toHaveCount(0);
		await expect(localPreview).toHaveCount(0);
		await expect(whole).toHaveCount(0);
		await expect(mismatch).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});
}
