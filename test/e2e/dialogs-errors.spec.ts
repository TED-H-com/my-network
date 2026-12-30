import type { Page } from "@playwright/test";
import { ERROR_CODES, HTTP_STATUS } from "../../src/shared/errors.ts";
import { emptyExtraction } from "../../src/shared/extraction.ts";
import { organizationDetailSchema, personDetailSchema } from "../../src/shared/model.ts";
import { renderTestCard } from "../helpers/images.ts";
import { person, wangDaming } from "../helpers/people.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

const btn = (p: Page, name: string) => p.getByRole("button", { name, exact: true });

test("long names leave dialog and sheet actions reachable, including at keyboard height", async ({
	page,
	installation: { api },
}) => {
	const name = { local: "測試".repeat(250), latin: "Alpha".repeat(100) };
	const owner = personDetailSchema.parse(
		await (
			await api.post("/api/people", {
				data: {
					baseUpdatedAt: null,
					edit: person(name),
				},
			})
		).json(),
	);
	const path = `/people/${owner.id}`;
	await page.goto(`${path}/edit`);
	await page.getByLabel("暱稱").waitFor();
	expect(
		await page.locator("main input,main textarea,main select").evaluateAll((els) =>
			els.flatMap((e) => {
				if (!e.clientHeight) return [];
				e.scrollIntoView({ block: "center" });
				const b = e.getBoundingClientRect(),
					top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
				return top === e ? [] : [e.tagName];
			}),
		),
	).toEqual([]);
	const dialog = page.getByRole("dialog");

	async function checkAction(
		label: string,
		content: "description" | "title" | "filter" = "description",
	) {
		const action = dialog.getByRole("button", { name: label, exact: true });
		await expect(action).toBeVisible();
		if (content !== "filter") {
			await expect(dialog).toContainText(name.local);
			await expect(dialog).toContainText(name.latin);
		}
		if (content === "title") {
			const heading = dialog.getByRole("heading");
			await expect(heading).toContainText(name.latin);
			expect(
				await heading.evaluate((el) => {
					el.scrollTop = el.scrollHeight;
					return el.scrollTop > 0 && el.scrollWidth <= el.clientWidth;
				}),
			).toBe(true);
		}
		const bounds = await dialog.evaluate((panel) => {
			const body = [...panel.children].find((el) => getComputedStyle(el).overflowY === "auto");
			if (!body) throw new Error("Missing scrolling body");
			body.scrollTop = body.scrollHeight;
			return {
				scroll: body.scrollTop,
				bodyHeight: body.clientHeight,
				overflow: Math.max(
					body.scrollWidth - body.clientWidth,
					panel.scrollHeight - panel.clientHeight,
				),
				title: panel.querySelector("h2")?.getBoundingClientRect().height,
			};
		});
		expect(bounds.bodyHeight).toBeGreaterThan(44);
		expect(bounds.overflow).toBeLessThanOrEqual(1);
		expect(bounds.title).toBeLessThanOrEqual((page.viewportSize()?.height ?? 0) * 0.2);
		if (content === "filter" || (content === "description" && page.viewportSize()?.width === 390))
			expect(bounds.scroll).toBeGreaterThan(0);
		expect(
			await action.evaluate((button) => {
				const rect = button.getBoundingClientRect();
				const panel = button.closest("dialog")?.getBoundingClientRect();
				return (
					panel &&
					rect.top >= Math.max(0, panel.top) &&
					rect.bottom <= Math.min(innerHeight, panel.bottom) &&
					rect.left >= Math.max(0, panel.left) &&
					rect.right <= Math.min(innerWidth, panel.right) &&
					button.contains(
						document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
					)
				);
			}),
			label,
		).toBe(true);
	}

	async function organization(local: string, latin: string) {
		return organizationDetailSchema.parse(
			await (
				await api.post("/api/organizations", {
					data: {
						name: { local, latin },
						kind: "company",
						website: "",
						note: "",
						baseUpdatedAt: null,
					},
				})
			).json(),
		);
	}
	const org = await organization(name.local, name.latin);
	await organization("第二組織", "");
	// Preview a stopped Google link without making a send.
	await page.route(`**/api${path}`, (route) =>
		route.fulfill({ json: { ...owner, googleStoppedResourceName: `people/${owner.id}` } }),
	);
	await page.route("**/api/google/send-again", (route) =>
		route.fulfill({ json: { personId: owner.id, outcome: "resume" } }),
	);
	for (const height of page.viewportSize()?.width === 390 ? [844, 500] : [900]) {
		if (height === 500) await page.setViewportSize({ width: 390, height });
		await page.goto("/people");
		await btn(page, "篩選").click();
		await checkAction("套用篩選", "filter");
		await page.keyboard.press("Escape");
		await page.goto(path);
		await page.getByRole("button", { name: /^恢復傳送「/ }).click();
		await checkAction("恢復傳送", "title");
		await page.keyboard.press("Escape");
		await btn(page, "更多操作").click();
		await page.getByRole("menuitem", { name: "永久刪除聯絡人" }).click();
		await checkAction("永久刪除聯絡人");
		await dialog.getByRole("button", { name: "永久刪除聯絡人" }).click();
		await checkAction("確認");
		await page.keyboard.press("Escape");
		await page.goto(`/organizations/${org.id}`);
		await btn(page, "刪除").click();
		await checkAction("刪除");
		await page.keyboard.press("Escape");
		await btn(page, "合併組織").click();
		await page.getByRole("button", { name: /第二組織/ }).click();
		await checkAction("合併");
		await page.keyboard.press("Escape");
	}
});

