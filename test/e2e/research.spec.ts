import type { Locator, Page } from "@playwright/test";
import { cardSummarySchema } from "../../src/shared/api.ts";
import { confirmResultSchema } from "../../src/shared/confirm.ts";
import { editFromDetail } from "../../src/shared/edit.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { draft, draftIdentity, relationship } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { person } from "../helpers/people.ts";
import { axLines, LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { addPerson } from "./support/a11y-seed.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const fields = draft({ local: "虛構小石", latin: "Pebble Fiction" }, [
	draftIdentity({ local: "虛構出版社", latin: "Fiction Press" }, [
		{ local: "編輯", latin: "Editor" },
	]),
]);

const setting = "/api/settings/research";
const source = "https://example.org/journal";
async function confirmed({ api }: Installation, label = "Pebble Fiction") {
	const upload = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "card.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: [label] }),
			},
			draft: JSON.stringify(fields),
		},
	});
	const { id } = cardSummarySchema.parse(await upload.json());
	const path = `/cards/${id}`;
	async function confirm() {
		const response = await api.post(`/api${path}/confirm`, {
			data: {
				draft: fields,
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				faceIds: [],
				relationship: relationship(),
			},
		});
		expect(response.ok(), await response.text()).toBe(true);
		return confirmResultSchema.parse(await response.json()).personId;
	}
	return { path, personId: await confirm(), confirm };
}

async function enable({ api }: Installation) {
	expect((await api.put(setting, { data: { enabled: true, base: { enabled: false } } })).ok()).toBe(
		true,
	);
}

function enqueueFinding(installation: Installation, text: string, title: string) {
	installation.mock.control.enqueue({
		research: {
			content: [
				{
					type: "web_search_tool_result",
					content: [{ type: "web_search_result", url: source }],
				},
				{
					type: "text",
					text,
					citations: [{ type: "web_search_result_location", url: source, title }],
				},
			],
		},
	});
}

async function layout(page: Page, region: Locator) {
	await expectNoHorizontalOverflow(page);
	const targets = await region
		.locator("button:visible, a:visible, summary:visible, label:has(input):visible")
		.evaluateAll((nodes) =>
			nodes.map((node) => {
				const { width, height } = node.getBoundingClientRect();
				return { width, height, text: node.textContent };
			}),
		);
	expect(targets.length).toBeGreaterThan(0);
	expect(targets.filter(({ width, height }) => width < 44 || height < 44)).toEqual([]);
}

