import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test("a new installation asks for the setup code, then signs the owner in", async ({
	page,
	server,
}) => {
	await page.goto("/people?q=王");
	await expect(page).toHaveURL(/\/setup$/);
	await expect(page.getByRole("heading", { name: "第一次使用" })).toBeVisible();
	await expectNoHorizontalOverflow(page);

	// Labels of required fields read "通行密語 (必填)", so the first passphrase field is matched by
	// how its name starts: "再輸入一次通行密語" must not match.
	await page.getByLabel("設定碼").fill("AAAA-BBBB-CCCC");
	await page.getByRole("textbox", { name: /^通行密語/ }).fill(PASSPHRASE);
	await page.getByLabel("再輸入一次通行密語").fill(`${PASSPHRASE}!`);
	await page.getByRole("button", { name: "完成設定並登入" }).click();
	await expect(page.getByText("兩次輸入的通行密語不一致。")).toBeVisible();

	await page.getByLabel("再輸入一次通行密語").fill(PASSPHRASE);
	await page.getByRole("button", { name: "完成設定並登入" }).click();
	await expect(page.getByText("設定碼不正確。請檢查伺服器印出的最新設定碼。")).toBeVisible();

	await page.getByLabel("設定碼").fill(server.setupCode);
	await page.getByRole("button", { name: "完成設定並登入" }).click();
	await expect(page).not.toHaveURL(/\/(setup|login)/);
	await expect(page.getByRole("navigation").first()).toBeVisible();

	// The setup is done once: the setup screen now leads into the app.
	await page.goto("/setup");
	await expect(page).not.toHaveURL(/\/setup/);
});

test("an ended session leads to sign-in and back to the same place", async ({
	page,
	installation,
}) => {
	await page.goto("/cards");
	await expect(page.getByRole("heading", { name: "名片" })).toBeVisible();

	const logout = await installation.api.post("/api/logout");
	expect(logout.status()).toBe(204);
	await page.reload();
	await expect(page).toHaveURL(/\/login\?next=%2Fcards$/);
	await expectNoHorizontalOverflow(page);

	await page.getByLabel("通行密語").fill("not the passphrase");
	await page.getByRole("button", { name: "登入" }).click();
	await expect(page.getByText("通行密語不正確。")).toBeVisible();

	await page.getByLabel("通行密語").fill(PASSPHRASE);
	await page.getByRole("button", { name: "登入" }).click();
	await expect(page).toHaveURL(/\/cards$/);
});

test("the sign-in screen speaks English when asked", async ({ page, installation }) => {
	await installation.api.post("/api/logout");
	await page.context().clearCookies();
	// Signed-out screens have no app shell, so nothing asks for the owner's data.
	const refused: string[] = [];
	page.on("response", (response) => {
		if (response.status() === 401) refused.push(new URL(response.url()).pathname);
	});
	await page.goto("/login");
	// The radio itself is visually hidden; people press its visible label.
	await expect(page.getByRole("radio", { name: "中" })).toBeChecked();
	await page.waitForLoadState("networkidle");
	expect(refused.filter((path) => path !== "/api/session")).toEqual([]);
	await page.getByText("EN", { exact: true }).click();
	await expect(page.getByRole("radio", { name: "EN" })).toBeChecked();
	await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
	await page.getByLabel("Passphrase").fill(PASSPHRASE);
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page).not.toHaveURL(/\/login/);
});
