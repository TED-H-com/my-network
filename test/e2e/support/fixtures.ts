import { type APIRequestContext, test as base, expect } from "@playwright/test";
import { frameLimit, holdFrames } from "./frames.ts";
import { type E2EServer, startE2EServer } from "./server.ts";

const frameDelay = frameLimit(process.env.MYNETWORK_E2E_HOLD_FRAMES);

/** The owner's passphrase in every end-to-end installation. */
export const PASSPHRASE = "我的通行密語 correct horse";

export interface Installation extends E2EServer {
	/** The API as the signed-in owner (session cookie + same-origin header), to arrange data. */
	readonly api: APIRequestContext;
}

interface Fixtures {
	manualFrames: boolean;
	google: boolean;
	serverEnv: Record<string, string>;
	/** A fresh server of its own for this test, not yet set up. The page's base URL points at it. */
	server: E2EServer;
	/** The same server after the first-run setup, with the page signed in as the owner. */
	installation: Installation;
}

export const test = base.extend<Fixtures>({
	manualFrames: [false, { option: true }],
	// Install before even the first navigation of a popup, as well as page and context.newPage().
	context: async ({ context, manualFrames }, use) => {
		if (!manualFrames && frameDelay !== undefined) await holdFrames(context, frameDelay);
		await use(context);
	},
	google: [false, { option: true }],
	serverEnv: [{}, { option: true }],
	// Every test fails on a script error the page did not catch, or on anything the Content Security
	// Policy refused: either means a screen is broken for the owner even if the test's steps passed.
	page: async ({ page }, use) => {
		const problems: string[] = [];
		page.on("pageerror", (error) => problems.push(`uncaught: ${error.message}`));
		page.on("console", (message) => {
			const text = message.text();
			if (message.type() === "error" && /Content Security Policy|Refused to/i.test(text)) {
				problems.push(`policy: ${text}`);
			}
		});
		await use(page);
		expect(problems, "errors in the page").toEqual([]);
	},
	server: async ({ browserName: _browser, google, serverEnv }, use, testInfo) => {
		const server = await startE2EServer({
			google,
			env: serverEnv,
		});
		try {
			await use(server);
		} finally {
			if (testInfo.status !== testInfo.expectedStatus) {
				await testInfo.attach("server-output", {
					body: server.output(),
					contentType: "text/plain",
				});
			}
			await server.stop();
		}
	},
	baseURL: async ({ server }, use) => {
		await use(server.url);
	},
	installation: async ({ server, context, playwright }, use) => {
		const api = await playwright.request.newContext({
			baseURL: server.url,
			extraHTTPHeaders: { Origin: server.url },
		});
		const setup = await api.post("/api/setup", {
			data: { code: server.setupCode, passphrase: PASSPHRASE },
		});
		expect(setup.status(), await setup.text()).toBe(200);
		await context.addCookies((await api.storageState()).cookies);
		try {
			await use({ ...server, api });
		} finally {
			await api.dispose();
		}
	},
});

export { expect };
