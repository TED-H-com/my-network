import type { Page } from "@playwright/test";
import { batchSize } from "../../src/server/google/people.ts";
import { googleStatusSchema } from "../../src/shared/google.ts";
import { timestamp } from "../../src/web/i18n/format.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow, expectTouchTarget } from "./support/layout.ts";

test.use({ google: true });
const settings = "/settings?section=google";

async function switchAccount(page: Page, { api, mock }: Installation, email: string) {
	// Hold every refetch before it reaches the server so this tab never sees the disconnect.
	const status = "**/api/google/status";
	let release!: () => void;
	const connected = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(status, async (route) => {
		await connected;
		await route.continue();
	});
	try {
		// Saving the same options publishes a system event that refreshes Settings.
		const base = { daily: false, tagIds: null };
		const read = page.waitForRequest(status);
		await expect(await api.put("/api/google/options", { data: { ...base, base } })).toBeOK();
		await read;
		await expect(await api.post("/api/google/disconnect")).toBeOK();
		mock.control.google.email = email;
		const start = await api.post("/api/google/start", { data: "null" });
		await expect(start).toBeOK();
		await expect(await api.get((await start.json()).url)).toBeOK();
	} finally {
		release();
	}
	await expect(page.getByText(email, { exact: true })).toBeVisible();
	await page.unroute(status);
}

