import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScriptedFaceEngine } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../../tools/mock-upstream/server.ts";
import { useMockUpstream, waitFor } from "../../../../tools/mock-upstream/testkit.ts";
import {
	aiCheckResultSchema,
	aiSettingsViewSchema,
	type FaceModelStatus,
	faceSettingsSchema,
	faceStatusSchema,
	preferencesSchema,
	settingsSchema,
} from "../../../shared/api.ts";
import { AI_PROVIDERS } from "../../../shared/vocab.ts";
import { DEFAULT_MODELS, SUGGESTED_MODELS } from "../../ai/models.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { readSetting, resolveLlmSettings } from "../../domain/settings.ts";
import { createFaceProvision } from "../../face/provision.ts";
import { createLogger } from "../../log.ts";

const root = "/api/settings";
const install = `${root}/face-models/install`;

describe("settings over HTTP", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let client: TestClient;
	let logs: string[];
	beforeEach(async () => {
		logs = [];
		runtime = await createTestRuntime(
			{},
			{ log: createLogger("debug", (line) => logs.push(line)) },
		);
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		await runtime.dispose();
	});
	const get = async () => settingsSchema.parse(await (await client.request(root)).json());
	const put = (section: string, body: unknown) =>
		client.request(`${root}/${section}`, { method: "PUT", body: JSON.stringify(body) });
	const ai = () => ({
		provider: "openai",
		baseUrl: mock().url,
		apiKey: MOCK_API_KEY,
		model: "mock-gpt-small",
	});
	const check = (signal?: AbortSignal) =>
		client.request(`${root}/ai/check`, { method: "POST", signal: signal ?? null });
	const list = (body: unknown, owner = client) =>
		owner.request(`${root}/ai/models`, { method: "POST", body: JSON.stringify(body) });

	it("includes the bilingual suggestions and defaults without calling a provider", async () => {
		const { aiModels } = await get();
		for (const provider of AI_PROVIDERS) {
			expect(aiModels[provider]).toEqual({
				default: DEFAULT_MODELS[provider],
				suggested: SUGGESTED_MODELS[provider],
			});
		}
		expect(mock().control.requests).toHaveLength(0);
	});

	it.each(AI_PROVIDERS)("lists %s models with a one-time key before setup", async (provider) => {
		const models = {
			anthropic: ["mock-claude-deprecated", "mock-claude-large", "mock-claude-small"],
			gemini: ["mock-gemini-large", "mock-gemini-small"],
			openai: ["mock-embedding", "mock-gpt-large", "mock-gpt-small"],
			"openai-compatible": ["mock-embedding", "mock-gpt-large", "mock-gpt-small"],
		};
		const before = await readSetting(runtime.ctx.db, "ai");
		const body = { provider, baseUrl: mock().url, apiKey: MOCK_API_KEY };
		const response = await list(body);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ provider, models: models[provider] });
		expect(mock().control.requests).toMatchObject([{ operation: "list-models", authValid: true }]);
		expect(await readSetting(runtime.ctx.db, "ai")).toEqual(before);
		expect(logs.join("")).not.toContain(MOCK_API_KEY);
		expect(logs.join("")).not.toContain(mock().url);
	});

	it("keeps saved keys at the configured provider and endpoint for lists and probes", async () => {
		await put("ai", { ...ai(), base: null });
		const stored = { ...ai(), baseUrl: `${mock().url}///`, apiKey: null };
		const probe = (body: unknown) =>
			client.request(`${root}/ai/check`, { method: "POST", body: JSON.stringify(body) });
		for (const request of [list, probe]) {
			for (const patch of [
				{ provider: "gemini" },
				{ baseUrl: `${mock().url}/other` },
				{ baseUrl: null },
			]) {
				const mismatch = await request({ ...stored, ...patch });
				expect(mismatch.status).toBe(400);
				expect(await mismatch.json()).toMatchObject({ error: { code: "bad_request" } });
			}
		}
		expect(mock().control.requests).toHaveLength(0);
		expect((await list(stored)).status).toBe(200);
		expect((await probe(stored)).status).toBe(200);
		expect(mock().control.requests).toMatchObject([
			{ operation: "list-models", authValid: true },
			{ schemaName: "probe", authValid: true },
		]);
	});

	it("drops, replaces or keeps the key when saving a server address", async () => {
		await put("ai", { ...ai(), base: null });
		for (const [baseUrl, apiKey, expected] of [
			[`${mock().url}///`, null, MOCK_API_KEY],
			[`${mock().url}/other`, null, ""],
			[mock().url, "replacement", "replacement"],
			[null, null, ""],
		] as const) {
			const response = await put("ai", { ...ai(), base: null, baseUrl, apiKey });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ hasApiKey: Boolean(expected) });
			expect((await resolveLlmSettings(runtime.ctx))?.apiKey).toBe(expected);
		}
	});

	it("keeps a newly rotated key when only the model changes at the same server", async () => {
		const base = { provider: "openai", model: "first", baseUrl: mock().url };
		expect((await put("ai", { ...base, apiKey: "original", base: null })).status).toBe(200);
		expect((await put("ai", { ...base, apiKey: "replacement", base })).status).toBe(200);
		expect((await put("ai", { ...base, model: "second", apiKey: null, base })).status).toBe(200);
		expect((await resolveLlmSettings(runtime.ctx))?.apiKey).toBe("replacement");
		const rejected = await put("ai", { ...base, apiKey: "rejected", base });
		expect(rejected.status).toBe(409);
		expect(await rejected.json()).toEqual({
			error: {
				code: "conflict",
				message: expect.any(String),
				details: { reason: "ai_changed", stored: { ...base, model: "second" } },
			},
		});
		expect((await resolveLlmSettings(runtime.ctx))?.apiKey).toBe("replacement");
	});

	it("never saves or logs a rejected key, even when the provider echoes it", async () => {
		await put("ai", { ...ai(), base: null });
		const before = await readSetting(runtime.ctx.db, "ai");
		const body = { provider: "openai", baseUrl: mock().url, apiKey: "rejected-one-time-secret" };
		const response = await list(body);
		expect(response.status).toBe(502);
		const result = await response.json();
		expect(result).toMatchObject({
			error: {
				code: "upstream_failed",
				message: expect.stringContaining("rejected the API key"),
				details: { reason: "auth", status: 401, attempts: 1 },
			},
		});
		expect(JSON.stringify(result)).not.toContain(body.apiKey);
		expect(logs.join("")).not.toContain(body.apiKey);
		expect(logs.join("")).not.toContain(body.baseUrl);
		expect(logs.join("")).not.toContain("apiKey");
		expect(await readSetting(runtime.ctx.db, "ai")).toEqual(before);
	});

	it("does not retry a 503 and returns sorted, distinct ids on the next listing", async () => {
		// The shared mock only consumes queued statuses on generation requests.
		const statuses = [503, 200];
		await using server = createServer((_request, response) => {
			const status = statuses.shift() ?? 500;
			response.writeHead(status, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify(
					status === 200
						? { object: "list", data: [{ id: "z" }, { id: "a" }, { id: "z" }] }
						: { error: { message: "unavailable" } },
				),
			);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		const body = {
			provider: "openai",
			baseUrl: `http://127.0.0.1:${address.port}`,
			apiKey: MOCK_API_KEY,
		};
		const failure = await list(body);
		expect(failure.status).toBe(502);
		expect(await failure.json()).toMatchObject({
			error: { code: "upstream_failed", details: { status: 503, attempts: 1 } },
		});
		expect(statuses).toEqual([200]);
		expect(await (await list(body)).json()).toEqual({ provider: "openai", models: ["a", "z"] });
	});

	it("lists only with the environment's provider, URL and key even without a model", async () => {
		const fixed = await createTestRuntime({
			MYNETWORK_AI_PROVIDER: "gemini",
			MYNETWORK_AI_BASE_URL: mock().url,
			MYNETWORK_AI_API_KEY: MOCK_API_KEY,
		});
		try {
			const response = await list(
				{ provider: "openai", baseUrl: `${mock().url}/ignored`, apiKey: "ignored" },
				await signedInApp(fixed),
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				provider: "gemini",
				models: ["mock-gemini-large", "mock-gemini-small"],
			});
			expect(mock().control.requests).toMatchObject([{ provider: "gemini", authValid: true }]);
		} finally {
			await fixed.dispose();
		}
	});

	it("shows defaults, saves preferences and accepts equal thresholds", async () => {
		expect(await get()).toMatchObject({
			preferences: { defaultRegion: "TW", language: "zh-TW", showLocalNumbers: false },
			ai: { provider: null, hasApiKey: false },
			face: { suggestThreshold: 0.363, strongThreshold: 0.5 },
			faceModels: { mode: "manual", state: "missing" },
		});
		const legacy = { defaultRegion: "US", language: "en" };
		expect(await (await put("preferences", { ...legacy, base: null })).json()).toEqual({
			...legacy,
			showLocalNumbers: false,
		});
		const preferences = { ...legacy, showLocalNumbers: true };
		const face = { suggestThreshold: 0.6, strongThreshold: 0.6 };
		expect(
			preferencesSchema.parse(
				await (await put("preferences", { ...preferences, base: legacy })).json(),
			),
		).toEqual(preferences);
		expect(
			faceSettingsSchema.parse(await (await put("face", { ...face, base: null })).json()),
		).toEqual(face);
		expect(await get()).toMatchObject({ preferences, face });
	});

	it("reports invalid regions, languages, provider URLs and thresholds without changing settings", async () => {
		const before = await get();
		for (const [section, body] of [
			["preferences", { defaultRegion: "XX", language: "en" }],
			["preferences", { language: "de", defaultRegion: "US" }],
			["preferences", { language: "en", defaultRegion: "US", showLocalNumbers: "yes" }],
			["ai", { ...ai(), baseUrl: "file:///tmp" }],
			["ai", { ...ai(), provider: "unknown" }],
			["face", { suggestThreshold: 0.7, strongThreshold: 0.6 }],
			["face", { suggestThreshold: 0, strongThreshold: 2 }],
			["face", {}],
		] as const) {
			const response = await put(section, { ...body, base: null });
			expect(response.status, section).toBe(400);
			expect(await response.json()).toMatchObject({
				error: { details: { issues: expect.any(Array) } },
			});
		}
		expect(await get()).toEqual(before);
	});

	it("never returns the key on save or read, and supports keeping and removing it", async () => {
		for (const apiKey of [MOCK_API_KEY, null, ""]) {
			const response = await put("ai", { ...ai(), base: null, apiKey });
			expect(response.status).toBe(200);
			const raw = await response.json();
			const view = aiSettingsViewSchema.parse(raw);
			expect(raw).toEqual(view);
			expect(view).toMatchObject({
				provider: "openai",
				model: "mock-gpt-small",
				hasApiKey: apiKey !== "",
				fromEnvironment: false,
			});
			const settings = await (await client.request(root)).json();
			expect(settings).toEqual(settingsSchema.parse(settings));
			expect(settings).toMatchObject({ ai: view });
			expect(JSON.stringify(settings)).not.toContain(MOCK_API_KEY);
		}
	});

	it("requires a configured provider and makes a single tiny structured probe", async () => {
		const missing = await check();
		expect(missing.status).toBe(409);
		expect(await missing.json()).toMatchObject({ error: { code: "not_configured" } });
		await put("ai", { ...ai(), base: null });
		const response = await check();
		expect(response.status).toBe(200);
		const result = aiCheckResultSchema.parse(await response.json());
		expect(result).toMatchObject({ ok: true, provider: "openai", model: "mock-gpt-small" });
		expect(result.latencyMs).toBeGreaterThanOrEqual(0);
		expect(mock().control.requests).toMatchObject([
			{ schemaName: "probe", imageCount: 0, maxOutputTokens: 16, structuredOutput: "json_schema" },
		]);
	});

	it.each([401, 503])(
		"returns the upstream status %i without retrying or disclosing the key",
		async (status) => {
			await put("ai", { ...ai(), base: null });
			mock().control.enqueue({ status });
			const response = await check();
			expect(response.status).toBe(502);
			const body = await response.json();
			expect(body).toMatchObject({
				error: { code: "upstream_failed", details: { status, attempts: 1 } },
			});
			expect(JSON.stringify(body)).not.toContain(MOCK_API_KEY);
			expect(mock().control.requests).toHaveLength(1);
		},
	);

	it("abandons a slow check when the client cancels", async () => {
		await put("ai", { ...ai(), base: null });
		const { control } = mock();
		control.enqueue({ delayMs: 10000 });
		const controller = new AbortController();
		const pending = check(controller.signal);
		await waitFor(() => control.requests.length === 1);
		controller.abort();
		expect((await pending).status).toBe(499);
		await waitFor(() => control.requests[0]?.abandoned === true);
		expect(control.requests).toHaveLength(1);
	});

	it("requires all three original limits or an explicit null to skip the comparison", async () => {
		const limits = { monthlyCalls: 0, monthlyTokens: null, warningPercent: 90 };
		expect((await put("ai/limits", limits)).status).toBe(400);
		expect((await put("ai/limits", { ...limits, base: { monthlyCalls: null } })).status).toBe(400);
		const saved = await put("ai/limits", { ...limits, base: null });
		expect(saved.status).toBe(200);
		expect(await saved.json()).toEqual(limits);
		expect(await readSetting(runtime.ctx.db, "aiLimits")).toEqual(limits);
	});

	it("rejects a stale limit on any field without changing the saved pause", async () => {
		const base = { monthlyCalls: null, monthlyTokens: null, warningPercent: 80 };
		const stored = { ...base, monthlyCalls: 0 };
		const saved = await put("ai/limits", { ...stored, base });
		expect(saved.status).toBe(200);
		expect(await saved.json()).toEqual(stored);
		const row = () =>
			runtime.ctx.db
				.selectFrom("setting")
				.selectAll()
				.where("key", "=", "aiLimits")
				.executeTakeFirstOrThrow();
		const before = await row();
		for (const stale of [
			base,
			{ ...stored, monthlyTokens: 10 },
			{ ...stored, warningPercent: 70 },
		]) {
			const response = await put("ai/limits", { ...stale, warningPercent: 90, base: stale });
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", details: { reason: "limits_changed", stored } },
			});
			expect(await row()).toEqual(before);
		}
		const next = { ...stored, warningPercent: 90 };
		expect(await (await put("ai/limits", { ...next, base: stored })).json()).toEqual(next);
		expect(await readSetting(runtime.ctx.db, "aiLimits")).toEqual(next);
	});

	it("allows only one concurrent limits edit from the same base", async () => {
		const base = { monthlyCalls: null, monthlyTokens: null, warningPercent: 80 };
		const changes = [
			{ ...base, monthlyCalls: 0 },
			{ ...base, warningPercent: 90 },
		];
		const results = await Promise.all(
			changes.map((limits) => put("ai/limits", { ...limits, base })),
		);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(await readSetting(runtime.ctx.db, "aiLimits")).toEqual(
			changes[results.findIndex((r) => r.ok)],
		);
	});

	it("validates owner limits and months and reports quota refusals as 429", async () => {
		const url = `${root}/ai/usage`;
		expect((await client.anonymous(url)).status).toBe(401);
		expect((await client.request(`${url}?month=2026-13`)).status).toBe(400);
		expect(await (await client.request(`${url}?month=2026-02`)).json()).toMatchObject({
			month: "2026-02",
			limits: { warningPercent: 80 },
		});
		const limits = { monthlyCalls: 1, monthlyTokens: null, warningPercent: 70 };
		expect((await put("ai/limits", { ...limits, base: null, warningPercent: 101 })).status).toBe(
			400,
		);
		expect((await put("ai/limits", { ...limits, base: null, monthlyTokens: -1 })).status).toBe(400);
		expect(await (await put("ai/limits", { ...limits, base: null })).json()).toEqual(limits);
		await put("ai", { ...ai(), base: null });
		expect((await check()).status).toBe(200);
		const blocked = await check();
		expect(blocked.status).toBe(429);
		expect(await blocked.json()).toMatchObject({
			error: {
				code: "quota_exceeded",
				details: { which: "calls", limit: 1, usage: 1, resetsAt: expect.any(String) },
			},
		});
		expect((await list(ai())).status).toBe(200);
		expect(await (await client.request(url)).json()).toMatchObject({
			limits,
			totals: { calls: 1, requests: 2 },
			state: { calls: "exceeded" },
		});
		expect(mock().control.requests).toHaveLength(2);
	});

	it("lets tokens read settings while reserving every write, install and check for the owner", async () => {
		const { ctx } = runtime;
		for (const scope of ["read", "write"] as const) {
			const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
				name: scope,
				scope,
			});
			const headers = { Authorization: `Bearer ${token}` };
			for (const path of [root, `${root}/face-models`, `${root}/ai/usage`])
				expect((await client.anonymous(path, { headers })).status).toBe(200);
			for (const [method, path] of [
				["PUT", "preferences"],
				["PUT", "ai"],
				["PUT", "ai/limits"],
				["PUT", "face"],
				["POST", "face-models/install"],
				["POST", "ai/check"],
				["POST", "ai/models"],
			] as const) {
				const response = await client.anonymous(`${root}/${path}`, { method, headers });
				expect(response.status, path).toBe(403);
				expect(await response.json()).toMatchObject({
					error: { details: { reason: scope === "read" ? "read_only_token" : "session_required" } },
				});
			}
		}
		expect(mock().control.requests).toHaveLength(0);
	});
});

