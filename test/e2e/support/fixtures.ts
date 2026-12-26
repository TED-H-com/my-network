import { type APIRequestContext, test as base, expect } from "@playwright/test";
import { type E2EServer, startE2EServer } from "./server.ts";

/** The owner's passphrase in every end-to-end installation. */
export const PASSPHRASE = "我的通行密語 correct horse";

export interface Installation extends E2EServer {
	/** The API as the signed-in owner (session cookie + same-origin header), to arrange data. */
	readonly api: APIRequestContext;
}

interface Fixtures {
	/** A fresh server of its own for this test, not yet set up. The page's base URL points at it. */
	server: E2EServer;
	/** The same server after the first-run setup, with the page signed in as the owner. */
	installation: Installation;
}

export const test = base.extend<Fixtures>({
	server: async ({ browserName: _browser }, use, testInfo) => {
		const server = await startE2EServer();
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
