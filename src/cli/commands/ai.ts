import type { Command } from "commander";
import { readSetting, writeSetting } from "../../server/domain/settings.ts";
import { type AiLimits, aiLimitsSchema, aiMonthSchema } from "../../shared/api.ts";
import { badRequest } from "../../shared/errors.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

type Options = Installation & { json?: boolean };
type LimitOptions = Options & {
	calls?: string;
	tokens?: string;
	warning?: string;
	clear?: boolean;
};

function describe(limits: AiLimits) {
	return `Monthly limits: calls ${limits.monthlyCalls ?? "unlimited"}, tokens ${limits.monthlyTokens ?? "unlimited"}, warning ${limits.warningPercent}%`;
}

function parseCount(value: string) {
	if (!/^\d+$/.test(value)) throw badRequest("Expected a nonnegative integer");
	return Number(value);
}

function limit(value: string | undefined, current: number | null) {
	if (value === undefined) return current;
	return value === "clear" ? null : parseCount(value);
}

export function aiCommands(program: Command) {
	const ai = program.command("ai").description("inspect AI usage and manage monthly limits");
	ai.command("usage")
		.description("show calls and tokens by purpose and model")
		.addOption(dataOption())
		.option("--month <YYYY-MM>", "month in the installation time zone (default current)")
		.option("--json", "print usage as JSON")
		.action(async (options: Options & { month?: string }) => {
			const month = aiMonthSchema.optional().parse(options.month);
			await withRuntime(options, async (ctx) => {
				const { getAiUsage } = await import("../../server/domain/ai-usage.ts");
				const report = await getAiUsage(ctx, month);
				if (options.json) return out(JSON.stringify(report));
				const { totals, state } = report;
				out(
					`${report.month}  ${totals.calls} calls (${state.calls}), ${totals.inputTokens + totals.outputTokens} tokens (${state.tokens})`,
				);
				out(describe(report.limits));
				out(`Resets: ${report.resetsAt}`);
				out("Requests  Calls  Input  Output  Purpose / model");
				for (const row of [...report.byPurpose, ...report.byModel]) {
					const label = "purpose" in row ? row.purpose : `${row.provider} ${row.model}`;
					out(`${row.requests}  ${row.calls}  ${row.inputTokens}  ${row.outputTokens}  ${label}`);
				}
			});
		});
	ai.command("limits")
		.description("show monthly limits or update the specified values")
		.addOption(dataOption())
		.option("--calls <n>", "monthly billed calls, or clear")
		.option("--tokens <n>", "monthly input plus output tokens, or clear")
		.option("--warning <percent>", "warning threshold (1–100)")
		.option("--clear", "remove both limits and reset the warning percentage")
		.option("--json", "print limits as JSON")
		.action(async (options: LimitOptions) => {
			const { calls, tokens, warning, clear } = options;
			const updating = calls !== undefined || tokens !== undefined || warning !== undefined;
			if (clear && updating) throw badRequest("Use --clear on its own");
			await withRuntime(options, async (ctx) => {
				const result = await ctx.db.transaction().execute(async (tx) => {
					const current = await readSetting(tx, "aiLimits");
					if (!updating && !clear) return current;
					const limits = aiLimitsSchema.parse(
						clear
							? {}
							: {
									monthlyCalls: limit(calls, current.monthlyCalls),
									monthlyTokens: limit(tokens, current.monthlyTokens),
									warningPercent:
										warning === undefined ? current.warningPercent : parseCount(warning),
								},
					);
					await writeSetting(tx, ctx.now().toISOString(), "aiLimits", limits);
					return limits;
				});
				out(options.json ? JSON.stringify(result) : describe(result));
			});
		});
}
