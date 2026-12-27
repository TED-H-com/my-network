import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { refreshGoogle } from "./oauth.ts";

const google = googleFixture();
const post = { method: "POST" };

it("requires client credentials on first use and a disconnect before reconnecting", async () => {
	const { client, connect, ctx } = google();
	const start = () => client.request("/api/google/start", { ...post, body: "null" });
	const missing = await start();
	expect(missing.status).toBe(400);
	expect(await missing.json()).toMatchObject({ error: { code: "bad_request" } });
	await connect();
	const auth = await readSetting(ctx.db, "googleAuth");
	const connected = await start();
	expect(connected.status).toBe(409);
	expect(await connected.json()).toMatchObject({ error: { code: "conflict" } });
	expect(await readSetting(ctx.db, "googleAuth")).toEqual(auth);
});

it("consumes a cancelled authorization without exchanging a code", async () => {
	const { client, authorization, control } = google();
	const approved = await authorization();
	const cancelled = new URL(approved);
	cancelled.searchParams.delete("code");
	cancelled.searchParams.set("error", "access_denied");
	const response = await client.request(cancelled.pathname + cancelled.search);
	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({
		error: { code: "bad_request", message: "Google authorization cancelled or already used." },
	});
	expect((await client.request(approved.pathname + approved.search)).status).toBe(400);
	expect(control.requests.filter((r) => r.path === "/token")).toEqual([]);
});

it("requires reconnection when stored client credentials are missing", async () => {
	const { ctx, connect, control } = google();
	await connect();
	const auth = await readSetting(ctx.db, "googleAuth");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", {
		...auth,
		clientEncrypted: null,
	});
	const count = control.requests.length;
	await expect(refreshGoogle(ctx)).rejects.toMatchObject({ code: "not_configured" });
	expect(control.requests).toHaveLength(count);
});

it("disconnects a pending authorization and disables daily sends without revocation", async () => {
	const { client, authorization, ctx, control } = google();
	const callback = await authorization();
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
		tagIds: null,
		daily: true,
	});
	const response = await client.request("/api/google/disconnect", post);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ revoked: true });
	expect(await readSetting(ctx.db, "googleOptions")).toEqual({ tagIds: null, daily: false });
	expect((await client.request(callback.pathname + callback.search)).status).toBe(400);
	expect(control.requests.map((r) => r.path)).toEqual(["/o/oauth2/v2/auth"]);
});
