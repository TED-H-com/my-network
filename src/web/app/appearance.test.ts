import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";

// Exercise the actual classic script without exporting anything onto window.
const script = readFileSync(new URL("../public/appearance.js", import.meta.url), "utf8");
const defaults = { theme: "light", textSize: "standard" };

function start(raw: string | null) {
	const dataset = {};
	const keys: string[] = [];
	runInNewContext(script, {
		document: { documentElement: { dataset } },
		localStorage: {
			getItem(key: string) {
				keys.push(key);
				return raw;
			},
		},
	});
	expect(keys).toEqual(["my-network.appearance"]);
	return dataset;
}

test.each([null, "", "{", "null", "false", '"dark"', "12", "[]", "{}"])(
	"missing or invalid appearance %j uses both defaults",
	(raw) => {
		expect(start(raw)).toEqual(defaults);
	},
);

test.each([undefined, null, true, 2, {}, ["dark"], ["large"], "Dark", "unknown"])(
	"an invalid appearance field %j leaves the other choice intact",
	(invalid) => {
		expect(start(JSON.stringify({ theme: invalid, textSize: "large" }))).toEqual({
			theme: "light",
			textSize: "large",
		});
		expect(start(JSON.stringify({ theme: "system", textSize: invalid }))).toEqual({
			theme: "system",
			textSize: "standard",
		});
	},
);

test("all theme and text size combinations survive startup", () => {
	for (const theme of ["light", "dark", "system"]) {
		for (const textSize of ["standard", "large", "extra-large"]) {
			expect(start(JSON.stringify({ theme, textSize, extra: 1 }))).toEqual({ theme, textSize });
		}
	}
});
