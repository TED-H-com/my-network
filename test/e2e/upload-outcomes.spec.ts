import type { Page } from "@playwright/test";
import sharp from "sharp";
import { cardDetailSchema, cardListSchema, cardSummarySchema } from "../../src/shared/api.ts";
import { emptyRelationship } from "../../src/shared/confirm.ts";
import { renderTestCard } from "../helpers/images.ts";
import { liveRecords, recordLiveRegions, setUiLanguage } from "./support/a11y.ts";
import { failUploadWrite, selectBatch } from "./support/capture.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const login = (page: Page) => page.getByRole("heading", { level: 1, name: "登入" });

async function fillCapture(page: Page, name = "front.jpg", photo?: Buffer) {
	await page.locator("input[capture]").setInputFiles({
		name,
		mimeType: "image/jpeg",
		buffer: photo ?? (await renderTestCard()),
	});
	await button(page, "下一步").click();
	await button(page, "略過").click();
	await button(page, "略過").click();
	await page.getByLabel("場合").fill("Earlier meeting");
}

test("upload problems stay in capture order after both photos are refused", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/capture");
	const jpeg = await renderTestCard();
	const truncated = jpeg.subarray(0, jpeg.length / 2);
	await fillCapture(page, "first.jpg", truncated);
	await button(page, "儲存").click();
	const problems = page.getByText(/伺服器拒絕上傳/);
	await expect(problems).toHaveText(["first.jpg · 伺服器拒絕上傳"]);
	await button(page, "繼續新增下一張").click();
	await fillCapture(page, "second.jpg", truncated);
	await button(page, "儲存").click();
	await expect(problems).toHaveText(["first.jpg · 伺服器拒絕上傳", "second.jpg · 伺服器拒絕上傳"]);
});

test("storage retry keeps the skipped relationship and original capture key", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/capture");
	await fillCapture(page);
	await page.evaluate(() => {
		const put = IDBObjectStore.prototype.put;
		const keys: string[] = [];
		Object.assign(window, { captureKeys: keys });
		IDBObjectStore.prototype.put = function (...args) {
			const request = put.apply(this, args);
			if (this.name === "uploads") {
				keys.push(args[0].clientKey);
				if (keys.length === 1) this.transaction.abort();
				else IDBObjectStore.prototype.put = put;
			}
			return request;
		};
	});
	await button(page, "略過認識經過並儲存").click();
	await expect(page.getByText("無法儲存至這台裝置")).toBeVisible();
	await page.getByLabel("場合").fill("Edited after failure");
	const response = page.waitForResponse(
		(r) => r.request().method() === "POST" && r.url().endsWith("/api/cards"),
	);
	await button(page, "重試").click();
	const { id } = cardSummarySchema.parse(await (await response).json());
	const card = cardDetailSchema.parse(await (await api.get(`/api/cards/${id}`)).json());
	expect(card.relationship).toEqual(emptyRelationship());
	const keys: string[] = await page.evaluate(() => Reflect.get(window, "captureKeys"));
	expect(keys).toHaveLength(2);
	expect(keys[0]).toBeTruthy();
	expect(keys[1]).toBe(keys[0]);
});

test("an upload completed during session recovery restores its confirmation and card link", async ({
	page,
	context,
	installation: { api },
}) => {
	await page.goto("/capture");
	await fillCapture(page);
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/cards", async (route) => {
		const response = await route.fetch();
		await held;
		await route.fulfill({ response });
	});
	await button(page, "儲存").click();
	const cards = async () => cardListSchema.parse(await (await api.get("/api/cards")).json()).items;
	await expect.poll(cards).toHaveLength(1);
	await expect(
		page.getByRole("list", { name: "上傳佇列" }).getByText("front.jpg · 上傳中"),
	).toBeVisible();
	const other = await context.newPage();
	await other.goto("/people/new");
	await other
		.getByRole("group", { name: "姓名", exact: true })
		.getByLabel("中文／原文")
		.fill("Other");
	await other.route("**/api/people", (route) => route.fulfill({ status: 401 }));
	await button(other, "儲存").click();
	await expect(login(page)).toBeVisible();
	const done = page.waitForResponse("**/api/cards");
	release();
	const { id } = cardSummarySchema.parse(await (await done).json());
	// Wait for the upload lock, which covers the IndexedDB deletion and completion notification.
	await page.evaluate(() => navigator.locks.request("my-network-upload", () => undefined));
	await page
		.getByRole("main")
		.getByLabel(/^通行密語/)
		.fill(PASSPHRASE);
	await button(page, "登入").click();
	await expect(page.getByRole("heading", { name: "已將名片上傳至伺服器" })).toBeVisible();
	await button(page, "查看這張名片").click();
	await expect(page).toHaveURL(`/cards/${id}`);
	expect(await cards()).toHaveLength(1);
});

