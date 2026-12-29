import type { APIRequestContext, Page } from "@playwright/test";
import { cardDetailSchema, cardSummarySchema, dashboardSchema } from "../../../src/shared/api.ts";
import type { PersonEdit } from "../../../src/shared/edit.ts";
import { emptyExtraction } from "../../../src/shared/extraction.ts";
import { organizationDetailSchema, personDetailSchema } from "../../../src/shared/model.ts";
import { renderTestCard } from "../../helpers/images.ts";
import { contact, identity, person } from "../../helpers/people.ts";
import { expect, type Installation } from "./fixtures.ts";
import { uncertainName } from "./review.ts";

/** Synthetic data for the accessibility probes: every name and address is made up. */

export async function addPerson(api: APIRequestContext, edit: PersonEdit) {
	const response = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
	expect(response.status(), await response.text()).toBe(201);
	return personDetailSchema.parse(await response.json());
}

export async function dashboard(api: APIRequestContext) {
	return dashboardSchema.parse(await (await api.get("/api/dashboard")).json());
}

export async function addOrganization(api: APIRequestContext, local: string, latin = "") {
	const response = await api.post("/api/organizations", {
		data: { name: { local, latin }, kind: "company", note: "", website: "", baseUpdatedAt: null },
	});
	expect(response.ok(), await response.text()).toBe(true);
	return organizationDetailSchema.parse(await response.json());
}

/** Uploads a card whose reading finishes as an unconfirmed draft. */
export async function draftCard({ api, mock }: Installation, local = "測試草稿丁") {
	const extraction = emptyExtraction();
	extraction.person.name.local = local;
	extraction.person.name.latin = "Test Draft";
	extraction.sharedContacts.push(contact("email", "draft@example.test"));
	extraction.uncertain = [{ path: "person.name.local", reason: "字跡模糊" }];
	mock.control.enqueue({ value: extraction });
	const upload = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "card.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: [local, "Test Draft"] }),
			},
		},
	});
	expect(upload.ok(), await upload.text()).toBe(true);
	const { id } = cardSummarySchema.parse(await upload.json());
	// The reading is a background job. On a busy machine it can outlast the default wait.
	await expect
		.poll(
			async () =>
				cardDetailSchema.parse(await (await api.get(`/api/cards/${id}`)).json()).extractionStatus,
			{ timeout: 30_000 },
		)
		.toBe("done");
	return id;
}

export interface Seeded {
	readonly alpha: string;
	readonly beta: string;
	readonly long: string;
	readonly uncertain: string;
	readonly organization: string;
	readonly draft: string;
}

/** People, an organization, a duplicate pair, an uncertain field, a tag and a draft card. */
export async function seed(installation: Installation): Promise<Seeded> {
	const { api, mock } = installation;
	const { today } = await dashboard(api);
	const organization = await addOrganization(api, "測試光電股份有限公司", "Test Photonics Co.");
	const shared = [contact("email", "pair@example.test")];
	const alpha = await addPerson(
		api,
		person(
			{ local: "測試甲", latin: "Test Alpha" },
			{
				contacts: [...shared, contact("phone", "0223456789")],
				identities: [
					identity({ local: "測試光電股份有限公司", latin: "Test Photonics Co." }, [
						{ local: "研發處經理", latin: "R&D Manager" },
					]),
				],
				nextFollowupDate: today,
				nextFollowupNote: "確認研討會日期",
			},
		),
	);
	const beta = await addPerson(
		api,
		person({ local: "測試乙", latin: "Test Beta" }, { contacts: shared }),
	);
	const long = await addPerson(
		api,
		person(
			{
				local: "測試非常非常長的姓名用來檢查截斷顯示是否完整",
				latin: "Test Person With A Very Long Romanized Name For Truncation Checks",
			},
			{
				identities: [
					identity({ local: "測試國際股份有限公司研究發展中心第一事業部" }, [
						{ local: "資深首席研究員兼專案負責人" },
					]),
				],
			},
		),
	);
	const tagged = await api.post("/api/tags/bulk", {
		data: { personIds: [alpha.id], tag: { name: "光電產業", category: "industry" }, action: "add" },
	});
	expect(tagged.ok(), await tagged.text()).toBe(true);
	expect((await api.post("/api/people/duplicates/scan")).status()).toBe(202);
	await expect.poll(async () => (await dashboard(api)).review.byKind.duplicate_person).toBe(1);
	const uncertain = await uncertainName(installation, { local: "測式丙" });
	mock.control.enqueue({ value: { tags: [{ category: "function", name: "研發" }] } });
	const suggested = await api.post(`/api/people/${alpha.id}/tag-suggestions`);
	expect(suggested.ok(), await suggested.text()).toBe(true);
	const draft = await draftCard(installation);
	return {
		alpha: alpha.id,
		beta: beta.id,
		long: long.id,
		uncertain,
		organization: organization.id,
		draft,
	};
}

/** Waits until no loading spinner is on screen (best effort; some spinners belong to jobs). */
export async function settle(page: Page): Promise<void> {
	await page.waitForLoadState("domcontentloaded");
	// Spinners and loading skeletons (the only users of animate-pulse) go away once data is in.
	const loading = page.locator(
		'output[aria-label="載入中…"], output[aria-label="Loading…"], .animate-pulse',
	);
	await expect(loading)
		.toHaveCount(0, { timeout: 8000 })
		.catch(() => undefined);
	// Let entrance animations (such as a Review question sliding in) finish before measuring. A
	// question can mount just after the skeleton goes, so the check must hold twice in a row.
	for (let round = 0; round < 2; round++) {
		await page.waitForTimeout(150);
		await page
			.waitForFunction(
				() =>
					document
						.getAnimations()
						.every(
							(animation) =>
								animation.playState !== "running" ||
								animation.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY,
						),
				undefined,
				{ timeout: 3000 },
			)
			.catch(() => undefined);
	}
	await page.waitForTimeout(250);
}

/** Leave one capture paused for the owner to retry or discard. */
export async function pausedUpload(page: Page, en: boolean) {
	await page.route(
		"**/api/cards",
		(route) =>
			route.fulfill({
				status: 415,
				json: { error: { code: "unsupported_media", message: "Image rejected" } },
			}),
		{ times: 1 },
	);
	await page.goto("/capture");
	await page.locator("input[capture]").setInputFiles({
		name: "retry.jpg",
		mimeType: "image/jpeg",
		buffer: await renderTestCard(),
	});
	for (const name of en ? ["Next", "Skip", "Skip", "Save"] : ["下一步", "略過", "略過", "儲存"])
		await page.getByRole("button", { name, exact: true }).press("Enter");
	const retry = page.getByRole("button", { name: en ? "Retry" : "重試", exact: true });
	await expect(retry).toBeVisible();
	return retry;
}