for (const language of LANGUAGES) {
	const en = language === "en";
	const panel = (page: Page) =>
		page.getByRole("region", { name: en ? "Public background" : "公開背景資料", exact: true });
	const request = (page: Page) =>
		panel(page).getByRole("button", {
			name: en ? "Research public background" : "查詢公開背景資料",
		});
	const add = (page: Page) =>
		panel(page).getByRole("button", { name: en ? "Add to note" : "加入備註", exact: true });
	const form = (page: Page) =>
		page.getByRole("region", { name: en ? "Public background research" : "公開背景資料查詢" });
	const apply = (page: Page) =>
		form(page).getByRole("button", { name: en ? "Apply research setting" : "套用查詢設定" });
	const running = (page: Page) =>
		panel(page).getByText(
			en
				? "Research for this card is queued or running."
				: "這張名片的背景查詢已排入佇列或正在進行。",
		);
	const marks = (page: Page) =>
		panel(page).getByText(en ? "Added before" : "曾加入備註", { exact: true });
	const acceptError = (page: Page) =>
		panel(page).getByText(en ? /research details or settings changed/ : /背景查詢資料或設定已變更/);
	const success = (page: Page) =>
		panel(page).getByText(
			en
				? "Added the selected findings and sources to the contact’s note."
				: "已將選取的資料與來源加入聯絡人的備註。",
		);

	async function openResearch(page: Page, installation: Installation) {
		const card = await confirmed(installation);
		await enable(installation);
		await page.addInitScript(() =>
			Object.defineProperty(window, "EventSource", { value: undefined }),
		);
		await page.goto(card.path);
		await expect(request(page)).toBeEnabled();
		return card;
	}

	test.describe(language, () => {
		test.beforeEach(async ({ page }) => setUiLanguage(page, language));
		test.describe("Claude", () => {
			test.use({
				serverEnv: { MYNETWORK_AI_PROVIDER: "anthropic", MYNETWORK_AI_MODEL: "mock-model" },
			});
			test("keyboard consent, queued research, merged contact and accepted note", async ({
				page,
				installation,
			}) => {
				const {
					api,
					mock: { control },
				} = installation;
				const { path, personId } = await confirmed(installation);
				await page.goto(path);
				await expect(panel(page)).toContainText(
					en ? "Background research is off." : "背景資料查詢尚未開啟。",
				);
				await expect(request(page)).toHaveCount(0);
				await layout(page, panel(page));
				await panel(page).getByRole("link").press("Enter");
				const consent = form(page).getByRole("switch");
				await expect(consent).toBeFocused();
				await expect(consent).not.toBeChecked();
				await expect(form(page)).toContainText(/Claude.*OpenAI/);
				await expect(form(page)).toContainText(en ? "first role" : "第一個身分");
				await expect(form(page)).toContainText(en ? "each web search" : "每次網頁搜尋");
				await layout(page, form(page));
				await page.keyboard.press("Space");
				await page.keyboard.press("Tab");
				await expect(apply(page)).toBeFocused();
				const saved = page.waitForResponse(
					(r) => r.url().endsWith(setting) && r.request().method() === "PUT",
				);
				await page.keyboard.press("Enter");
				expect((await saved).request().postDataJSON()).toEqual({
					enabled: true,
					base: { enabled: false },
				});
				await page.goto(path);
				await expect(request(page)).toBeEnabled();
				expect(control.requests).toHaveLength(0);
				control.enqueue({ hold: "lookup" });
				try {
					await request(page).press("Enter");
					await expect.poll(() => control.requests[0]?.hold).toBe("lookup");
					await expect(running(page)).toHaveAttribute("aria-live", "polite");
					await expect(request(page)).toBeDisabled();
					await page.reload();
					await expect(running(page)).toBeVisible();
					await expect(request(page)).toBeDisabled();
				} finally {
					control.release("lookup");
				}
				const region = panel(page);
				const boxes = region.getByRole("checkbox");
				await expect(boxes).toHaveCount(2);
				await expect(request(page)).toBeEnabled();
				await expect(region.locator("summary")).toContainText(/\d\d:\d\d.*Claude · mock-model/);
				for (const value of [
					"虛構小石 / Pebble Fiction",
					"虛構出版社 / Fiction Press",
					"編輯 / Editor",
				])
					await expect(region).toContainText(value);
				const links = region.getByRole("link", { name: "Journal" });
				await expect(links).toHaveCount(2);
				for (const link of await links.all()) {
					await expect(link).toHaveAttribute("href", source);
					await expect(link).toHaveAttribute("target", "_blank");
					await expect(link).toHaveAttribute("rel", "noopener noreferrer");
				}
				await layout(page, region);
				const keeper = await addPerson(api, person({ latin: "Quartz Fiction" }));
				expect(
					(await api.post(`/api/people/${keeper.id}/merge`, { data: { mergedId: personId } })).ok(),
				).toBe(true);
				const contact = page.locator(`a[href="/people/${keeper.id}"]`).first();
				await expect(contact).toBeVisible();
				await expect(add(page)).toBeDisabled();
				await boxes.first().press("Space");
				await expect(add(page)).toBeEnabled();
				await boxes.first().press("Space");
				await expect(add(page)).toBeDisabled();
				await boxes.first().press("Space");
				await boxes.last().press("Space");
				await add(page).press("Enter");
				await expect(success(page)).toBeFocused();
				await expect(success(page)).toHaveAttribute("aria-live", "polite");
				await expect(marks(page)).toHaveCount(2);
				await expect(boxes).toHaveCount(0);
				await contact.press("Enter");
				await expect(page.getByText(/背景資料（AI 整理，已附來源）/)).toHaveText(
					new RegExp(
						`\\d{4}-\\d{2}-\\d{2} 背景資料（AI 整理，已附來源）\\s+Edits the journal.\\s+${source}\\s+Founded the journal.\\s+${source}`,
					),
				);
				await page.goto(path);
				await expect(marks(page)).toHaveCount(2);
				await expect(boxes).toHaveCount(0);
				expect(control.requests).toHaveLength(1);
			});

			test("polling survives a failed first history read after the request", async ({
				page,
				installation,
			}) => {
				const { path } = await openResearch(page, installation);
				const { control } = installation.mock;
				const region = panel(page);
				// An ordinary 500 is retried inside the submission. A rate limit without
				// Retry-After lets this one failed read settle before the next poll.
				let failed = false;
				await page.route(`**/api${path}/research`, (route) => {
					if (failed || route.request().method() !== "GET") return route.continue();
					failed = true;
					return route.fulfill({ status: 500, json: { error: { code: "rate_limited" } } });
				});
				control.enqueue({ hold: "lookup" });
				try {
					await request(page).press("Enter");
					await expect(region.getByRole("alert")).toBeVisible();
					expect(await running(page).isVisible()).toBe(true);
					await expect(request(page)).toBeDisabled();
					await expect.poll(() => control.requests[0]?.hold).toBe("lookup");
				} finally {
					control.release("lookup");
				}
				await expect(region.locator("details[open] summary")).toContainText("Claude · mock-model");
				for (const name of ["Edits the journal.", "Founded the journal."])
					await expect(region.getByRole("checkbox", { name })).toBeVisible();
				await expect(region.getByRole("alert")).toHaveCount(0);
				await expect(request(page)).toBeEnabled();
				expect(control.requests).toHaveLength(1);
			});

			test("changing a finding clears the acceptance error", async ({ page, installation }) => {
				await openResearch(page, installation);
				await request(page).press("Enter");
				const box = panel(page).getByRole("checkbox").first();
				await box.press("Space");
				await page.route("**/api/cards/*/research/*/accept", (route) =>
					route.fulfill({
						status: 409,
						json: { error: { code: "conflict", details: { reason: "research_changed" } } },
					}),
				);
				await add(page).press("Enter");
				await expect(acceptError(page)).toBeFocused();
				await box.press("Space");
				await expect(box).not.toBeChecked();
				expect(await acceptError(page).count()).toBe(0);
			});

			test("acceptance clears the selection before refreshed history arrives", async ({
				page,
				context,
				installation,
			}) => {
				const { path } = await openResearch(page, installation);
				await request(page).press("Enter");
				const region = panel(page);
				const boxes = region.getByRole("checkbox");
				await boxes.first().press("Space");
				await expect(boxes.first()).toBeChecked();
				// The mutation awaits active refetches. Pause the connection as the
				// committed reply arrives so success can render before history resumes.
				await page.route("**/api/cards/*/research/*/accept", async (route) => {
					const response = await route.fetch();
					expect(response.ok()).toBe(true);
					await context.setOffline(true);
					await route.fulfill({ response });
				});
				let release!: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const history = `**/api${path}/research`;
				await page.route(history, async (route) => {
					await gate;
					await route.continue();
				});
				try {
					await add(page).press("Enter");
					await expect(success(page)).toBeFocused();
					await Promise.all([page.waitForRequest(history), context.setOffline(false)]);
					await expect(request(page)).toBeEnabled();
					await expect(success(page)).toBeVisible();
					await expect(boxes).toHaveCount(2);
					expect(await region.getByRole("checkbox", { checked: true }).count()).toBe(0);
					await expect(add(page)).toBeDisabled();
				} finally {
					release();
				}
				await expect(marks(page)).toHaveCount(1);
				await expect(boxes).toHaveCount(1);
				await expect(boxes).not.toBeChecked();
				await expect(add(page)).toBeDisabled();
			});

			test("archiving a linked card hides public background across reloads", async ({
				page,
				installation,
			}) => {
				const { personId } = await openResearch(page, installation);
				const heading = page.getByRole("heading", {
					name: en ? "Public background" : "公開背景資料",
					exact: true,
				});
				const contact = page.locator(`a[href="/people/${personId}"]`).first();
				await expect(heading).toBeVisible();
				await expect(contact).toBeVisible();
				await page.getByRole("button", { name: en ? "Archive card" : "封存名片" }).press("Enter");
				await page
					.getByRole("dialog")
					.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
					.press("Enter");
				async function expectArchived() {
					await expect(
						page.getByRole("button", { name: en ? "Restore card" : "還原名片" }),
					).toBeEnabled();
					await expect(contact).toBeVisible();
					expect(await heading.count()).toBe(0);
					await expect(request(page)).toHaveCount(0);
					await expect(panel(page)).toHaveCount(0);
				}
				await expectArchived();
				await page.reload();
				await expectArchived();
			});

			test("a spaces-only source title uses the host as the link name", async ({
				page,
				installation,
			}) => {
				await openResearch(page, installation);
				enqueueFinding(installation, "Edits the journal.", "   ");
				await request(page).press("Enter");
				const link = panel(page).getByRole("link");
				await expect(link).toHaveAttribute("href", source);
				await expect(request(page)).toBeEnabled();
				expect(await panel(page).getByRole("status").textContent()).toBe(
					en ? "Research complete. 1 finding with sources." : "查詢完成，共 1 筆資料。",
				);
				expect((await axLines(link))[0]?.name).toBe("example.org");
			});

			test("previously added finding copies after note removal without reinserting", async ({
				page,
				installation,
				context,
			}) => {
				const { personId, path } = await openResearch(page, installation);
				const { api } = installation;
				const personPath = `/api/people/${personId}`;
				const read = async () => personDetailSchema.parse(await (await api.get(personPath)).json());
				await request(page).press("Enter");
				const region = panel(page);
				await region.getByRole("checkbox").first().press("Space");
				await add(page).press("Enter");
				await expect(success(page)).toBeFocused();
				const current = await read();
				expect(current.note).toContain(source);
				const edit = editFromDetail(current);
				edit.note = "Edited";
				expect(
					(await api.put(personPath, { data: { edit, baseUpdatedAt: current.updatedAt } })).ok(),
				).toBe(true);
				await page.reload();
				await expect(region.getByRole("checkbox")).toHaveCount(1);
				expect(await marks(page).count()).toBe(1);
				expect(await region.getByRole("status").textContent()).toBe("");
				const copy = region.getByRole("button", {
					name: en ? "Copy finding and sources" : "複製資料與來源",
				});
				expect(await copy.count()).toBe(1);
				await context.grantPermissions(["clipboard-read", "clipboard-write"]);
				await copy.press("Enter");
				const expected = `Edits the journal.\n${source}`;
				await expect(page.getByText(en ? "Copied" : "已複製", { exact: true })).toBeVisible();
				expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
				await page.evaluate(() =>
					Object.defineProperty(navigator, "clipboard", { value: undefined }),
				);
				await copy.press("Enter");
				const manual = region.getByRole("textbox");
				await expect(
					page.getByText(en ? /Copy the selected text manually/ : /瀏覽器無法自動複製/),
				).toBeVisible();
				expect(await manual.allTextContents()).toEqual([expected]);
				expect(await manual.evaluate((node) => node === document.activeElement)).toBe(true);
				expect(
					await manual.evaluate((el: HTMLTextAreaElement) =>
						el.value.slice(el.selectionStart, el.selectionEnd),
					),
				).toBe(expected);
				const { items } = await (await api.get(`/api${path}/research`)).json();
				expect(
					(
						await api.post(`/api${path}/research/${items[0].id}/accept`, {
							data: { findings: [0] },
						})
					).status(),
				).toBe(409);
				expect((await read()).note).toBe("Edited");
				await layout(page, region);
			});

			test("announces completion once through polling without moving focus", async ({
				page,
				installation,
			}) => {
				const { personId } = await openResearch(page, installation);
				const { control } = installation.mock;
				const live = panel(page).locator('[aria-live="polite"]').first();
				expect(await live.textContent()).toBe("");
				const changes = await live.evaluateHandle((node) => {
					const texts: string[] = [];
					new MutationObserver(() => texts.push(node.textContent ?? "")).observe(node, {
						childList: true,
						subtree: true,
						characterData: true,
					});
					return texts;
				});
				const contact = page.locator(`a[href="/people/${personId}"]`).first();
				control.enqueue({ hold: "announcement" });
				try {
					await request(page).press("Enter");
					await expect(running(page)).toBeVisible();
					await expect.poll(() => control.requests[0]?.hold).toBe("announcement");
					await contact.focus();
				} finally {
					control.release("announcement");
				}
				await expect(panel(page).getByRole("checkbox")).toHaveCount(2);
				await expect(request(page)).toBeEnabled();
				const complete = en
					? "Research complete. 2 findings with sources."
					: "查詢完成，共 2 筆資料。";
				expect(await live.textContent()).toBe(complete);
				await expect(contact).toBeFocused();
				await panel(page).getByRole("checkbox").first().press("Space");
				await add(page).press("Enter");
				await expect(success(page)).toBeFocused();
				await expect(marks(page)).toHaveCount(1);
				await page.route("**/api/cards/*/research", (route) =>
					route.request().method() === "POST"
						? route.fulfill({ status: 429, json: { error: { code: "quota_exceeded" } } })
						: route.continue(),
				);
				expect(await changes.jsonValue()).toEqual([
					en
						? "Research for this card is queued or running."
						: "這張名片的背景查詢已排入佇列或正在進行。",
					complete,
				]);
				await request(page).press("Enter");
				await expect(panel(page).getByRole("alert")).toBeVisible();
				expect(await live.textContent()).toBe("");
			});

			test("announces the limit for an oversized answer", async ({ page, installation }) => {
				await openResearch(page, installation);
				enqueueFinding(installation, "x".repeat(1001), "Journal");
				await request(page).press("Enter");
				await expect(panel(page).locator("summary")).toBeVisible();
				await expect(request(page)).toBeEnabled();
				expect(await panel(page).locator('[aria-live="polite"]').first().textContent()).toContain(
					en ? "more than about 1,000 characters" : "超過約 1,000 字",
				);
				await expect(panel(page).getByRole("checkbox")).toHaveCount(0);
			});

			test("missed events, conflicting request, empty and failed history", async ({
				page,
				installation,
			}) => {
				const { path } = await openResearch(page, installation);
				const { control } = installation.mock;
				const live = panel(page).locator('[aria-live="polite"]').first();
				expect(await live.textContent()).toBe("");
				await live.evaluate((node) => node.setAttribute("data-held", "yes"));
				control.enqueue(
					{ body: "empty", hold: "pending" },
					{ research: { pauseTurn: true }, hold: "failed" },
				);
				try {
					expect((await installation.api.post(`/api${path}/research`)).status()).toBe(202);
					// The pending button alone cannot prove that the server saw the competing request.
					const conflict = page.waitForResponse(
						(response) =>
							response.url().endsWith(`/api${path}/research`) &&
							response.request().method() === "POST",
					);
					await request(page).press("Enter");
					expect((await conflict).status()).toBe(409);
					await expect(running(page)).toBeVisible();
					await expect(request(page)).toBeDisabled();
					await expect.poll(() => control.requests[0]?.hold).toBe("pending");
				} finally {
					control.release("pending");
				}
				const noResults = en ? "No finding with a source was found." : "沒有找到附來源的資料。";
				const empty = panel(page).locator("details").getByText(noResults);
				await expect(empty).toBeVisible();
				await expect(request(page)).toBeEnabled();
				expect(await live.textContent()).toBe(noResults);
				try {
					await request(page).press("Enter");
					await expect(running(page)).toBeVisible();
					await expect.poll(() => control.requests[1]?.hold).toBe("failed");
				} finally {
					control.release("failed");
				}
				const reason = en
					? "The AI did not finish the research. Try again."
					: "AI 未完成背景資料查詢，請再試一次。";
				await expect(panel(page).locator("details").getByText(reason)).toBeVisible();
				await expect(request(page)).toBeEnabled();
				expect(await live.textContent()).toBe((en ? "Research failed. " : "查詢失敗。") + reason);
				expect(await live.getAttribute("data-held")).toBe("yes");
				await expect(empty).toBeHidden();
				await expect(panel(page).locator("details[open]")).toHaveCount(1);
				await panel(page).locator("summary").last().press("Enter");
				await expect(empty).toBeVisible();
				await expect(add(page)).toHaveCount(0);
				await layout(page, panel(page));
			});

			test("plain text, source fallback, acceptance error and reassigned card", async ({
				page,
				installation,
			}) => {
				const { path, confirm } = await openResearch(page, installation);
				const { api } = installation;
				const text = "<em>Editor</em>";
				enqueueFinding(installation, text, "");
				await request(page).press("Enter");
				const region = panel(page);
				await expect(region.getByRole("link", { name: "example.org" })).toBeVisible();
				await expect(region.locator("em")).toHaveCount(0);
				await region.getByRole("checkbox", { name: text }).press("Space");
				// Change the assignment before submission while this tab still has its old version.
				await page.route("**/api/cards/*/research/*/accept", async (route) => {
					expect(
						(await api.post(`/api${path}/detach`, { data: { removeAdded: false } })).ok(),
					).toBe(true);
					await confirm();
					await route.continue();
				});
				await add(page).press("Enter");
				await expect(acceptError(page)).toBeFocused();
				await page.reload();
				await expect(
					region.getByText(
						en ? "This research was made for another contact." : "這是為其他聯絡人查詢的結果。",
					),
				).toBeVisible();
				await expect(region).toContainText(text);
				await expect(region.getByRole("checkbox")).toHaveCount(0);
				await expect(add(page)).toHaveCount(0);
			});
		});

		test("conflict recovery and unsupported provider", async ({ page, installation }) => {
			const { path } = await confirmed(installation);
			await page.goto("/settings?section=ai&panel=research");
			const consent = form(page).getByRole("switch");
			await consent.press("Space");
			await page.route("**/api/settings/research", async (route) => {
				if (route.request().method() === "PUT") await enable(installation);
				await route.continue();
			});
			await apply(page).press("Enter");
			await expect(form(page).getByRole("alert")).toContainText(
				en ? "Settings changed elsewhere" : "設定已在別處變更",
			);
			await form(page)
				.getByRole("button", { name: en ? "Use the saved values" : "使用已儲存的值" })
				.press("Enter");
			await expect(consent).toBeChecked();
			await expect(apply(page)).toBeDisabled();
			await page.goto(path);
			await expect(panel(page)).toContainText(
				en
					? "Background research is unavailable for this AI provider."
					: "這個 AI 服務目前沒有提供背景資料查詢。",
			);
			await expect(request(page)).toHaveCount(0);
			expect(installation.mock.control.requests).toHaveLength(0);
		});
		test.describe("OpenAI", () => {
			test.use({
				serverEnv: { MYNETWORK_AI_PROVIDER: "openai", MYNETWORK_AI_MODEL: "mock-model" },
			});
			test("withdrawal before dispatch shows no query and preserves history", async ({
				page,
				installation,
			}) => {
				const {
					api,
					mock: { control },
				} = installation;
				const { path } = await confirmed(installation);
				await enable(installation);
				await page.goto(path);
				await request(page).press("Enter");
				await expect(panel(page).getByRole("checkbox")).toHaveCount(2);
				// Hold all three reading workers so the owner can withdraw consent before dispatch.
				const holds = ["first", "second", "third"];
				try {
					for (const hold of holds) {
						const other = await confirmed(installation, hold);
						control.enqueue({ hold });
						expect((await api.post(`/api${other.path}/research`)).status()).toBe(202);
					}
					await expect.poll(() => control.requests.length).toBe(4);
					await request(page).press("Enter");
					await expect(running(page)).toBeVisible();
					await expect
						.poll(async () => (await (await api.get(`/api${path}/research`)).json()).running)
						.toBe(true);
					expect(
						(await api.put(setting, { data: { enabled: false, base: { enabled: true } } })).ok(),
					).toBe(true);
				} finally {
					for (const hold of holds) control.release(hold);
				}
				await expect(
					panel(page).getByText(en ? "None sent" : "未送出資料", { exact: false }),
				).toBeVisible();
				await expect(panel(page).locator("details[open] summary")).toContainText(
					"OpenAI · mock-model",
				);
				await expect(
					panel(page).getByRole("link", { name: en ? "Settings" : "設定", exact: true }),
				).toBeVisible();
				await expect(panel(page).locator("summary")).toHaveCount(2);
				await expect(request(page)).toHaveCount(0);
				await panel(page).locator("summary").last().press("Enter");
				await expect(panel(page).getByRole("checkbox")).toHaveCount(2);
				expect(control.requests).toHaveLength(4);
				expect((await api.post(`/api${path}/detach`, { data: { removeAdded: false } })).ok()).toBe(
					true,
				);
				await page.reload();
				await expect(
					page.getByRole("button", { name: en ? "Save draft" : "儲存草稿" }),
				).toBeVisible();
				await expect(panel(page)).toHaveCount(0);
			});
		});
		test.describe("Unconfigured", () => {
			test.use({
				serverEnv: {
					MYNETWORK_AI_PROVIDER: "",
					MYNETWORK_AI_MODEL: "",
					MYNETWORK_AI_API_KEY: "",
					MYNETWORK_AI_BASE_URL: "",
				},
			});
			test("offers AI setup without queuing", async ({ page, installation }) => {
				const { path } = await confirmed(installation);
				await enable(installation);
				await page.goto(path);
				await expect(
					panel(page).getByRole("link", {
						name: en ? "Set up an AI provider first" : "請先設定 AI 供應商",
					}),
				).toHaveAttribute("href", "/settings?section=ai");
				await expect(request(page)).toHaveCount(0);
			});
		});
	});
}
