import { sql } from "kysely";
import { type AiTotals, type AiUsage, aiUsageSchema } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { localDate, newId } from "../../shared/ids.ts";
import { AI_PURPOSES, type AiPurpose } from "../../shared/vocab.ts";
import { createStructuredLLM } from "../ai/factory.ts";
import type { LlmSettings, StructuredLLM, UsageListener } from "../ai/types.ts";
import type { TokenScope } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import type { AiUsageTable, Queryable } from "../db/schema.ts";
import { readSetting } from "./settings.ts";

function shiftMonth(month: string, offset: number) {
	const date = new Date(`${month}-01T00:00:00Z`);
	date.setUTCMonth(date.getUTCMonth() + offset);
	return date.toISOString().slice(0, 7);
}

// Find the first instant outside the month, including zones where clocks change at midnight.
function resetTime(month: string, timeZone: string) {
	const next = new Date(`${month}-01T00:00:00Z`);
	next.setUTCMonth(next.getUTCMonth() + 1);
	const format = new Intl.DateTimeFormat("en", { timeZone, month: "2-digit" });
	const current = month.slice(-2);
	let low = next.getTime() - 86400000;
	let high = next.getTime() + 86400000;
	while (high - low > 1) {
		const mid = Math.floor((low + high) / 2);
		if (format.format(mid) === current) low = mid;
		else high = mid;
	}
	return new Date(high).toISOString();
}

async function abandonStale(db: Queryable, now: Date) {
	await db
		.updateTable("ai_usage")
		.set({ outcome: "error", error_code: "abandoned" })
		.where("outcome", "=", "pending")
		.where("at", "<", new Date(now.getTime() - 15 * 60_000).toISOString())
		.execute();
}

function aggregate(db: Queryable) {
	return db
		.selectFrom("ai_usage")
		.select([
			sql<number>`count(*)`.as("requests"),
			sql<number>`count(*) filter (where purpose <> 'models')`.as("calls"),
			sql<number>`coalesce(sum(input_tokens),0)`.as("inputTokens"),
			sql<number>`coalesce(sum(output_tokens),0)`.as("outputTokens"),
		]);
}

function state(used: number, limit: number | null, warningPercent: number) {
	if (limit === null) return "ok";
	if (used >= limit) return "exceeded";
	return used * 100 >= limit * warningPercent ? "warning" : "ok";
}

async function quotaError(db: Queryable, month: string, timeZone: string, calls = 1) {
	const limits = await readSetting(db, "aiLimits");
	if (limits.monthlyCalls === null && limits.monthlyTokens === null) return null;
	const totals = await aggregate(db).where("month", "=", month).executeTakeFirstOrThrow();
	const checks = [
		["calls", limits.monthlyCalls, totals.calls],
		["tokens", limits.monthlyTokens, totals.inputTokens + totals.outputTokens],
	] as const;
	for (const [which, limit, usage] of checks) {
		// There is no advance token count. Even a minimal answer needs a token per call.
		if (limit !== null && usage + calls > limit) {
			const resetsAt = resetTime(month, timeZone);
			const details = { which, limit, usage, resetsAt };
			if (calls > 1) {
				const minimum = which === "tokens" ? " Each card needs at least one token." : "";
				return new AppError(
					"quota_exceeded",
					`Not enough AI quota left this month for ${calls} cards (${usage}/${limit} ${which} used).${minimum} Try fewer cards or raise the limit.`,
					{ details: { ...details, selectedCards: calls } },
				);
			}
			return new AppError(
				"quota_exceeded",
				`Monthly AI limit reached (${usage}/${limit} ${which}). Raise the limit or try again after ${resetsAt}.`,
				{ details },
			);
		}
	}
	return null;
}

/** Avoid queueing an entire batch that cannot start. Each job still reserves its own call. */
export async function checkAiQuota(ctx: Pick<AppContext, "db" | "now" | "config">, calls = 1) {
	const { timeZone } = ctx.config;
	const now = ctx.now();
	await abandonStale(ctx.db, now);
	const error = await quotaError(ctx.db, localDate(timeZone, now).slice(0, 7), timeZone, calls);
	if (error) throw error;
}

// SQLite acquires its write lock on the cleanup UPDATE, before reading the counters.
// Postgres serializes transactions per installation. Never hold either lock over the network.
async function reserve(ctx: AppContext, llm: StructuredLLM, purpose: AiPurpose) {
	const result = await ctx.db.transaction().execute(async (tx) => {
		const now = ctx.now();
		const { timeZone } = ctx.config;
		const month = localDate(timeZone, now).slice(0, 7);
		await abandonStale(tx, now);
		if (purpose !== "models") {
			const error = await quotaError(tx, month, timeZone);
			// Commit the cleanup even when this reservation is refused.
			if (error) return error;
		}
		const id = newId();
		await tx
			.insertInto("ai_usage")
			.values({
				id,
				at: now.toISOString(),
				month,
				provider: llm.provider,
				model: purpose === "models" ? "" : llm.model,
				purpose,
				input_tokens: 0,
				output_tokens: 0,
				outcome: "pending",
				error_code: "",
			})
			.execute();
		return id;
	});
	if (result instanceof AppError) throw result;
	return result;
}

