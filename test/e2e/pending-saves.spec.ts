import type { Locator, Page, Route } from "@playwright/test";
import { emptyRelationship } from "../../src/shared/confirm.ts";
import { personSaveSchema } from "../../src/shared/edit.ts";
import { emptyDraft, emptyExtraction } from "../../src/shared/extraction.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { renderTestCard } from "../helpers/images.ts";
import { wangDaming } from "../helpers/people.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

function pause() {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => {
		resolve = release;
	});
	return { promise, resolve };
}

// Hold the first attempt until we can inspect the form, then fail it and allow a real retry.
async function hold(
	page: Page,
	url: string,
	method = "POST",
	retry?: (route: Route) => Promise<void>,
) {
	const gate = pause();
	const bodies: unknown[] = [];
	await page.route(url, async (route) => {
		const request = route.request();
		if (request.method() !== method) return route.continue();
		bodies.push(request.postDataJSON());
		if (bodies.length > 1) return retry ? retry(route) : route.continue();
		await gate.promise;
		await route.fulfill({ status: 503, json: { error: { code: "busy", message: "Busy" } } });
	});
	return {
		bodies,
		async check(submit: Locator, ...fields: Locator[]) {
			try {
				await expect.poll(() => bodies.length).toBe(1);
				await expect(submit).toBeDisabled();
				for (const field of fields) await expect(field).toBeDisabled();
			} finally {
				gate.resolve();
			}
			await expect(submit).toBeEnabled();
			for (const field of fields) await expect(field).toBeEnabled();
			expect(bodies).toHaveLength(1);
		},
	};
}

test("organization save locks the whole draft and recovers the note after failure", async ({
	page,
	installation: { api },
}) => {
	const person = personDetailSchema.parse(
		await (
			await api.post("/api/people", { data: { baseUpdatedAt: null, edit: wangDaming() } })
		).json(),
	);
	const path = `/organizations/${person.identities[0]?.organization?.id}`;
	await page.goto(path);
	await button(page, "編輯").click();
	const notes = page.getByLabel("備註");
	await notes.fill("First");
	const gate = await hold(page, `**/api${path}`, "PUT");
	const save = button(page, "儲存");
	await save.click();
	await gate.check(save, notes, page.locator("form select"), page.locator("form input").first());
	expect(gate.bodies[0]).toMatchObject({ note: "First" });
	await expect(notes).toHaveValue("First");
	await notes.fill("Retried");
	await save.click();
	await expect(button(page, "編輯")).toBeVisible();
	await expect(page.getByText("Retried", { exact: true })).toBeVisible();
	expect(await (await api.get(`/api${path}`)).json()).toMatchObject({ note: "Retried" });
});

test("double submitting a contact tag sends one request and keeps the draft on failure", async ({
	page,
	installation: { api },
}) => {
	const owner = personDetailSchema.parse(
		await (
			await api.post("/api/people", { data: { baseUpdatedAt: null, edit: wangDaming() } })
		).json(),
	);
	// The existing tag's spelling wins over the spelling typed in the dialog.
	await api.post("/api/tags", { data: { name: "FIRST", category: "custom" } });
	await page.goto(`/people/${owner.id}`);
	await button(page, "加入標籤").click();
	const dialog = page.getByRole("dialog");
	const name = dialog.getByLabel("標籤名稱");
	await name.fill("First");
	const gate = await hold(page, "**/api/tags/bulk");
	const submit = dialog.getByRole("button", { name: "加入標籤", exact: true });
	await submit.dblclick();
	await gate.check(
		submit,
		name,
		dialog.getByRole("combobox").first(),
		dialog.getByRole("combobox").last(),
	);
	await expect(name).toHaveValue("First");
	await submit.click();
	await expect(dialog).toHaveCount(0);
	expect(gate.bodies).toHaveLength(2);
	expect(gate.bodies[0]).toMatchObject({ tag: { name: "First" } });
	await expect(page.getByText("FIRST", { exact: true }).first()).toBeVisible();
	const latest = personDetailSchema.parse(await (await api.get(`/api/people/${owner.id}`)).json());
	expect(latest.tags.map((tag) => tag.name)).toContain("FIRST");
});

