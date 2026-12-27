import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("MYNETWORK_REQUIRE_SUPABASE", () => {
	const settings = {
		MYNETWORK_TEST_SUPABASE_URL: "http://127.0.0.1:55921",
		MYNETWORK_TEST_SUPABASE_SERVICE_KEY: "local-test-key",
		MYNETWORK_TEST_SUPABASE_DB_URL: "postgres://127.0.0.1:55922/postgres",
	};

	beforeEach(() => {
		vi.resetModules();
		vi.stubEnv("MYNETWORK_REQUIRE_SUPABASE", "1");
		for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each(Object.keys(settings))("fails at import when %s is missing", async (name) => {
		vi.stubEnv(name, undefined);
		await expect(import("../helpers/supabase.ts")).rejects.toThrow(name);
	});

	it("treats a blank service key as missing", async () => {
		vi.stubEnv("MYNETWORK_TEST_SUPABASE_SERVICE_KEY", "  ");
		await expect(import("../helpers/supabase.ts")).rejects.toThrow(
			"MYNETWORK_TEST_SUPABASE_SERVICE_KEY",
		);
	});

	it("accepts a complete project", async () => {
		const { TEST_SUPABASE } = await import("../helpers/supabase.ts");
		expect(TEST_SUPABASE).toEqual({
			url: settings.MYNETWORK_TEST_SUPABASE_URL,
			serviceKey: settings.MYNETWORK_TEST_SUPABASE_SERVICE_KEY,
			dbUrl: settings.MYNETWORK_TEST_SUPABASE_DB_URL,
		});
	});

	it("still allows Storage and Auth alone when optional", async () => {
		vi.stubEnv("MYNETWORK_REQUIRE_SUPABASE", undefined);
		vi.stubEnv("MYNETWORK_TEST_SUPABASE_DB_URL", undefined);
		const { TEST_SUPABASE } = await import("../helpers/supabase.ts");
		expect(TEST_SUPABASE?.dbUrl).toBeNull();
	});

	it("still skips an optional project without credentials", async () => {
		vi.stubEnv("MYNETWORK_REQUIRE_SUPABASE", "0");
		vi.stubEnv("MYNETWORK_TEST_SUPABASE_SERVICE_KEY", undefined);
		const { TEST_SUPABASE } = await import("../helpers/supabase.ts");
		expect(TEST_SUPABASE).toBeNull();
	});
});
