import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";

const firstTagId = "019b0000-0000-7000-8000-000000000001";
const secondTagId = "019b0000-0000-7000-8000-000000000002";

const forms = [
	{
		path: "/api/settings/preferences",
		reason: "preferences_changed",
		bad: { defaultRegion: "XX" },
		base: { language: "zh-TW", defaultRegion: "TW", showLocalNumbers: false },
		changes: [{ language: "en" }, { defaultRegion: "US" }, { showLocalNumbers: true }],
	},
	{
		path: "/api/settings/ai",
		reason: "ai_changed",
		bad: { baseUrl: "file:///invalid" },
		base: { provider: "openai", model: "old", baseUrl: null },
		changes: [{ provider: "gemini" }, { model: "new" }, { baseUrl: "https://example.org" }],
	},
	{
		path: "/api/settings/ai/limits",
		reason: "limits_changed",
		bad: { warningPercent: 101 },
		base: { monthlyCalls: null, monthlyTokens: null, warningPercent: 80 },
		changes: [{ monthlyCalls: 0 }, { monthlyTokens: 100 }, { warningPercent: 90 }],
	},
	{
		path: "/api/settings/face",
		reason: "face_changed",
		bad: { suggestThreshold: 0.9 },
		base: { suggestThreshold: 0.35, strongThreshold: 0.5 },
		changes: [{ suggestThreshold: 0.4 }, { strongThreshold: 0.6 }],
	},
	{
		path: "/api/google/options",
		reason: "google_options_changed",
		bad: { tagIds: [] },
		base: { tagIds: null, daily: false },
		changes: [{ tagIds: [firstTagId, secondTagId] }, { daily: true }],
	},
];

describe.each(forms)("PUT $path", ({ path, reason, base, changes, bad }) => {
	let runtime: TestRuntime;
	let first: TestClient;
	let second: TestClient;
	const put = (client: TestClient, values: object, original?: unknown) =>
		client.request(path, {
			method: "PUT",
			body: JSON.stringify({
				...values,
				...(reason === "ai_changed" && { apiKey: original === null ? "private-key" : null }),
				base: original,
			}),
		});
	beforeEach(async () => {
		runtime = await createTestRuntime();
		first = await signedInApp(runtime);
		second = await signedInApp(runtime);
		expect((await put(first, base, null)).status).toBe(200);
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("publishes exactly one system event after a successful save", async () => {
		const events: unknown[] = [];
		const unsubscribe = runtime.ctx.events.subscribe((event) => events.push(event));
		const response = await put(first, { ...base, ...changes[0] }, base);
		unsubscribe();
		expect(response.status).toBe(200);
		expect(events).toEqual([{ type: "system" }]);
	});

	if (path === "/api/google/options") {
		it("accepts a base with the saved tags in another order", async () => {
			const stored = { tagIds: [firstTagId, secondTagId], daily: false };
			expect((await put(first, stored, base)).status).toBe(200);
			const reordered = { ...stored, tagIds: [secondTagId, firstTagId] };
			const updated = { ...reordered, daily: true };
			const response = await put(second, updated, reordered);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(updated);
		});
	}

	it("rejects a stale second client on every field without a write or event", async () => {
		const rows = () => runtime.ctx.db.selectFrom("setting").selectAll().orderBy("key").execute();
		for (const [i, change] of changes.entries()) {
			const stored = { ...base, ...change };
			expect((await put(first, stored, base)).status).toBe(200);
			const before = await rows();
			const events: unknown[] = [];
			const unsubscribe = runtime.ctx.events.subscribe((event) => events.push(event));
			const response = await put(second, { ...base, ...changes[(i + 1) % changes.length] }, base);
			unsubscribe();
			expect(response.status).toBe(409);
			const result = await response.json();
			expect(result).toEqual({
				error: { code: "conflict", message: expect.any(String), details: { reason, stored } },
			});
			expect(await rows()).toEqual(before);
			expect(events).toEqual([]);
			expect((await put(second, base, stored)).status).toBe(200);
		}
	});

	it("requires a complete base or explicit null", async () => {
		for (const invalid of [
			undefined,
			{},
			changes[0],
			false,
			{ ...base, ...bad },
			{ ...base, apiKey: "secret" },
		]) {
			expect((await put(second, base, invalid)).status).toBe(400);
		}
		const updated = { ...base, ...changes[0] };
		expect((await put(second, updated, null)).status).toBe(200);
		expect((await put(first, base, updated)).status).toBe(200);
	});

	it("allows only one concurrent edit from the same base", async () => {
		const values = changes.map((change) => ({ ...base, ...change }));
		const results = await Promise.all([
			put(first, { ...base, ...changes[0] }, base),
			put(second, { ...base, ...changes[1] }, base),
		]);
		expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
		const winner = values[results.findIndex((response) => response.ok)];
		const loser = results[0].ok ? results[1] : results[0];
		expect(await loser.json()).toMatchObject({ error: { details: { reason, stored: winner } } });
		expect((await put(first, base, winner)).status).toBe(200);
	});
});
