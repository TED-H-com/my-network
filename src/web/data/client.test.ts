import { describe, expect, it, vi } from "vitest";
import { toHtmlLang } from "../i18n/index.tsx";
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
	it.each([
		["zh-TW", "正在傳送至 Google 聯絡人，請等傳送完成後再試一次。"],
		["en", "A Google Contacts send is running. Try again when it finishes."],
	] as const)("explains the Google lease in %s", (language, message) => {
		vi.stubGlobal("document", { documentElement: { lang: toHtmlLang(language) } });
		try {
			expect(
				errorFromResponse(503, { error: { code: "busy", details: { reason: "google_busy" } } }),
			).toMatchObject({ message, reason: "google_busy" });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it.each([
		["zh-TW", "另一個「我的人脈」程序正在寫入資料庫，請稍後再試。"],
		["en", "Another My Network process is writing to the database. Try again in a moment."],
	] as const)("explains a busy write in %s", (language, message) => {
		vi.stubGlobal("document", { documentElement: { lang: toHtmlLang(language) } });
		try {
			const error = errorFromResponse(503, {
				error: { code: "busy", message: "database is locked", details: { retryAfterSeconds: 3 } },
			});
			expect(error).toMatchObject({
				code: "busy",
				status: 503,
				message,
				details: { retryAfterSeconds: 3 },
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});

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