test("Add another carries nothing when the meeting was skipped", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/capture");
	await fillCapture(page);
	await page.getByLabel("備註").fill("Private to this card");
	await page.getByLabel("介紹人").fill("Fictional introducer");
	await button(page, "略過認識經過並儲存").click();
	await button(page, "繼續新增下一張").click();
	await expect(page.getByText(/沿用上一張/)).toHaveCount(0);
	await page
		.locator("input[capture]")
		.setInputFiles({ name: "next.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() });
	await button(page, "下一步").click();
	await button(page, "略過").click();
	await button(page, "略過").click();
	for (const label of ["收到日期", "場合", "備註", "介紹人"])
		await expect(page.getByLabel(label)).toHaveValue("");
});

test("offline batch lists each waiting card, recovers a partial write and drains after reconnect", async ({
	page,
	context,
	installation: { api },
}) => {
	await page.goto("/capture");
	await expect(button(page, "一次選取多張正面照片")).toBeVisible();
	await context.setOffline(true);
	await selectBatch(page, 3);
	await failUploadWrite(page, 2);
	await button(page, "新增 3 張名片").click();
	await expect(page.getByText(/儲存中斷/)).toBeVisible();
	await expect(page.getByText("1. file-1.jpg", { exact: true })).toBeVisible();
	await expect(button(page, "移除 2. file-2.jpg")).toBeVisible();
	await expect(button(page, "移除 3. file-3.jpg")).toBeVisible();
	await button(page, "新增 2 張名片").click();
	const queue = page.getByRole("list", { name: "上傳佇列" });
	await expect(queue.getByRole("listitem")).toHaveText(
		[1, 2, 3].map((n) => `file-${n}.jpg · 等待上傳`),
	);
	await expect(queue.locator("img")).toHaveCount(3);
	await expect(page.getByRole("link", { name: "3 張名片等待上傳" })).toBeVisible();
	await context.setOffline(false);
	await expect(queue).toHaveCount(0);
	expect(cardListSchema.parse(await (await api.get("/api/cards")).json()).items).toHaveLength(3);
});

test("199 waiting plus three cuts review at 200 and concurrent tabs cannot add a 201st", async ({
	page,
	context,
	installation: _installation,
}) => {
	await page.goto("/capture");
	const peer = await context.newPage();
	await peer.goto("/capture");
	await expect(button(peer, "一次選取多張正面照片")).toBeVisible();
	await context.setOffline(true);
	await selectBatch(page, 199);
	await button(page, "新增 199 張名片").click();
	await expect(page.getByRole("heading", { name: "已加入佇列（199 張）" })).toBeVisible();
	await button(page, "繼續新增下一張").click();
	await selectBatch(page, 3, "extra");
	await expect(page.getByText(/extra-2.jpg · 超過佇列上限（200 張）/)).toBeVisible();
	await expect(page.getByText(/extra-3.jpg · 超過佇列上限（200 張）/)).toBeVisible();
	await selectBatch(peer, 1, "peer");
	await expect(button(peer, "新增 1 張名片")).toBeEnabled();
	await Promise.all([page, peer].map((tab) => button(tab, "新增 1 張名片").click()));
	for (const tab of [page, peer]) {
		await expect(tab.getByRole("link", { name: "200 張名片等待上傳" })).toBeVisible();
		await expect(button(tab, "繼續新增下一張")).toBeVisible();
	}
	const cut = await Promise.all(
		[page, peer].map((tab) => tab.getByText(/-1.jpg · 超過佇列上限/).count()),
	);
	expect(cut.sort()).toEqual([0, 1]);
	// A tab must not have written a 201st row even if it reported refusal.
	const stored = await page.evaluate(
		() =>
			new Promise<number>((resolve, reject) => {
				const open = indexedDB.open("my-network-captures");
				open.onsuccess = () => {
					const db = open.result;
					const count = db.transaction("uploads").objectStore("uploads").count();
					count.onsuccess = () => resolve(count.result);
					count.onerror = () => reject(count.error);
					db.close();
				};
				open.onerror = () => reject(open.error);
			}),
	);
	expect(stored).toBe(200);
	const rows = page.getByRole("list", { name: "上傳佇列" }).getByRole("listitem");
	await expect(rows).toHaveCount(50);
	await expect(rows.last()).toHaveText("file-50.jpg · 等待上傳");
	for (let i = 0; i < 3; i++) await button(page, "下一頁").press("Enter");
	await expect(rows).toHaveCount(50);
	await expect(rows.first()).toHaveText("file-151.jpg · 等待上傳");
	await expect(rows.last()).toHaveText(/(extra|peer)-1.jpg · 等待上傳/);
	await button(page, "繼續新增下一張").click();
	await fillCapture(page);
	await button(page, "儲存").click();
	await expect(page.getByText(/已有 200 張名片等待上傳.*恢復連線/)).toBeVisible();
	await expect(page.getByLabel("場合")).toHaveValue("Earlier meeting");
});

const queue = (page: Page) => page.getByRole("list", { name: "Upload queue" });
async function openCapture(page: Page) {
	await setUiLanguage(page, "en");
	await page.goto("/capture");
	await expect(button(page, "Choose multiple fronts")).toBeVisible();
}

test("queue order follows when the owner actually added a batch", async ({
	page,
	context,
	installation: _installation,
}) => {
	const peer = await context.newPage();
	await openCapture(page);
	await openCapture(peer);
	await context.setOffline(true);
	await selectBatch(page, 2, "reviewedFirst");
	await expect(button(page, "Add 2 cards")).toBeVisible();
	await selectBatch(peer, 1, "addedFirst");
	await button(peer, "Add 1 card").click();
	await expect(queue(page)).toContainText("addedFirst-1.jpg");
	await button(page, "Add 2 cards").click();
	const expected = ["addedFirst-1.jpg", "reviewedFirst-1.jpg", "reviewedFirst-2.jpg"].map(
		(s) => `${s} · Waiting`,
	);
	for (const tab of [page, peer]) {
		const rows = queue(tab).getByRole("listitem");
		await expect(rows).toHaveCount(3);
		expect.soft(await rows.allTextContents()).toEqual(expected);
	}
});

test("a second tab can inspect an upload while its reply is held", async ({
	page,
	context,
	installation: _installation,
}) => {
	await openCapture(page);
	const listener = await context.newPage();
	await openCapture(listener);
	await selectBatch(page, 2, "pending");
	const held = await holdReply(page, "/cards", button(page, "Add 2 cards"));
	try {
		await expect(queue(page)).toContainText("pending-1.jpg · Sending");
		await expect(queue(listener)).toContainText("pending-1.jpg · Sending");
		await expect(queue(listener)).toContainText("pending-2.jpg · Waiting");
		const peer = await context.newPage();
		await openCapture(peer);
		await expect(queue(peer)).toContainText("pending-1.jpg · Sending", { timeout: 4000 });
		await expect(queue(peer)).toContainText("pending-2.jpg · Waiting");
		const cards = cardListSchema.parse(
			await (await _installation.api.get("/api/cards")).json(),
		).items;
		expect(cards).toHaveLength(1);
	} finally {
		held.release();
	}
	await expect(queue(page)).toHaveCount(0);
	await expect(queue(listener)).toHaveCount(0);
});

const busyResponse = {
	status: 503,
	headers: { "Retry-After": "60" },
	json: { error: { code: "busy" } },
};

test("two automatic failures update the row without announcing a need for attention", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	await openCapture(page);
	let attempts = 0;
	await page.route("**/api/cards", (route) => {
		if (route.request().method() !== "POST") return route.continue();
		if (++attempts === 1)
			return route.fulfill({ status: 500, json: { error: { code: "internal" } } });
		return route.fulfill(busyResponse);
	});
	await selectBatch(page, 1);
	await button(page, "Add 1 card").press("Enter");
	const row = queue(page).getByRole("listitem");
	const summary = page.locator('output[aria-atomic="true"]');
	await expect(row).toContainText("file-1.jpg · Will retry automatically");
	await expect(summary).toBeEmpty();
	// The second response has a distinct explanation, so the first row cannot satisfy this check.
	await expect(row).toContainText("Another My Network process is writing");
	expect(attempts).toBe(2);
	await expect(row).toContainText("file-1.jpg · Will retry automatically");
	await expect(summary).toBeEmpty();
	expect((await liveRecords(page)).filter((r) => r.text.includes("attention"))).toEqual([]);
});

