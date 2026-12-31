import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { en } from "../../src/web/i18n/en.ts";
import { zhTW } from "../../src/web/i18n/zh-TW.ts";
import { renderTestCard } from "../helpers/images.ts";
import { identity, person } from "../helpers/people.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { addOrganization, addPerson, dashboard, draftCard } from "./support/a11y-seed.ts";
import { failUploadWrite, selectBatch } from "./support/capture.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";
import { uncertainName } from "./support/review.ts";

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const alertIn = (page: Page) => page.locator("main").getByRole("alert");

// A settings event causes active queries to refresh without remounting their alerts.
async function refreshSettings(api: APIRequestContext) {
	const { preferences } = await (await api.get("/api/settings")).json();
	const result = await api.put("/api/settings/preferences", {
		data: { ...preferences, base: preferences },
	});
	expect(result.ok()).toBe(true);
}

async function confirm(page: Page) {
	await enter(page.getByRole("dialog").getByRole("button").last());
}

// Hold the response through the pending render. An instant reply can beat Chromium's blur.
async function rejectAction(
	control: Locator,
	path: string,
	confirmation = false,
	alert = alertIn(control.page()),
	reply: { status: number; json: unknown } = failure,
	pendingFocus?: Locator,
) {
	const page = control.page();
	await test.step(path, async () => {
		await expect(control).toBeEnabled();
		const url = `**/api/${path}`;
		const release = gate();
		await page.route(
			url,
			async (route) => {
				await release.promise;
				await route.fulfill(reply);
			},
			{ times: 1 },
		);
		const request = page.waitForRequest(url);
		try {
			await enter(control);
			if (confirmation) await confirm(page);
			await request;
			// The menu trigger and LINE heading survive the pending render. Simulate losing that focus.
			if (pendingFocus) {
				await expect(pendingFocus).toBeFocused();
				await pendingFocus.blur();
			}
			await expect(page.locator("body")).toBeFocused();
		} finally {
			release.resolve();
		}
		await expect(alert).toBeFocused();
		await expect(alert).toHaveAttribute("tabindex", "-1");
	});
}

async function backgroundFailure(
	page: Page,
	path: string,
	load: () => Promise<unknown>,
	alert = alertIn(page),
) {
	await test.step(path, async () => {
		const pending = gate();
		const url = `**/api/${path}`;
		await page.route(url, async (route) => {
			await pending.promise;
			await route.fulfill(failure);
		});
		const request = page.waitForRequest(url);
		try {
			await load();
			await request;
			// Keep the same precondition as a disabled action, even on routes that focus a heading.
			const active = page.locator(":focus");
			if (await active.count()) await active.blur();
			await expect(page.locator("body")).toBeFocused();
		} finally {
			pending.resolve();
		}
		await expect(alert).toBeVisible();
		await expect(page.locator("body")).toBeFocused();
	});
}

const conflict = (details: object) => ({
	status: 409,
	json: { error: { code: "conflict", message: "Conflict", details } },
});
const notFound = { status: 404, json: { error: { code: "not_found", message: "Gone" } } };
const failure = { status: 500, json: { error: { code: "internal", message: "Failed" } } };
const button = (page: Page | Locator, name: string | RegExp) =>
	page.getByRole("button", { name, exact: true });

async function enter(control: Locator) {
	await expect(control).toBeEnabled();
	await control.focus();
	await expect(control).toBeFocused();
	await control.page().keyboard.press("Enter");
}

type Action = [control: Locator, path: string, confirmation?: boolean];

