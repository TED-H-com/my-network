import { type APIResponse, expect, type Locator, type Page } from "@playwright/test";

// Let the server commit and publish the change. Only the submitting tab's reply is delayed.
export async function holdReply(
	page: Page,
	path: string,
	submit: Locator,
	method = "POST",
	occurrence = 1,
) {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	let stored!: (reply: APIResponse) => void;
	const saved = new Promise<APIResponse>((resolve) => {
		stored = resolve;
	});
	let seen = 0;
	await page.route(`**/api${path}`, async (route) => {
		if (route.request().method() !== method) return route.fallback();
		if (++seen < occurrence) return route.fallback();
		const response = await route.fetch();
		expect(response.ok()).toBeTruthy();
		stored(response);
		await wait;
		await route.fulfill({ response });
	});
	await submit.click();
	return { response: await saved, release };
}