test("only paused captures need attention, counted apart from one that will retry", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	await openCapture(page);
	let attempts = 0;
	let answerThird!: () => void;
	const third = new Promise<void>((resolve) => {
		answerThird = resolve;
	});
	await page.route("**/api/cards", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		const attempt = ++attempts;
		if (attempt === 2) return route.fulfill(busyResponse);
		if (attempt === 3) await third;
		return route.fulfill({ status: 415, json: { error: { code: "unsupported_media" } } });
	});
	await selectBatch(page, 3);
	await button(page, "Add 3 cards").press("Enter");
	await expect(queue(page)).toContainText("file-1.jpg · Server refused the upload");
	await expect(queue(page)).toContainText("file-2.jpg · Will retry automatically");
	const summary = page.getByRole("status").filter({ hasText: "attention" });
	// Three captures are in the queue. One is paused, one will retry, one is being sent.
	await expect(summary).toContainText("1 capture needs attention · file-1.jpg.");
	await expect(summary).toContainText("This file format is unsupported");
	const one = await summary.textContent();
	answerThird();
	await expect(queue(page)).toContainText("file-3.jpg · Server refused the upload");
	await expect(summary).toContainText("2 captures need attention. Latest file · file-3.jpg.");
	expect((await liveRecords(page)).filter((r) => r.text.includes("attention"))).toMatchObject([
		{ kind: "changed", text: one },
		{ kind: "changed", text: await summary.textContent() },
	]);
});

