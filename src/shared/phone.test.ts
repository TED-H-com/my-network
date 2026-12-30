import { expect, it } from "vitest";
import { isTaiwanTollFree } from "./phone.ts";

it("recognises only Taiwan toll-free prefixes with six subscriber digits and no extension", () => {
	for (const prefix of ["800", "809"]) {
		expect(isTaiwanTollFree(`+886 (${prefix}) 000.000`, "GB")).toBe(true);
		expect(isTaiwanTollFree(`0${prefix}-000-000`, "TW")).toBe(true);
		expect(isTaiwanTollFree(`0${prefix}000000`, "GB")).toBe(false);
		expect(isTaiwanTollFree(`0${prefix}000000`, undefined)).toBe(false);
	}
	for (const number of [
		"080000000",
		"08000000000",
		"0801000000",
		"0809000000#1",
		"+886800000000 ext. 1",
		"+88680900000",
		"+8860809000000",
		"+886801000000",
		"+1800000000",
	])
		expect(isTaiwanTollFree(number, "TW")).toBe(false);
});
