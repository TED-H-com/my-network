import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { createApiToken } from "../../auth/tokens.ts";

const path = "/api/settings/followup-signatures";
let runtime: TestRuntime;
let client: TestClient;
beforeEach(async () => {
	runtime = await createTestRuntime();
	client = await signedInApp(runtime);
});
afterEach(async () => {
	await runtime?.dispose();
});
const post = (text: string) =>
	client.request(path, { method: "POST", body: JSON.stringify({ text }) });
const get = async () => (await client.request(path)).json();

it("keeps five trimmed signatures, promotes repeats and clears the list", async () => {
	expect(await get()).toEqual({ signatures: [] });
	for (const text of ["A", "B", "C", "D", "E"]) expect((await post(text)).status).toBe(200);
	expect(await get()).toEqual({ signatures: ["E", "D", "C", "B", "A"] });
	expect(await (await post(" F\n")).json()).toEqual({ signatures: ["F", "E", "D", "C", "B"] });
	await post("  C  ");
	expect(await get()).toEqual({ signatures: ["C", "F", "E", "D", "B"] });
	expect(await (await client.request(path, { method: "DELETE" })).json()).toEqual({
		signatures: [],
	});
	expect(await get()).toEqual({ signatures: [] });
});
it("accepts 1,000 UTF-16 units and rejects 1,001 or empty without saving", async () => {
	const text = "🪪".repeat(500);
	expect((await post(` ${text} `)).status).toBe(200);
	for (const input of [`${text}x`, " \t\n"]) {
		const response = await post(input);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { code: "bad_request" } });
	}
	expect(await get()).toEqual({ signatures: [text] });
});
it("refuses unknown fields and never answers more than five stored signatures", async () => {
	const extra = await client.request(path, {
		method: "POST",
		body: JSON.stringify({ text: "A", note: "x" }),
	});
	expect(extra.status).toBe(400);
	expect(await extra.json()).toMatchObject({ error: { code: "bad_request" } });
	expect(await get()).toEqual({ signatures: [] });
	// A list over the bound can only come from outside the writer (an edited database or backup);
	// like every other setting that no longer validates, it reads as the default.
	const { db, now } = runtime.ctx;
	await db
		.insertInto("setting")
		.values({
			key: "followupSignatures",
			value_json: JSON.stringify({ signatures: ["1", "2", "3", "4", "5", "6"] }),
			updated_at: now().toISOString(),
		})
		.execute();
	expect(await get()).toEqual({ signatures: [] });
	expect(await (await post("7")).json()).toEqual({ signatures: ["7"] });
});
it.each(["read", "write"] as const)(
	"allows a %s token to read only and rejects anonymous access",
	async (scope) => {
		const { db, now } = runtime.ctx;
		const { token } = await createApiToken(db, now().toISOString(), { scope, name: scope });
		const headers = { Authorization: `Bearer ${token}` };
		await post("署名");
		expect(await (await client.anonymous(path, { headers })).json()).toEqual({
			signatures: ["署名"],
		});
		for (const method of ["GET", "POST", "DELETE"]) {
			const init =
				method === "POST" ? { method, body: JSON.stringify({ text: "other" }) } : { method };
			expect((await client.anonymous(path, init)).status).toBe(401);
			if (method !== "GET") {
				const response = await client.anonymous(path, { ...init, headers });
				expect(response.status).toBe(403);
				expect(await response.json()).toMatchObject({
					error: { details: { reason: scope === "read" ? "read_only_token" : "session_required" } },
				});
			}
		}
		expect(await get()).toEqual({ signatures: ["署名"] });
	},
);
