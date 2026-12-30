import { expect, it } from "vitest";
import { groupedNames, nameGroup } from "./name-groups.ts";

it("groups the first code point, including supplementary Han and unassigned or non-Latin initials", () => {
	expect(nameGroup("𠮷野")).toEqual({ kind: "strokes", count: 6 });
	for (const name of ["", "9abc", "😀A", "ⓐ", "か", "한", "〇", "\u0301A", "Ωmega", "Б", "＊王"])
		expect(nameGroup(name), name).toEqual({ kind: "other" });
});
it("folds compatibility letters, marks and Latin letters without ASCII decompositions", () => {
	for (const [letter, forms] of Object.entries({
		A: "ＡæÄa",
		D: "Đð",
		E: "Éｅ",
		F: "ﬃ",
		H: "Ħ",
		I: "ı",
		L: "Łł",
		N: "ŋ",
		O: "ØøǾŒ",
		S: "ßẞ",
		T: "Ŧþ",
		Z: "ž",
	}))
		for (const initial of forms)
			expect(nameGroup(`${initial} Test`), initial).toEqual({ kind: "letter", letter });
});
it("keeps stroke groups contiguous despite ICU inversions and resolves ties by ID", () => {
	const row = (id: string, name_local: string) => ({ id, name_local, name_latin: "" });
	const rows = [
		row("z", "5"),
		row("y", "5"),
		row("b", "爻"),
		row("a", "丬"),
		row("c", "王"),
		row("f", "Lab 2"),
		row("e", "Lab 02"),
		row("d", "陳"),
	];
	expect(groupedNames(rows, "local").map((i) => i.id)).toEqual([
		"a",
		"b",
		"c",
		"d",
		"e",
		"f",
		"y",
		"z",
	]);
});
