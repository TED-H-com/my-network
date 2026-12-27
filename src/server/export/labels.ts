/**
 * Words the export formats add around the owner's data (in notes and calendar entries). The data
 * itself is never translated; only these labels follow the chosen language.
 */
export type ExportLanguage = "zh-TW" | "en";

export interface ExportLabels {
	lastContacted: string;
	nextFollowup: string;
	followupNote: string;
	received: string;
	occasion: string;
	introducer: string;
	cardNote: string;
	rolePeriod: string;
	roleNote: string;
	department: string;
	primaryRole: string;
	otherRole: string;
	pastRole: string;
	title: string;
	pastTitle: string;
	period: string;
	note: string;
	present: string;
	to: string;
	followUp: string;
	extension: string;
	otherContact: string;
}

export const EXPORT_LABELS: Record<ExportLanguage, ExportLabels> = {
	"zh-TW": {
		lastContacted: "最後聯絡",
		nextFollowup: "下次聯絡",
		followupNote: "聯絡備註",
		received: "收到名片",
		occasion: "認識場合",
		introducer: "介紹人",
		cardNote: "名片備註",
		rolePeriod: "任職期間",
		roleNote: "身份備註",
		department: "部門",
		primaryRole: "主要身份",
		otherRole: "其他身份",
		pastRole: "過去身份",
		title: "職稱",
		pastTitle: "過去職稱",
		period: "期間",
		note: "備註",
		present: "至今",
		to: "至",
		followUp: "聯絡",
		extension: "分機",
		otherContact: "其他聯絡方式",
	},
	en: {
		lastContacted: "Last contacted",
		nextFollowup: "Next follow-up",
		followupNote: "Follow-up note",
		received: "Received",
		occasion: "Occasion",
		introducer: "Introducer",
		cardNote: "Card note",
		rolePeriod: "Role period",
		roleNote: "Role note",
		department: "Department",
		primaryRole: "Primary identity",
		otherRole: "Other identity",
		pastRole: "Past identity",
		title: "Title",
		pastTitle: "Past title",
		period: "Period",
		note: "Note",
		present: "present",
		to: "to",
		followUp: "Follow up",
		extension: "ext.",
		otherContact: "Other",
	},
};

export function exportLabels(language: ExportLanguage | undefined): ExportLabels {
	return EXPORT_LABELS[language ?? "zh-TW"];
}
