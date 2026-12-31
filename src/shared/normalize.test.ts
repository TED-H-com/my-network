import { describe, expect, it } from "vitest";
import {
	normalizeContact,
	normalizeEmail,
	normalizePhone,
	normalizeUrl,
	splitExtension,
} from "./normalize.ts";

describe("normalizePhone", () => {
	it("gives the same key to local and international spellings", () => {
		const local = normalizePhone("0912-345-678", "TW");
		const international = normalizePhone("+886 912 345 678", "TW");
		expect(local).toEqual({ normalized: "+886912345678", extension: "", plausible: true });
		expect(international.normalized).toBe(local.normalized);
	});

	it("reads extensions the ways cards print them", () => {
		expect(normalizePhone("(02) 2345-6789 分機 123", "TW")).toEqual({
			normalized: "+886223456789",
			extension: "123",
			plausible: true,
		});
		expect(normalizePhone("02-2345-6789 #45", "TW").extension).toBe("45");
		expect(normalizePhone("02-2345-6789 ext. 9", "TW").extension).toBe("9");
		expect(normalizePhone("02-2345-6789 轉 7001", "TW").extension).toBe("7001");
		expect(normalizePhone("03-1234-5678 内線 22", "JP")).toMatchObject({
			normalized: "+81312345678",
			extension: "22",
		});
	});

	it("handles full-width digits and toll-free numbers", () => {
		expect(normalizePhone("０９１２－３４５－６７８", "TW").normalized).toBe("+886912345678");
		expect(normalizePhone("0800-080-123", "TW")).toMatchObject({
			normalized: "+886800080123",
			plausible: true,
		});
	});

	it("respects an explicit country code over the default region", () => {
		expect(normalizePhone("+81 3-1234-5678", "TW").normalized).toBe("+81312345678");
		expect(normalizePhone("+1 (415) 555-2671", "TW").normalized).toBe("+14155552671");
	});

	it("flags impossible numbers and keeps a digits-only key", () => {
		expect(normalizePhone("12345678901234567", "TW")).toEqual({
			normalized: "12345678901234567",
			extension: "",
			plausible: false,
		});
		expect(normalizePhone("n/a", "TW")).toEqual({
			normalized: "",
			extension: "",
			plausible: false,
		});
	});
});

describe("splitExtension", () => {
	it("does not treat a short trailing number as an extension of nothing", () => {
		expect(splitExtension("#123")).toEqual({ number: "#123", extension: "" });
		expect(splitExtension("02-2345-6789")).toEqual({ number: "02-2345-6789", extension: "" });
	});
});

describe("normalizeEmail", () => {
	it("lower-cases valid addresses and flags broken ones", () => {
		expect(normalizeEmail(" David.Wang@Example.COM ")).toEqual({
			normalized: "david.wang@example.com",
			extension: "",
			plausible: true,
		});
		expect(normalizeEmail("mailto:a@b.tw").normalized).toBe("a@b.tw");
		expect(normalizeEmail("david.wang@example").plausible).toBe(false);
		expect(normalizeEmail("david wang@example.com").plausible).toBe(false);
	});
});

describe("normalizeUrl", () => {
	it("strips scheme, www and trailing slash", () => {
		expect(normalizeUrl("https://www.Example.com.tw/").normalized).toBe("example.com.tw");
		expect(normalizeUrl("www.example.com/about/").normalized).toBe("example.com/about");
		expect(normalizeUrl("example.com/p?id=3").normalized).toBe("example.com/p?id=3");
	});

	it("flags things that are not web addresses", () => {
		expect(normalizeUrl("javascript:alert(1)").plausible).toBe(false);
		expect(normalizeUrl("not a url").plausible).toBe(false);
		expect(normalizeUrl("localhost").plausible).toBe(false);
	});
});

describe("normalizeContact", () => {
	it("keys addresses by folded text only, never by parsed parts", () => {
		const a = normalizeContact("address", "台北市信義區信義路五段７號 89樓", "TW");
		const b = normalizeContact("address", "台北市信義區信義路五段7號89樓", "TW");
		expect(a.normalized).toBe(b.normalized);
		expect(a.normalized).toBe("台北市信义区信义路五段7号89楼");
	});

	it("normalises handles", () => {
		expect(normalizeContact("line", "@David_W", "TW").normalized).toBe("david_w");
		expect(
			normalizeContact("linkedin", "https://www.linkedin.com/in/david-w/", "TW").normalized,
		).toBe("linkedin.com/in/david-w");
	});
});
