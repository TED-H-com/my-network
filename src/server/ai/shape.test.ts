import { describe, expect, it } from "vitest";
import { asArray, asRecord, asString } from "./shape.ts";

describe("asRecord", () => {
	it("returns plain objects as they are", () => {
		const value = { choices: [] };
		expect(asRecord(value)).toBe(value);
		expect(asRecord({})).toEqual({});
	});

	it("returns null for arrays, null and primitives", () => {
		for (const value of [[], [{}], null, undefined, "text", 0, true]) {
			expect(asRecord(value)).toBeNull();
		}
	});
});

describe("asArray", () => {
	it("returns arrays as they are", () => {
		const value = [1, "two"];
		expect(asArray(value)).toBe(value);
	});

	it("returns an empty array for anything else, so callers can iterate without checking", () => {
		for (const value of [{ length: 1, 0: "x" }, "text", null, undefined, 3]) {
			expect(asArray(value)).toEqual([]);
		}
	});
});

describe("asString", () => {
	it("returns strings, the empty one included", () => {
		expect(asString("stop")).toBe("stop");
		expect(asString("")).toBe("");
	});

	it("returns null for anything else", () => {
		for (const value of [1, null, undefined, ["a"], { text: "a" }]) {
			expect(asString(value)).toBeNull();
		}
	});
});