describe("model installation over HTTP", () => {
	it("starts an owner's install immediately while an automatic retry is pending", async () => {
		const modelDir = await mkdtemp(join(tmpdir(), "mn-http-models-"));
		let attempts = 0;
		const faceModels = createFaceProvision({
			modelDir,
			mode: "auto",
			log: createLogger("silent"),
			retryDelaysMs: [60_000],
			download: async () => {
				attempts++;
				if (attempts === 1) throw new Error("Download interrupted");
			},
			createEngine: async () => new ScriptedFaceEngine(),
		});
		const runtime = await createTestRuntime({}, { faceModels });
		try {
			const client = await signedInApp(runtime);
			faceModels.installInBackground();
			await waitFor(() => faceModels.status().state === "failed");
			expect(attempts).toBe(1);
			expect((await client.request(install, { method: "POST" })).status).toBe(202);
			await waitFor(() => faceModels.status().state === "ready");
			expect(attempts).toBe(2);
		} finally {
			await runtime.dispose();
			await rm(modelDir, { recursive: true, force: true });
		}
	});

	it.each(["manual", "auto"] as const)(
		"starts a %s download and reports progress and readiness via system events",
		async (mode) => {
			const modelDir = await mkdtemp(join(tmpdir(), "mn-http-models-"));
			const bytes = Buffer.from("test model");
			const engine = new ScriptedFaceEngine();
			const faceModels = createFaceProvision({
				modelDir,
				mode,
				log: createLogger("silent"),
				retryDelaysMs: [],
				files: [
					{
						name: "test.onnx",
						bytes: bytes.length,
						sha256: createHash("sha256").update(bytes).digest("hex"),
						url: `data:application/octet-stream;base64,${bytes.toString("base64")}`,
						licence: "CC0",
					},
				],
				createEngine: async () => engine,
			});
			const runtime = await createTestRuntime({}, { faceModels });
			const statuses: FaceModelStatus[] = [];
			const unsubscribe = runtime.ctx.events.subscribe((event) => {
				if (event.type === "system") statuses.push(faceModels.status());
			});
			try {
				const client = await signedInApp(runtime);
				const status = async () =>
					faceStatusSchema.parse(await (await client.request(`${root}/face-models`)).json());
				expect((await status()).state).toBe("missing");
				const accepted = await client.request(install, { method: "POST" });
				expect(accepted.status).toBe(202);
				expect(faceStatusSchema.parse(await accepted.json()).mode).toBe(mode);
				await waitFor(() => statuses.some((s) => s.state === "ready"));
				expect(statuses.some((s) => s.progress?.received === bytes.length)).toBe(true);
				expect(await status()).toMatchObject({
					state: "ready",
					model: engine.model,
					progress: null,
				});
			} finally {
				unsubscribe();
				await runtime.dispose();
				await rm(modelDir, { recursive: true, force: true });
			}
		},
	);

	it("respects disabled face features and environment-controlled AI configuration", async () => {
		const runtime = await createTestRuntime({
			MYNETWORK_FACE_MODELS: "off",
			MYNETWORK_AI_PROVIDER: "openai",
			MYNETWORK_AI_MODEL: "mock-gpt-small",
			MYNETWORK_AI_API_KEY: MOCK_API_KEY,
		});
		try {
			const client = await signedInApp(runtime);
			const response = await client.request(install, { method: "POST" });
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ error: { code: "not_configured" } });
			const settings = await (await client.request(root)).json();
			expect(JSON.stringify(settings)).not.toContain(MOCK_API_KEY);
			expect(settingsSchema.parse(settings).ai).toMatchObject({
				hasApiKey: true,
				fromEnvironment: true,
			});
			const refused = await client.request(`${root}/ai`, {
				method: "PUT",
				body: JSON.stringify({ provider: null, baseUrl: null, model: "", apiKey: "", base: null }),
			});
			expect(refused.status).toBe(409);
		} finally {
			await runtime.dispose();
		}
	});
});
