import { stripVTControlCharacters } from "node:util";
import type { EvalReport } from "./run.ts";

function percent(value: number | null): string {
	return value === null ? "-" : `${(100 * value).toFixed(1)}%`;
}

function fraction(correct: number, expected: number): string {
	return expected === 0 ? "-" : `${correct}/${expected}`;
}

function summary(counts: { correct: number; expected: number }, rate: number | null): string {
	return rate === null ? "-" : `${fraction(counts.correct, counts.expected)} (${percent(rate)})`;
}

function duration(ms: number | null): string {
	return ms === null ? "-" : `${ms} ms`;
}

function terminal(text: string): string {
	return stripVTControlCharacters(text).replace(/\p{Cc}/gu, " ");
}

export function formatEvalReport(report: EvalReport, options: { perCase?: boolean } = {}): string {
	const { totals } = report;
	const {
		groups,
		local,
		latin,
		titlePairs,
		contactPairs,
		identityCountExact,
		uncertain,
		latencyMs,
		tokens,
	} = totals;
	const rows = [
		["Field", "Expected", "Correct", "Wrong side", "Missing", "Extra", "Recall", "Precision"],
		...Object.entries(groups).map(([name, group]) => [
			name,
			String(group.expected),
			String(group.correct),
			String(group.wrongSide),
			String(group.missing),
			String(group.extra),
			percent(group.recall),
			percent(group.precision),
		]),
	];
	const widths = rows[0]?.map((_, i) => Math.max(...rows.map((row) => row[i]?.length ?? 0))) ?? [];
	const exact = fraction(identityCountExact.exact, identityCountExact.cases);
	const justified = fraction(uncertain.justified, uncertain.marked);
	const lines = [
		`Models  ${report.models.map(terminal).join(", ") || "-"}`,
		`Cases  ${totals.cases} total, ${totals.read} read, ` +
			`${totals.failed} failed, ${totals.perfectCards} perfect`,
		"",
		...rows.map((row) =>
			row
				.map((cell, i) => (i === 0 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0)))
				.join("  "),
		),
		"",
		`Local recall  ${summary(local, local.recall)}    Latin recall  ${summary(latin, latin.recall)}`,
		`Title pairs   ${summary(titlePairs, titlePairs.rate)}    ` +
			`Contact pairs  ${summary(contactPairs, contactPairs.rate)}`,
		`Exact identity count  ${exact}    Uncertain marks justified  ${justified}`,
		`Read latency  p50 ${duration(latencyMs.p50)}, p95 ${duration(latencyMs.p95)}`,
		`Tokens  ${tokens.input} input, ${tokens.output} output`,
		"",
		"A misread value counts as one missing plus one extra.",
		"Wrong side lowers both recall and precision. A dash means no data.",
		"A perfect card has every fact correct and no extras. Pairs are scored separately.",
		"An uncertain mark is justified when the value it points at is wrong, or is empty while",
		"the card has such a value that was not read. Marks from the server's own checks count too.",
	];
	if (options.perCase) {
		lines.push("", "Cases");
		for (const { name, ms, score, failure } of report.cases) {
			const label = `${terminal(name)}  ${duration(ms)}`;
			if (!score) {
				lines.push(`${label}  ${terminal(failure ?? "failed")}`);
				continue;
			}
			const correct = score.facts.filter((fact) => fact.outcome === "correct").length;
			const expected = score.facts.filter((fact) => fact.outcome !== "extra").length;
			lines.push(
				[
					label,
					`facts ${fraction(correct, expected)}`,
					`title pairs ${fraction(score.titlePairs.correct, score.titlePairs.expected)}`,
					`contact pairs ${fraction(score.contactPairs.correct, score.contactPairs.expected)}`,
				].join("  "),
			);
			for (const fact of score.facts) {
				if (fact.outcome === "correct") continue;
				const field = fact.side ? `${fact.group}.${fact.side}` : fact.group;
				lines.push(`  ${fact.outcome}  ${field}  ${terminal(fact.expected ?? fact.actual ?? "")}`);
			}
		}
	}
	return lines.join("\n");
}