for (const language of LANGUAGES) {
	const zh = language === "zh-TW";
	const preview = zh ? "預覽匯入" : "Preview import";
	const ready = zh ? /預覽已就緒/ : /Preview ready/;
	const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

	async function connect(page: Page) {
		await setUiLanguage(page, language);
		await page.goto(settings);
		await page
			.getByLabel(zh ? "OAuth 用戶端 ID" : "OAuth client ID")
			.pressSequentially("browser-client");
		await page.keyboard.press("Tab");
		await expect(page.getByLabel(zh ? "OAuth 用戶端密鑰" : "OAuth client secret")).toBeFocused();
		await page.keyboard.type("browser-secret");
		await page.keyboard.press("Tab");
		await expect(button(page, zh ? "連結 Google" : "Connect Google")).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(button(page, preview)).toBeEnabled();
	}

	async function cancel(page: Page, installation: Installation, path: string, retryPage?: Page) {
		const { control } = installation.mock;
		try {
			await expect.poll(() => control.requests.find((r) => r.hold === "read")?.path).toBe(path);
			// Load Settings once the apply is running, even if the tab missed its job event.
			if (path === "/v1/people:batchGet") await page.goto(settings);
			const cancelButton = button(page, zh ? "完成這一批後取消" : "Cancel after this batch");
			await expect(cancelButton).toBeEnabled();
			if (retryPage) {
				// Release the last 503 only once Settings is ready. Wait for the
				// original tab to observe the queued retry before cancelling it.
				control.release("read");
				await retryPage.waitForResponse(
					async (response) =>
						response.url().includes("/api/google/import/jobs/") &&
						(await response.json()).status === "queued",
				);
			}
			const [cancelled] = await Promise.all([
				page.waitForResponse((res) => res.url().endsWith("/api/google/cancel")),
				cancelButton.press("Enter"),
			]);
			expect(cancelled.status()).toBe(204);
		} finally {
			if (!retryPage) control.release("read");
		}
	}

	async function stopPreview(page: Page, installation: Installation) {
		installation.mock.control.enqueue({}, { hold: "read" });
		await button(page, preview).press("Enter");
		await cancel(page, installation, "/v1/people/me/connections");
		const stopped = page
			.locator('[aria-live="polite"]')
			.getByText(
				zh
					? "已停止預覽；這次讀取的聯絡人都沒有保留。"
					: "Preview stopped; nothing read in this run was kept.",
			);
		await expect(stopped).toBeVisible();
		return stopped;
	}

	test(`${language} explains shared work details only on affected Google import rows`, async ({
		page,
		installation,
	}) => {
		const { google } = installation.mock.control;
		const organizations = [{ name: "Quill" }, { name: "Fable" }];
		google.edit("people/sparrow", {
			names: [{ givenName: "Sparrow" }],
			organizations,
			emailAddresses: [{ type: "work", value: "sparrow@example.test" }],
		});
		google.edit("people/willow", {
			names: [{ givenName: "Willow" }],
			organizations,
			emailAddresses: [{ type: "home", value: "willow@example.test" }],
		});
		google.edit("people/fern", {
			names: [{ givenName: "Fern" }],
			organizations: [{ name: "Quill" }],
			phoneNumbers: [{ type: "work", value: "+1 202 555 0133" }],
		});
		await connect(page);
		await button(page, preview).press("Enter");
		await page.getByRole("link", { name: ready }).press("Enter");
		const notice = zh
			? "Google 沒有指出這些公司聯絡方式屬於哪個組織，因此匯入時會將它們放在這位聯絡人的個人聯絡方式中。"
			: "Google does not say which organization these work details belong to, so they will be added to the contact’s personal details.";
		const rows = page.getByRole("article");
		await expect(rows).toHaveCount(3);
		await expect(
			rows.filter({ hasText: "Sparrow" }).getByText(notice, { exact: true }),
		).toBeVisible();
		await expect(page.getByText(notice, { exact: true })).toHaveCount(1);
		await expectNoHorizontalOverflow(page);
	});

	test(`${language} shows a checked empty preview after reload and announces a stopped preview`, async ({
		page,
		installation,
	}) => {
		await connect(page);
		await button(page, preview).press("Enter");
		const live = page.locator('[aria-live="polite"]');
		const empty = live.getByText(zh ? /沒有可匯入的項目/ : /there is nothing to import/);
		await expect(empty).toBeVisible();
		const status = googleStatusSchema.parse(
			await (await installation.api.get("/api/google/status")).json(),
		);
		const checked = timestamp(status.importPreview?.at ?? "", language, "Asia/Taipei");
		await page.reload();
		await expect(empty).toHaveText(
			zh
				? `Google 上沒有尚未連結的聯絡人，沒有可匯入的項目。（檢查時間：${checked}）`
				: `Google has no contacts that are not linked yet; there is nothing to import. (Checked ${checked}.)`,
		);
		const link = page.getByRole("link", { name: ready });
		await expect(link).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
		installation.mock.control.google.edit("people/fern", { names: [{ familyName: "Fern" }] });
		const stopped = await stopPreview(page, installation);
		await expect(empty).toHaveCount(0);
		await expect(link).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
		await button(page, preview).press("Enter");
		await expect(link).toBeVisible();
		await expectTouchTarget(link);
		await expect(stopped).toHaveCount(0);
		await expect(empty).toHaveCount(0);
	});

	test(`${language} hides the previous account's preview count under Last receive`, async ({
		page,
		installation,
	}) => {
		await connect(page);
		const { control } = installation.mock;
		control.enqueue({}, { hold: "read" });
		await button(page, zh ? "立即接收" : "Receive now").press("Enter");
		await cancel(page, installation, "/v1/people/me/connections");
		await expect(page.getByText(zh ? "已取消接收" : "Receive cancelled")).toBeVisible();
		control.google.edit("people/fern", { names: [{ familyName: "Fern" }] });
		await button(page, preview).press("Enter");
		const count = page.getByText(
			zh
				? /上次完整讀取（.+）時，Google 中有 1 筆/
				: /Unlinked Google contacts at the last full read on .+ · 1/,
		);
		await expect(count).toBeVisible();
		await switchAccount(page, installation, "other@example.test");
		await expect(count).toHaveCount(0);
		await expect(page.getByRole("link", { name: ready })).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
	});

	test(`${language} clears preview feedback when the connected Google account changes`, async ({
		page,
		installation,
	}) => {
		await connect(page);
		const { control } = installation.mock;
		const original = control.google.email;
		const panel = page.getByRole("region", { name: zh ? "Google 聯絡人" : "Google Contacts" });
		await expect(panel.getByText(original, { exact: true })).toBeVisible();
		const initial = await panel.ariaSnapshot();
		const stopped = await stopPreview(page, installation);
		const other = "other@example.test";
		await switchAccount(page, installation, other);
		expect(await stopped.count()).toBe(0);
		await expect(button(page, preview)).toBeEnabled();
		expect(await panel.ariaSnapshot()).toBe(initial.replace(original, other));

		control.enqueue({}, { status: 403 });
		await button(page, preview).press("Enter");
		const failure = panel.locator('[aria-live="polite"]').getByRole("alert");
		await expect(failure).toBeVisible();
		await switchAccount(page, installation, original);
		expect(await failure.count()).toBe(0);
		await expect(button(page, preview)).toBeEnabled();
		expect(await panel.ariaSnapshot()).toBe(initial);
	});

	for (const saved of [0, 1, 2]) {
		test(`${language} focuses the stopped import with ${saved} saved and keeps its report`, async ({
			page,
			installation,
			context,
		}) => {
			const { control } = installation.mock;
			// Repeated names default to Skip. Leave one more new contact for the next lookup.
			const last = saved ? batchSize : 0;
			const skipped = last + 1 - saved;
			for (let i = 0; i <= last; i++) {
				const familyName = i < saved || i === last ? `Leaf${i}` : "Duplicate";
				control.google.edit(`people/leaf${i}`, { names: [{ familyName }] });
			}
			await connect(page);
			await button(page, preview).press("Enter");
			await page.getByRole("link", { name: ready }).press("Enter");
			const other = await context.newPage();
			await setUiLanguage(other, language);
			const retry = saved === 1;
			const failure = { status: 503, retryAfterSeconds: 0 };
			control.enqueue({}, {}, ...(saved ? [{}] : []));
			if (retry) control.enqueue(failure, failure, { ...failure, hold: "read" });
			else control.enqueue({ hold: "read" });
			await button(page, zh ? "確認匯入" : "Apply import").press("Enter");
			await page
				.getByRole("dialog")
				.getByRole("button", { name: zh ? "確認" : "Confirm", exact: true })
				.press("Enter");
			await cancel(other, installation, "/v1/people:batchGet", retry ? page : undefined);
			await page.bringToFront();
			const text = saved
				? zh
					? `匯入已停止。停止前已儲存 ${saved} 位；其餘沒有匯入。`
					: `Import stopped. Contacts saved before the stop: ${saved}. The rest were not imported.`
				: zh
					? "匯入已停止，沒有儲存任何聯絡人。"
					: "Import stopped; no contacts were saved.";
			await expect(page.getByRole("heading", { name: text, exact: true })).toBeFocused();
			await expect(
				page.getByRole("heading", { name: zh ? "匯入結果" : "Import report" }),
			).toHaveCount(0);
			await expect(
				page.getByText(
					zh
						? `新增 ${saved} 筆 · 更新 0 筆 · 略過 ${skipped} 筆 · 錯誤 0 筆`
						: `Created ${saved} · Updated 0 · Skipped ${skipped} · Errors 0`,
				),
			).toBeVisible();
			if (saved) await expect(page.getByRole("link", { name: /Leaf0$/ })).toBeVisible();
			await expectNoHorizontalOverflow(page);
		});
	}
}
