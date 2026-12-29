import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import {
	defaultRegion,
	getAiSettingsView,
	readSetting,
	resolveLlmSettings,
	saveAiSettings,
	writeSetting,
} from "./settings.ts";

describe("settings", () => {
	let runtime: TestRuntime;
	beforeEach(async () => {
		runtime = await createTestRuntime();
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("reads complete defaults before anything is saved", async () => {
		const { ctx } = runtime;
		expect(await readSetting(ctx.db, "preferences")).toEqual({
			defaultRegion: "TW",
			showLocalNumbers: false,
			language: "zh-TW",
		});
		expect(await defaultRegion(ctx.db)).toBe("TW");
		expect(await resolveLlmSettings(ctx)).toBeNull();
		expect(await getAiSettingsView(ctx)).toEqual({
			provider: null,
			model: "",
			baseUrl: null,
			hasApiKey: false,
			fromEnvironment: false,
		});
	});

	it("falls back to defaults when a stored value no longer validates", async () => {
		const { ctx } = runtime;
		await ctx.db
			.insertInto("setting")
			.values({
				key: "preferences",
				value_json: '{"defaultRegion":"Mars"}',
				updated_at: "2026-12-26T00:00:00.000Z",
			})
			.execute();
		expect(await defaultRegion(ctx.db)).toBe("TW");
		await writeSetting(ctx.db, "2026-12-26T00:00:01.000Z", "preferences", {
			defaultRegion: "JP",
			showLocalNumbers: false,
			language: "en",
		});
		expect(await defaultRegion(ctx.db)).toBe("JP");
	});

	it("stores the provider key encrypted and never shows it again", async () => {
		const { ctx } = runtime;
		const view = await saveAiSettings(ctx, {
			provider: "gemini",
			model: "gemini-test",
			baseUrl: null,
			apiKey: "  sk-test-0123456789  ",
		});
		expect(view).toEqual({
			provider: "gemini",
			model: "gemini-test",
			baseUrl: null,
			hasApiKey: true,
			fromEnvironment: false,
		});
		const row = await ctx.db
			.selectFrom("setting")
			.select("value_json")
			.where("key", "=", "ai")
			.executeTakeFirstOrThrow();
		expect(row.value_json).not.toContain("sk-test-0123456789");
		expect(await resolveLlmSettings(ctx)).toMatchObject({
			provider: "gemini",
			apiKey: "sk-test-0123456789",
		});

		// Null keeps the key; switching provider drops it so it is never sent elsewhere.
		await saveAiSettings(ctx, {
			provider: "gemini",
			model: "gemini-other",
			baseUrl: null,
			apiKey: null,
		});
		expect((await resolveLlmSettings(ctx))?.apiKey).toBe("sk-test-0123456789");
		await saveAiSettings(ctx, {
			provider: "openai-compatible",
			model: "local-model",
			baseUrl: "http://127.0.0.1:11434/v1/",
			apiKey: null,
		});
		expect(await resolveLlmSettings(ctx)).toMatchObject({
			provider: "openai-compatible",
			apiKey: "",
			baseUrl: "http://127.0.0.1:11434/v1",
		});
	});

	it.each([
		["https://Host.test/Team", "HTTPS://HOST.TEST/Team///", null, "original"],
		["https://host.test/Team", "https://host.test/team", null, ""],
		["https://host.test", "http://host.test", null, ""],
		["https://host.test", "https://other.test", null, ""],
		["https://host.test", "https://other.test", "replacement", "replacement"],
		[null, "https://host.test", null, ""],
		["https://host.test", null, null, ""],
	] as const)(
		"binds the key to the server when changing %s to %s with key %s",
		async (before, baseUrl, apiKey, expected) => {
			const { ctx } = runtime;
			const settings = { provider: "openai", model: "test" } as const;
			await saveAiSettings(ctx, { ...settings, baseUrl: before, apiKey: "original" });
			const view = await saveAiSettings(ctx, { ...settings, baseUrl, apiKey });
			expect(view.hasApiKey).toBe(Boolean(expected));
			expect((await resolveLlmSettings(ctx))?.apiKey).toBe(expected);
		},
	);

	it("lets the environment override stored settings and refuses edits then", async () => {
		const env = await createTestRuntime({
			MYNETWORK_AI_PROVIDER: "anthropic",
			MYNETWORK_AI_MODEL: "claude-test",
			MYNETWORK_AI_API_KEY: "env-key",
		});
		try {
			expect(await getAiSettingsView(env.ctx)).toMatchObject({
				provider: "anthropic",
				hasApiKey: true,
				fromEnvironment: true,
			});
			expect(await resolveLlmSettings(env.ctx)).toMatchObject({
				apiKey: "env-key",
				model: "claude-test",
			});
			await expect(
				saveAiSettings(env.ctx, { provider: "gemini", model: "x", baseUrl: null, apiKey: null }),
			).rejects.toMatchObject({ code: "conflict" });
		} finally {
			await env.dispose();
		}
	});
});
