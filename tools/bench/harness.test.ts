import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AppError } from "../../src/shared/errors.ts";
import { environment, measure, statistics } from "./harness.ts";

it("sorts numerically without changing sample order and takes the midpoint for even counts", () => {
	const samples = [12, 1, 10, 2];
	expect(statistics(samples)).toEqual({ min: 1, median: 6, p95: 12, max: 12 });
	expect(samples).toEqual([12, 1, 10, 2]);
	expect(statistics([3, 1, 2]).median).toBe(2);
	expect(statistics([0.3])).toEqual({ min: 0.3, median: 0.3, p95: 0.3, max: 0.3 });
});

it("uses the nearest rank for p95", () => {
	expect(statistics(Array.from({ length: 20 }, (_, i) => i + 1)).p95).toBe(19);
	expect(statistics(Array.from({ length: 21 }, (_, i) => i + 1)).p95).toBe(20);
	expect(() => statistics([])).toThrow();
	expect(() => statistics([2, Number.NaN, 3])).toThrow();
});

it("warms up first, saves only timed samples and returns the final output", async () => {
	const events: string[] = [];
	const { timing, last } = await measure("sample", async () => events.push("task"), {
		warmup: 2,
		runs: 3,
		before: async () => {
			events.push("setup");
		},
		after: async () => {
			events.push("dispose");
		},
	});
	expect(events).toEqual(Array(5).fill(["setup", "task", "dispose"]).flat());
	expect(last).toBe(14);
	expect(timing.samplesMs).toHaveLength(3);
	expect(timing).toMatchObject({
		name: "sample",
		warmup: 2,
		runs: 3,
		...statistics(timing.samplesMs),
	});
	expect(timing.min).toBeGreaterThanOrEqual(0);
	expect(timing.rssBefore).toBeGreaterThan(0);
	expect(timing.rssAfter).toBeGreaterThan(0);
});

it("cleans up failed samples and refuses zero timed runs", async () => {
	let closed = false;
	await expect(
		measure(
			"failure",
			async () => {
				throw new AppError("internal", "sample failed");
			},
			{
				runs: 1,
				warmup: 0,
				after: async () => {
					closed = true;
				},
			},
		),
	).rejects.toThrow("sample failed");
	expect(closed).toBe(true);
	await expect(measure("invalid", async () => 1, { runs: 0, warmup: 0 })).rejects.toThrow();
});

it("reports the environment with a detached HEAD, a worktree branch, or no checkout", async () => {
	const root = await mkdtemp(join(tmpdir(), "mn-head-"));
	try {
		expect(await environment(root)).toMatchObject({
			commit: null,
			node: process.version,
			platform: process.platform,
		});
		const dir = join(root, "worktrees", "bench");
		const sha = "a".repeat(40);
		await mkdir(dir, { recursive: true });
		await writeFile(join(root, ".git"), "gitdir: worktrees/bench\n");
		await writeFile(join(dir, "HEAD"), sha);
		expect((await environment(root)).commit).toBe(sha);
		await writeFile(join(dir, "HEAD"), "ref: refs/heads/test\n");
		await writeFile(join(dir, "commondir"), "../..");
		await writeFile(join(root, "packed-refs"), `${sha} refs/heads/test\n`);
		expect((await environment(root)).commit).toBe(sha);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