for (const language of LANGUAGES) {
	test(`setup field failure in ${language}`, async ({ page, server }) => {
		await setUiLanguage(page, language);
		const { auth } = language === "en" ? en : zhTW;
		await page.goto("/setup");
		await page.getByLabel(auth.setupCode).fill(server.setupCode);
		await page.locator("input[type=password]").first().fill(PASSPHRASE);
		await page.getByLabel(auth.confirmPassphrase).fill(PASSPHRASE);
		await rejectAction(button(page, auth.finishSetup), "setup");
	});

	test.describe(language, () => {
		test.beforeEach(async ({ page, installation: _installation }) => {
			await setUiLanguage(page, language);
		});
		const t = language === "en" ? en : zhTW;
		const { admin, wallet: w, overview, people, cards, capture } = t;

		async function alternate(
			first: Action,
			second: Action,
			secondText: string = t.errors.notFound,
		) {
			const alert = alertIn(first[0].page());
			await rejectAction(...first);
			await expect(alert).toContainText(t.errors.internal);
			await rejectAction(second[0], second[1], second[2], alert, notFound);
			await expect(alert).toContainText(secondText);
			await rejectAction(...first);
			await expect(alert).toContainText(t.errors.internal);
		}

		test("restore failure and cancel on re-upload", async ({ page, installation: { api } }) => {
			// An older server returns only the manifest. Restore must upload the file again.
			const backup = {
				name: "backup.zip",
				mimeType: "application/zip",
				buffer: await readFile("test/fixtures/backups/v0.1.0.zip"),
			};
			const result = await api.post("/api/backup/inspect", { multipart: { backup } });
			expect(result.ok()).toBe(true);
			const { uploadId: _id, expiresAt: _time, ...manifest } = await result.json();
			await page.route("**/api/backup/inspect", (route) => route.fulfill({ json: manifest }));
			await page.goto("/export");
			await page.getByLabel(admin.chooseZip).setInputFiles("test/fixtures/backups/v0.1.0.zip");
			await enter(button(page, admin.inspect));
			await expect(page.getByRole("heading", { name: admin.manifest })).toBeFocused();
			const restore = button(page, admin.restore);
			const pending = gate();
			await page.route(
				"**/api/backup/restore",
				async (route) => {
					await pending.promise;
					await route.abort();
				},
				{ times: 1 },
			);
			await enter(restore);
			await confirm(page);
			await enter(button(page, t.common.cancel));
			pending.resolve();
			await expect(restore).toBeFocused();
			await rejectAction(restore, "backup/restore", true, alertIn(page), notFound);
			await expect(alertIn(page)).toContainText(admin.expired);
			const inspect = button(page, admin.inspect);
			await rejectAction(inspect, "backup/inspect");
			await expect(alertIn(page)).toContainText(t.errors.internal);
			// Restore is only available with a successful inspection.
			await enter(inspect);
			await expect(page.getByRole("heading", { name: admin.manifest })).toBeFocused();
			await rejectAction(restore, "backup/restore", true, alertIn(page), notFound);
			await expect(alertIn(page)).toContainText(admin.expired);
		});

		test("contact preview and apply, including Google apply", async ({ page }) => {
			await page.goto("/export");
			await page.getByLabel(admin.chooseContacts).setInputFiles({
				name: "cards.vcf",
				mimeType: "text/vcard",
				buffer: Buffer.from("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Test Fiction\r\nEND:VCARD\r\n"),
			});
			const preview = button(page, admin.preview);
			await rejectAction(preview, "import/preview");
			const result = page.waitForResponse("**/api/import/preview");
			await enter(preview);
			const { contacts } = await (await result).json();
			await rejectAction(button(page, admin.apply), "import/apply", true);
			await page.route("**/api/google/import/preview", (route) =>
				route.fulfill({ json: { contacts, previewId: "test-preview" } }),
			);
			await page.goto("/export?import=google");
			await rejectAction(button(page, admin.apply), "google/import/apply", true);
		});

		test("wallet row navigation, start and discard", async ({ page }) => {
			await page.goto("/export?import=wallet");
			await page.locator("main input[type=file]").setInputFiles({
				name: "cards.json",
				mimeType: "application/json",
				buffer: Buffer.from(JSON.stringify([{ fn: "Test Fiction" }])),
			});
			await enter(button(page, w.preview));
			await alternate(
				[button(page, w.show), "import/wallet/*/rows*"],
				[button(page, w.start), "import/wallet/*/apply*", true],
			);
			await rejectAction(button(page, w.discard), "import/wallet/*?digest=*");
		});

		test("wallet stop, finish, continue and return to report", async ({ page }) => {
			await page.goto("/export?import=wallet");
			await page.locator("main input[type=file]").setInputFiles({
				name: "cards.json",
				mimeType: "application/json",
				buffer: Buffer.from(JSON.stringify([{ fn: "Test Fiction" }])),
			});
			await enter(button(page, w.preview));
			await expect(button(page, w.start)).toBeEnabled();
			const status = "import/wallet/*/apply*";
			let state = "running";
			await page.route(`**/api/${status}`, async (route) => {
				const current = await (await route.fetch()).json();
				await route.fulfill({ json: { ...current, state } });
			});
			await page.reload();
			await rejectAction(button(page, w.stop), status);
			state = "cancelled";
			await page.reload();
			await rejectAction(button(page, w.finish), "import/wallet/*?digest=*");
			const resume = button(page, w.continue);
			await rejectAction(resume, "import/wallet/*/rows*");
			await enter(resume);
			await rejectAction(button(page, w.back), status);
		});

		test("preferences, limits, model listing and connection check", async ({ page }) => {
			await page.goto("/settings?section=regionTitle");
			await page.getByLabel(admin.region, { exact: true }).fill("US");
			await rejectAction(button(page.locator("#regionTitle"), admin.save), "settings/preferences");
			await page.goto("/settings?section=ai");
			await page.getByLabel(admin.monthlyCalls, { exact: true }).fill("12");
			await rejectAction(button(page, admin.applyLimits), "settings/ai/limits");
			await rejectAction(
				button(page, admin.listModels),
				"settings/ai/models",
				false,
				alertIn(page).filter({ hasText: admin.listFailed }),
			);
			await page.reload();
			await rejectAction(button(page.locator("#ai"), admin.test), "settings/ai/check");
		});

		test("provider save", async ({ page }) => {
			await page.route("**/api/settings", async (route) => {
				const data = await (await route.fetch()).json();
				data.ai.fromEnvironment = false;
				await route.fulfill({ json: data });
			});
			await page.goto("/settings?section=ai");
			await page.locator("#ai").getByLabel(admin.model, { exact: true }).fill("test-model");
			await rejectAction(button(page.locator("#ai"), admin.save), "settings/ai");
		});

		test("face thresholds, calibration, model install and unmatched face", async ({
			page,
			installation: { api },
		}) => {
			const path = "/settings?section=face";
			const models = "settings/face-models";
			const status = await (await api.get(`/api/${models}`)).json();
			await page.route(`**/api/${models}`, (route) =>
				route.fulfill({
					json: {
						...status,
						mode: "manual",
						state: "ready",
						model: "test-model",
						confirmed: { ...status.confirmed, unmatched: 1 },
					},
				}),
			);
			await page.route(`**/api/${models}/unmatched`, (route) =>
				route.fulfill({
					json: [
						{
							faceId: "face-test",
							personId: "contact-test",
							name: { local: "", latin: "Test Fiction" },
							nickname: "",
							cropSha: null,
						},
					],
				}),
			);
			await page.goto(path);
			await page.getByLabel(admin.suggestThreshold, { exact: true }).fill("0.31");
			await rejectAction(button(page.locator("#face"), admin.save), "settings/face");
			await page.reload();
			const start = button(page, admin.calibration.start);
			await rejectAction(start, `${models}/calibration`);
			await expect(alertIn(page)).toContainText(t.errors.internal);
			const job = { id: "test-job", status: "running", progress: 0.2, report: null };
			await page.route(`**/api/${models}/calibration`, (route) => route.fulfill({ json: job }));
			const statusPath = `${models}/calibration/test-job`;
			await backgroundFailure(page, statusPath, () => enter(start));
			await expect(alertIn(page)).toContainText(t.errors.internal);
			// GET continues to fail. Only DELETE is the owner's action.
			const release = gate();
			await page.route(`**/api/${statusPath}`, async (route) => {
				if (route.request().method() !== "DELETE") return route.fallback();
				await release.promise;
				await route.fulfill(notFound);
			});
			await enter(button(page.locator("#face"), t.common.cancel));
			await expect(page.locator("body")).toBeFocused();
			release.resolve();
			await expect(alertIn(page)).toBeFocused();
			await expect(alertIn(page)).toContainText(t.errors.notFound);
			await rejectAction(start, `${models}/calibration`);
			await expect(alertIn(page)).toContainText(t.errors.internal);
			await page.reload();
			await enter(button(page, admin.showUnmatched));
			await rejectAction(button(page, admin.removeFace), "faces/face-test/unmatched", true);
			await page.route(`**/api/${models}`, (route) =>
				route.fulfill({ json: { ...status, mode: "manual", state: "missing", model: null } }),
			);
			await page.reload();
			await rejectAction(button(page, admin.install), `${models}/install`);
		});

		test("token creation, revocation and deletion", async ({ page, installation: { api } }) => {
			await page.goto("/settings?section=tokens");
			await page.getByLabel(admin.tokenName).fill("Local test");
			await rejectAction(button(page, admin.create), "tokens");
			const token = await (
				await api.post("/api/tokens", { data: { name: "Test entry", scope: "read" } })
			).json();
			await page.reload();
			await rejectAction(button(page, admin.revoke), "tokens/*/revoke", true);
			await api.post(`/api/tokens/${token.id}/revoke`);
			await page.reload();
			await rejectAction(button(page, admin.delete), "tokens/*", true);
		});

		test("newest token failure after a live status change", async ({
			page,
			installation: { api },
		}) => {
			await api.post("/api/tokens", { data: { name: "Test entry", scope: "read" } });
			const tokens = await (await api.get("/api/tokens")).json();
			await page.route("**/api/tokens", (route) => route.fulfill({ json: tokens }));
			await page.goto("/settings?section=tokens");
			const alert = alertIn(page);
			const revoke = button(page, admin.revoke);
			await rejectAction(revoke, "tokens/*/revoke", true);
			await expect(alert).toContainText(t.errors.internal);
			tokens.items[0].revokedAt = new Date().toISOString();
			await refreshSettings(api);
			await rejectAction(button(page, admin.delete), "tokens/*", true, alert, notFound);
			await expect(alert).toContainText(t.errors.notFound);
			tokens.items[0].revokedAt = null;
			await refreshSettings(api);
			await rejectAction(revoke, "tokens/*/revoke", true);
			await expect(alert).toContainText(t.errors.internal);
		});

		test("session actions and sign out", async ({ page, request, installation }) => {
			await request.post("/api/login", {
				headers: { Origin: installation.url },
				data: { passphrase: PASSPHRASE },
			});
			await page.goto("/settings?section=devices");
			await rejectAction(button(page, admin.end).first(), "sessions/*", true);
			await page.reload();
			await rejectAction(button(page, admin.others), "sessions/revoke-others", true);
			await page.goto("/settings");
			await rejectAction(button(page, t.auth.signOut), "logout", true);
		});

		test("a failure behind another dialog cannot move focus outside it", async ({
			page,
			request,
			installation,
		}) => {
			await request.post("/api/login", {
				headers: { Origin: installation.url },
				data: { passphrase: PASSPHRASE },
			});
			await page.goto("/settings?section=devices");
			const pending = gate();
			await page.route("**/api/sessions/revoke-others", async (route) => {
				await pending.promise;
				await route.fulfill(failure);
			});
			await enter(button(page, admin.others));
			await confirm(page);
			await expect(button(page, admin.others)).toBeDisabled();
			await enter(button(page, admin.end).first());
			const dialog = page.getByRole("dialog");
			// Simulate loss of the focused descendant while the modal is still open.
			await dialog.locator(":focus").blur();
			await expect(page.locator("body")).toBeFocused();
			pending.resolve();
			await expect(alertIn(page)).toBeVisible();
			await expect(page.locator("body")).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(dialog.locator(":focus")).toBeVisible();
		});

		async function seedPastMonths(api: APIRequestContext, dataDir: string, months: string[]) {
			const path = "settings/scheduled-backups";
			await api.put(`/api/${path}`, {
				data: { enabled: true, includePhotos: true, retentionAccepted: true, base: null },
			});
			const {
				backups: [backup],
			} = await (await api.post(`/api/${path}/run`)).json();
			const dir = join(dataDir, "backups", "scheduled");
			for (const suffix of ["", ".sha256"]) {
				for (const month of months)
					await copyFile(
						join(dir, backup.name + suffix),
						join(dir, `my-network-2000-${month}.zip${suffix}`),
					);
			}
			expect((await api.delete(`/api/backup/scheduled/${backup.name}`)).status()).toBe(204);
			return { path, name: backup.name };
		}

		test("scheduled backup retry returns focus even when retention keeps the count unchanged", async ({
			page,
			installation: { api, dataDir },
		}) => {
			const { path, name } = await seedPastMonths(api, dataDir, ["01", "02", "03"]);
			await page.goto("/settings?section=storage");
			const panel = page.getByRole("region", { name: admin.scheduled, exact: true });
			const run = button(panel, admin.scheduledNow);
			await rejectAction(run, `${path}/run`);
			await enter(run);
			await expect(panel.getByRole("link").first()).toHaveAttribute(
				"href",
				`/api/backup/scheduled/${name}`,
			);
			await expect(panel.getByRole("listitem")).toHaveCount(3);
			expect(await alertIn(page).count()).toBe(0);
			await expect(panel.getByRole("heading", { name: admin.scheduledStored })).toBeFocused();
		});

		test("scheduled backup shows only the latest run or deletion failure", async ({
			page,
			installation: { api, dataDir },
		}) => {
			const { path } = await seedPastMonths(api, dataDir, ["01"]);
			await page.goto("/settings?section=storage");
			const panel = page.getByRole("region", { name: admin.scheduled, exact: true });
			const run = button(panel, admin.scheduledNow);
			await alternate(
				[run, `${path}/run`],
				[panel.getByRole("listitem").getByRole("button"), "backup/scheduled/*", true],
			);
			expect(await panel.getByRole("status").innerText()).toBe("");
			const gateOpen = gate();
			const url = `**/api/${path}/run`;
			await page.route(
				url,
				async (route) => {
					await gateOpen.promise;
					await route.continue();
				},
				{ times: 1 },
			);
			const pending = page.waitForRequest(url);
			const link = panel.getByRole("link").last();
			try {
				// A touch activation can start with no focused control. Focus should
				// stay put until the action finishes or the owner chooses a target.
				await alertIn(page).blur();
				await run.evaluate((el: HTMLButtonElement) => el.click());
				await pending;
				await expect(run).toBeDisabled();
				await expect(alertIn(page)).toHaveCount(0);
				expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
				await link.focus();
			} finally {
				gateOpen.resolve();
			}
			await expect(panel.getByRole("listitem")).toHaveCount(2);
			await expect(link).toBeFocused();
		});

		test("calendar creation and disabling", async ({ page, installation: { api } }) => {
			await page.goto("/settings?section=calendar");
			await rejectAction(button(page, admin.enable), "settings/calendar-feed");
			await api.post("/api/settings/calendar-feed");
			await page.reload();
			await alternate(
				[button(page, admin.replace), "settings/calendar-feed", true],
				[button(page, admin.disable), "settings/calendar-feed", true],
			);
		});

		test("Google account, sync, selection and import actions", async ({
			page,
			installation: { api },
		}) => {
			test.slow();
			const state = await (await api.get("/api/google/status")).json();
			Object.assign(state, { configured: true, redirectUri: "https://example.test/callback" });
			await page.route("**/api/google/status", (route) => route.fulfill({ json: state }));
			await page.goto("/settings?section=google");
			await rejectAction(button(page, admin.googleConnect), "google/start");
			Object.assign(state, {
				connected: true,
				email: "owner@example.test",
				stopped: 1,
				stoppedContacts: [
					{
						personId: "test",
						resourceName: "people/test",
						googleSyncCleared: false,
						name: "Test Fiction",
						lastSyncedAt: "2026-01-01T00:00:00Z",
					},
				],
			});
			for (const [label, path] of [
				[admin.googleDisconnect, "disconnect"],
				[admin.preview, "import/preview"],
				[admin.googleSendAgainFor.replace("{name}", "Test Fiction"), "send-again"],
			] as const) {
				await page.reload();
				await rejectAction(button(page, label), `google/${path}`);
			}
			await page.reload();
			const send = button(page, admin.googleSend);
			await alternate(
				[send, "google/send"],
				[button(page, admin.googleReceive), "google/receive"],
				admin.googleMissing,
			);
			const daily = page.getByRole("checkbox", { name: admin.googleDaily });
			await daily.press("Space");
			const alert = alertIn(page);
			await rejectAction(
				button(page.locator("#google"), admin.save),
				"google/options",
				false,
				alert,
				notFound,
			);
			await expect(alert).toContainText(admin.googleMissing);
			await daily.press("Space");
			await rejectAction(send, "google/send");
			await expect(alert).toContainText(t.errors.internal);
			state.active = true;
			await refreshSettings(api);
			await rejectAction(button(page, admin.googleCancel), "google/cancel", false, alert, notFound);
			await expect(alert).toContainText(admin.googleMissing);
			state.active = false;
			await refreshSettings(api);
			await rejectAction(send, "google/send");
			await expect(alert).toContainText(t.errors.internal);
			Object.assign(state, { active: false, accountMismatch: true });
			await page.reload();
			await rejectAction(
				button(page, admin.googleStartOver),
				"google/start-over",
				true,
				alertIn(page).filter({ hasText: admin.failed }),
			);
		});

		test("dashboard reminder and waiting reads on both screens", async ({
			page,
			installation: { api },
		}) => {
			const { today } = await dashboard(api);
			const contact = await addPerson(
				api,
				person({ latin: "Test Fiction" }, { nextFollowupDate: today }),
			);
			const data = await dashboard(api);
			data.drafts.count = 1;
			data.drafts.unread.skipped = 1;
			await page.route("**/api/dashboard", (route) => route.fulfill({ json: data }));
			await page.goto("/");
			await rejectAction(button(page, overview.contacted), `people/${contact.id}/contacted`);
			await page.reload();
			await rejectAction(button(page, overview.readAll), "cards/read-waiting", true);
			await page.goto("/cards");
			await rejectAction(button(page, cards.read), "cards/read-waiting", true);
		});

		test("newest Review scan failure takes priority over a failed status read", async ({
			page,
			installation: { api },
		}) => {
			const path = "people/duplicates/scan";
			const job = {
				id: "test",
				state: "running",
				scanned: 1,
				total: 2,
				opened: 0,
				finishedAt: null,
			};
			let running = false;
			await page.route(`**/api/${path}`, (route) =>
				route.fulfill(running ? { json: job } : notFound),
			);
			await page.goto("/review");
			const alert = alertIn(page);
			await expect(alert).toContainText(t.errors.notFound);
			const start = button(page, overview.scan);
			await rejectAction(start, path);
			await expect(alert).toContainText(t.errors.internal);
			running = true;
			await refreshSettings(api);
			await rejectAction(
				button(page, t.common.cancel),
				`${path}/test/cancel`,
				false,
				alert,
				notFound,
			);
			await expect(alert).toContainText(t.errors.notFound);
			// Let the next poll return idle. An extra refresh can race the POST on the same URL.
			await page.unroute(`**/api/${path}`);
			await rejectAction(start, path);
			await expect(alert).toContainText(t.errors.internal);
		});

		test("review scan, answer and correction", async ({ page, installation }) => {
			const id = await uncertainName(installation);
			await page.goto("/review?kind=field_uncertain");
			await rejectAction(button(page, overview.scan), "people/duplicates/scan");
			await page.reload();
			await alternate(
				[button(page, overview.checked), "review/*/answer"],
				[button(page, overview.dismiss), "review/*/answer", true],
			);
			await page.reload();
			await enter(button(page, overview.correct));
			await page.getByLabel(overview.correction).fill("Test correction");
			await rejectAction(button(page, overview.save), `people/${id}`);
			await page.route("**/api/people/duplicates/scan", (route) =>
				route.fulfill({
					json: { id: "test", state: "running", scanned: 1, total: 2, opened: 0, finishedAt: null },
				}),
			);
			await page.goto("/review");
			await rejectAction(button(page, t.common.cancel), "people/duplicates/scan/test/cancel");
		});

		test("late Review failure after another session answers", async ({ page, installation }) => {
			await uncertainName(installation);
			const url = "**/api/review/*/answer";
			const release = gate();
			await page.route(url, async (route) => {
				await release.promise;
				await route.fulfill(failure);
			});
			await page.goto("/review");
			const checked = button(page, overview.checked);
			const pending = page.waitForRequest(url);
			await enter(checked);
			const request = await pending;
			try {
				await expect(page.locator("body")).toBeFocused();
				const response = await installation.api.post(request.url(), {
					data: request.postDataJSON(),
				});
				expect(response.ok()).toBe(true);
				await expect(checked).toHaveCount(0);
			} finally {
				release.resolve();
			}
			await expect(alertIn(page)).toBeFocused();
		});

		test("organization save, delete, merge and undo", async ({ page, installation: { api } }) => {
			const first = await addOrganization(api, "Test Group One");
			const second = await addOrganization(api, "Test Group Two");
			const path = `organizations/${first.id}`;
			await page.goto(`/${path}`);
			await enter(button(page, overview.edit));
			await page.getByLabel(overview.website).fill("https://example.test");
			await rejectAction(button(page, overview.save), path);
			await page.reload();
			await rejectAction(button(page, overview.delete), path, true);
			await page.reload();
			await enter(button(page, overview.mergeOrg));
			const other = page.getByRole("button", { name: /Test Group Two/ });
			await rejectAction(other, `${path}/merge`, true);
			await api.post(`/api/${path}/merge`, { data: { mergedId: second.id } });
			await page.goto(`/organizations/${second.id}`);
			await rejectAction(button(page, overview.undo), `organizations/${second.id}/unmerge`);
		});

		test("tag creation, merge, deletion and clearing failed suggestions", async ({
			page,
			installation: { api },
		}) => {
			for (const name of ["Test One", "Test Two"])
				await api.post("/api/tags", { data: { name, category: "custom" } });
			await page.goto("/tags");
			await enter(button(page, overview.addTag));
			await page.getByLabel(overview.tagName).fill("Test Three");
			await rejectAction(button(page, overview.save), "tags");
			const edit = button(page, overview.editTag.replace("{name}", "Test One"));
			await page.reload();
			await enter(edit);
			await page.getByLabel(overview.target).press("End");
			await alternate(
				[button(page, overview.mergeTag), "tags/*/merge", true],
				[button(page, overview.delete), "tags/*", true],
			);
			await page.route("**/api/tags/suggestions", (route) =>
				route.fulfill({
					json: {
						waiting: 0,
						failedCount: 1,
						failed: [{ personId: "test", error: "internal", at: "2026-01-01T00:00:00Z" }],
					},
				}),
			);
			await page.reload();
			await rejectAction(button(page, overview.clearFailed), "tags/suggestions/failed", true);
		});

		test("contact editor, busy retry, contact action, suggestions and tag removal", async ({
			page,
			installation: { api },
		}) => {
			const { id } = await addPerson(api, person({ latin: "Test Entry" }));
			const path = `people/${id}`;
			await api.post("/api/tags/bulk", {
				data: { personIds: [id], tag: { name: "Test Tag", category: "custom" }, action: "add" },
			});
			await page.goto(`/${path}/edit`);
			await page.getByLabel(people.nickname, { exact: true }).fill("Test Nickname");
			const save = button(page, people.save);
			await page.route(
				`**/api/${path}`,
				(route) =>
					route.fulfill({ status: 503, json: { error: { code: "busy", message: "Busy" } } }),
				{ times: 1 },
			);
			await enter(save);
			await expect(alertIn(page)).toBeFocused();
			await rejectAction(save, path);
			await page.goto(`/${path}`);
			const contacted = button(page, people.today);
			await rejectAction(contacted, `${path}/contacted`);
			await expect(alertIn(page)).toContainText(t.errors.internal);
			await enter(button(page, people.other));
			await rejectAction(
				page.getByRole("menuitem", { name: people.archive, exact: true }),
				`${path}/archive`,
				true,
				alertIn(page),
				notFound,
				button(page, people.other),
			);
			await expect(alertIn(page)).toContainText(t.errors.notFound);
			await rejectAction(contacted, `${path}/contacted`);
			await expect(alertIn(page)).toContainText(t.errors.internal);
			await page.reload();
			await rejectAction(button(page, people.suggest), `${path}/tag-suggestions`, true);
			await page.reload();
			await rejectAction(
				button(page, t.common.removeItem.replace("{name}", "Test Tag")),
				"tags/bulk",
				true,
			);
		});

		test("directory question, batch suggestions and export", async ({
			page,
			installation: { api },
		}, info) => {
			await addPerson(api, person({ latin: "Test Entry" }));
			await page.goto("/people");
			await page.getByRole("switch", { name: people.ask }).press("Space");
			await page.getByRole("searchbox", { name: people.ask }).fill("Test question");
			await rejectAction(button(page.locator("main"), t.nav.search), "search/ask", true);
			for (const suggest of [true, false]) {
				await page.reload();
				if (info.project.name === "phone") await enter(button(page, people.bulk));
				await page
					.getByRole("checkbox", { name: people.select.replace("{name}", "Test Entry") })
					.press("Space");
				const list = page.getByRole("region", { name: t.nav.people, exact: true });
				if (suggest) await rejectAction(button(list, people.suggest), "tags/suggestions", true);
				else await rejectAction(button(list, people.export), "export/contacts.vcf");
			}
		});

		test("contact and role merge undo", async ({ page, installation: { api } }) => {
			const { id } = await addPerson(api, person({ latin: "Test Entry" }));
			const other = await addPerson(api, person({ latin: "Test Other" }));
			await page.goto(`/people/${id}?mergedRole=test-role&mergeId=test-merge`);
			await rejectAction(
				button(page, people.undo),
				`people/${id}/identities/test-role/unmerge`,
				true,
			);
			await api.post(`/api/people/${id}/merge`, { data: { mergedId: other.id } });
			await page.goto(`/people/${other.id}`);
			await rejectAction(button(page, people.undo), `people/${other.id}/unmerge`, true);
			await rejectAction(
				button(page, people.undo),
				`people/${other.id}/unmerge`,
				true,
				alertIn(page),
				conflict({ reason: "later_role_merge", mergedId: "test-role", mergeId: "test-merge" }),
			);
			await expect(alertIn(page).getByRole("link")).toBeVisible();
		});

		test("contact photo upload and removal", async ({ page, installation: { api } }) => {
			const { id } = await addPerson(api, person({ latin: "Test Entry" }));
			const path = `people/${id}`;
			const photo = { name: "test.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() };
			await page.goto(`/${path}`);
			await page.route(`**/api/${path}/photos`, (route) => route.fulfill(failure));
			const chooser = page.waitForEvent("filechooser");
			await enter(button(page, people.addPhoto));
			await (await chooser).setFiles(photo);
			await expect(alertIn(page)).toBeFocused();
			await api.post(`/api/${path}/photos`, { multipart: { photo } });
			await page.reload();
			await rejectAction(button(page, people.deletePhoto), "photos/*", true);
		});

		test("face avatar, unassign and confirm", async ({ page, installation: { api } }) => {
			test.skip((await dashboard(api)).faceState !== "ready", "Local face models unavailable");
			const name = "Test Portrait";
			const { id } = await addPerson(api, person({ latin: name }));
			const path = `people/${id}`;
			const photo = {
				name: "portrait.jpg",
				mimeType: "image/jpeg",
				buffer: await readFile("test/fixtures/faces/amelia-earhart-1.jpg"),
			};
			const other = await addPerson(api, person({ latin: "Test Candidate" }));
			await api.post(`/api/people/${other.id}/photos`, { multipart: { photo } });
			const result = await api.post(`/api/${path}/photos`, { multipart: { photo } });
			const [face] = (await result.json()).photo.faces;
			await api.put(`/api/${path}/avatar`, { data: { faceId: face.id } });
			await page.goto(`/${path}`);
			await rejectAction(button(page, people.automatic), `${path}/avatar`);
			await page.reload();
			const remove = button(page, people.notPerson.replace("{name}", name));
			await rejectAction(remove, "faces/*/unassign", true);
			await enter(remove);
			await confirm(page);
			await alternate(
				[button(page, people.yes), "faces/*/assign"],
				[button(page, people.no), "faces/*/reject"],
			);
			await rejectAction(
				button(page, people.confirmFace.replace("{name}", name)),
				"faces/*/assign",
			);
		});

		test("card match preview, confirmation and draft changes", async ({ page, installation }) => {
			const id = await draftCard(installation);
			const path = `cards/${id}`;
			await page.goto(`/${path}`);
			const add = button(page, cards.new);
			await rejectAction(add, `${path}/preview`);
			await enter(add);
			await rejectAction(button(page, cards.confirm), `${path}/confirm`, true);
			await page.reload();
			await page.getByLabel(cards.nickname, { exact: true }).fill("Test Card");
			await rejectAction(button(page, cards.save), `${path}/draft`);
			await page.route(`**/api/${path}/draft`, (route) =>
				route.fulfill({ status: 409, json: { error: { code: "conflict", message: "Conflict" } } }),
			);
			await enter(button(page, cards.save));
			await expect(alertIn(page).filter({ hasText: cards.conflict })).toBeFocused();
		});

		test("card meeting, reading, archive, restore, delete and detach", async ({
			page,
			installation,
		}) => {
			test.slow();
			const { api } = installation;
			const path = `cards/${await draftCard(installation)}`;
			await page.goto(`/${path}`);
			await rejectAction(button(page, cards.reprocess), `${path}/reprocess`, true);
			await alternate(
				[button(page, cards.archive), `${path}/archive`, true],
				[button(page, cards.delete), path, true],
			);
			await page.getByLabel(capture.occasion, { exact: true }).fill("Test meeting");
			await rejectAction(button(page, cards.saveRelationship), `${path}/relationship`);
			expect((await api.post(`/api/${path}/archive`)).ok()).toBe(true);
			await page.reload();
			await rejectAction(button(page, cards.restore), `${path}/restore`);
			await uncertainName(installation);
			const { items } = await (await api.get("/api/cards")).json();
			const confirmed = items.find((item: { status: string }) => item.status === "confirmed");
			await page.goto(`/cards/${confirmed.id}`);
			await rejectAction(button(page, cards.detach), `cards/${confirmed.id}/detach`, true);
		});

		test("capture storage refusal", async ({ page }) => {
			await page.goto("/capture");
			await page.locator("input[capture]").setInputFiles({
				name: "test.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard(),
			});
			await enter(button(page, capture.next));
			await enter(button(page, capture.skip));
			await enter(button(page, capture.skip));
			await failUploadWrite(page, 1);
			await enter(button(page, capture.save));
			await expect(alertIn(page).filter({ hasText: capture.storage })).toBeFocused();
		});

		test("capture queue filled by a second tab", async ({ page, context }) => {
			test.slow();
			const peer = await context.newPage();
			await setUiLanguage(peer, language);
			await peer.goto("/capture");
			await page.goto("/capture");
			await page.locator("input[capture]").setInputFiles({
				name: "test.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard(),
			});
			await enter(button(page, capture.next));
			await enter(button(page, capture.skip));
			await enter(button(page, capture.skip));
			await context.setOffline(true);
			await selectBatch(peer, 200);
			await enter(button(peer, capture.addMany.replace("{count}", "200")));
			await expect(
				peer.getByRole("heading", { name: capture.batchSaved.replace("{count}", "200") }),
			).toBeVisible();
			await enter(button(page, capture.save));
			await expect(alertIn(page).filter({ hasText: "200" })).toBeFocused();
		});

		test("photo search retry replaces its button", async ({ page }) => {
			await page.route("**/api/settings", async (route) => {
				const data = await (await route.fetch()).json();
				data.faceModels.state = "ready";
				await route.fulfill({ json: data });
			});
			await page.goto("/search");
			await page.route("**/api/people/find-by-face", (route) => route.fulfill(failure), {
				times: 1,
			});
			const chooser = page.waitForEvent("filechooser");
			await enter(button(page, overview.upload));
			await (await chooser).setFiles({
				name: "test.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard(),
			});
			await rejectAction(button(page, t.common.retry), "people/find-by-face");
		});

		test("settings and limit conflicts focus the existing warnings", async ({
			page,
			installation: { api },
		}) => {
			await page.goto("/settings?section=regionTitle");
			const { preferences } = await (await api.get("/api/settings")).json();
			await page.getByLabel(admin.region, { exact: true }).fill("US");
			await rejectAction(
				button(page.locator("#regionTitle"), admin.save),
				"settings/preferences",
				false,
				alertIn(page).filter({ hasText: admin.settingsChanged }),
				conflict({ reason: "preferences_changed", stored: preferences }),
			);
			const { limits } = await (await api.get("/api/settings/ai/usage")).json();
			await page.goto("/settings?section=ai");
			await page.getByLabel(admin.monthlyCalls, { exact: true }).fill("12");
			await rejectAction(
				button(page, admin.applyLimits),
				"settings/ai/limits",
				false,
				alertIn(page).filter({ hasText: admin.limitsChanged }),
				conflict({ reason: "limits_changed", stored: limits }),
			);
		});

		test("passphrase failure focuses its field error", async ({ page }) => {
			await page.goto("/settings?section=pass");
			const panel = page.locator("#pass");
			await panel.getByLabel(admin.current, { exact: true }).fill(PASSPHRASE);
			await panel.getByLabel(admin.next, { exact: true }).fill(`${PASSPHRASE}1`);
			await panel.getByLabel(t.auth.confirmPassphrase, { exact: true }).fill(`${PASSPHRASE}1`);
			await rejectAction(button(panel, admin.change), "passphrase", true);
		});

		test("contact conflict, changed tag, creation conflict and role undo refusal", async ({
			page,
			installation: { api },
		}) => {
			const { id } = await addPerson(api, person({ latin: "Test Person" }));
			const path = `people/${id}`;
			for (const details of [
				{},
				{ reason: "selected_tag_changed", name: "Test tag", tagId: "changed", stored: null },
			]) {
				await page.goto(`/${path}/edit`);
				await page.getByLabel(people.nickname, { exact: true }).fill("Test change");
				await rejectAction(
					button(page, people.save),
					path,
					false,
					alertIn(page),
					conflict(details),
				);
			}
			await page.goto("/people/new");
			await page.getByLabel(people.nickname, { exact: true }).fill("Test Name");
			await rejectAction(
				button(page, people.save),
				"people",
				false,
				alertIn(page),
				conflict({ reason: "client_key_reused", personId: id }),
			);
			await page.goto(`/${path}?mergedRole=test-role&mergeId=test-merge`);
			await rejectAction(
				button(page, people.undo),
				`${path}/identities/test-role/unmerge`,
				true,
				alertIn(page),
				conflict({}),
			);
		});

		test("changed and missing tags keep their own warnings", async ({
			page,
			installation: { api },
		}) => {
			for (const missing of [false, true]) {
				const name = missing ? "Test missing" : "Test change";
				const tag = await (
					await api.post("/api/tags", { data: { name, category: "custom" } })
				).json();
				await page.goto("/tags");
				await enter(button(page, overview.editTag.replace("{name}", name)));
				await page.getByLabel(overview.tagName).fill("Test new");
				const stored = { ...tag, name: "Changed tag" };
				await page.route("**/api/tags", (route) =>
					route.fulfill({ json: { items: missing ? [] : [{ ...stored, personCount: 0 }] } }),
				);
				const refused = missing
					? { status: 404, json: { error: { code: "not_found", message: "Gone" } } }
					: conflict({ reason: "tag_changed", stored });
				await rejectAction(
					button(page, overview.save),
					`tags/${tag.id}`,
					false,
					alertIn(page).filter({ hasText: missing ? overview.tagMissing : "Changed tag" }),
					refused,
				);
				await page.unroute("**/api/tags");
			}
		});

		test("changed match hands off to the preview warning", async ({ page, installation }) => {
			const path = `cards/${await draftCard(installation)}`;
			await page.goto(`/${path}`);
			await enter(button(page, cards.new));
			await rejectAction(
				button(page, cards.confirm),
				`${path}/confirm`,
				true,
				alertIn(page).filter({ hasText: cards.changed }),
				conflict({}),
			);
		});

		test("a background wallet read leaves focus alone and a failed retry recovers it", async ({
			page,
		}) => {
			await backgroundFailure(page, "import/wallet/preview", () =>
				page.goto("/export?import=wallet"),
			);
			await rejectAction(button(page, t.common.retry), "import/wallet/preview");
		});

		test("passive Google, Review and LINE reads leave focus alone", async ({
			page,
			installation: { api },
		}) => {
			await backgroundFailure(page, "google/import/preview", () =>
				page.goto("/export?import=google"),
			);
			await backgroundFailure(page, "people/duplicates/scan", () => page.goto("/review"));
			const settings = await (await api.get("/api/settings")).json();
			Object.assign(settings.line, { channelId: "123", hasSecret: true });
			Object.assign(settings.line.liff, { loginChannelId: "456", liffId: "456-Abcd1234" });
			await page.route("**/api/settings", (route) => route.fulfill({ json: settings }));
			for (const path of ["webhook-status", "liff-pending"]) {
				const endpoint = `settings/line/${path}`;
				await backgroundFailure(page, endpoint, () => page.goto("/settings?section=line"));
				await page.unroute(`**/api/${endpoint}`);
			}
		});

		test("passive contact, preview and refresh errors leave focus alone", async ({
			page,
			installation: { api },
		}) => {
			const { id } = await addPerson(
				api,
				person({ latin: "Test Contact" }, { identities: [identity({ latin: "Test Shop" }, [])] }),
			);
			const path = `people/${id}`;
			await backgroundFailure(page, path, () => page.goto(`/${path}`));
			await page.unroute(`**/api/${path}`);
			await page.reload();
			const digital = button(page, people.digital).first();
			await expect(digital).toBeVisible();
			const dialog = page.getByRole("dialog");
			await backgroundFailure(
				page,
				`${path}/identities/*/card.svg*`,
				async () => {
					await enter(digital);
					await expect(dialog.locator(":focus")).toBeVisible();
				},
				dialog.getByRole("alert"),
			);
			await page.keyboard.press("Escape");
			await expect(digital).toBeFocused();
			await backgroundFailure(page, path, () => api.post(`/api/${path}/contacted`));
		});

		test("newest LINE menu failure recovers lost focus", async ({
			page,
			installation: { api },
		}) => {
			const settings = await (await api.get("/api/settings")).json();
			Object.assign(settings.line, { channelId: "123", hasSecret: true, richMenuId: "test-menu" });
			await page.route("**/api/settings", (route) => route.fulfill({ json: settings }));
			await page.goto("/settings?section=line");
			const path = "settings/line/rich-menu";
			const alert = alertIn(page);
			const heading = page.getByRole("heading", { name: t.line.menu, exact: true });
			for (const label of [t.line.again, t.line.check, t.line.remove, t.line.check, t.line.again]) {
				const check = label === t.line.check;
				await rejectAction(
					button(page, label),
					check ? `${path}/check` : path,
					label === t.line.remove,
					alert,
					check ? notFound : failure,
					heading,
				);
				await expect(alert).toContainText(check ? t.errors.notFound : t.errors.internal);
			}
		});

		test("a LINE failure keeps the pending heading", async ({ page }) => {
			await page.goto("/settings?section=line");
			const panel = page.locator("#line");
			await panel.getByLabel(t.line.channelId, { exact: true }).fill("123");
			await panel.getByLabel(t.line.secret, { exact: true }).fill("test-secret");
			await page.route("**/api/settings/line", (route) => route.fulfill(failure));
			await enter(button(panel, admin.save));
			await expect(panel.getByRole("alert").filter({ hasText: admin.failed })).toBeVisible();
			await expect(panel.getByRole("heading", { name: t.line.channel, exact: true })).toBeFocused();
		});

		for (const wallet of [true, false]) {
			for (const outcome of ["failure", "cancel", "move"]) {
				test(`${wallet ? "wallet preview" : "backup inspection"} ${outcome}`, async ({ page }) => {
					await page.goto(wallet ? "/export?import=wallet" : "/export");
					const input = wallet
						? page.locator("main input[type=file]")
						: page.getByLabel(admin.chooseZip);
					await input.setInputFiles({
						name: "backup.zip",
						mimeType: "application/zip",
						buffer: Buffer.from("invalid"),
					});
					const start = button(page, wallet ? w.preview : admin.inspect);
					const url = wallet ? "**/api/import/wallet/preview*" : "**/api/backup/inspect";
					const request = gate();
					const release = gate();
					await page.route(url, async (route) => {
						request.resolve();
						await release.promise;
						await route.fulfill(failure);
					});
					await enter(start);
					await request.promise;
					const cancel = button(page, t.common.cancel);
					await expect(cancel).toBeVisible();
					const other = page.locator("main a").first();
					if (outcome === "cancel") await enter(cancel);
					if (outcome === "move") await other.focus();
					release.resolve();
					await expect(cancel).toHaveCount(0);
					const alert = alertIn(page);
					await expect(alert).toHaveCount(outcome === "cancel" ? 0 : 1);
					await expect(
						outcome === "move" ? other : outcome === "cancel" ? start : alert,
					).toBeFocused();
					if (outcome === "cancel") {
						await rejectAction(start, wallet ? "import/wallet/preview*" : "backup/inspect");
					}
				});
			}
		}
	});
}
