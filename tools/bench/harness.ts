import { readFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import type { SqlDialect } from "../../src/server/db/schema.ts";
import { AppError, badRequest } from "../../src/shared/errors.ts";

export const suites = [
	"api",
	"import",
	"export",
	"backup",
	"cards",
	"imaging",
	"faces",
	"pipeline",
] as const;
export type Suite = (typeof suites)[number];

export function statistics(samples: readonly number[]) {
	if (!samples.length || !samples.every(Number.isFinite)) {
		throw badRequest("Expected finite timing samples");
	}
	const sorted = [...samples].sort((a, b) => a - b);
	const at = (index: number) => {
		const value = sorted[index];
		if (value === undefined) throw new AppError("internal", "Invalid sample rank");
		return value;
	};
	const n = sorted.length;
	return {
		median: (at(Math.floor((n - 1) / 2)) + at(Math.floor(n / 2))) / 2,
		// Nearest rank, including for small runs where the p95 is the maximum.
		p95: at(Math.ceil(n * 0.95) - 1),
		min: at(0),
		max: at(n - 1),
	};
}

interface Hooks {
	before?: () => Promise<void>;
	after?: () => Promise<void>;
}

interface Counts {
	warmup: number;
	runs: number;
}

export async function measure<T>(name: string, fn: () => Promise<T>, options: Counts & Hooks) {
	const { warmup, runs, before, after } = options;
	if (!Number.isSafeInteger(warmup) || warmup < 0 || !Number.isSafeInteger(runs) || runs < 1) {
		throw badRequest("Expected non-negative warmup and positive runs");
	}
	const samplesMs: number[] = [];
	const rssBefore = process.memoryUsage().rss;
	async function run(timed: boolean) {
		await before?.();
		try {
			const start = process.hrtime.bigint();
			const result = await fn();
			if (timed) samplesMs.push(Number(process.hrtime.bigint() - start) / 1e6);
			return result;
		} finally {
			await after?.();
		}
	}
	for (let i = 0; i < warmup; i++) await run(false);
	for (let i = 1; i < runs; i++) await run(true);
	const last = await run(true);
	const rssAfter = process.memoryUsage().rss;
	return {
		last,
		timing: { name, warmup, runs, samplesMs, ...statistics(samplesMs), rssBefore, rssAfter },
	};
}

interface Subject {
	suite: Suite;
	dialect: SqlDialect | "none";
	size: string;
}

type Timing = Awaited<ReturnType<typeof measure>>["timing"];
export type Row = Subject & Timing & { bytes?: number };
export type Issue = Subject & { status: "skipped" | "failed"; reason: string };
export interface Results {
	rows: Row[];
	issues: Issue[];
}

export class Bench {
	readonly subject: Subject;
	readonly counts: Counts;
	readonly rows: Row[];

	constructor(subject: Subject, counts: Counts, rows: Row[]) {
		this.subject = subject;
		this.counts = counts;
		this.rows = rows;
	}

	async time<T>(
		name: string,
		fn: () => Promise<T>,
		options: Hooks & { bytes?: (value: T) => number; size?: string } = {},
	) {
		const { suite, dialect } = this.subject;
		const size = options.size ?? this.subject.size;
		process.stderr.write(
			`[${dialect} · ${size}] ${suite} · ${name} (${this.counts.warmup} warm-up, ${this.counts.runs} timed)\n`,
		);
		const { last, timing } = await measure(name, fn, { ...this.counts, ...options });
		const row: Row = { ...this.subject, size, ...timing };
		if (options.bytes) {
			row.bytes = options.bytes(last);
			if (!row.bytes) throw new AppError("internal", `Empty output from ${name}`);
		}
		this.rows.push(row);
		return last;
	}
}

async function read(path: string) {
	try {
		return (await readFile(path, "utf8")).trim();
	} catch {
		return "";
	}
}

// Worktrees have their own HEAD but keep branch refs in the common repository.
async function commit(root: string) {
	const dot = join(root, ".git");
	const pointer = await read(dot);
	const dir = pointer.startsWith("gitdir: ") ? resolve(root, pointer.slice(8)) : dot;
	const head = await read(join(dir, "HEAD"));
	let sha = head;
	if (head.startsWith("ref: ")) {
		const ref = head.slice(5);
		const common = resolve(dir, await read(join(dir, "commondir")));
		sha = await read(join(common, ref));
		if (!sha) {
			const packed = await read(join(common, "packed-refs"));
			sha =
				packed
					.split("\n")
					.find((line) => line.endsWith(` ${ref}`))
					?.split(" ")[0] ?? "";
		}
	}
	return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ? sha : null;
}

export async function environment(root = resolve(import.meta.dirname, "../..")) {
	const processors = cpus();
	return {
		cpu: processors[0]?.model ?? "unknown CPU",
		logicalCpus: processors.length,
		totalMemoryBytes: totalmem(),
		platform: process.platform,
		arch: process.arch,
		node: process.version,
		commit: await commit(root),
	};
}
