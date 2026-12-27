import type { Page } from "@playwright/test";
import { personDetailSchema, tagSchema } from "../../src/shared/model.ts";
import { person } from "../helpers/people.ts";
import { expect, PASSPHRASE, test } from "./support/fixtures.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function openTags(page: Page) {
	await Promise.all([
		page.waitForRequest("**/api/events"),
		page.waitForResponse("**/api/dashboard"),
		page.waitForResponse("**/api/tags/suggestions"),
		page.goto("/tags"),
	]);
}

test("Tags reads again when a live change overtakes the first response", async ({
	page,
	installation: { api },
}) => {
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let reads = 0;
	let captured = false;
	await page.route("**/api/tags", async (route) => {
		if (++reads > 1) return route.continue();
		const response = await route.fetch();
		captured = true;
		await held;
		await route.fulfill({ response });
	});
	try {
		await openTags(page);
		await expect.poll(() => captured).toBe(true);
		// A sibling query tells us the event reached the cache while Tags was still pending.
		const refresh = page.waitForResponse("**/api/dashboard");
		expect(
			(await api.post("/api/tags", { data: { name: "Remote", category: "custom" } })).ok(),
		).toBeTruthy();
		await refresh;
		expect(reads).toBe(1);
	} finally {
		release();
	}
	await expect(button(page, "編輯「Remote」")).toBeVisible();
	expect(reads).toBe(2);
});

test("one bulk tag on 30 contacts bounds GETs for each open list", async ({
	page,
	installation: { api },
}) => {
	const personIds: string[] = [];
	for (let i = 0; i < 30; i++) {
		const edit = person({ local: `林${i}`, latin: `Person ${i}` });
		const response = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
		expect(response.status()).toBe(201);
		personIds.push(personDetailSchema.parse(await response.json()).id);
	}
	await Promise.all([page.waitForResponse("**/api/tags"), openTags(page)]);
	const counts = new Map<string, number>();
	page.on("request", (request) => {
		if (request.method() !== "GET") return;
		const path = new URL(request.url()).pathname;
		counts.set(path, (counts.get(path) ?? 0) + 1);
	});
	const result = await api.post("/api/tags/bulk", {
		data: { personIds, tag: { name: "Batch", category: "custom" }, action: "add" },
	});
	expect((await result.json()).changed).toHaveLength(30);
	await expect(button(page, "編輯「Batch」")).toBeVisible();
	// Include late requests even if the first response already showed the new tag.
	await page.waitForTimeout(500);
	for (const path of ["/api/dashboard", "/api/tags", "/api/tags/suggestions"]) {
		expect(counts.get(path), path).toBeGreaterThanOrEqual(1);
		expect(counts.get(path), path).toBeLessThanOrEqual(2);
	}
});

test("the first stream after sign-in shows a missed rename beside the draft", async ({
	page,
	context,
	installation: { api },
}) => {
	const tag = tagSchema.parse(
		await (
			await api.post("/api/tags", {
				data: { name: "Before", category: "custom" },
			})
		).json(),
	);
	const other = await context.newPage();
	await other.goto("/people/new");
	await other
		.getByRole("group", { name: "姓名", exact: true })
		.getByLabel("中文／原文")
		.fill("Other");
	await openTags(page);
	await button(page, "編輯「Before」").click();
	const name = page.getByLabel("標籤名稱");
	await name.fill("Local edit");

	// Expire from another tab so no local mutation invalidates the Tags cache.
	await context.clearCookies();
	await button(other, "儲存").click();
	await expect(page.getByRole("heading", { level: 1, name: "登入" })).toBeVisible();
	expect(
		(
			await api.put(`/api/tags/${tag.id}`, {
				data: { base: tag, name: "After", category: "custom" },
			})
		).ok(),
	).toBeTruthy();
	await page
		.getByRole("main")
		.getByLabel(/^通行密語/)
		.fill(PASSPHRASE);
	await button(page, "登入").click();
	await expect(name).toHaveValue("Local edit");
	await expect(page.getByRole("alert")).toContainText("「After」");
	await expect(button(page, "編輯「After」")).toBeVisible();
});