test("the final upload count clears on the next screen and Back does not bring it back", async ({
	page,
	installation: _installation,
}) => {
	await openCapture(page);
	await selectBatch(page, 2);
	await button(page, "Add 2 cards").press("Enter");
	const notice = page.getByRole("status").filter({ hasText: "Cards uploaded · 2" });
	await expect(notice).toBeVisible();
	await page.locator('a[href="/people"]:visible').first().press("Enter");
	await expect(page).toHaveURL("/people");
	await expect(page.getByRole("heading", { level: 1, name: "Contacts" })).toBeVisible();
	await expect(page.getByText(/Cards uploaded/)).toHaveCount(0);
	await page.goBack();
	await expect(page).toHaveURL("/capture");
	await expect(page.getByRole("heading", { level: 1, name: "Add card" })).toBeVisible();
	await expect(page.getByText(/Cards uploaded/)).toHaveCount(0);
});

test("the running upload count follows navigation and finishes with the full batch", async ({
	page,
	installation: _installation,
}) => {
	await openCapture(page);
	await selectBatch(page, 2);
	const held = await holdReply(page, "/cards", button(page, "Add 2 cards"), "POST", 2);
	try {
		const progress = page.getByText("Cards uploaded · 1", { exact: true });
		await expect(progress).toBeVisible();
		await expect(queue(page)).toContainText("file-2.jpg · Sending");
		await page.locator('a[href="/people"]:visible').first().press("Enter");
		await expect(page).toHaveURL("/people");
		await expect(page.getByRole("heading", { level: 1, name: "Contacts" })).toBeVisible();
		await expect(progress).toBeVisible();
	} finally {
		held.release();
	}
	await expect(page.getByRole("status").filter({ hasText: "Cards uploaded · 2" })).toBeVisible();
});