async function openCorrection(page: Page, { api, mock }: Installation) {
	const extraction = emptyExtraction();
	extraction.person.name.local = "測式甲";
	extraction.uncertain = [{ path: "person.name.local", reason: "字跡模糊" }];
	mock.control.enqueue({ value: extraction });
	const { id } = await (
		await api.post("/api/cards", {
			multipart: {
				front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
			},
		})
	).json();
	await expect
		.poll(async () => (await (await api.get(`/api/cards/${id}`)).json()).extractionStatus)
		.toBe("done");
	const draft = emptyDraft();
	draft.person.name = extraction.person.name;
	draft.uncertain = extraction.uncertain;
	const { personId } = await (
		await api.post(`/api/cards/${id}/confirm`, {
			data: {
				draft,
				relationship: emptyRelationship(),
				isSelf: false,
				personId: null,
				baseUpdatedAt: null,
				faceIds: [],
			},
		})
	).json();
	await page.goto("/review");
	await page.getByRole("button", { name: "修改內容" }).click();
	return { personId, field: page.getByRole("textbox", { name: /更正後的值/ }) };
}

test("a correction completed after leaving Review links to the updated contact", async ({
	page,
	installation,
}) => {
	const { personId, field } = await openCorrection(page, installation);
	await field.fill("Corrected");
	const gate = pause();
	const stored = pause();
	await page.route(`**/api/people/${personId}`, async (route) => {
		if (route.request().method() !== "PUT") return route.continue();
		const response = await route.fetch();
		expect(response.ok()).toBeTruthy();
		stored.resolve();
		await gate.promise;
		await route.fulfill({ response });
	});
	await button(page, "儲存").click();
	await stored.promise;
	await page.locator('a[href="/people"]:visible').first().click();
	await expect(page).toHaveURL("/people");
	gate.resolve();
	const link = page.getByRole("status").getByRole("link", { name: "查看儲存結果" });
	await expect(link).toHaveAttribute("href", `/people/${personId}`);
	await expect(page).toHaveURL("/people");
	await link.click();
	await expect(page.getByRole("heading", { name: "Corrected" })).toBeVisible();
});

test("Review locks corrections, retries and displays the returned field", async ({
	page,
	installation,
}) => {
	const { api } = installation;
	const { personId, field } = await openCorrection(page, installation);
	await field.fill("First");
	const gate = await hold(page, `**/api/people/${personId}`, "PUT", async (route) => {
		// Make the stored and returned spelling distinct from the submission.
		const input = personSaveSchema.parse(route.request().postDataJSON());
		input.edit.name.local = "Canonical";
		await route.continue({ postData: JSON.stringify(input) });
	});
	const save = button(page, "儲存");
	await save.click();
	await gate.check(save, field, page.locator("form select"));
	await expect(field).toHaveValue("First");
	await save.click();
	await expect(field).toHaveCount(0);
	expect(gate.bodies[1]).toMatchObject({ edit: { name: { local: "First" } } });
	const saved = personDetailSchema.parse(await (await api.get(`/api/people/${personId}`)).json());
	expect(saved.name.local).toBe("Canonical");
	await expect(page.getByText(/更正後的值 · /)).toContainText(saved.name.local);
});

test("a double click creates one contact and a lost response reuses the same key", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/people/new");
	const name = page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");
	await name.fill("New");
	const keys: string[] = [];
	const gate = pause();
	await page.route("**/api/people", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		const input = personSaveSchema.parse(route.request().postDataJSON());
		keys.push(input.clientKey ?? "");
		if (keys.length !== 1) return route.continue();
		await gate.promise;
		const response = await route.fetch();
		expect(response.status()).toBe(201);
		await route.abort("failed");
	});
	const submit = button(page, "儲存");
	await submit.dblclick();
	try {
		await expect.poll(() => keys.length).toBe(1);
		await expect(submit).toBeDisabled();
		await expect(name).toBeDisabled();
	} finally {
		gate.resolve();
	}
	await expect(submit).toBeEnabled();
	await expect(name).toHaveValue("New");
	expect(keys).toHaveLength(1);
	expect(keys[0]).toBeTruthy();
	await submit.click();
	await expect(name).toHaveCount(0);
	expect(keys).toEqual([keys[0], keys[0]]);
	expect(await (await api.get("/api/people")).json()).toMatchObject({ total: 1 });
});

test("editing after a lost reply keeps the draft and links to the saved contact", async ({
	page,
	installation: { api },
}) => {
	await page.goto("/people/new");
	const name = page.getByRole("group", { name: "姓名", exact: true }).getByLabel("中文／原文");
	await name.fill("王大民");
	let savedId: string | undefined;
	await page.route("**/api/people", async (route) => {
		if (route.request().method() !== "POST" || savedId) return route.continue();
		const response = await route.fetch();
		expect(response.status()).toBe(201);
		savedId = personDetailSchema.parse(await response.json()).id;
		await route.abort("failed");
	});
	const submit = button(page, "儲存");
	await submit.click();
	await expect.poll(() => savedId).toBeTruthy();
	await expect(submit).toBeEnabled();
	await name.fill("王大明");
	await submit.click();

	const notice = page.getByRole("alert");
	await expect(notice).toContainText(
		"這位新聯絡人先前已經存過，但內容和目前的表單不同。您輸入的內容仍在這裡。",
	);
	await expect(name).toHaveValue("王大明");
	await expect(name).toBeEditable();
	await expect(submit).toBeEnabled();
	expect(await (await api.get("/api/people")).json()).toMatchObject({
		total: 1,
		items: [{ id: savedId, name: { local: "王大民" } }],
	});
	const link = notice.getByRole("link", { name: "開啟已存的聯絡人" });
	await expect(link).toHaveAttribute("href", `/people/${savedId}`);
	await link.click();
	await expect(page.getByRole("heading", { name: "王大民" })).toBeVisible();
});

