import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { contact, person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { MOCK_API_KEY, type MockStep } from "../../../../tools/mock-upstream/server.ts";
import { held, useMockUpstream } from "../../../../tools/mock-upstream/testkit.ts";
import { aiUsageSchema, settingsSchema, wordingDestination } from "../../../shared/api.ts";
import { AI_PROVIDERS, type AiProvider } from "../../../shared/vocab.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { BACKUP_TABLES } from "../../backup/index.ts";
import { savePerson } from "../../domain/people.ts";
import { saveAiSettings, writeSetting } from "../../domain/settings.ts";
import { createLogger } from "../../log.ts";
import { rejectCrossSite } from "../auth.ts";

describe("follow-up wording", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let client: TestClient;
	let logs: string[];
	const path = "/api/followup/wording";
	const setting = "/api/settings/followup-wording";
	const draft = { language: "en", subject: "DraftSubject764", message: "DraftMessage419" };
	const answer = { subject: "AnswerSubject129", message: "AnswerMessage387" };
	const subject = "🪪".repeat(100);
	const message = "🪪".repeat(2000);

	beforeEach(async () => {
		logs = [];
		runtime = await createTestRuntime(
			{},
			{ log: createLogger("debug", (line) => logs.push(line)) },
		);
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await runtime?.dispose();
	});

	function configure(provider: AiProvider = "gemini") {
		const model = {
			gemini: "mock-gemini-large",
			anthropic: "mock-claude-large",
			openai: "mock-gpt-large",
			"openai-compatible": "mock-gpt-small",
		}[provider];
		return saveAiSettings(runtime.ctx, {
			provider,
			model,
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
		});
	}
	const put = (body: unknown) =>
		client.request(setting, { method: "PUT", body: JSON.stringify(body) });
	const enable = async () =>
		expect((await put({ enabled: true, base: { enabled: false } })).status).toBe(200);
	const post = (input: unknown = draft, init: RequestInit = {}) =>
		client.request(path, { method: "POST", body: JSON.stringify(input), ...init });
	const usage = () => runtime.ctx.db.selectFrom("ai_usage").selectAll().execute();
	async function snapshot() {
		const { db } = runtime.ctx;
		const tables = [
			...BACKUP_TABLES.map((t) => t.name),
			"session",
			"job",
			"auth_secret",
			"google_import",
		] as const;
		const counts: Record<string, number> = {};
		for (const name of tables) {
			if (name !== "ai_usage")
				counts[name] = (await db.selectFrom(name).selectAll().execute()).length;
		}
		return {
			counts,
			settings: await db.selectFrom("setting").selectAll().orderBy("key").execute(),
		};
	}
	async function noCall() {
		expect(mock().control.requests).toEqual([]);
		expect(await usage()).toEqual([]);
	}
	async function checkError(response: Response, status: number, code: string, details?: object) {
		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({
			error: { code, ...(details ? { details } : {}) },
		});
	}
	async function checkLedger(outcome: string, error_code: string) {
		const rows = await usage();
		expect(rows).toMatchObject([{ purpose: "letter", outcome, error_code }]);
		expect(JSON.stringify([rows, logs])).not.toMatch(
			/DraftSubject764|DraftMessage419|AnswerSubject129|AnswerMessage387/,
		);
	}

	it("defaults off, compares the saved switch and stops before the provider", async () => {
		const read = async () =>
			settingsSchema.parse(await (await client.request("/api/settings")).json()).followupWording;
		expect(await read()).toEqual({ enabled: false });
		await checkError(await post(), 409, "not_configured", { reason: "wording_off" });
		await configure();
		await checkError(await post(), 409, "not_configured", { reason: "wording_off" });
		for (const body of [
			{ enabled: true },
			{ enabled: 1, base: null },
			{ base: null },
			{ enabled: true, base: {} },
			{ enabled: true, base: null, note: "x" },
		]) {
			await checkError(await put(body), 400, "bad_request");
		}
		await enable();
		expect(await read()).toEqual({ enabled: true });
		await checkError(await put({ enabled: false, base: { enabled: false } }), 409, "conflict", {
			reason: "wording_changed",
			stored: { enabled: true },
		});
		expect(await read()).toEqual({ enabled: true });
		expect(await (await put({ enabled: false, base: null })).json()).toEqual({ enabled: false });
		await checkError(await post(), 409, "not_configured", { reason: "wording_off" });
		await noCall();
	});
	it.each(["monthlyCalls", "monthlyTokens"])(
		"checks switch, provider and destination before %s, without dispatch",
		async (limit) => {
			const { ctx } = runtime;
			await writeSetting(ctx.db, ctx.now().toISOString(), "aiLimits", {
				monthlyCalls: null,
				monthlyTokens: null,
				warningPercent: 80,
				[limit]: 0,
			});
			await checkError(await post(), 409, "not_configured", { reason: "wording_off" });
			await enable();
			await checkError(await post(), 409, "not_configured", { feature: "followup_wording" });
			await configure();
			for (const destination of [
				{ provider: "openai", baseUrl: mock().url },
				{ provider: "gemini", baseUrl: null },
			] as const) {
				await checkError(
					await post(draft, { headers: { "X-AI-Destination": wordingDestination(destination) } }),
					409,
					"conflict",
					{ reason: "destination_changed" },
				);
			}
			await checkError(await post(), 429, "quota_exceeded", {
				which: limit === "monthlyCalls" ? "calls" : "tokens",
			});
			await noCall();
		},
	);
	it("refuses malformed JSON, extra data, invalid languages, types, NUL and oversized UTF-16 fields", async () => {
		await configure();
		await enable();
		for (const input of [
			null,
			{},
			{ message: "x", language: "en" },
			{ subject: "", language: "en" },
			{ message: "x", subject: "" },
			...[
				{ language: "zh" },
				{ personId: "no-id" },
				{ signature: "no-signature" },
				{ subject: 1 },
				{ message: 1 },
				{ subject: `${subject}x` },
				{ message: `${message}x` },
				{ message: " \t\n" },
				{ subject: "a\0" },
				{ message: "a\0" },
			].map((extra) => ({ ...draft, ...extra })),
		])
			await checkError(await post(input), 400, "bad_request");
		await checkError(await post(null, { body: "{" }), 400, "bad_request");
		await noCall();
	});
	it("requires an owner session and rejects cross-site requests for the letter and switch", async () => {
		await configure();
		await enable();
		// The general session origin guard also rejects cross-site POSTs. Keep the explicit
		// route guard even if the global policy later changes.
		expect(
			client.app.routes.some((route) => route.path === path && route.handler === rejectCrossSite),
		).toBe(true);
		for (const [url, method, data] of [
			[path, "POST", draft],
			[setting, "PUT", { enabled: false, base: null }],
		] as const) {
			const init = { method, body: JSON.stringify(data) };
			expect((await client.anonymous(url, init)).status).toBe(401);
			for (const scope of ["read", "write"] as const) {
				const { db, now } = runtime.ctx;
				const { token } = await createApiToken(db, now().toISOString(), { scope, name: scope });
				await checkError(
					await client.anonymous(url, { ...init, headers: { Authorization: `Bearer ${token}` } }),
					403,
					"forbidden",
					{ reason: scope === "read" ? "read_only_token" : "session_required" },
				);
			}
			await checkError(
				await client.request(url, { ...init, headers: { "Sec-Fetch-Site": "cross-site" } }),
				403,
				"forbidden",
				{ reason: "cross_site" },
			);
		}
		await noCall();
	});
	it.each(AI_PROVIDERS)(
		"sends just the confirmed draft to %s and stores only one letter usage row",
		async (provider) => {
			await configure(provider);
			await enable();
			const { ctx } = runtime;
			const signature = "SecretSignature517";
			const markers = [signature];
			for (const isSelf of [true, false]) {
				const name = isSelf ? "OwnerCanary127" : "ContactCanary263";
				const phone = isSelf ? "2025550101" : "2025550102";
				const email = `${name}@example.test`;
				const note = `PrivateNote${name}`;
				markers.push(name, phone, email, note);
				const edit = person(
					{ latin: name },
					{ isSelf, note, contacts: [contact("phone", phone), contact("email", email)] },
				);
				await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
			}
			await writeSetting(ctx.db, ctx.now().toISOString(), "followupSignatures", {
				signatures: [signature],
			});
			const before = await snapshot();
			const control = mock().control;
			control.enqueue({ hold: "inspect", value: answer });
			const pending = post(
				{ ...draft, subject: `  ${draft.subject} `, message: `\n${draft.message}\n` },
				{ headers: { "X-AI-Destination": wordingDestination({ provider, baseUrl: mock().url }) } },
			);
			await held(control, "inspect");
			const wire = JSON.stringify(control.requests[0]?.body);
			control.release("inspect");
			const response = await pending;
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(answer);
			expect(control.requests).toMatchObject([
				{ imageCount: 0, operation: "generate", structuredOutput: "json_schema" },
			]);
			expect(wire).toContain("English (en)");
			expect(wire).toContain(
				JSON.stringify(JSON.stringify({ subject: draft.subject, message: draft.message })).slice(
					1,
					-1,
				),
			);
			expect(wire).not.toMatch(/"tools"|google_search|web_search|image_url|inlineData/);
			for (const marker of markers) expect(wire).not.toContain(marker);
			expect(await snapshot()).toEqual(before);
			await checkLedger("ok", "");
			const report = aiUsageSchema.parse(
				await (await client.request("/api/settings/ai/usage")).json(),
			);
			expect(report.byPurpose).toContainEqual(
				expect.objectContaining({ purpose: "letter", calls: 1 }),
			);
		},
	);
	it.each([
		{ subject, message },
		{ subject: "", message: "🪪" },
	])("accepts trimmed UTF-16 boundaries on input and output %#", async (value) => {
		await configure();
		await enable();
		mock().control.enqueue({ value });
		const response = await post({
			language: "zh-TW",
			subject: ` ${value.subject} `,
			message: ` ${value.message} `,
		});
		expect(await response.json()).toEqual(value);
		await checkLedger("ok", "");
	});

	const malformed: [string, MockStep][] = [
		["non-JSON", { body: "malformed" }],
		["missing subject", { value: { message: "text" } }],
		["missing message", { value: { subject: "text" } }],
		["extra field", { value: { ...answer, signature: "x" } }],
		["non-string subject", { value: { ...answer, subject: 1 } }],
		["non-string message", { value: { ...answer, message: false } }],
		["empty message", { value: { ...answer, message: "" } }],
		["blank message", { value: { ...answer, message: " \n" } }],
		["long subject", { value: { ...answer, subject: `${subject}a` } }],
		["long message", { value: { ...answer, message: `${message}a` } }],
		["subject NUL", { value: { ...answer, subject: "a\0" } }],
		["message NUL", { value: { ...answer, message: "a\0" } }],
	];
	it.each(malformed)("rejects %s and keeps only error usage", async (_, step) => {
		await configure();
		await enable();
		const before = await snapshot();
		mock().control.enqueue(step);
		await checkError(await post(), 502, "upstream_failed", { reason: "malformed" });
		expect(mock().control.requests).toHaveLength(1);
		await checkLedger("error", "upstream_failed");
		expect((await usage())[0]?.input_tokens).toBeGreaterThan(0);
		expect(await snapshot()).toEqual(before);
	});
	it.each([
		[429, 429, "rate_limited"],
		[503, 502, "upstream_failed"],
	] as const)("retries %i once within one call", async (status, http, code) => {
		await configure();
		await enable();
		const step = { status, retryAfterSeconds: 0 };
		mock().control.enqueue(step, step);
		await checkError(await post(), http, code);
		expect(mock().control.requests).toHaveLength(2);
		await checkLedger("error", code);
	});
	it("maps the 45 second deadline to one failed call", async () => {
		await configure();
		await enable();
		mock().control.enqueue({ hold: "deadline" });
		const timers = vi.spyOn(globalThis, "setTimeout");
		const pending = post();
		await held(mock().control, "deadline");
		// Fire just the adapter deadline. Keep the emulator and the HTTP client on real time.
		const deadline = timers.mock.calls.find(([, ms]) => ms === 45_000);
		if (!deadline) {
			mock().control.release("deadline");
			await pending;
			throw new Error("Missing generation deadline");
		}
		deadline[0]();
		await checkError(await pending, 504, "upstream_timeout", { timeoutMs: 45_000, attempts: 1 });
		expect(mock().control.requests).toHaveLength(1);
		await checkLedger("error", "upstream_timeout");
	});
	it("cancels the held generation on disconnect", async () => {
		await configure();
		await enable();
		const controller = new AbortController();
		mock().control.enqueue({ hold: "abort" });
		const pending = post(draft, { signal: controller.signal });
		await held(mock().control, "abort");
		controller.abort();
		const response = await pending;
		expect(response.status).toBe(499);
		expect(await response.text()).toBe("");
	});
});
