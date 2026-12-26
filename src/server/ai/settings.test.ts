import { describe, expect, it } from "vitest";
import { AppError } from "../../shared/errors.ts";
import {
	type AdapterNeeds,
	adapterConfig,
	withoutVersionPath,
	withVersionPath,
} from "./settings.ts";
import type { LlmSettings } from "./types.ts";

const HOSTED: AdapterNeeds = { apiKey: true, defaultBaseUrl: "https://api.example.com" };
const SELF_HOSTED: AdapterNeeds = { apiKey: false, defaultBaseUrl: null };

function settings(overrides: Partial<LlmSettings> = {}): LlmSettings {
	return {
		provider: "openai",
		model: "gpt-test",
		apiKey: "sk-test-0123456789",
		baseUrl: null,
		...overrides,
	};
}

function notConfigured(run: () => unknown): AppError {
	try {
		run();
	} catch (error) {
		if (error instanceof AppError && error.code === "not_configured") return error;
		throw error;
	}
	throw new Error("Expected a not_configured error.");
}

describe("adapterConfig", () => {
	it("fills in the documented defaults", () => {
		const config = adapterConfig("openai", settings(), {}, HOSTED);
		expect(config.model).toBe("gpt-test");
		expect(config.apiKey).toBe("sk-test-0123456789");
		expect(config.baseUrl).toBe("https://api.example.com");
		expect(config.policy).toEqual({
			maxRetries: 2,
			timeoutMs: 60_000,
			baseDelayMs: 500,
			maxDelayMs: 8000,
			random: Math.random,
		});
		expect(config.scope).toEqual({
			provider: "openai",
			model: "gpt-test",
			secrets: ["sk-test-0123456789"],
		});
	});

	it("trims model, key and base URL", () => {
		const config = adapterConfig(
			"openai",
			settings({ model: "  gpt-test ", apiKey: " sk-test-0123456789\n", baseUrl: "  " }),
			{},
			HOSTED,
		);
		expect(config.model).toBe("gpt-test");
		expect(config.apiKey).toBe("sk-test-0123456789");
		expect(config.baseUrl).toBe("https://api.example.com");
		expect(config.scope.secrets).toEqual(["sk-test-0123456789"]);
	});

	it("uses the owner's base URL in place of the default, without trailing slashes", () => {
		const config = adapterConfig(
			"openai",
			settings({ baseUrl: " http://127.0.0.1:4010/v1// " }),
			{},
			HOSTED,
		);
		expect(config.baseUrl).toBe("http://127.0.0.1:4010/v1");
	});

	it("takes timeout and retry settings, flooring fractions", () => {
		const config = adapterConfig(
			"openai",
			settings({ timeoutMs: 1500.9, maxRetries: 4.7 }),
			{},
			HOSTED,
		);
		expect(config.policy.timeoutMs).toBe(1500);
		expect(config.policy.maxRetries).toBe(4);
	});

	it("accepts zero retries, and falls back to the defaults for unusable numbers", () => {
		expect(adapterConfig("openai", settings({ maxRetries: 0 }), {}, HOSTED).policy.maxRetries).toBe(
			0,
		);
		for (const unusable of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const config = adapterConfig(
				"openai",
				settings({ maxRetries: unusable, timeoutMs: unusable }),
				{},
				HOSTED,
			);
			expect(config.policy.maxRetries).toBe(2);
			expect(config.policy.timeoutMs).toBe(60_000);
		}
		expect(adapterConfig("openai", settings({ timeoutMs: 0 }), {}, HOSTED).policy.timeoutMs).toBe(
			60_000,
		);
	});

	it("takes the test knobs for backoff", () => {
		const random = () => 0.5;
		const config = adapterConfig("openai", settings(), { retryBaseDelayMs: 0, random }, HOSTED);
		expect(config.policy.baseDelayMs).toBe(0);
		expect(config.policy.random).toBe(random);
		expect(
			adapterConfig("openai", settings(), { retryBaseDelayMs: 25 }, HOSTED).policy.baseDelayMs,
		).toBe(25);
	});

	it("refuses a missing key where one is needed", () => {
		for (const apiKey of ["", "   "]) {
			const error = notConfigured(() => adapterConfig("openai", settings({ apiKey }), {}, HOSTED));
			expect(error.message).toBe("No API key is set for the AI provider.");
			expect(error.details).toEqual({ provider: "openai", missing: "apiKey" });
		}
	});

	it("accepts a missing key where none is needed, and then has no secret to guard", () => {
		const config = adapterConfig(
			"openai-compatible",
			settings({ apiKey: "", baseUrl: "http://localhost:11434" }),
			{},
			SELF_HOSTED,
		);
		expect(config.apiKey).toBe("");
		expect(config.scope.secrets).toEqual([]);
		expect(config.baseUrl).toBe("http://localhost:11434");
	});

	it("refuses a missing model", () => {
		const error = notConfigured(() =>
			adapterConfig("gemini", settings({ model: " " }), {}, HOSTED),
		);
		expect(error.message).toBe("No model is set for the AI provider.");
		expect(error.details).toEqual({ provider: "gemini", missing: "model" });
	});

	it("reports the key before the model when both are missing", () => {
		const error = notConfigured(() =>
			adapterConfig("anthropic", settings({ apiKey: "", model: "" }), {}, HOSTED),
		);
		expect(error.details).toEqual({ provider: "anthropic", missing: "apiKey" });
	});

	it("refuses a missing base URL where the provider has no default", () => {
		for (const baseUrl of [null, "", "  "]) {
			const error = notConfigured(() =>
				adapterConfig("openai-compatible", settings({ baseUrl }), {}, SELF_HOSTED),
			);
			expect(error.message).toBe("An OpenAI-compatible server needs its base URL to be set.");
			expect(error.details).toEqual({ provider: "openai-compatible", missing: "baseUrl" });
		}
	});

	it.each(["localhost:11434", "ftp://host/v1", "not a url", "//host/v1"])(
		"refuses %j as a base URL",
		(baseUrl) => {
			const error = notConfigured(() => adapterConfig("openai", settings({ baseUrl }), {}, HOSTED));
			expect(error.message).toBe("The AI base URL is not a valid http(s) URL.");
			expect(error.details).toEqual({ provider: "openai", missing: "baseUrl" });
		},
	);

	it("treats fields of the wrong type, as a damaged settings row has them, as empty", () => {
		const damaged = { provider: "openai", model: 42, apiKey: null } as unknown as LlmSettings;
		const error = notConfigured(() => adapterConfig("openai", damaged, {}, HOSTED));
		expect(error.details).toEqual({ provider: "openai", missing: "apiKey" });
		const keyOnly = { provider: "openai", apiKey: "sk-test-0123456789" } as unknown as LlmSettings;
		expect(notConfigured(() => adapterConfig("openai", keyOnly, {}, HOSTED)).details).toEqual({
			provider: "openai",
			missing: "model",
		});
	});

	it("never puts the key into a not_configured error", () => {
		const error = notConfigured(() =>
			adapterConfig("openai", settings({ model: "", baseUrl: "nonsense" }), {}, HOSTED),
		);
		expect(`${error.message} ${JSON.stringify(error.details)}`).not.toContain("sk-test");
	});
});

