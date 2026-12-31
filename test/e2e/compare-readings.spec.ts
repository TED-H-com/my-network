import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { openSqlite } from "../../src/server/db/connect.ts";
import {
	cardDetailSchema,
	cardSummarySchema,
	comparisonQueuedSchema,
} from "../../src/shared/api.ts";
import { bilingual } from "../../src/shared/bilingual.ts";
import { confirmResultSchema, emptyRelationship } from "../../src/shared/confirm.ts";
import { editFromDetail } from "../../src/shared/edit.ts";
import { emptyExtraction } from "../../src/shared/extraction.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { en } from "../../src/web/i18n/en.ts";
import { zhTW } from "../../src/web/i18n/zh-TW.ts";
import { draft, draftIdentity } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { LANGUAGES, setUiLanguage, structure } from "./support/a11y.ts";
import { dashboard, draftCard } from "./support/a11y-seed.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({ serverEnv: { MYNETWORK_FACE_MODELS: "off" } });

async function press(target: Locator, key = "Enter") {
	await expect(target).toBeEnabled();
	const keyboard = target.page().keyboard;
	for (let i = 0; i < 80; i++) {
		if (await target.evaluate((el) => el === document.activeElement)) {
			await keyboard.press(key);
			return;
		}
		await keyboard.press("Tab");
	}
	throw new Error(`Tab did not reach ${target}`);
}

async function pauseSubmission(page: Page, url: string, action: Locator, locked: Locator[]) {
	let release!: () => void;
	const paused = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(
		url,
		async (route) => {
			await paused;
			await route.continue();
		},
		{ times: 1 },
	);
	try {
		await press(action);
		await expect(action).toBeDisabled();
		for (const target of locked) await expect(target).toBeDisabled();
	} finally {
		release();
	}
}

function button(scope: Page | Locator, name: string) {
	return scope.getByRole("button", { name, exact: true });
}

async function layout(page: Page) {
	await expectNoHorizontalOverflow(page);
	expect((await structure(page)).nameless).toEqual([]);
	const small = await page
		.locator("main button,main label:has(input[type=checkbox]),main h2 a")
		.evaluateAll((nodes) =>
			nodes
				.filter((node) => {
					const { width, height } = node.getBoundingClientRect();
					return width > 0 && (width < 44 || height < 44);
				})
				.map((node) => node.textContent),
		);
	expect(small).toEqual([]);
}

async function card({ api }: Installation, id: string) {
	return cardDetailSchema.parse(await (await api.get(`/api/cards/${id}`)).json());
}

async function confirm(installation: Installation, id: string) {
	const before = await card(installation, id);
	const result = await installation.api.post(`/api/cards/${id}/confirm`, {
		data: {
			draft: {
				...before.draft,
				identities: [
					draftIdentity({ latin: "Fable Studio" }, [{ latin: "Editor" }], {
						isPrimary: true,
					}),
				],
			},
			relationship: emptyRelationship(),
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
		},
	});
	expect(result.ok(), await result.text()).toBe(true);
	return confirmResultSchema.parse(await result.json()).personId;
}

function storeFor(installation: Installation) {
	return openSqlite(join(installation.dataDir, "my-network.db"));
}

function reading() {
	const value = emptyExtraction();
	value.person.name = bilingual("比對乙", "Quill Example");
	value.person.reading = "Echo";
	value.uncertain = [{ path: "person.name.local", reason: "Light ink" }];
	value.otherText = ["Example".repeat(22)];
	return value;
}

