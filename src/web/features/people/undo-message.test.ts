import { describe, expect, it } from "vitest";
import type { MergeResult } from "../../../shared/api.ts";
import { type TranslateFn, translate } from "../../i18n/index.tsx";
import { personUndoMessage } from "./Undo.tsx";

const zh: TranslateFn = (key, params) => translate("zh-TW", key, params);
const english: TranslateFn = (key, params) => translate("en", key, params);
const undone: MergeResult = { keptId: "kept", mergedId: "merged" };
const everything: MergeResult = {
	...undone,
	keptLaterAdditions: true,
	skippedCardLinks: true,
	keptTags: ["海圖設計", "產品管理"],
};

describe("the message after undoing a contact merge", () => {
	it("is one sentence when nothing else happened", () => {
		expect(personUndoMessage(zh, undone)).toBe("已復原合併。");
		expect(personUndoMessage(english, undone)).toBe("Merge undone.");
	});

	it("adds each note as its own sentence, spaced the way the language spaces sentences", () => {
		expect(personUndoMessage(zh, everything)).toBe(
			[
				"已復原合併。",
				"合併後新增的身分資料與名片連結仍留在保留的聯絡人名下。",
				"部分名片的歸屬或連結已變更，這次未還原。",
				translate("zh-TW", "people.undoKeptTags", { tags: "海圖設計, 產品管理" }),
			].join(""),
		);
		expect(personUndoMessage(english, everything)).toBe(
			[
				"Merge undone.",
				"Role details and card links added after the merge stayed with the contact you kept.",
				"Some cards changed owners or links. Those changes were left in place.",
				translate("en", "people.undoKeptTags", { tags: "海圖設計, 產品管理" }),
			].join(" "),
		);
	});

	it("starts with the Google notice when the merged contact's Google contact was deleted", () => {
		const message = personUndoMessage(english, {
			...undone,
			googleContactDeleted: true,
			fieldsErased: true,
		});
		expect(message).toBe(
			`${translate("en", "people.undoGoogleDeleted")} ${translate("en", "people.undoErased")}`,
		);
		expect(personUndoMessage(zh, { ...undone, googleContactDeleted: true })).toBe(
			translate("zh-TW", "people.undoGoogleDeleted"),
		);
	});
});