test("oversize photo shows localized recovery after a real 413", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/capture");
	await page.locator("input[capture]").evaluate(
		(input, base64) => {
			const dt = new DataTransfer();
			dt.items.add(
				new File(
					[Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)), new Uint8Array(26 * 1024 * 1024)],
					"large.jpg",
					{ type: "image/jpeg" },
				),
			);
			(input as HTMLInputElement).files = dt.files;
			input.dispatchEvent(new Event("change", { bubbles: true }));
		},
		(await renderTestCard()).toString("base64"),
	);
	await expect(page.locator("main img")).toBeVisible();
	await btn(page, "下一步").click();
	await btn(page, "略過").click();
	await btn(page, "略過").click();
	const result = page.waitForResponse(
		(r) => r.url().endsWith("/api/cards") && r.request().method() === "POST",
	);
	await btn(page, "儲存").click();
	expect((await result).status()).toBe(413);
	await expect(page.getByRole("listitem").getByText(/large.jpg/)).toBeVisible();

	await expect(page.locator("main")).toContainText("檔案超過上傳限制");
	await expect(page.locator("main")).not.toContainText(
		"The upload is larger than this server accepts",
	);
	await expect(page.getByRole("heading", { name: "已儲存" })).toHaveCount(0);
	await expect(btn(page, "查看這張名片")).toHaveCount(0);
	await expect(btn(page, "更換正面照片")).toBeVisible();
	await switchToEnglish(page);
	await expect(page.locator("main")).toContainText("The upload is too large");
	await page.reload();
	await expect(btn(page, "Replace front photo")).toBeVisible();
});

async function switchToEnglish(page: Page) {
	const phone = page.viewportSize()?.width === 390;
	if (phone) await btn(page, "更多").click();
	await page.getByRole("group", { name: "介面語言" }).getByText("English", { exact: true }).click();
	if (phone) await page.keyboard.press("Escape");
}

