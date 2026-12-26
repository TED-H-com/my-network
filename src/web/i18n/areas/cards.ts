import type { WidenStrings } from "../types.ts";

/** The card wall. */
export const cardsZh = {
	wallTitle: "名片",
	addCard: "新增名片",
	uploading: "上傳中…",
	uploadFailedTitle: "上傳名片失敗",
	uploadFailed: "上傳失敗：{message}",
	loadFailedTitle: "無法載入名片",
	loadFailed: "無法載入名片：{message}",
	emptyTitle: "還沒有名片",
	emptyDescription: "按右上角「新增名片」拍下或上傳第一張名片。",
	cardAlt: "名片影像",
	statusDraft: "草稿",
	statusConfirmed: "已確認",
	statusArchived: "已封存",
} as const;

export const cardsEn = {
	wallTitle: "Cards",
	addCard: "Add card",
	uploading: "Uploading…",
	uploadFailedTitle: "Failed to upload card",
	uploadFailed: "Upload failed: {message}",
	loadFailedTitle: "Unable to load cards",
	loadFailed: "Unable to load cards: {message}",
	emptyTitle: "No business cards yet",
	emptyDescription: "Use “Add card” to photograph or upload your first card.",
	cardAlt: "Business card image",
	statusDraft: "Draft",
	statusConfirmed: "Confirmed",
	statusArchived: "Archived",
} as const satisfies WidenStrings<typeof cardsZh>;