test("a failure on page two is announced before visiting that page", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	await openCapture(page);
	let attempts = 0;
	await page.route("**/api/cards", (route) => {
		if (route.request().method() !== "POST") return route.continue();
		attempts++;
		return route.fulfill({
			status: 429,
			json: { error: { code: "quota_exceeded", message: "Monthly quota reached" } },
		});
	});
	await selectBatch(page, 51, "batch");
	await button(page, "Add 51 cards").press("Enter");
	await expect.poll(() => attempts, { timeout: 20000 }).toBe(51);
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					new Promise<number>((resolve, reject) => {
						const open = indexedDB.open("my-network-captures");
						open.onerror = () => reject(open.error);
						open.onsuccess = () => {
							const db = open.result;
							const all = db.transaction("uploads").objectStore("uploads").getAll();
							all.onsuccess = () => resolve(all.result.filter((r) => r.nextAt === null).length);
							all.onerror = () => reject(all.error);
							db.close();
						};
					}),
			),
		)
		.toBe(51);
	await expect(queue(page).getByRole("listitem")).toHaveCount(50);
	await expect(queue(page)).toContainText("batch-50.jpg · Monthly quota reached");
	await expect(
		page.getByRole("status").filter({ hasText: "51 captures need attention" }),
	).toContainText("batch-51.jpg");
	const records = (await liveRecords(page)).filter(
		(r) => r.kind === "changed" && r.text.includes("Monthly quota reached"),
	);
	await button(page, "Next page").press("Enter");
	await expect(queue(page)).toBeFocused();
	await expect(queue(page)).toContainText("batch-51.jpg · Monthly quota reached");
	await expect(queue(page).getByRole("button", { name: "Replace front photo" })).toHaveCount(0);
	await expect(button(page, "Retry")).toBeEnabled();
	await expect(button(page, "Discard")).toBeEnabled();
	expect(records.some((r) => r.text.includes("batch-50.jpg"))).toBe(true);
	expect(records.some((r) => r.text.includes("batch-51.jpg"))).toBe(true);
	expect((await liveRecords(page)).filter((r) => r.text.includes("Monthly quota reached"))).toEqual(
		records,
	);
});

for (const lang of ["zh-TW", "en"] as const) {
	test(`twenty real completions give one concise notice and preserve queue focus ${lang}`, async ({
		page,
		context,
		installation: { api },
	}) => {
		const en = lang === "en";
		await setUiLanguage(page, lang);
		await recordLiveRegions(page);
		await page.goto("/capture");
		await expect(page.locator("input[multiple]")).toHaveCount(1);
		await context.setOffline(true);
		await selectBatch(page, 20, "card");
		await button(page, en ? "Add 20 cards" : "新增 20 張名片").press("Enter");
		await expect(
			page.getByRole("heading", { name: en ? "Added to the queue · 20" : "已加入佇列（20 張）" }),
		).toBeVisible();
		const queue = page.getByRole("list", { name: en ? "Upload queue" : "上傳佇列" });
		await queue.focus();
		await expect(queue).toBeFocused();
		await context.setOffline(false);
		await expect(queue).toHaveCount(0, { timeout: 30000 });
		const cards = cardListSchema.parse(await (await api.get("/api/cards")).json()).items;
		expect(cards).toHaveLength(20);
		const card = cardDetailSchema.parse(await (await api.get(`/api/cards/${cards[0]?.id}`)).json());
		expect(card.images.map((i) => i.side)).toEqual(["front"]);
		const message = en ? "Cards uploaded · 20" : "已上傳 20 張名片";
		const notice = page.getByRole("status").filter({ hasText: message });
		await expect(notice).toBeVisible();
		const records = (await liveRecords(page)).filter((r) =>
			/Cards? uploaded|名片已上傳|已上傳 [0-9]+ 張名片/.test(r.text),
		);
		expect(records).toMatchObject([{ kind: "changed", live: "polite", text: message }]);
		const receipt = page.getByRole("heading", {
			name: en ? "Added to the queue · 20" : "已加入佇列（20 張）",
		});
		await expect(receipt).toBeFocused();
		const again = button(page, en ? "Add another card" : "繼續新增下一張");
		await expect(again).toBeInViewport({ ratio: 1 });
		expect(
			await again.evaluate((element) => {
				const box = element.getBoundingClientRect();
				return (
					document.documentElement.scrollWidth === innerWidth &&
					element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
				);
			}),
		).toBe(true);
		await page.screenshot({ path: test.info().outputPath(`twenty-${lang}.png`), scale: "css" });
	});
}