test("queue failures change language live and legacy messages stay private", async ({
	page,
	installation: _installation,
}) => {
	await page.route("**/api/cards", (route) =>
		route.fulfill({
			status: 415,
			json: {
				error: {
					code: "unsupported_media",
					message: "SERVER_REJECTION",
					details: { reason: "image_format", side: "front" },
				},
			},
		}),
	);
	await page.goto("/capture");
	await page
		.locator("input[capture]")
		.setInputFiles({ name: "front.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() });
	await btn(page, "下一步").click();
	await btn(page, "略過").click();
	await btn(page, "略過").click();
	await btn(page, "儲存").click();
	const main = page.locator("main");
	await expect(main).toContainText("不支援這個檔案格式");
	await expect(main).not.toContainText("SERVER_REJECTION");
	await switchToEnglish(page);
	await expect(main).toContainText("This file format is unsupported");
	await page.reload();
	await expect(main).toContainText("This file format is unsupported");
	const stored = await page.evaluate(
		async () =>
			new Promise<unknown>((resolve, reject) => {
				const open = indexedDB.open("my-network-captures");
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const db = open.result;
					const tx = db.transaction("uploads", "readwrite");
					const uploads = tx.objectStore("uploads");
					const cursor = uploads.openCursor();
					tx.onabort = () => reject(tx.error);
					cursor.onsuccess = () => {
						const entry = cursor.result;
						if (!entry) return reject(new Error("No queued photo"));
						const item = entry.value;
						entry.update({ ...item, lastError: "LEGACY_SERVER_MESSAGE", failure: undefined });
						tx.oncomplete = () => {
							db.close();
							resolve(item.lastError);
						};
					};
				};
			}),
	);
	expect(stored).toEqual({
		code: "unsupported_media",
		reason: "image_format",
		details: { reason: "image_format", side: "front" },
	});
	await page.evaluate(() => localStorage.setItem("my-network.language", "zh-TW"));
	await page.reload();
	await expect(main).toContainText("上傳未完成");
	await expect(main).not.toContainText("LEGACY_SERVER_MESSAGE");
	await switchToEnglish(page);
	await expect(main).toContainText("Upload incomplete");
	await expect(main).not.toContainText("LEGACY_SERVER_MESSAGE");
});

test("an organization save offers a reload only for a real conflict, not for another 409", async ({
	page,
	installation: { api },
}) => {
	const org = organizationDetailSchema.parse(
		await (
			await api.post("/api/organizations", {
				data: {
					name: { local: "重新載入測試", latin: "" },
					kind: "company",
					note: "",
					website: "",
					baseUpdatedAt: null,
				},
			})
		).json(),
	);
	let code: "not_configured" | "conflict" = "not_configured";
	await page.route(`**/api/organizations/${org.id}`, (r) =>
		r.request().method() === "PUT"
			? r.fulfill({
					status: HTTP_STATUS[code],
					json: { error: { code, message: `SERVER_${code}` } },
				})
			: r.continue(),
	);
	await page.goto(`/organizations/${org.id}`);
	await btn(page, "編輯").click();
	await page.getByRole("textbox", { name: "中文／原文" }).fill("重新載入測試二");
	const alert = page.locator("main [role=alert]").first();
	const reload = btn(page, "重新載入最新資料");
	for (const next of ["not_configured", "conflict"] as const) {
		code = next;
		const answered = page.waitForResponse((r) => r.request().method() === "PUT");
		await btn(page, "儲存").click();
		expect((await answered).status()).toBe(409);
		await expect(alert).toContainText(
			next === "conflict" ? "資料已有變更" : "尚未完成這項功能的設定",
		);
		// Reloading discards the edit, so it is offered only when the record really changed.
		await expect(reload).toHaveCount(next === "conflict" ? 1 : 0);
	}
	await expect(page.locator("main")).not.toContainText("SERVER_");
});

test("error matrix explains every refused save and retains the nickname", async ({
	page,
	installation,
}) => {
	const person = personDetailSchema.parse(
		await (
			await installation.api.post("/api/people", {
				data: { baseUpdatedAt: null, edit: wangDaming() },
			})
		).json(),
	);
	const path = `/people/${person.id}`;
	let code: (typeof ERROR_CODES)[number] = "internal";
	await page.route(`**/api${path}`, async (r) =>
		r.request().method() === "PUT"
			? r.fulfill({
					status: HTTP_STATUS[code],
					headers: { "Retry-After": "30" },
					json: { error: { code, message: `SERVER_${code}` } },
				})
			: r.continue(),
	);
	for (const lang of ["zh-TW", "en"]) {
		if (lang === "en")
			await page.addInitScript((l) => localStorage.setItem("my-network.language", l), lang);
		await page.goto(`${path}/edit`);
		const nick = page.getByLabel(lang === "en" ? "Nickname" : "暱稱");
		await nick.fill("Keep me");
		for (const next of [
			...ERROR_CODES.filter((c) => c !== "unauthorized" && c !== "conflict"),
			"conflict" as const,
		]) {
			code = next;
			const wait = page.waitForResponse((r) => r.request().method() === "PUT");
			await page.locator("main [type=submit]").click();
			await wait;
			await expect(page.locator("main [role=alert]").first()).toBeVisible();

			const explanation = {
				bad_request: ["送出的資料有誤", "Some of the submitted data"],
				forbidden: ["權限", "permission"],
				not_found: ["找不到這筆資料", "record may have been deleted"],
				conflict: ["這筆資料已在其他地方變更", "This record changed elsewhere"],
				payload_too_large: ["超過伺服器上限", "exceeds the server limit"],
				unsupported_media: ["不支援這個檔案格式", "file format is unsupported"],
				rate_limited: ["30 秒", "30 seconds"],
				quota_exceeded: ["本月 AI 額度", "Monthly AI limit"],
				not_configured: ["尚未完成這項功能的設定", "feature needs configuration"],
				upstream_failed: ["外部服務無法完成", "external service couldn’t complete"],
				busy: ["資料庫", "database"],
				upstream_timeout: ["外部服務回應逾時", "took too long"],
				internal: ["伺服器無法完成", "server couldn’t finish"],
			} as const;
			await expect(page.locator("main [role=alert]").first()).toContainText(
				explanation[next][lang === "en" ? 1 : 0],
			);
			await expect(page.locator("main")).not.toContainText("SERVER_");
			await expect(nick).toHaveValue("Keep me");
		}
	}
});

for (const lang of ["en", "zh-TW"])
	test(`all routes keep 44 px touch targets and fit the viewport in ${lang}`, async ({
		page,
		server,
		context,
	}) => {
		test.setTimeout(120000);
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), lang);
		async function check(path: string, selector = "main") {
			await page.goto(path);
			await page.locator(selector).first().waitFor();
			await page
				.locator("main .animate-pulse,main .animate-spin")
				.first()
				.waitFor({ state: "detached" });

			if (path === "/")
				await expect(
					page.getByRole("link", { name: lang === "en" ? "All" : "全部", exact: true }).first(),
				).toBeVisible();
			const issues = await page.evaluate(() => {
				const issues: string[] = [];
				if (document.documentElement.scrollWidth > document.documentElement.clientWidth)
					issues.push("page overflow");
				for (const el of document.querySelectorAll<HTMLElement>(
					"button,a[href],input,textarea,select,summary,[role=button]",
				)) {
					const target = el.matches("input[type=checkbox],input[type=radio]")
						? (el.closest("label") ?? el)
						: el;
					const b = target.getBoundingClientRect();
					if (
						b.width <= 1 ||
						b.height <= 1 ||
						getComputedStyle(target).visibility === "hidden" ||
						target.closest(".sr-only")
					)
						continue;
					if (b.width < 44 || b.height < 44)
						issues.push(
							`${el.tagName} ${el.getAttribute("aria-label") || target.textContent?.trim().slice(0, 30) || el.getAttribute("type")} ${b.width}×${b.height}`,
						);
				}
				return issues;
			});
			expect.soft(issues, path).toEqual([]);
		}
		await check("/setup", "form");
		const api = context.request,
			headers = { Origin: server.url };
		expect(
			(
				await api.post("/api/setup", {
					headers,
					data: { code: server.setupCode, passphrase: PASSPHRASE },
				})
			).ok(),
		).toBeTruthy();
		const person = await (
			await api.post("/api/people", { headers, data: { baseUpdatedAt: null, edit: wangDaming() } })
		).json();
		server.mock.control.enqueue({ value: emptyExtraction() });
		const card = await (
			await api.post("/api/cards", {
				headers,
				multipart: {
					front: {
						name: "front.jpg",
						mimeType: "image/jpeg",
						buffer: await renderTestCard({ lines: ["Audit"] }),
					},
				},
			})
		).json();
		for (const path of [
			"/",
			"/people",
			"/people/new",
			`/people/${person.id}/edit`,
			`/people/${person.id}`,
			"/capture",
			"/cards",
			`/cards/${card.id}`,
			"/organizations",
			`/organizations/${person.identities[0].organization.id}`,
			"/tags",
			"/review",
			"/search",
			"/me",
			"/print",
			"/export",
			"/settings",
			...[
				"regionTitle",
				"ai",
				"google",
				"line",
				"face",
				"tokens",
				"devices",
				"pass",
				"calendar",
				"storage",
			].map((k) => `/settings?section=${k}`),
			"/missing",
		])
			await check(path);
		await api.post("/api/logout", { headers });
		await check("/login", "form");
	});

