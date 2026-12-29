import type { UiLanguage } from "../../shared/vocab.ts";

export const menuSize = { width: 2500, height: 843 };
export const columns = [
	{ path: "/capture", x: 0, width: 833, en: "Add a card", "zh-TW": "新增名片" },
	{ path: "/cards", x: 833, width: 834, en: "Cards", "zh-TW": "名片" },
	{ path: "/people", x: 1667, width: 833, en: "Contacts", "zh-TW": "聯絡人" },
] as const;

export function menuImage(language: UiLanguage) {
	return new URL(`./richmenu/${language}.png`, import.meta.url);
}
