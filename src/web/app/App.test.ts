import { expect, it, vi } from "vitest";
import { ApiError, errorFromResponse } from "../data/client.ts";
import { cardWarnings, peopleApi } from "../data/people.ts";
import { createDefaultQueryClient, shouldRetry } from "./App.tsx";

function delay(count: number, error: Error) {
	const retryDelay = createDefaultQueryClient().getDefaultOptions().queries?.retryDelay;
	expect.assert(typeof retryDelay === "function");
	return retryDelay(count, error);
}

it("retries a busy query twice", () => {
	const error = errorFromResponse(503, { error: { code: "busy" } });
	expect([0, 1, 2].map((count) => shouldRetry(count, error))).toEqual([true, true, false]);
});

it("waits three seconds before each busy query retry", () => {
	const error = errorFromResponse(503, {
		error: { code: "busy", details: { retryAfterSeconds: 3 } },
	});
	expect([0, 1].map((count) => delay(count, error))).toEqual([3000, 3000]);
});

it("follows the rate limit header for up to two query retries", async () => {
	vi.stubGlobal("fetch", async () =>
		Response.json(
			{ error: { code: "rate_limited", details: { retryAfterSeconds: 3 } } },
			{ status: 429, headers: { "Retry-After": "17" } },
		),
	);
	try {
		const error = await peopleApi.dashboard().catch((error: unknown) => error);
		expect.assert(error instanceof ApiError);
		expect([0, 1, 2].map((count) => shouldRetry(count, error))).toEqual([true, true, false]);
		expect(delay(0, error)).toBe(17_000);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("honours a zero delay on a HEAD query without a response body", async () => {
	vi.stubGlobal(
		"fetch",
		async () => new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
	);
	try {
		const error = await cardWarnings("/card.svg", new AbortController().signal).catch(
			(error: unknown) => error,
		);
		expect.assert(error instanceof ApiError);
		expect(shouldRetry(0, error)).toBe(true);
		expect(delay(0, error)).toBe(0);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps the default exponential backoff without a usable server delay", () => {
	for (const retryAfterSeconds of [undefined, -1, "3", Infinity, NaN]) {
		const error = errorFromResponse(503, {
			error: { code: "busy", details: { retryAfterSeconds } },
		});
		expect([0, 1, 5].map((count) => delay(count, error))).toEqual([1000, 2000, 30_000]);
	}
	expect(delay(0, new Error())).toBe(1000);
});

it("caps a server delay at one minute", () => {
	const error = errorFromResponse(429, {
		error: { code: "rate_limited", details: { retryAfterSeconds: 895 } },
	});
	expect(delay(0, error)).toBe(60_000);
});

it("does not retry a monthly quota or a rate limit without a delay", () => {
	const quota = errorFromResponse(
		429,
		{ error: { code: "quota_exceeded" } },
		new Headers({ "Retry-After": "3" }),
	);
	expect(shouldRetry(0, quota)).toBe(false);
	expect(shouldRetry(0, errorFromResponse(429, { error: { code: "rate_limited" } }))).toBe(false);
});
