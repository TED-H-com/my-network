import { describe, expect, it } from "vitest";
import { rejection } from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import {
	answerError,
	connectionFault,
	type FailureScope,
	httpFault,
	timeoutFault,
	type UpstreamFault,
} from "./errors.ts";
import {
	type Attempt,
	backoffDelayMs,
	DEFAULT_MAX_RETRIES,
	DEFAULT_RETRY_BASE_DELAY_MS,
	DEFAULT_RETRY_MAX_DELAY_MS,
	DEFAULT_TIMEOUT_MS,
	isRetryable,
	type RetryPolicy,
	runWithRetries,
} from "./retry.ts";

const SCOPE: FailureScope = { provider: "openai", model: "gpt-test", secrets: [] };

function policy(overrides: Partial<RetryPolicy> = {}): RetryPolicy {
	return {
		maxRetries: 2,
		timeoutMs: 5000,
		baseDelayMs: 1,
		maxDelayMs: 8,
		random: () => 0,
		...overrides,
	};
}

/** What an adapter's SDK would throw; `classify` below turns it back into its fault. */
class UpstreamProblem extends Error {
	readonly fault: UpstreamFault;

	constructor(fault: UpstreamFault) {
		super("The upstream call failed.");
		this.fault = fault;
	}
}

function classify(error: unknown): UpstreamFault | null {
	return error instanceof UpstreamProblem ? error.fault : null;
}

function status(code: number, headers: Record<string, string> = {}): UpstreamProblem {
	return new UpstreamProblem(
		httpFault({ status: code, headers: new Headers(headers), code: null, requestId: null }),
	);
}

/** Runs a scripted sequence: each entry is thrown, or returned when it is not an Error. */
function sequence(outcomes: unknown[]) {
	const attempts: Attempt[] = [];
	const run = async (attempt: Attempt): Promise<unknown> => {
		attempts.push(attempt);
		const outcome = outcomes[attempt.index];
		if (outcome instanceof Error) throw outcome;
		return outcome;
	};
	return { attempts, run };
}

/** A call that never answers; it ends only when its signal aborts, like a hanging request. */
function hang(signal: AbortSignal): Promise<never> {
	return new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(new Error("The request was aborted.")), {
			once: true,
		});
	});
}

describe("defaults", () => {
	it("are the documented ones", () => {
		expect(DEFAULT_TIMEOUT_MS).toBe(60_000);
		expect(DEFAULT_MAX_RETRIES).toBe(2);
		expect(DEFAULT_RETRY_BASE_DELAY_MS).toBe(500);
		expect(DEFAULT_RETRY_MAX_DELAY_MS).toBe(8000);
	});
});

describe("backoffDelayMs", () => {
	const timing = { baseDelayMs: 500, maxDelayMs: 8000 };

	it("doubles with each retry and stops at the ceiling", () => {
		const delays = [0, 1, 2, 3, 4, 5, 6].map((index) =>
			backoffDelayMs(index, { ...timing, random: () => 0 }),
		);
		expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
	});

	it("shortens the wait by up to a quarter, never lengthens it", () => {
		expect(backoffDelayMs(1, { ...timing, random: () => 0.5 })).toBe(875);
		expect(backoffDelayMs(1, { ...timing, random: () => 0.999_999 })).toBe(750);
		for (let index = 0; index < 8; index += 1) {
			const delay = backoffDelayMs(index, { ...timing, random: Math.random });
			const ceiling = Math.min(8000, 500 * 2 ** index);
			expect(delay).toBeLessThanOrEqual(ceiling);
			expect(delay).toBeGreaterThanOrEqual(ceiling * 0.75);
		}
	});

	it("is zero for a zero base delay", () => {
		expect(backoffDelayMs(3, { baseDelayMs: 0, maxDelayMs: 8000, random: () => 0.3 })).toBe(0);
	});
});

