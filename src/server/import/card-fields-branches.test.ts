import { expect, it } from "vitest";
import { parseImportFile } from "./index.ts";

it("ignores loose properties between complete vCards", () => {
	const file = parseImportFile(
		Buffer.from(
			[
				"BEGIN:VCARD",
				"FN:王大明",
				"END:VCARD",
				"NOTE:卡片外",
				"END:VCARD",
				"BEGIN:VCARD",
				"FN:林小明",
				"END:VCARD",
			].join("\r\n"),
		),
	);
	expect(file.contacts.map((c) => [c.draft.person.name.local, c.note])).toEqual([
		["王大明", ""],
		["林小明", ""],
	]);
});

it("skips inline audio as an attachment and keeps Android data without a field name", () => {
	const file = parseImportFile(
		Buffer.from(
			[
				"BEGIN:VCARD",
				"VERSION:3.0",
				"FN:王大明",
				"SOUND:data:audio/wav;base64,UklGRg==",
				"X-ANDROID-CUSTOM:vnd.android.cursor.item/;北區",
				"X-ANDROID-CUSTOM:vnd.android.cursor.item/relation;",
				"END:VCARD",
			].join("\r\n"),
		),
	);
	const entry = file.contacts[0];
	expect(entry?.skipped).toEqual(["Sound attachment"]);
	expect(entry?.draft.person.reading).toBe("");
	expect(entry?.extras).toEqual([{ label: "Android custom", value: "北區" }]);
});
