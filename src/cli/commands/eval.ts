import type { Command } from "commander";
import { resolveLlmSettings } from "../../server/domain/settings.ts";
import { formatEvalReport, loadEvalSet, runEval } from "../../server/eval/index.ts";
import { AppError } from "../../shared/errors.ts";
import { dataOption, type Installation, out, warn, withRuntime } from "../common.ts";

type Options = Installation & { concurrency?: string; json?: boolean; perCase?: boolean };

export function evalCommand(program: Command) {
	program
		.command("eval <folder>")
		.description("score card photos against matching .expected.json files (billed)")
		.addOption(dataOption())
		.option("--concurrency <n>", "number of cases at once (default 2)")
		.option("--json", "print the full report as JSON")
		.option("--per-case", "include individual results in the text report")
		.action(async (folder: string, options: Options) => {
			await withRuntime(options, async (ctx) => {
				const settings = await resolveLlmSettings(ctx);
				if (!settings)
					throw new AppError(
						"not_configured",
						"No AI provider configured. Choose a provider and model in Settings.",
					);
				const { meteredLLM } = await import("../../server/domain/ai-usage.ts");
				const llm = meteredLLM(ctx, "eval", settings);
				const { cases, problems } = await loadEvalSet(folder);
				for (const problem of problems) warn(problem);
				warn(
					`Each case makes one billed call to ${llm.provider} (${llm.model}). Cases: ${cases.length}.`,
				);
				const { read } = await import("../../server/eval/adapter.ts");
				const report = await runEval({
					cases,
					read: (item, signal) => read(ctx, settings, item, signal),
					...(options.concurrency === undefined
						? {}
						: { concurrency: Number(options.concurrency) }),
				});
				out(
					options.json
						? JSON.stringify(report)
						: formatEvalReport(report, { perCase: !!options.perCase }),
				);
				if (report.totals.failed)
					throw new AppError(
						"upstream_failed",
						`${report.totals.failed} card ${report.totals.failed === 1 ? "reading" : "readings"} failed. ${report.cases.find((c) => c.failure)?.failure ?? ""}`,
					);
			});
		});
}
