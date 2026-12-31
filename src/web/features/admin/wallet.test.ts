import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Router } from "wouter";
import { LanguageProvider } from "../../i18n/index.tsx";
import { WalletFailures } from "./WalletResults.tsx";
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

it("offers paging and retry only when available, with distinct saved links and safe reasons", () => {
	const message = "Private test message";
	const view = (saved: boolean) => {
		const children = createElement(WalletFailures, {
			page: () => {},
			review: () => {},
			busy: false,
			total: 202,
			status: saved
				? {
						failureOffset: 200,
						nextFailureCursor: null,
						unsaved: 0,
						failed: [
							{ position: 201, step: "draft", message, reason: "internal", cardId: "draft-id" },
							{
								position: 202,
								step: "confirmed",
								message,
								reason: "conflict",
								cardId: "confirmed-id",
							},
						],
					}
				: {
						failureOffset: 0,
						nextFailureCursor: "200",
						unsaved: 3,
						failed: [
							{ position: 1, step: "unsaved", message, reason: "not_found" },
							{ position: 2, step: "unsaved", message, reason: "organization_missing" },
							{ position: 3, step: "unsaved", message, reason: "wallet_picture_changed" },
						],
					},
		});
		const route = { ssrPath: "/export", children };
		const props = {
			initialLanguage: "en" as const,
			children: createElement(Router, route),
		};
		return renderToStaticMarkup(createElement(LanguageProvider, props));
	};
	const first = view(false);
	expect(first).toContain("Next failed records");
	expect(first).not.toContain("Previous failed records");
	expect(first).toContain("Review unsaved records (3)");
	expect(first).not.toContain("href=");
	expect(first).toContain("may have been deleted");
	expect(first).toContain("chosen organization");
	expect(first).toContain("picture");
	const last = view(true);
	expect(last).toContain("Previous failed records");
	expect(last).not.toContain("Next failed records");
	expect(last).not.toContain("Review unsaved");
	expect(last).toContain('href="/cards/draft-id"');
	expect(last).toContain('href="/cards/confirmed-id"');
	expect(last).toContain("Open draft for record 201");
	expect(last).toContain("Open confirmed card for record 202");
	expect(first + last).not.toContain(message);
});
