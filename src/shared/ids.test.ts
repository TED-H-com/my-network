import { describe, expect, it } from "vitest";
import { addDays, isId, isIsoDate, localDate, newId } from "./ids.ts";

describe("newId", () => {
	it("produces valid UUIDv7 text", () => {
		const id = newId();
		expect(isId(id)).toBe(true);
		expect(id).toHaveLength(36);
	});

	it("is strictly increasing within one millisecond and across time", () => {
		const fixed = Date.now() + 10_000;
		const sameMs = Array.from({ length: 5000 }, () => newId(fixed));
		const sorted = [...sameMs].sort();
		expect(sameMs).toEqual(sorted);
		expect(new Set(sameMs).size).toBe(sameMs.length);
		expect(newId(fixed + 60_000) > (sameMs.at(-1) ?? "")).toBe(true);
	});

	it("never goes backwards when the clock does", () => {
		const base = Date.now() + 120_000;
		const first = newId(base);
		const second = newId(base - 5000);
		expect(second > first).toBe(true);
	});
});

describe("dates", () => {
	it("accepts only real calendar dates", () => {
		expect(isIsoDate("2026-02-28")).toBe(true);
		expect(isIsoDate("2026-02-30")).toBe(false);
		expect(isIsoDate("2026-2-3")).toBe(false);
		expect(isIsoDate("")).toBe(false);
	});

	it("resolves the calendar date in a time zone", () => {
		const instant = new Date("2026-12-31T17:30:00Z");
		expect(localDate("Asia/Taipei", instant)).toBe("2027-01-01");
		expect(localDate("America/Los_Angeles", instant)).toBe("2026-12-31");
	});

	it("counts days in the calendar, across months, years and leap days", () => {
		expect(addDays("2026-12-26", 0)).toBe("2026-12-26");
		expect(addDays("2026-12-26", 14)).toBe("2027-01-09");
		expect(addDays("2027-01-09", -14)).toBe("2026-12-26");
		expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
		expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
		// The night the clocks change in most of the United States is a day like any other.
		expect(addDays("2027-03-13", 1)).toBe("2027-03-14");
		expect(addDays("2027-03-14", 1)).toBe("2027-03-15");
	});
});
