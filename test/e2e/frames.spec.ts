import { expect, test } from "./support/fixtures.ts";
import { frameLimit } from "./support/frames.ts";

test("the frame limit is optional and accepts only positive browser timer delays", () => {
	expect(frameLimit(undefined)).toBeUndefined();
	expect(frameLimit("")).toBeUndefined();
	expect(frameLimit("1")).toBe(1);
	expect(frameLimit("100")).toBe(100);
	expect(frameLimit("2147483647")).toBe(2_147_483_647);
	for (const value of ["0", "-1", " ", "1.5", "1e2", "100ms", "2147483648"]) {
		expect(() => frameLimit(value)).toThrow(/MYNETWORK_E2E_HOLD_FRAMES.*positive integer/);
	}
});

// Record the timer delay and focus release in the very first script, even in a popup.
// Only a held frame can run in the focusin microtask before the browser paints.
const probe = `<input><script>
	let ran = false;
	let delay;
	const schedule = window.setTimeout;
	window.setTimeout = (callback, ms) => {
		delay = ms;
		return schedule(callback, ms);
	};
	requestAnimationFrame(() => { ran = true; });
	window.setTimeout = schedule;
	document.querySelector("input").focus();
	queueMicrotask(() => { document.title = ran ? "held " + delay : "native"; });
</script>`;

for (const manualFrames of [false, true]) {
	test.describe(manualFrames ? "manual frames" : "suite frames", () => {
		if (manualFrames) test.use({ manualFrames });

		test("pages, tabs and popups use the chosen timing on first navigation", async ({
			page,
			context,
		}) => {
			const ms = process.env.MYNETWORK_E2E_HOLD_FRAMES;
			const expected = !manualFrames && ms ? `held ${Number(ms)}` : "native";
			await context.route("**/frames", (route) =>
				route.fulfill({ contentType: "text/html", body: probe }),
			);
			await page.goto("/frames");
			await expect(page).toHaveTitle(expected);
			const tab = await context.newPage();
			await tab.goto("/frames");
			await expect(tab).toHaveTitle(expected);
			const popup = page.waitForEvent("popup");
			await page.evaluate(() => {
				window.open("/frames");
			});
			await expect(await popup).toHaveTitle(expected);
		});
	});
}
