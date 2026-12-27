import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { translate } from "../i18n/index.tsx";
import {
	ApiError,
	acceptSessionEnd,
	advanceSession,
	errorFromResponse,
	queryString,
	request,
	requestNoContent,
	SESSION_ENDED,
	SESSION_EXPIRED,
	sessionGeneration,
} from "./client.ts";
import { errorText } from "./errors.ts";
import { cardWarnings } from "./people.ts";
import { sessionApi } from "./session.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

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
		const error = errorFromResponse(503, {
			error: { code: "busy", details: { reason: "google_busy" } },
		});
		expect(error.reason).toBe("google_busy");
		expect(errorText(translate.bind(null, language), error)).toBe(message);
	});

	it.each([
		["zh-TW", "另一個「我的人脈」程序正在寫入資料庫，請稍後再試。"],
		["en", "Another My Network process is writing to the database. Try again in a moment."],
	] as const)("explains a busy write in %s", (language, message) => {
		const error = errorFromResponse(503, {
			error: { code: "busy", message: "database is locked", details: { retryAfterSeconds: 3 } },
		});
		expect(error).toMatchObject({ code: "busy", status: 503, details: { retryAfterSeconds: 3 } });
		expect(errorText(translate.bind(null, language), error)).toBe(message);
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

describe("session generations", () => {
	async function newTab() {
		vi.resetModules();
		return import("./client.ts");
	}

	it("accepts a later sign-out from a less active tab when storage is blocked", async () => {
		vi.stubGlobal("window", {
			get localStorage() {
				throw new DOMException("Storage blocked", "SecurityError");
			},
		});
		const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
		const quiet = await newTab();
		const active = await newTab();
		for (let i = 0; i < 3; i++) active.advanceSession();
		clock.mockReturnValue(2000);
		const message = { type: SESSION_ENDED, generation: quiet.advanceSession() };
		expect(active.acceptSessionEnd(message)).toBe(SESSION_ENDED);
	});

	it("a newly opened tab inherits the sign-in that retired an earlier request", async () => {
		const storage = new Map<string, string>();
		const events = new EventTarget();
		const expire = vi.fn();
		events.addEventListener(SESSION_EXPIRED, expire);
		vi.stubGlobal(
			"window",
			Object.assign(events, {
				localStorage: {
					getItem: (key: string) => storage.get(key) ?? null,
					setItem: (key: string, value: string) => storage.set(key, value),
				},
			}),
		);
		const original = await newTab();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
		const pending = original.requestNoContent("/api/logout", { method: "POST" });
		const signedIn = original.advanceSession();
		await expect(pending).rejects.toMatchObject({ status: 401 });
		expect(expire).not.toHaveBeenCalled();
		const opened = await newTab();
		expect(opened.sessionGeneration()).toBe(signedIn);
	});

	it("a successful login retires pending requests but a current 401 still signals expiry", async () => {
		const events = new EventTarget();
		const expire = vi.fn();
		events.addEventListener(SESSION_EXPIRED, expire);
		vi.stubGlobal("window", events);
		let release!: (response: Response) => void;
		const pending = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockReturnValueOnce(pending)
			.mockResolvedValueOnce(
				Response.json({
					authenticated: true,
					setupRequired: false,
					loginMethod: "passphrase",
					passphraseMinLength: 12,
					via: "session",
					scope: "write",
				}),
			)
			.mockResolvedValueOnce(new Response(null, { status: 401 }));
		const before = sessionGeneration();
		const old = requestNoContent("/api/logout", { method: "POST" });
		await sessionApi.login({ passphrase: "owner passphrase" });
		expect(sessionGeneration()).toBeGreaterThan(before);
		release(new Response(null, { status: 401 }));
		await expect(old).rejects.toMatchObject({ status: 401, code: "unauthorized" });
		expect(expire).not.toHaveBeenCalled();
		await expect(sessionApi.get()).rejects.toMatchObject({ status: 401 });
		expect(expire).toHaveBeenCalledOnce();
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	it("a generation written by another tab retires a pending preview before its broadcast arrives", async () => {
		const events = new EventTarget();
		const expire = vi.fn();
		events.addEventListener(SESSION_EXPIRED, expire);
		let shared = sessionGeneration();
		vi.stubGlobal(
			"window",
			Object.assign(events, { localStorage: { getItem: () => String(shared) } }),
		);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
		const pending = cardWarnings("/card.svg", new AbortController().signal);
		shared++;
		await expect(pending).rejects.toMatchObject({ code: "unauthorized" });
		expect(expire).not.toHaveBeenCalled();
		expect(acceptSessionEnd({ type: SESSION_ENDED, generation: shared })).toBe(SESSION_ENDED);
	});

	it("ignores old, duplicate and malformed broadcasts and adopts newer generations", () => {
		const expired = advanceSession();
		const signedIn = advanceSession();
		expect(acceptSessionEnd({ type: SESSION_EXPIRED, generation: expired })).toBeNull();
		expect(acceptSessionEnd({ type: SESSION_ENDED, generation: expired })).toBeNull();
		expect(acceptSessionEnd(SESSION_EXPIRED)).toBeNull();
		expect(acceptSessionEnd({ type: SESSION_ENDED, generation: NaN })).toBeNull();
		const message = { type: SESSION_ENDED, generation: signedIn + 1 };
		expect(acceptSessionEnd(message)).toBe(SESSION_ENDED);
		expect(acceptSessionEnd(message)).toBeNull();
		expect(sessionGeneration()).toBe(message.generation);
		expect(acceptSessionEnd({ type: SESSION_EXPIRED, generation: signedIn + 2 })).toBe(
			SESSION_EXPIRED,
		);
	});
});

it("localizes a malformed success reply in both languages and logs the schema failure", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ count: "wrong" }));
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const error = await request("/api/people", z.object({ count: z.number() })).catch(
		(error: unknown) => error,
	);
	expect.assert(error instanceof ApiError);
	expect(error).toMatchObject({ code: "unexpected_reply", status: 200 });
	expect(log).toHaveBeenCalledWith(expect.any(String), expect.any(z.ZodError));
	for (const language of ["en", "zh-TW"] as const) {
		const t = translate.bind(null, language);
		expect(errorText(t, error)).toBe(t("errors.unexpectedReply"));
		expect(errorText(t, error)).not.toContain("invalid_type");
	}
});

it("maps malformed card preview metadata to the same localized failure", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response(null, { headers: { "X-Card-Overflow": "%XX" } }),
	);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	await expect(cardWarnings("/card.svg", new AbortController().signal)).rejects.toMatchObject({
		code: "unexpected_reply",
		status: 200,
	});
	expect(log).toHaveBeenCalledWith(expect.any(String), expect.any(URIError));
});

describe("cancelled and timed-out requests", () => {
	const rejectWithReason = (_: unknown, init?: RequestInit) =>
		Promise.reject(init?.signal?.reason ?? new TypeError("Failed to fetch"));

	it("reports a timeout as a network failure the upload queue can retry", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(rejectWithReason);
		const timeout = new AbortController();
		timeout.abort(new DOMException("signal timed out", "TimeoutError"));
		await expect(
			request("/api/cards", z.unknown(), { method: "POST", signal: timeout.signal }),
		).rejects.toMatchObject({ code: "network", status: 0 });
	});

	it("passes a cancellation through untouched", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(rejectWithReason);
		const cancel = new AbortController();
		cancel.abort();
		const error = await request("/api/cards", z.unknown(), { signal: cancel.signal }).catch(
			(error: unknown) => error,
		);
		expect(error).not.toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ name: "AbortError" });
	});
});
