import { EventEmitter, once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordingLlm } from "../../../test/helpers/llm.ts";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import {
	SAMPLE_SCHEMA,
	SAMPLE_VALUE,
	useMockUpstream,
} from "../../../tools/mock-upstream/testkit.ts";
import { aiLimitsSchema, askRequestSchema } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import { AI_PROVIDERS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import { checkAiQuota, getAiUsage, meteredLLM } from "./ai-usage.ts";
import { askPeople } from "./ask.ts";
import { savePerson } from "./people.ts";
import { writeSetting } from "./settings.ts";
import { suggestTagsForPerson } from "./tag-suggest.ts";

it("keeps provider creation behind the meter in all application modules", async () => {
	for (const path of await readdir("src", { recursive: true })) {
		if (
			!/\.tsx?$/.test(path) ||
			/\.test\.tsx?$/.test(path) ||
			path.startsWith("server/ai/") ||
			path === "server/domain/ai-usage.ts"
		)
			continue;
		expect(await readFile(`src/${path}`, "utf8"), path).not.toMatch(
			/\bcreateStructuredLLM\b|\/ai\/factory\b/,
		);
	}
});

describe("AI usage", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let ctx: AppContext;
	let now: Date;
	const request = {
		prompt: "private question",
		system: "private instructions",
		images: [],
		schema: SAMPLE_SCHEMA,
		schemaName: "example",
	};
	beforeEach(async () => {
		now = new Date("2026-12-31T15:59:59Z");
		runtime = await createTestRuntime({ MYNETWORK_TIME_ZONE: "Asia/Taipei" }, { now: () => now });
		ctx = runtime.ctx;
	});
	afterEach(async () => runtime.dispose());
	function limit(monthlyCalls: number | null, monthlyTokens: number | null = null) {
		return writeSetting(
			ctx.db,
			now.toISOString(),
			"aiLimits",
			aiLimitsSchema.parse({ monthlyCalls, monthlyTokens }),
		);
	}

	it.each(AI_PROVIDERS)(
		"records %s generation and probe tokens with no content or limits",
		async (provider) => {
			const model =
				provider === "anthropic"
					? "mock-claude-large"
					: provider === "gemini"
						? "mock-gemini-large"
						: "mock-gpt-large";
			const adapter = meteredLLM(ctx, "search", {
				provider,
				model,
				baseUrl: mock().url,
				apiKey: MOCK_API_KEY,
			});
			mock().control.enqueue({ value: SAMPLE_VALUE });
			await adapter.generate(request);
			await adapter.probe();
			const rows = await ctx.db.selectFrom("ai_usage").selectAll().orderBy("id").execute();
			expect(rows.map((row) => row.purpose)).toEqual(["search", "probe"]);
			for (const [index, row] of rows.entries()) {
				const usage = mock().control.requests[index]?.usage;
				expect(usage?.inputTokens).toBeGreaterThan(0);
				expect(row).toMatchObject({
					provider,
					model,
					input_tokens: usage?.inputTokens,
					output_tokens: usage?.outputTokens,
					outcome: "ok",
					error_code: "",
				});
			}
			expect(JSON.stringify(rows)).not.toContain("private");
			const report = await getAiUsage(ctx);
			expect(report.limits).toEqual({
				monthlyCalls: null,
				monthlyTokens: null,
				warningPercent: 80,
			});
			expect(report.totals.calls).toBe(2);
			expect(report.byModel).toEqual([{ provider, model, ...report.totals }]);
			expect(report.state).toEqual({ calls: "ok", tokens: "ok" });
		},
	);

	it("reserves the last call once while the first request is still pending", async () => {
		await limit(1);
		const gate = new EventEmitter();
		const entered = once(gate, "entered");
		const provider = recordingLlm({});
		let reached = 0;
		provider.probe = async () => {
			reached++;
			gate.emit("entered");
			await once(gate, "release");
		};
		const adapter = meteredLLM(ctx, "probe", provider);
		const calls = [adapter.probe(), adapter.probe()];
		const both = Promise.allSettled(calls);
		try {
			await entered;
			await expect(Promise.race(calls)).rejects.toMatchObject({ code: "quota_exceeded" });
			expect(await ctx.db.selectFrom("ai_usage").select("outcome").execute()).toEqual([
				{ outcome: "pending" },
			]);
		} finally {
			gate.emit("release");
		}
		const results = await both;
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(results.find((r) => r.status === "rejected")?.reason).toMatchObject({
			code: "quota_exceeded",
			status: 429,
			details: { which: "calls", limit: 1, usage: 1, resetsAt: "2026-12-31T16:00:00.000Z" },
		});
		expect(reached).toBe(1);
	});

	it("keeps reported tokens when an answer is truncated", async () => {
		const llm = meteredLLM(ctx, "tags", {
			provider: "openai",
			model: "mock-gpt-large",
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
		});
		mock().control.enqueue({ body: "truncated" });
		await expect(llm.generate(request)).rejects.toMatchObject({ code: "upstream_failed" });
		const usage = mock().control.requests[0]?.usage;
		expect(await ctx.db.selectFrom("ai_usage").selectAll().executeTakeFirst()).toMatchObject({
			purpose: "tags",
			outcome: "error",
			error_code: "upstream_failed",
			input_tokens: usage?.inputTokens,
			output_tokens: usage?.outputTokens,
		});
	});

	it("uses the next local midnight across daylight saving changes", async () => {
		ctx.config.timeZone = "America/New_York";
		expect((await getAiUsage(ctx, "2026-03")).resetsAt).toBe("2026-04-01T04:00:00.000Z");
		expect((await getAiUsage(ctx, "2026-11")).resetsAt).toBe("2026-12-01T05:00:00.000Z");
	});

	it("counts input plus output, warns, permits model listings and resets at local New Year", async () => {
		const provider = recordingLlm({});
		const adapter = meteredLLM(ctx, "card_read", provider);
		await limit(null, 200);
		await adapter.generate(request);
		expect((await getAiUsage(ctx)).state.tokens).toBe("warning");
		await checkAiQuota(ctx, 40);
		await expect(checkAiQuota(ctx, 41)).rejects.toMatchObject({
			message: expect.stringContaining("41 cards (160/200 tokens used)"),
			details: { which: "tokens", limit: 200, usage: 160, selectedCards: 41 },
		});
		await limit(null, 160);
		await expect(adapter.generate(request)).rejects.toMatchObject({
			message: expect.stringContaining("Monthly AI limit reached (160/160 tokens)"),
			details: { which: "tokens", limit: 160, usage: 160 },
		});
		await adapter.listModels();
		const report = await getAiUsage(ctx);
		expect(report.state.tokens).toBe("exceeded");
		expect(report.totals).toEqual({ requests: 2, calls: 1, inputTokens: 120, outputTokens: 40 });
		expect(report.byPurpose).toContainEqual(
			expect.objectContaining({ purpose: "models", requests: 1, calls: 0 }),
		);
		expect(report.month).toBe("2026-12");
		now = new Date("2026-12-31T16:00:00Z");
		await adapter.generate(request);
		expect(provider.requests).toHaveLength(2);
		expect(await getAiUsage(ctx, "2026-12")).toEqual(report);
		const next = await getAiUsage(ctx);
		expect(next.month).toBe("2027-01");
		expect(next.months).toHaveLength(12);
		expect(next.months.slice(-2)).toMatchObject([
			{ month: "2026-12", calls: 1 },
			{ month: "2027-01", calls: 1 },
		]);
		expect(next.months[0]).toMatchObject({ month: "2026-02", calls: 0 });
	});

	it("charges errors and abandons stale reservations on read and refused reservation", async () => {
		const provider = recordingLlm(new AppError("upstream_timeout", "timeout"));
		const llm = meteredLLM(ctx, "tags", provider);
		await expect(llm.generate(request)).rejects.toMatchObject({ code: "upstream_timeout" });
		const row = await ctx.db.selectFrom("ai_usage").selectAll().executeTakeFirstOrThrow();
		expect(row).toMatchObject({ outcome: "error", error_code: "upstream_timeout" });
		for (const age of [16, 15]) {
			await ctx.db
				.insertInto("ai_usage")
				.values({
					...row,
					id: newId(),
					at: new Date(now.getTime() - age * 60_000).toISOString(),
					outcome: "pending",
					error_code: "",
				})
				.execute();
		}
		await limit(3);
		await expect(llm.probe()).rejects.toMatchObject({ code: "quota_exceeded" });
		const outcomes = () =>
			ctx.db.selectFrom("ai_usage").select(["error_code", "outcome"]).orderBy("id").execute();
		expect((await outcomes()).slice(1)).toEqual([
			{ error_code: "abandoned", outcome: "error" },
			{ error_code: "", outcome: "pending" },
		]);
		now = new Date(now.getTime() + 1);
		expect((await getAiUsage(ctx)).totals.calls).toBe(3);
		expect((await outcomes()).at(-1)).toEqual({ error_code: "abandoned", outcome: "error" });
	});

	it("keeps echoed letter text out of model metadata", async () => {
		const provider = recordingLlm(SAMPLE_VALUE);
		const llm = meteredLLM(ctx, "letter", {
			...provider,
			async generate(input) {
				return { ...(await provider.generate(input)), model: input.prompt };
			},
		});
		await llm.generate(request);
		const row = await ctx.db.selectFrom("ai_usage").selectAll().executeTakeFirstOrThrow();
		expect(row.model).toBe(provider.model);
		expect(JSON.stringify(row)).not.toContain(request.prompt);
	});

	it("refuses search and tag suggestions before sending anything", async () => {
		const person = await savePerson(
			ctx,
			null,
			{ edit: wangDaming(), baseUpdatedAt: null },
			"owner",
		);
		await limit(0);
		const llm = recordingLlm({});
		await expect(
			askPeople(ctx, askRequestSchema.parse({ question: "Who?" }), { llm }),
		).rejects.toMatchObject({ code: "quota_exceeded" });
		await expect(suggestTagsForPerson(ctx, person.id, { llm })).rejects.toMatchObject({
			code: "quota_exceeded",
		});
		expect(llm.requests).toHaveLength(0);
		expect((await getAiUsage(ctx)).totals.requests).toBe(0);
	});
});
