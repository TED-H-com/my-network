import type { Locator } from "@playwright/test";
import { adminEn, adminZh } from "../../src/web/i18n/areas/admin.ts";
import { LANGUAGES, setUiLanguage } from "./support/a11y.ts";
import { expect, test } from "./support/fixtures.ts";

async function replace(field: Locator, value: string) {
	await field.press("Control+a");
	await field.pressSequentially(value);
	await expect(field).toHaveValue(value);
}

for (const language of LANGUAGES) {
	const t = language === "en" ? adminEn : adminZh;
	for (const schedule of [true, false]) {
		const reason = schedule ? "scheduled_backups_changed" : "wording_changed";
		test(`${reason} without stored values focuses the explanation (${language})`, async ({
			page,
			installation: _installation,
		}) => {
			await setUiLanguage(page, language);
			const path = schedule ? "scheduled-backups" : "followup-wording";
			await page.goto(schedule ? "/settings?section=storage" : "/settings?section=ai");
			const panel = schedule
				? page.getByRole("region", { name: t.scheduled, exact: true })
				: page.getByRole("group", { name: t.wording });
			await panel.getByRole("switch").press("Space");
			if (schedule)
				await panel
					.getByRole("checkbox", { name: language === "en" ? /Keep one complete/ : /每個月在這台/ })
					.check();
			await page.route(
				`**/api/settings/${path}`,
				(route) =>
					route.fulfill({
						status: 409,
						json: { error: { code: "conflict", message: "Changed", details: { reason } } },
					}),
				{ times: 1 },
			);
			await panel.getByRole("button", { name: t.save, exact: true }).press("Enter");
			const alert = panel.getByRole("alert");
			await expect(alert).toBeFocused();
			const prefix = schedule
				? language === "en"
					? "Scheduled backup settings changed"
					: "定期備份設定已變更"
				: language === "en"
					? "Follow-up wording settings changed"
					: "追蹤信的用字設定已變更";
			expect(await alert.innerText()).toContain(prefix);
		});
	}
	for (const section of ["preferences", "face"]) {
		const face = section === "face";
		for (const status of [500, 409]) {
			test(`${section} keeps a ${status} until the last edit is undone (${language})`, async ({
				page,
				installation: { api },
			}) => {
				await setUiLanguage(page, language);
				const path = `/api/settings/${section}`;
				// Let the other device's change surface only in the save response.
				await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
				await page.goto(`/settings?section=${face ? "face" : "regionTitle"}`);
				const panel = page.getByRole("region", { name: face ? t.face : t.regionTitle });
				const button = (name: string) => panel.getByRole("button", { name, exact: true });
				const field = panel.getByLabel(face ? t.suggestThreshold : t.region);
				const alert = panel.getByRole("alert");
				const conflict = status === 409;
				const message = conflict ? t.settingsChanged : t.failed;
				const edited = face ? "0.4" : "US";
				const original = face ? "0.363" : "TW";
				const updated = face ? "0.35" : "JP";
				await replace(field, edited);
				const other = panel.getByLabel(face ? t.strongThreshold : t.showLocalNumbers);
				if (face) await replace(other, "0.6");
				else await other.press("Space");

				if (conflict) {
					const stored = face
						? { suggestThreshold: Number(updated), strongThreshold: 0.5 }
						: { defaultRegion: updated, language: "zh-TW", showLocalNumbers: false };
					expect((await api.put(path, { data: { ...stored, base: null } })).ok()).toBeTruthy();
				} else {
					await page.route(`**${path}`, (route) =>
						route.fulfill({ status, json: { error: { code: "internal", message: "Failed" } } }),
					);
				}
				const reply = page.waitForResponse(
					(r) => r.url().endsWith(path) && r.request().method() === "PUT",
				);
				await button(t.save).press("Enter");
				expect((await reply).status()).toBe(status);
				await expect(alert).toContainText(message);

				if (face) await replace(other, "0.5");
				else await other.press("Space");
				await expect(field).toHaveValue(edited);
				await expect(alert).toContainText(message);
				await expect(button(conflict ? t.applyMyLimits : t.save)).toBeEnabled();
				if (conflict) await expect(button(t.useSavedLimits)).toBeVisible();

				await replace(field, conflict ? updated : original);
				await expect(alert).toHaveCount(0);
				await expect(button(t.useSavedLimits)).toHaveCount(0);
				await expect(button(t.applyMyLimits)).toHaveCount(0);
				await expect(button(t.save)).toBeDisabled();

				// A fresh edit must not reveal a merely hidden error.
				await replace(field, edited);
				await expect(button(t.save)).toBeEnabled();
				await expect(alert).toHaveCount(0);
			});
		}
	}
}
