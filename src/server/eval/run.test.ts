import { afterEach, expect, it, vi } from "vitest";
import { bilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { emptyExtraction } from "../../shared/extraction.ts";
import {
	type EvalCase,
	expectedCardSchema,
	formatEvalReport,
	type ReadOutcome,
	runEval,
} from "./index.ts";

const first = expectedCardSchema.parse({
	person: { name: { local: "王範例", latin: "Ada Example" } },
	identities: [
		{
			organization: { local: "範例科技" },
			titles: [{ latin: "Engineer" }],
			contacts: [{ kind: "phone", value: "02 0000 0000" }],
		},
	],
	sharedContacts: [{ kind: "email", value: "ada@example.org" }],
});
const last = expectedCardSchema.parse({
	person: { name: { local: "見本花子", latin: "Hanako Sample" } },
	identities: [
		{
			organization: { latin: "Example Lab" },
			department: { local: "研究部" },
			titles: [{ local: "部長" }],
			contacts: [{ kind: "email", value: "hanako@example.org" }],
		},
	],
	sharedContacts: [{ kind: "website", value: "https://example.org" }],
});
const cases: EvalCase[] = [
	{ name: "perfect", front: "/perfect.jpg", back: null, expected: first },
	{ name: "failed", front: "/failed.jpg", back: null, expected: first },
	{ name: "imperfect", front: "/imperfect.jpg", back: null, expected: last },
];

function perfect(): ReadOutcome {
	const extraction = emptyExtraction();
	extraction.person.name = bilingual("王範例", "Ada Example");
	extraction.identities.push({
		organization: bilingual("範例科技"),
		organizationKind: "company",
		department: bilingual(),
		titles: [bilingual("", "Engineer")],
		contacts: [{ kind: "phone", label: "", value: "0200000000", extension: "", valueLatin: "" }],
	});
	extraction.sharedContacts.push({
		kind: "email",
		value: "ada@example.org",
		label: "",
		extension: "",
		valueLatin: "",
	});
	return { extraction, model: "model-a", usage: { inputTokens: 100, outputTokens: 20 } };
}

function imperfect(): ReadOutcome {
	const extraction = emptyExtraction();
	extraction.person.name = bilingual("", "見本花子");
	extraction.identities.push(
		{
			organization: bilingual("", "Example Lab"),
			organizationKind: "company",
			department: bilingual(),
			titles: [],
			contacts: [
				{ kind: "email", label: "", value: "hanak0@example.org", extension: "", valueLatin: "" },
			],
		},
		{
			organization: bilingual(),
			organizationKind: "other",
			department: bilingual(),
			titles: [bilingual("部長")],
			contacts: [],
		},
	);
	extraction.sharedContacts.push(
		{ kind: "website", value: "WWW.EXAMPLE.ORG/", label: "", extension: "", valueLatin: "" },
		{ kind: "address", value: "範例路", label: "", extension: "", valueLatin: "" },
	);
	extraction.uncertain = [
		{ path: "person.name.latin", reason: "Blurred" },
		{ path: "sharedContacts[0].value", reason: "Small" },
	];
	return { extraction, model: "model-b", usage: { inputTokens: 90, outputTokens: 21 } };
}

afterEach(() => {
	vi.useRealTimers();
});

it("bounds simultaneous reads, continues after a failure and reports in input order", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "performance", "Date"] });
	let active = 0;
	let peak = 0;
	const progress: [number, number, string][] = [];
	const pending = runEval({
		cases,
		async read({ name }, signal) {
			expect(signal.aborted).toBe(false);
			active++;
			peak = Math.max(peak, active);
			await new Promise((resolve) =>
				setTimeout(resolve, name === "perfect" ? 30 : name === "failed" ? 10 : 5),
			);
			active--;
			if (name === "failed") {
				throw new AppError("upstream_failed", "Response\n cut short", {
					details: { reason: "truncated" },
				});
			}
			return name === "perfect" ? perfect() : imperfect();
		},
		onProgress: (...args) => progress.push(args),
	});
	await vi.runAllTimersAsync();
	const report = await pending;
	expect(peak).toBe(2);
	expect(progress).toEqual([
		[1, 3, "failed"],
		[2, 3, "imperfect"],
		[3, 3, "perfect"],
	]);
	expect(report.cases.map((item) => item.name)).toEqual(["perfect", "failed", "imperfect"]);
	expect(report.models).toEqual(["model-a", "model-b"]);
	expect(Date.parse(report.finishedAt) - Date.parse(report.startedAt)).toBe(30);
	expect(report.cases[1]).toEqual({
		name: "failed",
		ms: 10,
		score: null,
		failure: "upstream_failed/truncated: Response cut short",
		usage: null,
	});
	expect(report.cases[2]?.usage).toEqual({ inputTokens: 90, outputTokens: 21 });

	const one = {
		expected: 1,
		correct: 1,
		wrongSide: 0,
		missing: 0,
		extra: 0,
		recall: 1,
		precision: 1,
	};
	const two = { ...one, expected: 2, correct: 2 };
	expect(report.totals).toEqual({
		cases: 3,
		read: 2,
		failed: 1,
		perfectCards: 1,
		groups: {
			name: {
				expected: 4,
				correct: 2,
				wrongSide: 1,
				missing: 1,
				extra: 0,
				recall: 0.5,
				precision: 2 / 3,
			},
			organization: two,
			department: {
				expected: 1,
				correct: 0,
				wrongSide: 0,
				missing: 1,
				extra: 0,
				recall: 0,
				precision: null,
			},
			title: two,
			phone: one,
			email: {
				expected: 2,
				correct: 1,
				wrongSide: 0,
				missing: 1,
				extra: 1,
				recall: 0.5,
				precision: 0.5,
			},
			address: {
				expected: 0,
				correct: 0,
				wrongSide: 0,
				missing: 0,
				extra: 1,
				recall: null,
				precision: 0,
			},
			other_contact: one,
		},
		local: { expected: 5, correct: 3, recall: 0.6 },
		latin: { expected: 4, correct: 3, recall: 0.75 },
		titlePairs: { expected: 2, correct: 1, rate: 0.5 },
		contactPairs: { expected: 2, correct: 1, rate: 0.5 },
		identityCountExact: { cases: 2, exact: 1 },
		uncertain: { marked: 2, justified: 1 },
		latencyMs: { p50: 5, p95: 30 },
		tokens: { input: 190, output: 41 },
	});

	const summary = formatEvalReport(report);
	expect(summary).toContain("model-a, model-b");
	expect(summary).toContain("3 total, 2 read, 1 failed, 1 perfect");
	expect(summary).toMatch(/name\s+4\s+2\s+1\s+1\s+0\s+50.0%\s+66.7%/);
	expect(summary).toContain("3/5 (60.0%)");
	expect(summary).toContain("3/4 (75.0%)");
	expect(summary).toContain("Title pairs   1/2 (50.0%)");
	expect(summary).toContain("Contact pairs  1/2 (50.0%)");
	expect(summary).toContain("p50 5 ms, p95 30 ms");
	expect(summary).toContain("190 input, 41 output");
	expect(summary).toContain("one missing plus one extra");
	expect(summary).not.toContain("hanak0");
	const full = formatEvalReport(report, { perCase: true });
	expect(full).toContain("upstream_failed/truncated: Response cut short");
	expect(full).toContain("imperfect  5 ms  facts 3/7");
	expect(full).toContain("wrong_side  name.local  見本花子");
	expect(full).toContain("extra  email  hanak0@example.org");
});