test.describe("a server configured for 1 MiB uploads", () => {
	test.use({ serverEnv: { MYNETWORK_MAX_UPLOAD_MB: "1" } });
	test("review checks the complete multipart request one byte below and above the limit and after edits", async ({
		page,
		installation: { api },
	}) => {
		await openCapture(page);
		const { maxUploadBytes } = await (await api.get("/api/settings/storage")).json();
		expect(maxUploadBytes).toBe(1024 * 1024);
		const photo = await sharp({
			create: { width: 160, height: 90, channels: 3, background: "white" },
		})
			.jpeg()
			.toBuffer();
		await page.locator("input[multiple]").evaluate(
			async (input, { raw, limit, details }) => {
				const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
				const files = new DataTransfer();
				for (const [name, delta] of [
					["小.jpg", -1],
					["大.jpg", 1],
				] as const) {
					const type = "image/jpeg";
					const body = new FormData();
					body.append("front", new File([], name, { type }));
					body.append("clientKey", crypto.randomUUID());
					body.append("relationship", JSON.stringify(details));
					const overhead = (
						await new Request(location.href, { method: "POST", body }).arrayBuffer()
					).byteLength;
					const data = new Uint8Array(limit - overhead + delta);
					data.set(bytes);
					files.items.add(new File([data], name, { type }));
				}
				(input as HTMLInputElement).files = files.files;
				input.dispatchEvent(new Event("change", { bubbles: true }));
			},
			{ raw: photo.toString("base64"), limit: maxUploadBytes, details: emptyRelationship() },
		);
		await expect(page.getByText(/大.jpg · The upload is too large.*1 MiB/)).toBeVisible();
		const add = button(page, "Add 1 card");
		await expect(add).toBeEnabled();
		const occasion = page.getByLabel("Occasion");
		await occasion.fill("a");
		await expect(add).toBeEnabled();
		await occasion.fill("宴");
		const excluded = page.getByText(/小.jpg · The upload is too large.*1 MiB/);
		await expect(excluded).toBeVisible();
		await expect(occasion).toBeEditable();
		await expect(button(page, "Add 0 cards")).toHaveCount(0);
		await expect(page.getByText(/Cards to send to .* · 0/)).toHaveCount(0);
		await expect(add).toHaveCount(0);
		await page.locator('a[href="/people"]:visible').first().press("Enter");
		await expect(button(page, "Queue now and leave")).toHaveCount(0);
		await button(page, "Stay").press("Enter");
		await occasion.fill("");
		await expect(add).toBeEnabled();
		const date = page.getByLabel("Received on");
		await date.fill("2025-01-01");
		await expect(excluded).toBeVisible();
		await expect(occasion).toBeEditable();
		await expect(button(page, "Add 0 cards")).toHaveCount(0);
		await expect(page.getByText(/Cards to send to .* · 0/)).toHaveCount(0);
		await expect(add).toHaveCount(0);
		await date.fill("");
		const reply = page.waitForResponse(
			(r) => r.url().endsWith("/api/cards") && r.request().method() === "POST",
		);
		await add.click();
		const response = await reply;
		expect(Number(await response.request().headerValue("content-length"))).toBe(maxUploadBytes - 1);
		expect(response.ok()).toBe(true);
		await expect(queue(page)).toHaveCount(0);
	});
});

