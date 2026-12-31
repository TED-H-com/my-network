import { expect, it } from "vitest";
import { compareVersions, parseVersion } from "./semver.ts";

function compare(left: string, right: string) {
	const a = parseVersion(left);
	const b = parseVersion(right);
	if (!a || !b) throw new Error("Expected valid versions");
	return compareVersions(a, b);
}

it.each([
	["1.2.3", "1.2.3"],
	["1.2.3+linux.01", "1.2.3"],
	["1.2.3-alpha+1", "1.2.3-alpha+2"],
])("treats %s and %s as equal", (a, b) => expect(compare(a, b)).toBe(0));

it.each([
	["9.99.99", "10.0.0-alpha"],
	["1.9.99", "1.10.0"],
	["1.2.9", "1.2.10"],
	["1.2.3-rc.1", "1.2.3"],
	["1.2.3-alpha", "1.2.3-alpha.1"],
	["1.2.3-alpha.2", "1.2.3-alpha.10"],
	["1.2.3-alpha.10", "1.2.3-alpha.-test"],
	["1.2.3-Z", "1.2.3-a"],
	["1.2.3-01a", "1.2.3-1a"],
	["1.2.3-9007199254740992", "1.2.3-9007199254740993"],
])("orders %s before %s in both directions", (a, b) => {
	expect(compare(a, b)).toBeLessThan(0);
	expect(compare(b, a)).toBeGreaterThan(0);
});

it.each([
	"",
	"dev",
	"v1.0.0",
	"1.0",
	"1.2.3.4",
	"01.0.0",
	"1.01.0",
	"1.0.01",
	"1.2.3-01",
	"1.2.3-alpha.00",
	"1.0.0-",
	"1.0.0-a..b",
	"1.0.0+",
	"1.0.0+foo..bar",
	"1.0.0-a_b",
	"1.0.0\n",
])("rejects invalid version %j", (value) => {
	expect(parseVersion(value)).toBeNull();
});
