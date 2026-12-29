import { expect, it } from "vitest";
import { appendNoteLines } from "./note.ts";

it("compares whole trimmed lines and adds a heading only for new text", () => {
	const note = "Service: A\r\n  Service: B ";
	for (const line of ["Service: A", " Service: B", "Service: A\nService: B", " "])
		expect(appendNoteLines(note, line, 100, "Today")).toEqual({
			note,
			changed: false,
			overLimit: false,
		});
	expect(appendNoteLines(note, "Service: A\nService: C\n Service: C ", 100, "Today")).toEqual({
		note: `${note}\nToday\nService: C`,
		changed: true,
		overLimit: false,
	});
	expect(appendNoteLines("long line", "line", 100).changed).toBe(true);
});
it("counts separators and headings and refuses the whole addition one over", () => {
	expect(appendNoteLines("aa", "bc", 5)).toEqual({
		note: "aa\nbc",
		changed: true,
		overLimit: false,
	});
	expect(appendNoteLines("aa", "bc", 4)).toEqual({ note: "aa", changed: false, overLimit: true });
	expect(appendNoteLines("aa", "bc", 5, "date").overLimit).toBe(true);
	expect(appendNoteLines("", "a".repeat(4000), 4000).changed).toBe(true);
	expect(appendNoteLines("", "a".repeat(4001), 4000).note).toBe("");
});