for (const focusInside of [false, true]) {
	test(`finishing uploads without a receipt ${focusInside ? "focuses the page heading" : "leaves outside focus alone"}`, async ({
		page,
		context,
		installation: _installation,
	}) => {
		await openCapture(page);
		await context.setOffline(true);
		await selectBatch(page, 2);
		await button(page, "Add 2 cards").press("Enter");
		await button(page, "Add another card").press("Enter");
		const picker = button(page, "Choose multiple fronts");
		await (focusInside ? queue(page) : picker).focus();
		// React can restore the previous control by the end of the same commit.
		// Catch even a transient diversion to the page heading.
		const heading = page.getByRole("heading", { level: 1 });
		await heading.evaluate((node) => {
			node.addEventListener("focus", () => node.setAttribute("data-received-focus", "true"));
		});
		await context.setOffline(false);
		await expect(queue(page)).toHaveCount(0);
		await expect(focusInside ? heading : picker).toBeFocused();
		expect(await heading.getAttribute("data-received-focus")).toBe(focusInside ? "true" : null);
	});
}

test("the latest refusal follows retries and successes update one count until the queue empties", async ({
	page,
	installation: _installation,
}) => {
	await recordLiveRegions(page);
	await openCapture(page);
	await page.route(
		"**/api/cards",
		(route) =>
			route.request().method() === "POST"
				? route.fulfill({
						status: 415,
						json: { error: { code: "unsupported_media", message: "Image rejected" } },
					})
				: route.continue(),
		{ times: 4 },
	);
	await selectBatch(page, 3, "retry");
	await button(page, "Add 3 cards").press("Enter");
	const status = page.getByRole("status").filter({ hasText: "attention" });
	await expect(status).toContainText("3 captures need attention. Latest file · retry-3.jpg");
	const first = queue(page).getByRole("button", { name: "Retry" }).first();
	await first.click();
	await expect(status).toContainText("3 captures need attention. Latest file · retry-1.jpg");
	await page.reload();
	await expect(status).toContainText("3 captures need attention. Latest file · retry-1.jpg");
	await page.locator('a[href="/people"]:visible').first().press("Enter");
	await expect(page).toHaveURL("/people");
	const before = (await liveRecords(page)).length;
	await page.goBack();
	await expect(status).toContainText("3 captures need attention. Latest file · retry-1.jpg");
	expect(
		(await liveRecords(page))
			.slice(before)
			.filter((r) => r.kind === "changed" && r.text.includes("3 captures need attention")),
	).toMatchObject([{ kind: "changed" }]);
	await first.click();
	const progress = page.getByText("Cards uploaded · 1", { exact: true });
	await expect(progress).toBeVisible();
	const node = await progress.elementHandle();
	await first.click();
	await expect(status).toContainText("1 capture needs attention · retry-3.jpg");
	await expect(page.getByText("Cards uploaded · 2", { exact: true })).toBeVisible();
	expect(await node?.textContent()).toBe("Cards uploaded · 2");
	expect((await liveRecords(page)).filter((r) => r.text.includes("Cards uploaded"))).toEqual([]);
	await first.click();
	await expect(page.getByRole("status").filter({ hasText: "Cards uploaded · 3" })).toBeVisible();
	await expect(page.getByText("Cards uploaded · 3", { exact: true })).toHaveCount(1);
	await selectBatch(page, 1);
	await button(page, "Add 1 card").press("Enter");
	await expect(page.getByText("Card uploaded", { exact: true })).toBeVisible();
	await expect(page.getByText(/Cards uploaded/)).toHaveCount(0);
});