type Listing = Pick<StructuredLLM, "provider" | "model" | "listModels">;
type Source = LlmSettings | StructuredLLM;

export function meteredLLM(ctx: AppContext, purpose: "models", source: Source): Listing;
export function meteredLLM(
	ctx: AppContext,
	purpose: Exclude<AiPurpose, "models">,
	source: Source,
	validate?: (value: unknown) => void,
): StructuredLLM;
export function meteredLLM(
	ctx: AppContext,
	purpose: AiPurpose,
	source: Source,
	validate?: (value: unknown) => void,
): StructuredLLM | Listing {
	const llm = "generate" in source ? source : createStructuredLLM(source);
	async function run<T>(kind: AiPurpose, call: (report: UsageListener) => Promise<T>) {
		const id = await reserve(ctx, llm, kind);
		let errorCode = "";
		let counts: Pick<AiUsageTable, "model" | "input_tokens" | "output_tokens"> | undefined;
		try {
			return await call(({ model, usage }) => {
				// Keep the configured model for letters. A provider could echo draft text in metadata.
				counts = {
					model: kind === "letter" ? llm.model : model,
					input_tokens: usage.inputTokens,
					output_tokens: usage.outputTokens,
				};
			});
		} catch (error) {
			errorCode = error instanceof AppError ? error.code : "internal";
			throw error;
		} finally {
			await ctx.db
				.updateTable("ai_usage")
				.set({ ...counts, outcome: errorCode ? "error" : "ok", error_code: errorCode })
				.where("id", "=", id)
				.execute();
		}
	}
	const listing: Listing = {
		provider: llm.provider,
		model: llm.model,
		listModels: (signal) => run("models", () => llm.listModels(signal)),
	};
	if (purpose === "models") return listing;
	const research = llm.research?.bind(llm);
	return {
		...listing,
		...(research && {
			research: (request) => run("research", (report) => research(request, report)),
		}),
		generate: (request) =>
			run(purpose, async (report) => {
				const result = await llm.generate(request, report);
				report(result);
				// Count a schema failure as a failed call, retaining the reported token usage.
				validate?.(result.value);
				return result;
			}),
		probe: (signal) => run("probe", (report) => llm.probe(signal, report)),
	};
}

function emptyTotals(): AiTotals {
	return { requests: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
}
function add(to: AiTotals, row: AiTotals) {
	to.requests += row.requests;
	to.calls += row.calls;
	to.inputTokens += row.inputTokens;
	to.outputTokens += row.outputTokens;
}

export async function getAiUsage(
	ctx: AppContext,
	selected?: string,
	scope: TokenScope = "write",
): Promise<AiUsage> {
	const now = ctx.now();
	const { timeZone } = ctx.config;
	const month = selected ?? localDate(timeZone, now).slice(0, 7);
	const months = Array.from({ length: 12 }, (_, i) => ({
		month: shiftMonth(month, i - 11),
		...emptyTotals(),
	}));
	const byMonth = new Map(months.map((item) => [item.month, item]));
	const byPurpose = AI_PURPOSES.map((purpose) => ({ purpose, ...emptyTotals() }));
	const models = new Map<string, AiUsage["byModel"][number]>();
	// The totals count pending and abandoned reservations alike.
	if (scope === "write") await abandonStale(ctx.db, now);
	const limits = await readSetting(ctx.db, "aiLimits");
	// All breakdowns come from the same snapshot, even if a pending call finishes as we read.
	const rows = await aggregate(ctx.db)
		.select(["month", "provider", "model", "purpose"])
		.where("month", ">=", shiftMonth(month, -11))
		.where("month", "<=", month)
		.groupBy(["month", "provider", "model", "purpose"])
		.orderBy("provider")
		.orderBy("model")
		.execute();
	for (const row of rows) {
		const monthly = byMonth.get(row.month);
		if (monthly) add(monthly, row);
		if (row.month !== month) continue;
		const category = byPurpose.find((item) => item.purpose === row.purpose);
		if (category) add(category, row);
		const { provider, model } = row;
		const key = JSON.stringify([provider, model]);
		const entry = models.get(key) ?? { provider, model, ...emptyTotals() };
		add(entry, row);
		models.set(key, entry);
	}
	const totals = byMonth.get(month) ?? emptyTotals();
	return aiUsageSchema.parse({
		month,
		resetsAt: resetTime(month, timeZone),
		limits,
		months,
		byPurpose,
		byModel: [...models.values()],
		totals,
		state: {
			calls: state(totals.calls, limits.monthlyCalls, limits.warningPercent),
			tokens: state(
				totals.inputTokens + totals.outputTokens,
				limits.monthlyTokens,
				limits.warningPercent,
			),
		},
	});
}
