import { AppError, badRequest } from "../../shared/errors.ts";
import { describeFailure, formatFailure } from "../../shared/failure.ts";
import type { ReadCardResult } from "../extract/read.ts";
import type { EvalCase } from "./load.ts";
import { type CardScore, type FactGroup, scoreCard } from "./score.ts";

export type ReadOutcome = ReadCardResult;

export interface EvalOptions {
	cases: readonly EvalCase[];
	read: (item: EvalCase, signal: AbortSignal) => Promise<ReadOutcome>;
	concurrency?: number;
	signal?: AbortSignal;
	onProgress?: (done: number, total: number, name: string) => void;
}

interface GroupTotals {
	expected: number;
	correct: number;
	wrongSide: number;
	missing: number;
	extra: number;
	recall: number | null;
	precision: number | null;
}

interface SideTotals {
	expected: number;
	correct: number;
	recall: number | null;
}

interface PairTotals {
	expected: number;
	correct: number;
	rate: number | null;
}

interface CaseResult {
	name: string;
	ms: number;
	score: CardScore | null;
	failure: string | null;
	usage: ReadOutcome["usage"] | null;
}

export interface EvalReport {
	startedAt: string;
	finishedAt: string;
	models: string[];
	cases: CaseResult[];
	totals: {
		cases: number;
		read: number;
		failed: number;
		groups: Record<FactGroup, GroupTotals>;
		local: SideTotals;
		latin: SideTotals;
		titlePairs: PairTotals;
		contactPairs: PairTotals;
		identityCountExact: { cases: number; exact: number };
		uncertain: { marked: number; justified: number };
		perfectCards: number;
		latencyMs: { p50: number | null; p95: number | null };
		tokens: { input: number; output: number };
	};
}

function emptyGroup(): GroupTotals {
	return {
		expected: 0,
		correct: 0,
		wrongSide: 0,
		missing: 0,
		extra: 0,
		recall: null,
		precision: null,
	};
}

function rate(correct: number, total: number): number | null {
	return total === 0 ? null : correct / total;
}

function summarize(cases: CaseResult[]): EvalReport["totals"] {
	const groups: Record<FactGroup, GroupTotals> = {
		name: emptyGroup(),
		organization: emptyGroup(),
		department: emptyGroup(),
		title: emptyGroup(),
		phone: emptyGroup(),
		email: emptyGroup(),
		address: emptyGroup(),
		other_contact: emptyGroup(),
	};
	const local: SideTotals = { expected: 0, correct: 0, recall: null };
	const latin = { ...local };
	const titlePairs: PairTotals = { expected: 0, correct: 0, rate: null };
	const contactPairs = { ...titlePairs };
	const identityCountExact = { cases: 0, exact: 0 };
	const uncertain = { marked: 0, justified: 0 };
	const tokens = { input: 0, output: 0 };
	const times: number[] = [];
	let perfectCards = 0;
	for (const { score, usage, ms } of cases) {
		if (!score) continue;
		times.push(ms);
		tokens.input += usage?.inputTokens ?? 0;
		tokens.output += usage?.outputTokens ?? 0;
		identityCountExact.cases++;
		if (score.identities.expected === score.identities.actual) identityCountExact.exact++;
		titlePairs.expected += score.titlePairs.expected;
		titlePairs.correct += score.titlePairs.correct;
		contactPairs.expected += score.contactPairs.expected;
		contactPairs.correct += score.contactPairs.correct;
		uncertain.marked += score.uncertain.marked;
		uncertain.justified += score.uncertain.justified;
		if (score.facts.every((fact) => fact.outcome === "correct")) perfectCards++;
		for (const { group, side, outcome } of score.facts) {
			const counts = groups[group];
			counts[outcome === "wrong_side" ? "wrongSide" : outcome]++;
			if (outcome === "extra") continue;
			counts.expected++;
			if (side !== null) {
				const script = side === "local" ? local : latin;
				script.expected++;
				if (outcome === "correct") script.correct++;
			}
		}
	}
	for (const group of Object.values(groups)) {
		group.recall = rate(group.correct, group.expected);
		group.precision = rate(group.correct, group.correct + group.wrongSide + group.extra);
	}
	for (const side of [local, latin]) side.recall = rate(side.correct, side.expected);
	for (const pair of [titlePairs, contactPairs]) pair.rate = rate(pair.correct, pair.expected);
	times.sort((a, b) => a - b);
	const percentile = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null;
	return {
		cases: cases.length,
		read: times.length,
		failed: cases.length - times.length,
		groups,
		local,
		latin,
		titlePairs,
		contactPairs,
		identityCountExact,
		uncertain,
		perfectCards,
		latencyMs: { p50: percentile(0.5), p95: percentile(0.95) },
		tokens,
	};
}

export async function runEval(options: EvalOptions): Promise<EvalReport> {
	const {
		cases,
		read,
		concurrency = 2,
		signal = new AbortController().signal,
		onProgress,
	} = options;
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw badRequest("Evaluation concurrency must be a positive integer");
	}
	const startedAt = new Date().toISOString();
	const results: (CaseResult | undefined)[] = [];
	const models: (string | undefined)[] = [];
	let progressError: AppError | undefined;
	let next = 0;
	let done = 0;
	async function worker() {
		while (!signal.aborted && !progressError && next < cases.length) {
			const index = next++;
			const item = cases[index];
			if (!item) break;
			const { name } = item;
			const start = performance.now();
			try {
				const { extraction, model, usage } = await read(item, signal);
				const ms = Math.round(performance.now() - start);
				const score = scoreCard(item.expected, extraction);
				results[index] = { name, ms, score, usage, failure: null };
				models[index] = model;
			} catch (error) {
				// A read cut short by the caller's own stop says nothing about the provider: it is
				// left out of the report instead of being counted as a failure.
				if (signal.aborted) continue;
				results[index] = {
					name,
					ms: Math.round(performance.now() - start),
					score: null,
					failure: formatFailure(describeFailure(error)),
					usage: null,
				};
			}
			done++;
			try {
				if (!progressError) onProgress?.(done, cases.length, name);
			} catch (cause) {
				progressError = new AppError("internal", "Evaluation progress callback failed", { cause });
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
	if (progressError) throw progressError;
	// Interrupted reads leave gaps; what is reported is what ran to an end, in the order given.
	const finished = results.filter((result): result is CaseResult => result !== undefined);
	return {
		startedAt,
		finishedAt: new Date().toISOString(),
		models: [...new Set(models.filter((model) => model !== undefined))],
		cases: finished,
		totals: summarize(finished),
	};
}
