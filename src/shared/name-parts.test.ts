import { expect, it } from "vitest";
import { bilingual } from "./bilingual.ts";
import { usableNameParts } from "./name-parts.ts";

it.each(["歐陽 娜娜", "歐陽娜娜"])("keeps the compound surname in %s", (name) => {
	expect(usableNameParts(bilingual(name), bilingual(" 歐陽 "), bilingual("娜娜"))).toEqual({
		local: { family: "歐陽", given: "娜娜" },
	});
});
it.each(["Da-Ming Wang", "Wang Da-Ming", "Wang, Da-Ming", " Ｗａｎｇ，　 Da-Ming "])(
	"matches %s independently of local ordering",
	(name) => {
		expect(
			usableNameParts(
				bilingual("司馬相如", name),
				bilingual("司馬", "Wang"),
				bilingual("相如", "Da-Ming"),
			),
		).toEqual({
			local: { family: "司馬", given: "相如" },
			latin: { family: "Wang", given: "Da-Ming" },
		});
	},
);
it("folds internal whitespace and width only for comparison", () => {
	expect(
		usableNameParts(
			bilingual("", "Da Ming Wang"),
			bilingual("", " Ｗａｎｇ "),
			bilingual("", " Da　 Ming "),
		),
	).toEqual({ latin: { family: "Ｗａｎｇ", given: "Da　 Ming" } });
});
it("rejects either missing part, a stale spelling, affixes and the other script's order", () => {
	for (const [full, f, g] of [
		["A", "A", " "],
		["B", " ", "B"],
		["C B", "A", "B"],
		["Dr. B A", "A", "B"],
		["B A Jr.", "A", "B"],
		["a B", "A", "B"],
		["A,B", "A", "B"],
	]) {
		expect(usableNameParts(bilingual(full, full), bilingual(f, f), bilingual(g, g))).toEqual({});
	}
	expect(usableNameParts(bilingual("B A", "AB"), bilingual("A", "A"), bilingual("B", "B"))).toEqual(
		{},
	);
	expect(
		usableNameParts(bilingual("A, B", "B A"), bilingual("A", "A"), bilingual("B", "B")),
	).toEqual({ latin: { family: "A", given: "B" } });
});