it("passes the abort signal, waits for in-flight reads and starts no more", async () => {
	const controller = new AbortController();
	const signals: AbortSignal[] = [];
	const pending = runEval({
		cases,
		signal: controller.signal,
		concurrency: 2,
		async read({ name }, signal) {
			signals.push(signal);
			await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
			if (name === "failed") throw new Error("cancelled");
			return perfect();
		},
	});
	controller.abort();
	const report = await pending;
	expect(signals).toEqual([controller.signal, controller.signal]);
	// The read that finished counts. The one that was cut short is left out: being stopped by
	// the caller is not a failure of the provider.
	expect(report.cases.map((item) => item.name)).toEqual(["perfect"]);
	expect(report.totals).toMatchObject({ cases: 1, read: 1, failed: 0 });
});

it("keeps the order of the cases when an interrupted read leaves a gap", async () => {
	const controller = new AbortController();
	const report = await runEval({
		cases,
		signal: controller.signal,
		concurrency: 3,
		async read({ name }, signal) {
			if (name === "imperfect") return imperfect();
			await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
			if (name === "perfect") throw new AppError("upstream_timeout", "Stopped");
			return perfect();
		},
		onProgress(done) {
			// Stop once the quick one is in; the other two are still under way.
			if (done === 1) controller.abort();
		},
	});
	expect(report.cases.map((item) => item.name)).toEqual(["failed", "imperfect"]);
	expect(report.totals).toMatchObject({ cases: 2, read: 2, failed: 0 });
	expect(report.models).toEqual(["model-a", "model-b"]);
});

