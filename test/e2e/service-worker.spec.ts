import { expect, test } from "./support/fixtures.ts";

test("the default context keeps POST requests visible to page.route after load", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/", { waitUntil: "load" });
	await expect(page.getByRole("main")).toBeVisible();
	// Registration starts on load. Give it time to appear even if activation is still pending.
	await page.waitForTimeout(250);
	const state = await page.evaluate(async () => ({
		registrations: (await navigator.serviceWorker.getRegistrations()).length,
		controlled: navigator.serviceWorker.controller !== null,
	}));
	expect(state).toEqual({ registrations: 0, controlled: false });

	const path = "/api/sessions/revoke-others";
	let method: string | undefined;
	await page.route(path, (route) => {
		method = route.request().method();
		return route.fulfill({ status: 204 });
	});
	const status = await page.evaluate(
		(url) => fetch(url, { method: "POST" }).then((response) => response.status),
		path,
	);
	expect(method).toBe("POST");
	expect(status).toBe(204);
});
