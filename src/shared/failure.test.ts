import { describe, expect, it } from "vitest";
import { AppError } from "./errors.ts";
import { describeFailure, formatFailure, parseFailure } from "./failure.ts";

describe("failures kept with a card", () => {
	it("keeps the code, the reason and the wording of an application error", () => {
		const error = new AppError("upstream_failed", "The provider did not accept the API key", {
			details: { reason: "auth", status: 401 },
		});
		const failure = describeFailure(error);
		expect(failure).toEqual({
			code: "upstream_failed",
			reason: "auth",
			message: "The provider did not accept the API key",
		});
		const stored = formatFailure(failure);
		expect(stored).toBe("upstream_failed/auth: The provider did not accept the API key");
		expect(parseFailure(stored)).toEqual(failure);
	});

	it("writes no reason when there is none, or when it is not a plain word", () => {
		expect(
			formatFailure(describeFailure(new AppError("upstream_timeout", "No answer in time"))),
		).toBe("upstream_timeout: No answer in time");
		const odd = new AppError("bad_request", "Odd", { details: { reason: "Not A Word: x" } });
		expect(describeFailure(odd).reason).toBeNull();
		const numeric = new AppError("bad_request", "Odd", { details: { reason: 7 } });
		expect(describeFailure(numeric).reason).toBeNull();
	});

	it("reduces anything else that was thrown to an internal failure", () => {
		expect(describeFailure(new TypeError("x is not a function"))).toEqual({
			code: "internal",
			reason: null,
			message: "x is not a function",
		});
		expect(describeFailure("just a string")).toEqual({
			code: "internal",
			reason: null,
			message: "Unknown error",
		});
	});

	it("stores one line of bounded length", () => {
		const long = formatFailure({
			code: "internal",
			reason: null,
			message: `a\n  b\t${"x".repeat(900)}`,
		});
		expect(long.startsWith("internal: a b x")).toBe(true);
		expect(long).not.toMatch(/[\n\t]/);
		expect(long.length).toBe("internal: ".length + 500);
		expect(long.endsWith("…")).toBe(true);
	});

	it("reads stored text back, whatever it holds", () => {
		expect(parseFailure("")).toBeNull();
		expect(parseFailure("   ")).toBeNull();
		expect(parseFailure("internal/gave_up: The process was killed")).toEqual({
			code: "internal",
			reason: "gave_up",
			message: "The process was killed",
		});
		// A message with a colon of its own.
		expect(parseFailure("upstream_failed: HTTP 500: try later")).toEqual({
			code: "upstream_failed",
			reason: null,
			message: "HTTP 500: try later",
		});
		// Text from an older version, or anything unexpected, is shown as it is.
		expect(parseFailure("Something went wrong")).toEqual({
			code: "internal",
			reason: null,
			message: "Something went wrong",
		});
	});
});