describe("isRetryable", () => {
	const http = (code: number, headers: Record<string, string> = {}) =>
		httpFault({ status: code, headers: new Headers(headers), code: null, requestId: null });

	it.each([429, 500, 502, 503, 504, 529])("retries HTTP %i", (code) => {
		expect(isRetryable(http(code))).toBe(true);
	});

	it.each([400, 401, 403, 404, 409, 413, 422])("does not retry HTTP %i", (code) => {
		expect(isRetryable(http(code))).toBe(false);
	});

	it("retries a broken connection and not a timeout", () => {
		expect(isRetryable(connectionFault())).toBe(true);
		expect(isRetryable(timeoutFault())).toBe(false);
	});

	it("believes a provider that says not to retry", () => {
		expect(isRetryable(http(500, { "x-should-retry": "false" }))).toBe(false);
		expect(isRetryable(http(429, { "x-should-retry": "false" }))).toBe(false);
	});

	it("does not let a provider talk it into retrying a client error", () => {
		expect(isRetryable(http(400, { "x-should-retry": "true" }))).toBe(false);
		expect(isRetryable(http(409, { "x-should-retry": "true" }))).toBe(false);
	});
});

describe("runWithRetries", () => {
	it("returns the first answer without retrying", async () => {
		const { attempts, run } = sequence(["answer"]);
		const result = await runWithRetries({
			scope: SCOPE,
			policy: policy(),
			callerSignal: undefined,
			classify,
			run,
		});
		expect(result).toBe("answer");
		expect(attempts.map((attempt) => attempt.index)).toEqual([0]);
		expect(attempts[0]?.signal.aborted).toBe(false);
	});

	it("retries 429, 5xx and connection failures until an answer comes", async () => {
		const { attempts, run } = sequence([
			status(429),
			status(503),
			new UpstreamProblem(connectionFault()),
			"answer",
		]);
		const result = await runWithRetries({
			scope: SCOPE,
			policy: policy({ maxRetries: 3 }),
			callerSignal: undefined,
			classify,
			run,
		});
		expect(result).toBe("answer");
		expect(attempts.map((attempt) => attempt.index)).toEqual([0, 1, 2, 3]);
	});

	it("gives up after maxRetries retries with the error for the last failure", async () => {
		const { attempts, run } = sequence([status(500), status(500), status(503), "never reached"]);
		const error = await rejection(
			runWithRetries({ scope: SCOPE, policy: policy(), callerSignal: undefined, classify, run }),
		);
		expect(attempts).toHaveLength(3);
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: "upstream_failed",
			details: { reason: "server", status: 503, attempts: 3, provider: "openai" },
		});
	});

	it("reports rate_limited when the provider keeps answering 429", async () => {
		const { attempts, run } = sequence([
			status(429, { "retry-after": "0" }),
			status(429, { "retry-after": "0" }),
		]);
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy({ maxRetries: 1 }),
				callerSignal: undefined,
				classify,
				run,
			}),
		);
		expect(attempts).toHaveLength(2);
		expect(error).toMatchObject({
			code: "rate_limited",
			details: { status: 429, attempts: 2, retryAfterSeconds: 0 },
		});
	});

	it("makes a single call when maxRetries is zero", async () => {
		const { attempts, run } = sequence([status(500), "never reached"]);
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy({ maxRetries: 0 }),
				callerSignal: undefined,
				classify,
				run,
			}),
		);
		expect(attempts).toHaveLength(1);
		expect(error).toMatchObject({ code: "upstream_failed", details: { attempts: 1 } });
	});

	it.each([400, 401, 403, 404])("never retries HTTP %i", async (code) => {
		const { attempts, run } = sequence([status(code), "never reached"]);
		const error = await rejection(
			runWithRetries({ scope: SCOPE, policy: policy(), callerSignal: undefined, classify, run }),
		);
		expect(attempts).toHaveLength(1);
		expect(error).toMatchObject({
			code: "upstream_failed",
			details: { status: code, attempts: 1 },
		});
	});

	it("does not retry when the provider says not to", async () => {
		const { attempts, run } = sequence([status(500, { "x-should-retry": "false" }), "never"]);
		const error = await rejection(
			runWithRetries({ scope: SCOPE, policy: policy(), callerSignal: undefined, classify, run }),
		);
		expect(attempts).toHaveLength(1);
		expect(error).toMatchObject({ code: "upstream_failed", details: { reason: "server" } });
	});

	it("passes an AppError from the attempt through, without another call", async () => {
		const unusable = answerError(SCOPE, "truncated", "length");
		const { attempts, run } = sequence([unusable, "never reached"]);
		const error = await rejection(
			runWithRetries({ scope: SCOPE, policy: policy(), callerSignal: undefined, classify, run }),
		);
		expect(error).toBe(unusable);
		expect(attempts).toHaveLength(1);
	});

	it("reports what it cannot classify as a server failure, by class name only", async () => {
		const { attempts, run } = sequence([new RangeError("internal detail"), "never reached"]);
		const error = await rejection(
			runWithRetries({ scope: SCOPE, policy: policy(), callerSignal: undefined, classify, run }),
		);
		expect(attempts).toHaveLength(1);
		expect(error).toMatchObject({
			code: "upstream_failed",
			details: { reason: "server", error: "RangeError", attempts: 1 },
		});
		expect((error as AppError).message).not.toContain("internal detail");
	});

	it("waits as long as Retry-After asks, in place of its own backoff", async () => {
		const { run } = sequence([status(429, { "retry-after-ms": "120" }), "answer"]);
		const startedAt = performance.now();
		await runWithRetries({
			scope: SCOPE,
			// A backoff this long would run into the deadline if it were used.
			policy: policy({ baseDelayMs: 60_000, maxDelayMs: 60_000 }),
			callerSignal: undefined,
			classify,
			run,
		});
		const elapsed = performance.now() - startedAt;
		expect(elapsed).toBeGreaterThanOrEqual(110);
		expect(elapsed).toBeLessThan(3000);
	});

	it("retries at once for Retry-After: 0", async () => {
		const { attempts, run } = sequence([status(429, { "retry-after": "0" }), "answer"]);
		const startedAt = performance.now();
		const result = await runWithRetries({
			scope: SCOPE,
			policy: policy({ baseDelayMs: 60_000, maxDelayMs: 60_000 }),
			callerSignal: undefined,
			classify,
			run,
		});
		expect(result).toBe("answer");
		expect(attempts).toHaveLength(2);
		expect(performance.now() - startedAt).toBeLessThan(1000);
	});

	it("backs off between retries when the provider gives no hint", async () => {
		const { run } = sequence([status(500), status(500), "answer"]);
		const startedAt = performance.now();
		await runWithRetries({
			scope: SCOPE,
			policy: policy({ baseDelayMs: 40, maxDelayMs: 1000 }),
			callerSignal: undefined,
			classify,
			run,
		});
		// 40 ms, then 80 ms.
		expect(performance.now() - startedAt).toBeGreaterThanOrEqual(110);
	});

	it("gives up with the real cause when the wait would outlast the deadline", async () => {
		const { attempts, run } = sequence([status(429, { "retry-after": "30" }), "never reached"]);
		const startedAt = performance.now();
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy({ timeoutMs: 2000 }),
				callerSignal: undefined,
				classify,
				run,
			}),
		);
		expect(performance.now() - startedAt).toBeLessThan(1000);
		expect(attempts).toHaveLength(1);
		expect(error).toMatchObject({
			code: "rate_limited",
			details: { retryAfterSeconds: 30, attempts: 1 },
		});
	});

	it("ends an attempt that outlasts the deadline with upstream_timeout", async () => {
		const attempts: Attempt[] = [];
		const startedAt = performance.now();
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy({ timeoutMs: 80 }),
				callerSignal: undefined,
				classify,
				run: (attempt) => {
					attempts.push(attempt);
					return hang(attempt.signal);
				},
			}),
		);
		const elapsed = performance.now() - startedAt;
		expect(elapsed).toBeGreaterThanOrEqual(70);
		expect(elapsed).toBeLessThan(2000);
		expect(attempts).toHaveLength(1);
		expect(attempts[0]?.signal.aborted).toBe(true);
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: "upstream_timeout",
			details: { timeoutMs: 80, attempts: 1, provider: "openai", model: "gpt-test" },
		});
	});

	it("counts the time of earlier attempts against the same deadline", async () => {
		const attempts: Attempt[] = [];
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy({ timeoutMs: 150, maxRetries: 5 }),
				callerSignal: undefined,
				classify,
				run: async (attempt) => {
					attempts.push(attempt);
					if (attempt.index === 0) throw status(500);
					return hang(attempt.signal);
				},
			}),
		);
		expect(attempts).toHaveLength(2);
		expect(error).toMatchObject({ code: "upstream_timeout", details: { attempts: 2 } });
	});

	it("maps a timeout the SDK reports itself to upstream_timeout, without a retry", async () => {
		const { attempts, run } = sequence([new UpstreamProblem(timeoutFault()), "never reached"]);
		const error = await rejection(
			runWithRetries({ scope: SCOPE, policy: policy(), callerSignal: undefined, classify, run }),
		);
		expect(attempts).toHaveLength(1);
		expect(error).toMatchObject({ code: "upstream_timeout", details: { timeoutMs: 5000 } });
	});

	it("does not call upstream at all when the caller has already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();
		const { attempts, run } = sequence(["never reached"]);
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy(),
				callerSignal: controller.signal,
				classify,
				run,
			}),
		);
		expect(attempts).toHaveLength(0);
		expect(error).toBe(controller.signal.reason);
		expect(error).toMatchObject({ name: "AbortError" });
		expect(error).not.toBeInstanceOf(AppError);
	});

	it("rejects with the caller's abort reason when cancelled during an attempt", async () => {
		const controller = new AbortController();
		const attempts: Attempt[] = [];
		const reason = new Error("The owner closed the page.");
		const pending = rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy(),
				callerSignal: controller.signal,
				classify,
				run: (attempt) => {
					attempts.push(attempt);
					return hang(attempt.signal);
				},
			}),
		);
		setTimeout(() => controller.abort(reason), 20);
		const startedAt = performance.now();
		expect(await pending).toBe(reason);
		expect(performance.now() - startedAt).toBeLessThan(1000);
		expect(attempts).toHaveLength(1);
	});

	it("stops waiting and makes no further call when cancelled between attempts", async () => {
		const controller = new AbortController();
		const { attempts, run } = sequence([status(500), "never reached"]);
		const pending = rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy({ baseDelayMs: 2000, maxDelayMs: 2000 }),
				callerSignal: controller.signal,
				classify,
				run,
			}),
		);
		setTimeout(() => controller.abort(), 30);
		const startedAt = performance.now();
		const error = await pending;
		expect(performance.now() - startedAt).toBeLessThan(1000);
		expect(error).toMatchObject({ name: "AbortError" });
		expect(error).not.toBeInstanceOf(AppError);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(attempts).toHaveLength(1);
	});

	it("turns an abort reason that is not an Error into an AbortError", async () => {
		const controller = new AbortController();
		controller.abort("stop");
		const { run } = sequence(["never reached"]);
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy(),
				callerSignal: controller.signal,
				classify,
				run,
			}),
		);
		expect(error).toBeInstanceOf(DOMException);
		expect(error).toMatchObject({
			name: "AbortError",
			message: "The request was cancelled by the caller.",
		});
	});

	it("prefers the caller's cancellation over whatever the attempt threw", async () => {
		const controller = new AbortController();
		const error = await rejection(
			runWithRetries({
				scope: SCOPE,
				policy: policy(),
				callerSignal: controller.signal,
				classify,
				run: async () => {
					controller.abort();
					throw status(500);
				},
			}),
		);
		expect(error).toBe(controller.signal.reason);
	});

	it("hands every attempt the same signal, which a successful run leaves open", async () => {
		const { attempts, run } = sequence([status(500), "answer"]);
		await runWithRetries({
			scope: SCOPE,
			policy: policy({ timeoutMs: 60 }),
			callerSignal: undefined,
			classify,
			run,
		});
		expect(attempts[0]?.signal).toBe(attempts[1]?.signal);
		// The deadline timer is cleared on the way out, so it never fires afterwards.
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(attempts[1]?.signal.aborted).toBe(false);
	});
});
