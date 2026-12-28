import { identity, person } from "../helpers/people.ts";
import { addPerson, settle } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

/** Labels, required state and errors tied to their fields, as a screen reader computes them. */

test("required sign-in fields say so and a wrong passphrase is tied to its field", async ({
	page,
	server,
}) => {
	await page.goto("/setup");
	for (const label of [/^設定碼/, /^通行密語/, /^再輸入一次通行密語/]) {
		const field = page.getByRole("main").getByLabel(label);
		await expect(field).toHaveAccessibleName(/必填/);
	}
	const response = await page.request.post("/api/setup", {
		headers: { Origin: server.url },
		data: { code: server.setupCode, passphrase: PASSPHRASE },
	});
	expect(response.status()).toBe(200);
	await page.context().clearCookies();
	await page.goto("/login");
	const field = page.getByRole("main").getByLabel(/^通行密語/);
	await field.fill("not the passphrase");
	await field.press("Enter");
	await expect(field).toHaveAttribute("aria-invalid", "true");
	await expect(field).toHaveAccessibleDescription(/通行密語不正確/);
});

test("a contact value error is tied to its field", async ({ page, installation: { api } }) => {
	const entry = await addPerson(api, person({ local: "測試表單乙" }));
	await page.goto(`/people/${entry.id}/edit`);
	await settle(page);
	await page.getByRole("button", { name: /新增聯絡方式/ }).click();
	const value = page.getByRole("textbox", { name: /^內容/ }).last();
	await expect(value).toHaveAttribute("aria-invalid", "true");
	await expect(value).toHaveAccessibleDescription(/必填/);
});

test("a bilingual field's error is part of its inputs' description", async ({
	page,
	installation: { api },
}) => {
	const entry = await addPerson(
		api,
		person(
			{ local: "測試表單甲" },
			{ identities: [identity({ local: "測試表單組織" }, [{ local: "經理", latin: "Manager" }])] },
		),
	);
	await page.goto(`/people/${entry.id}/edit`);
	await settle(page);
	const title = page.getByRole("group", { name: /^職稱/ });
	const local = title.getByLabel("中文／原文");
	const latin = title.getByLabel("英文／拉丁字母");
	await local.fill("");
	await latin.fill("");
	await expect(title.getByText("必填", { exact: true })).toBeVisible();
	await expect(local).toHaveAttribute("aria-invalid", "true");
	const descriptions = {
		local: await local.evaluate((element) => element.getAttribute("aria-describedby")),
		latin: await latin.evaluate((element) => element.getAttribute("aria-describedby")),
	};
	await expect(local, JSON.stringify(descriptions)).toHaveAccessibleDescription(/必填/);
	await expect(latin).toHaveAccessibleDescription(/必填/);
});