for (const language of LANGUAGES) {
	const { cards, people, nav, errors, common } = language === "en" ? en : zhTW;
	const mode = (page: Page) => button(page, cards.compare.mode);
	const start = (page: Page) => button(page, cards.compare.start);
	const field = (section: Locator, name: RegExp) => section.getByRole("checkbox", { name });
	const apply = (section: Locator) => button(section, cards.compare.apply);
	test(`waiting and comparison explain insufficient monthly quota in ${language}`, async ({
		page,
		installation: { api, mock },
	}) => {
		const limits = async (monthlyCalls: number | null, monthlyTokens: number | null) => {
			const response = await api.put("/api/settings/ai/limits", {
				data: { monthlyCalls, monthlyTokens, warningPercent: 80, base: null },
			});
			expect(response.status()).toBe(200);
		};
		await limits(0, null);
		for (const name of ["Quill Example", "Ink Example"]) {
			const front = {
				name: "card.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: [name] }),
			};
			expect((await api.post("/api/cards", { multipart: { front } })).status()).toBe(201);
		}
		await expect.poll(async () => (await dashboard(api)).drafts.unread.skipped).toBe(2);
		await limits(1, null);
		await setUiLanguage(page, language);
		await page.goto("/cards");
		await button(page, cards.read).press("Enter");
		await button(page.getByRole("dialog"), common.confirm).press("Enter");
		await expect(
			page.getByText(
				language === "en"
					? /enough AI calls left this month for 2 cards.*fewer cards or raise the limit/
					: /本月剩餘的 AI 呼叫次數不足以辨識這 2 張名片.*減少張數或調高額度/,
			),
		).toBeVisible();
		await limits(null, 1);
		await mode(page).press("Enter");
		const boxes = page.locator("main li").getByRole("checkbox");
		await boxes.nth(0).press("Space");
		await boxes.nth(1).press("Space");
		await start(page).press("Enter");
		await expect(
			page.getByText(
				language === "en"
					? /AI tokens left this month for 2 cards.*at least one token.*fewer cards or raise the limit.*Tokens · 0\/1 · Resets/
					: /本月剩餘的 Token 不足以辨識這 2 張名片.*至少.*Token.*減少張數或調高額度.*Token 數 · 0\/1 · 額度重設時間/,
			),
		).toBeFocused();
		await expectNoHorizontalOverflow(page);
		expect(mock.control.requests).toHaveLength(0);
	});
	test(`comparison refusals preserve selection and focus in ${language}`, async ({
		page,
		installation,
	}) => {
		await draftCard(installation, "草稿甲");
		await setUiLanguage(page, language);
		await page.goto("/cards");
		await mode(page).press("Enter");
		const selected = field(page.locator("main"), /草稿甲/);
		await selected.press("Space");
		for (const [reason, message] of [
			["no_provider", cards.manual],
			["destination_changed", cards.destinationChanged],
			["not_requested", cards.compare.consent],
		] as const) {
			await page.route(
				"**/api/cards/readings/compare",
				(route) =>
					route.fulfill({
						status: 409,
						json: {
							error: {
								code: reason === "no_provider" ? "not_configured" : "conflict",
								message: "Refused",
								details: { reason },
							},
						},
					}),
				{ times: 1 },
			);
			await start(page).press("Enter");
			await expect(page.getByText(message, { exact: true })).toBeFocused();
			await expect(selected).toBeChecked();
		}
	});
	test(`compare a draft and a confirmed card, apply only checked fields and undo in ${language}`, async ({
		page,
		installation,
	}) => {
		test.slow();
		const { api, mock } = installation;
		const first = await draftCard(installation, "草稿甲");
		const second = await draftCard(installation, "已確認丙");
		const personId = await confirm(installation, second);
		const getPerson = async () =>
			personDetailSchema.parse(await (await api.get(`/api/people/${personId}`)).json());
		const original = (await card(installation, first)).draft;
		const saved = editFromDetail(await getPerson());
		mock.control.reset();
		mock.control.enqueue({ value: reading(), hold: "wait" }, { value: reading(), hold: "other" });
		await setUiLanguage(page, language);
		await page.goto("/cards");
		await press(mode(page));
		await expect(page.getByText(cards.compare.cost)).toBeVisible();
		await press(field(page.locator("main"), /草稿甲/), "Space");
		await press(field(page.locator("main"), /已確認丙/), "Space");
		expect(mock.control.requests).toHaveLength(0);
		const posted = page.waitForResponse("**/api/cards/readings/compare");
		await press(start(page));
		const response = await posted;
		expect(response.status()).toBe(202);
		expect(response.request().postDataJSON()).toEqual({
			cardIds: [first, second],
		});
		const { comparisonId } = comparisonQueuedSchema.parse(await response.json());
		await expect(page).toHaveURL(new RegExp(`/cards/compare/${comparisonId}$`));
		const results = page.locator("main section[aria-labelledby]");
		const a = results.nth(0),
			b = results.nth(1);
		try {
			await expect(
				page.getByRole("heading", { level: 1, name: cards.compare.title }),
			).toBeFocused();
			await expect(a.getByRole("link")).toHaveAttribute("href", `/cards/${first}`);
			await expect(a.getByRole("link")).toContainText("草稿甲");
			await expect(b.getByRole("link")).toContainText("已確認丙");
			await expect(a.getByRole("status")).toHaveText(
				new RegExp([cards.extraction.pending, cards.extraction.running].join("|")),
			);
			await expect(a.getByRole("checkbox")).toHaveCount(0);
		} finally {
			mock.control.release("wait");
			mock.control.release("other");
		}
		await expect(a.getByText(cards.extraction.done)).toBeVisible();
		await expect(b.getByText(cards.extraction.done)).toBeVisible();
		await expect(a.getByText(cards.compare.confirm, { exact: true })).toBeVisible();
		await expect(field(a, /Echo/)).toHaveAccessibleName(
			new RegExp(language === "en" ? "\\(none\\)" : "（無）"),
		);
		await expect(field(b, /ExampleExample/)).toBeDisabled();
		await expect(b.getByText(cards.compare.printOnly)).toBeVisible();
		await expect(field(a, /ExampleExample/)).toBeEnabled();
		await layout(page);
		await page.reload();
		await expect(field(a, /比對乙/)).toBeVisible();
		expect(mock.control.requests).toHaveLength(2);
		await expect(apply(a)).toBeDisabled();
		await expect(a.getByText(cards.compare.equal)).toHaveCount(0);
		await press(field(a, /Quill/), "Space");
		await press(field(a, /Quill/), "Space");
		await expect(apply(a)).toBeDisabled();
		await press(field(a, /比對乙/), "Space");
		await press(field(b, /Quill/), "Space");
		await press(apply(a));
		await expect(a.getByText(cards.compare.applied)).toBeFocused();
		await expect(field(a, /比對乙/)).toHaveCount(0);
		await expect(field(a, /Quill/)).not.toBeChecked();
		await expect(field(b, /Quill/)).toBeChecked();
		expect((await card(installation, first)).draft).toEqual({
			...original,
			person: {
				...original.person,
				name: { ...original.person.name, local: "比對乙" },
			},
		});
		await press(apply(b));
		await expect(b.getByText(cards.compare.applied)).toBeFocused();
		await expect(field(b, /Quill/)).toHaveCount(0);
		await expect(field(b, /比對乙/)).not.toBeChecked();
		const after = { ...saved, name: { ...saved.name, latin: "Quill Example" } };
		expect(editFromDetail(await getPerson())).toEqual(after);
		const store = storeFor(installation);
		try {
			const log = await store.db
				.selectFrom("change_log")
				.selectAll()
				.where("entity_id", "=", personId)
				.where("action", "=", "update")
				.executeTakeFirstOrThrow();
			expect(log.actor).toBe("owner");
			expect(JSON.parse(log.before_json ?? "null")).toEqual(saved);
			expect(JSON.parse(log.after_json ?? "null")).toEqual(after);
		} finally {
			await store.close();
		}
		for (const section of [a, b]) {
			await press(button(section, cards.compare.undo));
			await expect(section.getByText(cards.compare.undone)).toBeFocused();
			await expect(button(section, cards.compare.undo)).toHaveCount(0);
		}
		expect(editFromDetail(await getPerson())).toEqual(saved);
		expect((await card(installation, first)).draft).toEqual(original);
		await layout(page);
	});

	test(`six-card limit, ineligible pictures, consent refusal and mode reset in ${language}`, async ({
		page,
		installation,
	}) => {
		test.slow();
		const { api, mock } = installation;
		const front = {
			name: "ink.jpg",
			mimeType: "image/jpeg",
			buffer: await renderTestCard({ lines: ["Fable Example"] }),
		};
		const ids: string[] = [];
		for (let i = 0; i < 9; i++) {
			const response = await api.post("/api/cards", {
				multipart: {
					front,
					draft: JSON.stringify(draft({ latin: `Fable ${i}` }, [])),
				},
			});
			ids.push(cardSummarySchema.parse(await response.json()).id);
		}
		expect((await api.post(`/api/cards/${ids[8]}/archive`)).ok()).toBe(true);
		const store = storeFor(installation);
		try {
			await store.db
				.deleteFrom("card_image")
				.where("card_id", "=", ids[7] ?? "")
				.where("side", "=", "front")
				.execute();
		} finally {
			await store.close();
		}
		await setUiLanguage(page, language);
		await page.goto("/cards");
		const box = (i: number) => page.getByRole("checkbox", { name: new RegExp(`Fable ${i}`) });
		await expect(mode(page)).toHaveAttribute("aria-pressed", "false");
		await expect(box(0)).toHaveCount(0);
		await press(mode(page));
		await expect(start(page)).toBeDisabled();
		await expect(box(7)).toBeDisabled();
		await expect(page.getByText(cards.compare.noFront)).toBeVisible();
		for (let i = 6; i > 0; i--) await press(box(i), "Space");
		await expect(
			page.getByRole("status").filter({
				hasText: cards.compare.count.replace("{count}", "6").replace("{max}", "6"),
			}),
		).toContainText(cards.compare.limit.replace("{max}", "6"));
		await expect(box(0)).toBeDisabled();
		await expect(box(6)).toBeEnabled();
		await press(box(1), "Space");
		await expect(box(1)).not.toBeChecked();
		await expect(box(6)).toBeChecked();
		await expect(
			page
				.getByRole("status")
				.filter({ hasText: cards.compare.count.replace("{count}", "5").replace("{max}", "6") }),
		).toBeVisible();
		await expect(box(0)).toBeEnabled();
		await press(box(0), "Space");
		await layout(page);
		await press(start(page));
		await expect(page.getByText(cards.compare.consent)).toBeFocused();
		await expect(page).toHaveURL(/\/cards$/);
		expect(mock.control.requests).toHaveLength(0);
		await press(mode(page));
		// Leaving the mode also clears the refusal of the last attempt.
		await expect(page.getByText(cards.compare.consent)).toHaveCount(0);
		await expect(box(0)).toHaveCount(0);
		await press(mode(page));
		await expect(box(0)).not.toBeChecked();
		await expect(start(page)).toBeDisabled();
		await press(box(0), "Space");
		await press(page.getByRole("link", { name: /Fable 0/ }));
		await expect(page).toHaveURL(new RegExp(`/cards/${ids[0]}`));
		// A Back before the detail page mounts returns to the wall that never left, mode and all.
		await expect(page.getByText(cards.next, { exact: true })).toBeVisible();
		await page.goBack();
		await expect(mode(page)).toHaveAttribute("aria-pressed", "false");
		await page.goto("/cards?status=archived");
		await press(mode(page));
		await expect(box(8)).toBeDisabled();
		await expect(page.getByText(cards.compare.archived)).toBeVisible();
	});

	test(`locks pending comparisons and saves, then shows no differences in ${language}`, async ({
		page,
		installation,
	}) => {
		test.slow();
		const { api, mock } = installation;
		const id = await draftCard(installation);
		const { draft: base, extraction } = await card(installation, id);
		mock.control.defaultValue = extraction;
		const edited = structuredClone(base);
		edited.person.name.latin = "Fable Edited";
		expect(
			(
				await api.put(`/api/cards/${id}/draft`, {
					data: { draft: edited, base },
				})
			).ok(),
		).toBe(true);
		await setUiLanguage(page, language);
		await page.addInitScript(() =>
			Object.defineProperty(window, "EventSource", { value: undefined }),
		);
		await page.goto("/cards");
		await press(mode(page));
		const box = page.getByRole("checkbox", { name: /Fable Edited/ });
		await press(box, "Space");
		await page.context().setOffline(true);
		await expect(start(page)).toBeDisabled();
		await page.context().setOffline(false);
		await pauseSubmission(page, "**/api/cards/readings/compare", start(page), [box, mode(page)]);
		const section = page.locator("main section[aria-labelledby]");
		const diff = field(section, /Fable Edited/);
		await press(diff, "Space");
		await expect(page.locator("main").getByText(common.loading, { exact: true })).toHaveCount(0);
		await page.context().setOffline(true);
		await expect(apply(section)).toBeDisabled();
		await page.context().setOffline(false);
		await pauseSubmission(page, `**/api/cards/${id}/draft`, apply(section), [diff]);
		await expect(section.getByText(cards.compare.applied)).toBeFocused();
		await expect(section.getByText(cards.compare.equal)).toBeVisible();
		await expect(apply(section)).toHaveCount(0);
		await press(button(section, cards.compare.undo));
		await expect(diff).not.toBeChecked();
	});

	test(`polls while disconnected and shows a failed reading in ${language}`, async ({
		page,
		installation,
	}) => {
		const { api, mock } = installation;
		const id = await draftCard(installation);
		mock.control.enqueue({ status: 401, hold: "failure" });
		const result = await api.post("/api/cards/readings/compare", {
			data: { cardIds: [id] },
		});
		const { comparisonId } = comparisonQueuedSchema.parse(await result.json());
		await setUiLanguage(page, language);
		await page.addInitScript(() =>
			Object.defineProperty(window, "EventSource", { value: undefined }),
		);
		await page.goto(`/cards/compare/${comparisonId}`);
		const section = page.locator("main section[aria-labelledby]");
		try {
			await expect(section.getByRole("status")).toHaveText(
				new RegExp([cards.extraction.pending, cards.extraction.running].join("|")),
			);
		} finally {
			mock.control.release("failure");
		}
		await expect(section.getByRole("status")).toContainText(errors.serviceAuth, { timeout: 20000 });
		await expect(section.getByRole("checkbox")).toHaveCount(0);
	});

	test(`version conflict, reload, stale event and expiry in ${language}`, async ({
		page,
		installation,
	}) => {
		test.slow();
		const { api, mock } = installation;
		const id = await draftCard(installation, "先前甲");
		const filed = await draftCard(installation, "先前丙");
		const personId = await confirm(installation, filed);
		mock.control.defaultValue = reading();
		const comparison = await api.post("/api/cards/readings/compare", {
			data: { cardIds: [id, filed] },
		});
		const { comparisonId } = comparisonQueuedSchema.parse(await comparison.json());
		await setUiLanguage(page, language);
		await page.goto(`/cards/compare/${comparisonId}`);
		const results = page.locator("main section[aria-labelledby]");
		const a = results.nth(0),
			b = results.nth(1);
		for (const section of [a, b]) await press(field(section, /比對乙/), "Space");
		const base = (await card(installation, id)).draft;
		const next = structuredClone(base);
		next.person.name.local = "稍後甲";
		expect((await api.put(`/api/cards/${id}/draft`, { data: { draft: next, base } })).ok()).toBe(
			true,
		);
		const current = personDetailSchema.parse(
			await (await api.get(`/api/people/${personId}`)).json(),
		);
		const edit = editFromDetail(current);
		edit.name.local = "稍後丙";
		expect(
			(
				await api.put(`/api/people/${personId}`, {
					data: { edit, baseUpdatedAt: current.updatedAt },
				})
			).ok(),
		).toBe(true);
		for (const [section, key] of [
			[a, cards.conflict],
			[b, people.conflict],
		] as const) {
			await press(apply(section));
			await expect(section.getByText(key)).toBeFocused();
			await expect(field(section, /比對乙/)).toBeDisabled();
			await page.context().setOffline(true);
			await expect(button(section, cards.reload)).toBeDisabled();
			await page.context().setOffline(false);
			const reload = page.waitForResponse(`**/api/cards/readings/compare/${comparisonId}`);
			await press(button(section, cards.reload));
			await reload;
			await expect(field(section, /稍後/)).not.toBeChecked();
			await expect(apply(section)).toBeDisabled();
		}
		expect((await api.post(`/api/cards/${id}/archive`)).ok()).toBe(true);
		await expect(a.getByText(cards.compare.stale)).toBeVisible();
		await expect(a.getByRole("checkbox")).toHaveCount(0);
		const store = storeFor(installation);
		try {
			await store.db
				.updateTable("job")
				.set({ created_at: new Date(Date.now() - 86_400_000).toISOString() })
				.where("kind", "=", "card.compare")
				.execute();
		} finally {
			await store.close();
		}
		await page.reload();
		await expect(page.getByText(cards.compare.expired)).toBeVisible();
		await expect(results).toHaveCount(0);
		await press(page.locator("main").getByRole("link", { name: nav.cards, exact: true }));
		await expect(page).toHaveURL(/\/cards$/);
	});
}
