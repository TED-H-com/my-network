import type { Locator, Page } from "@playwright/test";
import { cardSummarySchema } from "../../src/shared/api.ts";
import { confirmResultSchema, emptyRelationship } from "../../src/shared/confirm.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { draft } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person } from "../helpers/people.ts";
import {
	contrastFailures,
	focused,
	focusIndicator,
	LANGUAGES,
	liveRecords,
	measure,
	recordLiveRegions,
	saveJson,
	setUiLanguage,
} from "./support/a11y.ts";
import { addPerson, dashboard, draftCard } from "./support/a11y-seed.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { holdReply } from "./support/holdReply.ts";
import { uncertainName } from "./support/review.ts";

const button = (scope: Page | Locator, name: string) =>
	scope.getByRole("button", { name, exact: true });
async function enterDialog(page: Page) {
	const dialog = page.getByRole("dialog");
	await expect(dialog).toHaveCount(1);
	await expect(dialog.locator(":focus")).toHaveCount(1);
	return dialog;
}

for (const lang of LANGUAGES) {
	const en = lang === "en";
	test.describe(lang, () => {
		test.beforeEach(async ({ page }) => {
			await setUiLanguage(page, lang);
			await recordLiveRegions(page);
		});
		const save = en ? "Save" : "儲存";
		const next = en ? "Next" : "下一步";
		const skip = en ? "Skip" : "略過";
		const sent = en ? "Card sent to the server" : "已將名片上傳至伺服器";
		const stored = en ? "Card stored on this device" : "名片已保存在這台裝置上";
		const again = en ? "Add another card" : "繼續新增下一張";
		const unsent = en ? "Unsent cards · 1" : "尚有 1 張名片未上傳";
		async function capture(page: Page) {
			await page.goto("/capture");
			await page.locator("input[capture]").setInputFiles({
				name: "audit.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard(),
			});
			await button(page, next).press("Enter");
			await button(page, skip).press("Enter");
			await button(page, skip).press("Enter");
			await expect(button(page, save)).toBeEnabled();
		}
		test("Offline, queued, stored and sent messages update pre-existing regions", async ({
			page,
			context,
			installation: _installation,
		}) => {
			await capture(page);
			await context.setOffline(true);
			const banner = page.getByText(en ? /You are offline\./ : /目前處於離線狀態/);
			await expect(banner).toBeVisible();
			const offline = await banner.innerText();
			await button(page, save).press("Enter");
			await expect(page.getByRole("heading", { name: stored })).toBeVisible();
			await context.setOffline(false);
			await expect(page.getByRole("heading", { name: sent })).toBeVisible();
			const records = await liveRecords(page);
			for (const message of [
				offline,
				en ? "Cards waiting to upload · 1" : "1 張名片等待上傳",
				stored,
				sent,
			]) {
				expect(
					records.filter((r) => r.text === message).map((r) => r.kind),
					message,
				).toEqual(["changed"]);
			}
			await expect(button(page, en ? "View this card" : "查看這張名片")).toBeVisible();
			expect(await measure(page, "targets")).toEqual([]);
		});

		async function rejected(page: Page) {
			await page.route("**/api/cards", (route) =>
				route.fulfill({
					status: 415,
					json: { error: { code: "unsupported_media", message: "Image rejected" } },
				}),
			);
			await capture(page);
			await button(page, save).press("Enter");
			const problem = page
				.getByRole("listitem")
				.getByText(en ? /This file format is unsupported/ : /不支援這個檔案格式/);
			await expect(problem).toBeVisible();
			return problem;
		}
		test("The queue exposes its count, replacement and discard controls after a refused upload", async ({
			page,
			installation: _installation,
		}) => {
			const problem = await rejected(page);
			await page.goto("/people");
			await page.getByRole("link", { name: unsent, exact: true }).press("Enter");
			await expect(problem).toBeVisible();
			await expect(button(page, en ? "Replace front photo" : "更換正面照片")).toBeEnabled();
			await expect(button(page, en ? "Retry" : "重試")).toBeEnabled();
			await expect.poll(() => contrastFailures(page)).toEqual([]);
			expect(await measure(page, "targets")).toEqual([]);
			await button(page, en ? "Discard" : "捨棄").press("Enter");
			const dialog = await enterDialog(page);
			await expect(dialog).toHaveAccessibleDescription(/.+/);
			await button(dialog, en ? "Confirm" : "確認").press("Enter");
			await expect(problem).toBeHidden();
			await expect(page.getByRole("link", { name: unsent })).toHaveCount(0);
		});

		test("The upload rejection tells assistive technology why the card is unsent", async ({
			page,
			installation: _installation,
		}) => {
			const problem = await rejected(page);
			const reason = await problem.innerText();
			const records = await liveRecords(page);
			const messages = records.map((r) => r.text);
			expect(messages, JSON.stringify(messages.slice(-5))).toContainEqual(
				expect.stringContaining(reason),
			);
			const refusal = records.filter((record) => record.text.includes(reason));
			expect(refusal).toMatchObject([
				{ kind: "changed", text: expect.stringContaining("audit.jpg") },
			]);
			expect(refusal[0]?.text).not.toContain(en ? "Discard" : "捨棄");
			expect(records.filter((record) => record.text.includes(unsent))).toHaveLength(1);
		});

		test("Starting another capture puts keyboard focus back in the first step", async ({
			page,
			installation: _installation,
		}) => {
			await capture(page);
			await button(page, save).press("Enter");
			await expect(page.getByRole("heading", { name: sent })).toBeVisible();
			await button(page, again).press("Enter");
			const front = page.getByRole("heading", { name: en ? "Card front" : "名片正面" });
			await expect(front).toBeVisible();
			const target = await focused(page);
			await expect(front).toBeFocused();
			await page.keyboard.press("Tab");
			const nextStop = await focused(page);
			expect(target, JSON.stringify({ target, nextStop })).toMatchObject({ isBody: false });
		});

		test("Card wall links include the owner and navigation names the destination in the title", async ({
			page,
			installation,
		}) => {
			const older = await draftCard(installation, "測試卡片乙");
			const id = await draftCard(installation, "測試卡片甲");
			await page.goto("/cards");
			const link = page.getByRole("link", { name: /測試卡片甲/ });
			await expect(link.getByRole("img")).toHaveAccessibleName(en ? "Card front" : "名片正面");
			await expect(link).toHaveAccessibleName(/測試卡片甲/);
			await link.press("Enter");
			await expect(page).toHaveTitle(en ? /Card details/ : /名片詳情/);
			const previous = en ? "Previous card" : "上一張名片";
			const nextCard = en ? "Next card" : "下一張名片";
			const forward = page.getByRole("link", { name: nextCard });
			await expect(forward).toHaveAttribute("href", `/cards/${older}?status=active`);
			await expect(page.getByText(previous, { exact: true })).toHaveAttribute(
				"aria-disabled",
				"true",
			);
			await expect(page.getByRole("link", { name: previous })).toHaveCount(0);
			await forward.press("Enter");
			await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
			await expect(page.getByRole("link", { name: previous })).toHaveAttribute(
				"href",
				`/cards/${id}?status=active`,
			);
			await expect(page.getByRole("link", { name: nextCard })).toHaveCount(0);
		});

		test("A two-sided card link distinguishes its front and back without repeating the same label", async ({
			page,
			installation: { api },
		}) => {
			const side = async (name: string) => ({
				name: `${name}.jpg`,
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: [name] }),
			});
			const response = await api.post("/api/cards", {
				multipart: { front: await side("Front"), back: await side("Back") },
			});
			const { id } = cardSummarySchema.parse(await response.json());
			const confirmed = await api.post(`/api/cards/${id}/confirm`, {
				data: {
					draft: draft({ latin: "Audit Sides" }, []),
					relationship: emptyRelationship(),
					personId: null,
					baseUpdatedAt: null,
					isSelf: false,
					faceIds: [],
				},
			});
			const { personId } = confirmResultSchema.parse(await confirmed.json());
			await page.goto(`/people/${personId}`);
			const link = page.locator(`a[href="/cards/${id}"]`);
			await expect(link.locator("img")).toHaveCount(2);
			await expect(link).toHaveAccessibleName(/.+/);
			const snapshot = await link.ariaSnapshot();
			// One combined label or separately named sides both avoid duplicated announcements.
			const images = await link.getByRole("img").all();
			const names = await Promise.all(images.map((img) => img.ariaSnapshot()));
			expect(new Set(names).size, snapshot).toBe(names.length);
			await expect(link).toHaveAccessibleName(en ? /Card 1 Front Back/ : /名片 1 正面 背面/);
		});

		test("A client-side card navigation moves focus or announces the new screen", async ({
			page,
			installation,
		}) => {
			const id = await draftCard(installation);
			await page.goto("/cards");
			const link = page.locator(`a[href="/cards/${id}?status=active"]`);
			await expect(link).toBeVisible();
			const offset = (await liveRecords(page)).length;
			const heading = page.getByRole("heading", { level: 1 });
			await expect(heading).not.toBeFocused();
			await heading.evaluate((element) => {
				element.addEventListener(
					"focus",
					() => {
						element.dataset.focusTitle = element.textContent ?? "";
					},
					{ once: true },
				);
			});
			await link.press("Enter");
			await expect(button(page, en ? "Adjust outline" : "調整外框")).toBeVisible();
			const title = await page.getByRole("heading", { level: 1 }).innerText();
			const updates = (await liveRecords(page)).slice(offset).map((r) => r.text);
			const target = await focused(page);
			await expect(heading).toBeFocused();
			await expect(heading).toHaveAttribute("data-focus-title", title);
			await page.keyboard.press("Tab");
			expect(
				!target.isBody || updates.some((s) => s.includes(title)),
				JSON.stringify({ title, target, updates, next: await focused(page) }),
			).toBe(true);
		});

		test("Navigation and Back focus the page heading while query and hash changes keep focus", async ({
			page,
			installation: _installation,
		}, info) => {
			await page.goto("/cards");
			const contacts = page.getByRole("navigation").getByRole("link", {
				name: en ? "Contacts" : "聯絡人",
				exact: true,
			});
			await contacts.press("Enter");
			await expect(
				page.getByRole("heading", { level: 1, name: en ? "Contacts" : "聯絡人" }),
			).toBeFocused();
			await contacts.focus();
			await page.evaluate(() => history.replaceState(null, "", "?sort=recent"));
			await expect(contacts).toBeFocused();
			await page.evaluate(() => history.replaceState(null, "", "#main-content"));
			await expect(contacts).toBeFocused();
			await page.goBack();
			await expect(
				page.getByRole("heading", { level: 1, name: en ? "Cards" : "名片" }),
			).toBeFocused();
			if (info.project.name === "phone") {
				await button(page.getByRole("navigation"), en ? "More" : "更多").press("Enter");
				const dialog = await enterDialog(page);
				await page.goForward();
				await expect(page.getByRole("heading", { level: 1 })).toHaveText(
					en ? "Contacts" : "聯絡人",
				);
				await expect(dialog.locator(":focus")).toHaveCount(1);
			}
		});

		test("The outline dialog exposes modality, traps Tab and moves corners in one and ten pixel steps", async ({
			page,
			installation,
		}) => {
			const id = await draftCard(installation);
			await page.goto(`/cards/${id}`);
			const trigger = button(page, en ? "Adjust outline" : "調整外框");
			// The card can render before its provider settings enable the picture actions.
			await expect(trigger).toBeEnabled();
			await trigger.press("Enter");
			const dialog = await enterDialog(page);
			const session = await page.context().newCDPSession(page);
			const { nodes } = await session.send("Accessibility.getFullAXTree");
			await session.detach();
			const modal = nodes.find((n) => n.role?.value === "dialog");
			expect(modal?.properties?.find((p) => p.name === "modal")?.value.value).toBe(true);
			const close = button(dialog, en ? "Close" : "關閉");
			await expect(close).toBeFocused();
			await page.keyboard.press("Shift+Tab");
			await expect(dialog.locator(":focus")).toHaveCount(1);
			await page.keyboard.press("Tab");
			await expect(close).toBeFocused();
			const corner = button(dialog, en ? "Corner 1" : "角點 1");
			const x = async () =>
				Number((await dialog.locator("polygon").getAttribute("points"))?.split(",")[0]);
			const start = await x();
			await corner.press("ArrowRight");
			await expect.poll(x).toBeCloseTo(start + 1);
			await corner.press("Shift+ArrowRight");
			await expect.poll(x).toBeCloseTo(start + 11);
			await page.keyboard.press("Escape");
			await expect(trigger).toBeFocused();
		});

		test("Removing a tag hands off one dialog at a time and Escape returns to the picker", async ({
			page,
			installation: { api },
		}, info) => {
			const entry = await addPerson(api, person({ latin: "Audit Tag" }));
			expect(
				(
					await api.post("/api/tags/bulk", {
						data: {
							personIds: [entry.id],
							tag: { name: "Audit", category: "custom" },
							action: "add",
						},
					})
				).ok(),
			).toBe(true);
			await page.goto("/people");
			const list = page.getByRole("region", { name: en ? "Contacts" : "聯絡人", exact: true });
			if (info.project.name === "phone")
				await button(list, en ? "Bulk actions" : "批次操作").press("Enter");
			await list.getByRole("checkbox", { name: /Audit Tag/ }).press("Space");
			const remove = en ? "Remove tag" : "移除標籤";
			const trigger = button(list, remove);
			await trigger.press("Enter");
			const dialog = await enterDialog(page);
			const picker = dialog.getByRole("combobox");
			await picker.press("End");
			await button(dialog, remove).press("Enter");
			await expect(picker).toHaveCount(0);
			await enterDialog(page);
			await expect(dialog).toHaveAccessibleDescription(/Audit/);
			await page.keyboard.press("Escape");
			await expect(picker).toBeVisible();
			await enterDialog(page);
			await page.keyboard.press("Escape");
			await expect(trigger).toBeFocused();
		});

		test("Signing in and saving expose a busy disabled button until the response arrives", async ({
			page,
			context,
			installation: _installation,
		}) => {
			await context.clearCookies();
			await page.goto("/login");
			await page.getByLabel(en ? /^Passphrase/ : /^通行密語/).fill(PASSPHRASE);
			const login = await holdReply(page, "/login", button(page, en ? "Sign in" : "登入"));
			const busy = page.locator('button[aria-busy="true"]');
			await expect(busy).toHaveAccessibleName(en ? "Signing in…" : "登入中…");
			await expect(busy).toBeDisabled();
			login.release();
			await expect(page).toHaveURL("/");
			await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
			await page.goto("/people/new");
			await page.getByLabel(en ? "Nickname" : "暱稱", { exact: true }).fill("Audit Save");
			const person = await holdReply(page, "/people", button(page, save));
			await expect(busy).toHaveAccessibleName(save);
			await expect(busy).toBeDisabled();
			person.release();
			await expect(page).toHaveURL(/\/people\/[^/]+$/);
		});

		test("The first Settings row shows a keyboard focus indicator", async ({
			page,
			installation: _installation,
		}, info) => {
			await page.goto("/settings");
			const row = page.getByRole("link", {
				name: en ? "Language & region" : "語言與地區",
				exact: true,
			});
			await expect(row).toBeVisible();
			await page.evaluate(() => document.fonts.ready.then(() => undefined));
			const indicator = await focusIndicator(page, row);
			const rect = await row.boundingBox();
			if (!rect) throw new Error("Missing settings row");
			const coverage = indicator.changed / (2 * (rect.width + rect.height));
			await saveJson(`second-focus-${info.project.name}-${lang}`, { indicator, coverage, rect });
			expect(indicator.focusVisible).toBe(true);
			expect(coverage).toBeGreaterThan(0);
		});

		test("Navigation names pending reviews when a new question arrives", async ({
			page,
			installation,
		}, info) => {
			const nav = page.getByRole("navigation");
			const phone = info.project.name === "phone";
			await page.goto("/people");
			const control = phone
				? nav.getByRole("button", { name: en ? /^More/ : /^更多/ })
				: nav.getByRole("link", { name: en ? /^Review/ : /^待確認/ });
			await expect(control).toHaveAccessibleName(
				phone ? (en ? "More" : "更多") : en ? "Review" : "待確認",
			);
			await uncertainName(installation);
			await page.reload();
			await expect(control).toHaveAccessibleName(
				phone
					? en
						? "More Items waiting for review"
						: "更多 有待確認的項目"
					: en
						? "Review, 1 item"
						: "待確認，1 項",
			);
			if (phone)
				await expect(control.locator(".sr-only")).toHaveText(
					en ? "Items waiting for review" : "有待確認的項目",
				);
		});

		test("An Undo error keeps its only recovery link available until dismissal", async ({
			page,
			installation: { api },
		}) => {
			await page.clock.install();
			const add = (name: string, org: string) =>
				addPerson(
					api,
					person(
						{ latin: name },
						{
							contacts: [contact("email", "pair@example.test")],
							identities: [identity({ latin: org }, [{ latin: "Lead" }])],
						},
					),
				);
			const a = await add("Audit A", "Lab A");
			const b = await add("Audit B", "Lab B");
			expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
			await expect.poll(async () => (await dashboard(api)).review.byKind.duplicate_person).toBe(1);
			await page.goto("/review");
			await page.mouse.move(0, 0);
			const merge = en ? "Merge" : "合併";
			await page.getByRole("radio", { name: /Audit A/ }).check();
			await expect(button(page, merge)).toBeEnabled();
			await button(page, merge).press("Enter");
			const dialog = await enterDialog(page);
			await button(dialog, merge).press("Enter");
			const undo = button(page, en ? "Undo merge" : "復原合併");
			await expect(undo).toBeVisible();
			await undo.focus();
			// A later role merge prevents undoing the contact merge. This is a real server refusal.
			const path = `/api/people/${a.id}`;
			const combined = personDetailSchema.parse(await (await api.get(path)).json());
			const fold = await api.post(`${path}/identities/${a.identities[0]?.id}/merge`, {
				data: { mergedId: b.identities[0]?.id, baseUpdatedAt: combined.updatedAt },
			});
			expect(fold.ok(), await fold.text()).toBe(true);
			await undo.press("Enter");
			const link = page.getByRole("link", {
				name: en ? /Undo that role merge first/ : /請先復原該次身分合併/,
			});
			await expect(link).toBeVisible();
			const href = await link.getAttribute("href");
			await expect(page.getByRole("alert").getByRole("link")).toHaveAttribute(
				"href",
				/mergedRole=/,
			);
			await page.clock.fastForward(5000);
			await page.evaluate(
				() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
			);
			expect(
				await page.locator(`a[href="${href}"]`).count(),
				"recovery links after five seconds",
			).toBeGreaterThan(0);
			await link.focus();
			await page.keyboard.press("Tab");
			await expect(button(page.getByRole("alert"), en ? "Close" : "關閉")).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(link).toHaveCount(0);
			await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
		});
	});
}
