import type { UiLanguage } from "../../../src/shared/vocab.ts";

export const screens = {
	dashboard: "phone",
	cards: "phone",
	draft: "phone",
	person: "phone",
	"digital-card": "phone",
	people: "desktop",
	review: "phone",
	search: "phone",
	print: "desktop",
	settings: "desktop",
} as const;
export type Screen = keyof typeof screens;
export interface Shot {
	screen: Screen;
	device: "phone" | "desktop";
	language: UiLanguage;
	file: string;
	width: number;
	height: number;
}
