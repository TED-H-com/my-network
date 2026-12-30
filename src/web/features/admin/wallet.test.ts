import { expect, it } from "vitest";
import { decide, defaults, schedulePicture, step, walletQuery } from "./wallet.ts";

it("limits the encoded wallet query to 4096 bytes inclusive", () => {
	for (const size of [4096, 4097]) {
		const name = `紙${"a".repeat(size - 18)}`;
		const result = walletQuery({
			...defaults,
			categories: [
				{ name, count: 1, selected: true },
				{ name: "other", count: 1, selected: false },
			],
		});
		expect(new TextEncoder().encode(result.query)).toHaveLength(size);
		expect(result.tooLong).toBe(size > 4096);
	}
	expect(walletQuery(defaults)).toEqual({ query: "", tooLong: false });
});
it("derives review, polling and results from the attached status", () => {
	expect([
		step(undefined),
		step("idle"),
		step("running"),
		step("cancelling"),
		step("done"),
		step("cancelled"),
	]).toEqual(["review", "review", "progress", "progress", "results", "results"]);
});
it("leaves an untouched row out and distinguishes every explicit decision", () => {
	expect(decide(1, "")).toBeUndefined();
	for (const action of ["new", "draft", "skip"])
		expect(decide(2, action)).toEqual({ position: 2, action });
	expect(decide(3, "match")).toEqual({ position: 3, action: "merge", personId: "match" });
});
it("admits four pictures and releases departed readers and queued rows in order", async () => {
	const started: number[] = [];
	const aborted: number[] = [];
	const release = Array.from({ length: 7 }, (_, index) =>
		schedulePicture(
			(signal) =>
				new Promise<void>((resolve) => {
					started.push(index);
					signal.addEventListener("abort", () => {
						aborted.push(index);
						resolve();
					});
				}),
		),
	);
	expect(started).toEqual([0, 1, 2, 3]);
	release[4]?.();
	release[1]?.();
	await Promise.resolve();
	expect(aborted).toEqual([1]);
	expect(started).toEqual([0, 1, 2, 3, 5]);
	release[0]?.();
	await Promise.resolve();
	expect(started).toEqual([0, 1, 2, 3, 5, 6]);
	for (const cancel of release) cancel();
});