test("import distinguishes unsaved contacts from failed photos without server diagnostics", async ({
	page,
	installation: { api },
}) => {
	const saved = personDetailSchema.parse(
		await (
			await api.post("/api/people", {
				data: { baseUpdatedAt: null, edit: person({ local: "王大明" }) },
			})
		).json(),
	);
	await page.route("**/api/import/apply", (route) =>
		route.fulfill({
			json: {
				created: [{ position: 1, personId: saved.id }],
				merged: [],
				skipped: [],
				failed: [
					{ position: 1, message: "SERVER_PHOTO" },
					{ position: 2, message: "SERVER_CONTACT" },
				],
			},
		}),
	);
	await page.goto("/export");
	await page.getByLabel("選擇 vCard 或 CSV").setInputFiles({
		name: "contacts.csv",
		mimeType: "text/csv",
		buffer: Buffer.from("Name,Email\r\n王大明,a@example.test\r\n李明,b@example.test\r\n"),
	});
	await page.getByLabel("文字編碼").selectOption("utf-8");
	await btn(page, "預覽匯入").click();
	await btn(page, "確認匯入").click();
	await page.getByRole("dialog").getByRole("button", { name: "確認", exact: true }).click();
	const main = page.locator("main");
	await expect(main).toContainText("已儲存聯絡人，但無法處理照片");
	await expect(main).toContainText("無法儲存聯絡人");
	await expect(main).not.toContainText("SERVER_");
	await switchToEnglish(page);
	await expect(main).toContainText("The contact was saved, but the photo failed");
	await expect(main).toContainText("Couldn’t save this contact");
	await expect(main).not.toContainText("SERVER_");
});