test("setup and login lock credentials until a failed submit settles", async ({ page, server }) => {
	await page.goto("/setup");
	const code = page.getByLabel("設定碼");
	const password = page.getByRole("textbox", { name: /^通行密語/ });
	const again = page.getByLabel("再輸入一次通行密語");
	await code.fill(server.setupCode);
	await password.fill(PASSPHRASE);
	await again.fill(PASSPHRASE);
	const finish = page.locator('form button[type="submit"]');
	const setup = await hold(page, "**/api/setup");
	// Both submit events reach React before the next browser task.
	await finish.evaluate((element) => {
		const form = element.closest("form");
		form?.requestSubmit();
		form?.requestSubmit();
	});
	await setup.check(finish, code, password, again);
	await expect(code).toHaveValue(server.setupCode);
	await finish.click();
	await expect(page.getByRole("navigation").first()).toBeVisible();
	await page.context().clearCookies();
	await page.goto("/login");
	await password.fill(PASSPHRASE);
	const signIn = page.locator('form button[type="submit"]');
	const login = await hold(page, "**/api/login");
	await signIn.dblclick();
	await login.check(signIn, password);
	await expect(password).toHaveValue(PASSPHRASE);
});

test.describe("Google connection", () => {
	test.use({ google: true });
	test("locks both fields and keeps them after a failed start", async ({ page, installation }) => {
		await page.goto(`${installation.url}/settings?section=google`);
		const id = page.getByLabel("OAuth 用戶端 ID");
		const secret = page.getByLabel("OAuth 用戶端密鑰");
		await id.fill("browser-client");
		await secret.fill("browser-secret");
		const submit = button(page, "連結 Google");
		const gate = await hold(page, "**/api/google/start");
		await submit.dblclick();
		await gate.check(submit, id, secret);
		await expect(id).toHaveValue("browser-client");
		await expect(secret).toHaveValue("browser-secret");
	});
});

test("outline adjustment locks corner and rotation controls while saving", async ({
	page,
	installation: { api, mock },
}) => {
	mock.control.enqueue({ value: emptyExtraction() });
	const { id } = await (
		await api.post("/api/cards", {
			multipart: {
				front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
			},
		})
	).json();
	await expect
		.poll(async () => (await (await api.get(`/api/cards/${id}`)).json()).extractionStatus)
		.toBe("done");
	await page.goto(`/cards/${id}`);
	await button(page, "調整外框").click();
	const rotate = button(page, "向右旋轉 90 度");
	const corner = button(page, "角點 1");
	await corner.press("Shift+ArrowRight");
	await rotate.click();
	const gate = await hold(page, `**/api/cards/${id}/sides/front/adjust`);
	const submit = button(page, "套用調整");
	await submit.click();
	await gate.check(submit, corner, rotate);
	await expect(page.getByText("順時針 90°")).toBeVisible();
	await submit.click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	expect(gate.bodies[1]).toEqual(gate.bodies[0]);
});

test("a pending reminder cannot be dismissed and retains its note on failure", async ({
	page,
	installation: { api },
}) => {
	const owner = personDetailSchema.parse(
		await (
			await api.post("/api/people", { data: { baseUpdatedAt: null, edit: wangDaming() } })
		).json(),
	);
	await page.goto(`/people/${owner.id}`);
	await button(page, "設定提醒").click();
	const dialog = page.getByRole("dialog");
	const date = dialog.getByLabel("下次聯絡日期");
	const note = dialog.getByLabel("下次聯絡事項");
	await date.fill("2030-01-02");
	await note.fill("寄送樣本");
	const gate = await hold(page, `**/api/people/${owner.id}`, "PUT");
	const submit = dialog.getByRole("button", { name: "儲存", exact: true });
	await submit.click();
	await expect(note).toBeDisabled();
	await page.keyboard.press("Escape");
	await gate.check(submit, date, note);
	await expect(note).toHaveValue("寄送樣本");
	await submit.click();
	await expect(dialog).toHaveCount(0);
	await expect(page.getByText("寄送樣本", { exact: true })).toBeVisible();
});