describe("withVersionPath", () => {
	it("adds /v1 to a bare origin", () => {
		expect(withVersionPath("http://127.0.0.1:4010")).toBe("http://127.0.0.1:4010/v1");
		expect(withVersionPath("https://api.example.com/")).toBe("https://api.example.com/v1");
	});

	it("takes a URL that has a path of its own as given", () => {
		expect(withVersionPath("https://api.example.com/v1")).toBe("https://api.example.com/v1");
		expect(withVersionPath("https://openrouter.example/api/v1/")).toBe(
			"https://openrouter.example/api/v1",
		);
		expect(withVersionPath("http://localhost:1234/custom")).toBe("http://localhost:1234/custom");
	});

	it("leaves query and fragment behind", () => {
		expect(withVersionPath("https://api.example.com/v1?key=abc#frag")).toBe(
			"https://api.example.com/v1",
		);
	});
});

describe("withoutVersionPath", () => {
	it("drops a trailing version segment", () => {
		expect(withoutVersionPath("https://api.example.com/v1", ["v1"])).toBe(
			"https://api.example.com",
		);
		expect(withoutVersionPath("https://proxy.example/gemini/v1beta/", ["v1", "v1beta"])).toBe(
			"https://proxy.example/gemini",
		);
	});

	it("keeps a bare origin and paths that end in something else", () => {
		expect(withoutVersionPath("http://127.0.0.1:4010", ["v1"])).toBe("http://127.0.0.1:4010");
		expect(withoutVersionPath("https://proxy.example/anthropic", ["v1"])).toBe(
			"https://proxy.example/anthropic",
		);
		expect(withoutVersionPath("https://proxy.example/v1/anthropic", ["v1"])).toBe(
			"https://proxy.example/v1/anthropic",
		);
	});

	it("only drops versions it was told about", () => {
		expect(withoutVersionPath("https://api.example.com/v1beta", ["v1"])).toBe(
			"https://api.example.com/v1beta",
		);
	});
});
