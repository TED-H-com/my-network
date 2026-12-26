import { describe, expect, it } from "vitest";
import { ApiError, errorFromResponse, queryString } from "./client.ts";

describe("queryString", () => {
	it("leaves out empty values and joins lists", () => {
		expect(queryString({})).toBe("");
		expect(queryString({ a: undefined, b: null, c: "" })).toBe("");
		expect(queryString({ q: "王 大明", tags: ["t1", "t2"], empty: [], limit: 20 })).toBe(
			"?q=%E7%8E%8B+%E5%A4%A7%E6%98%8E&tags=t1%2Ct2&limit=20",
		);
		expect(queryString({ photos: true, archived: false })).toBe("?photos=1&archived=0");
	});
});

describe("errorFromResponse", () => {
	it("keeps the server's code, message and details", () => {
		const error = errorFromResponse(403, {
			error: { code: "forbidden", message: "Read only", details: { reason: "read_only_token" } },
		});
		expect(error).toBeInstanceOf(ApiError);
		expect([error.code, error.status, error.message, error.reason]).toEqual([
			"forbidden",
			403,
			"Read only",
			"read_only_token",
		]);
	});

	it("falls back sensibly when the body is not the server's", () => {
		const lost = errorFromResponse(401, null);
		expect([lost.code, lost.message, lost.reason]).toEqual(["unauthorized", "HTTP 401", null]);
		const odd = errorFromResponse(502, { error: { code: "nonsense", details: [1] } });
		expect([odd.code, odd.message, odd.details]).toEqual(["internal", "HTTP 502", {}]);
	});
});