it("counts a card as perfect only when nothing was added to what it prints", async () => {
	const [card] = cases;
	if (card === undefined) throw new Error("no case");
	const exact = await runEval({ cases: [card], read: async () => perfect() });
	expect(exact.totals.perfectCards).toBe(1);

	// Everything printed was read, and a fax number that is not on the card came with it.
	const invented = await runEval({
		cases: [card],
		async read() {
			const outcome = perfect();
			outcome.extraction.sharedContacts.push({
				kind: "fax",
				label: "",
				value: "02 0000 0001",
				extension: "",
				valueLatin: "",
			});
			return outcome;
		},
	});
	expect(invented.totals.groups.phone).toMatchObject({ expected: 1, correct: 1, extra: 1 });
	expect(invented.totals.perfectCards).toBe(0);
});

it("reports null rates and no reads for pre-aborted input", async () => {
	const report = await runEval({ cases, signal: AbortSignal.abort(), read: async () => perfect() });
	expect(report.cases).toEqual([]);
	expect(report.models).toEqual([]);
	expect(report.totals).toMatchObject({
		cases: 0,
		read: 0,
		failed: 0,
		local: { recall: null },
		latin: { recall: null },
		titlePairs: { rate: null },
		contactPairs: { rate: null },
		groups: { name: { recall: null, precision: null } },
		latencyMs: { p50: null, p95: null },
	});
	expect(formatEvalReport(report)).not.toMatch(/NaN|Infinity|null/);
});

it("honors an explicit serial limit and deduplicates models", async () => {
	let active = 0;
	let peak = 0;
	const report = await runEval({
		cases,
		concurrency: 1,
		async read() {
			peak = Math.max(peak, ++active);
			await Promise.resolve();
			active--;
			return perfect();
		},
	});
	expect(peak).toBe(1);
	expect(report.models).toEqual(["model-a"]);
});

it.each([0, -1, 1.5, Number.NaN])("rejects invalid concurrency %s", async (concurrency) => {
	await expect(runEval({ cases, concurrency, read: async () => perfect() })).rejects.toMatchObject({
		code: "bad_request",
	});
});

it("uses nearest ranks for 20 successful reads, excluding a slow failure", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
	const inputs = Array.from({ length: 21 }, (_, i) => ({
		name: String(21 - i),
		front: "/example.jpg",
		back: null,
		expected: first,
	}));
	const pending = runEval({
		cases: inputs,
		concurrency: 1,
		async read({ name }) {
			await new Promise((resolve) => setTimeout(resolve, Number(name)));
			if (name === "21") throw new Error("Timeout");
			return perfect();
		},
	});
	await vi.runAllTimersAsync();
	expect((await pending).totals.latencyMs).toEqual({ p50: 10, p95: 19 });
});

it("keeps terminal control codes and undefined ratios out of an all-failed report", async () => {
	const report = await runEval({
		cases,
		async read() {
			throw new AppError("upstream_failed", "\u001b[31mError\u001b[0m");
		},
	});
	expect(report.totals).toMatchObject({
		cases: 3,
		read: 0,
		failed: 3,
		latencyMs: { p50: null, p95: null },
	});
	const output = formatEvalReport(report, { perCase: true });
	expect(output).toContain("upstream_failed: Error");
	expect(output).not.toContain("\u001b");
	expect(output).not.toContain("0/0");
});

it("stops scheduling if progress reporting fails", async () => {
	let started = 0;
	await expect(
		runEval({
			cases,
			async read() {
				started++;
				return perfect();
			},
			onProgress() {
				throw new Error("Output closed");
			},
		}),
	).rejects.toMatchObject({ code: "internal", cause: expect.any(Error) });
	expect(started).toBe(2);
});
