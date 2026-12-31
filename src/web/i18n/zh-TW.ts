import { adminZh } from "./areas/admin.ts";
import { authZh } from "./areas/auth.ts";
import { captureZh } from "./areas/capture.ts";
import { cardsZh } from "./areas/cards.ts";
import { errorsZh } from "./areas/errors.ts";
import { lineZh } from "./areas/line.ts";
import { overviewZh } from "./areas/overview.ts";
import { peopleZh } from "./areas/people.ts";
import { walletZh } from "./areas/wallet.ts";
import type { WidenStrings } from "./types.ts";

export const zhTW = {
	app: {
		name: "我的人脈",
		englishName: "My Network",
		fullName: "我的人脈 My Network",
		skipToContent: "跳至主要內容",
		offlineBanner: "目前處於離線狀態，連線恢復後將自動同步最新資料。",
		updateAvailable: "有新版本，重新整理以更新",
		reload: "重新整理",
	},
	nav: {
		dashboard: "總覽",
		people: "聯絡人",
		personDetail: "聯絡人詳情",
		capture: "新增名片",
		cards: "名片",
		cardDetail: "名片詳情",
		organizations: "組織",
		organizationDetail: "組織詳情",
		tags: "標籤",
		reviewOne: "{label}，{count} 項",
		reviewCount: "{label}，{count} 項",
		reviewPending: "有待確認的項目",
		review: "待確認",
		search: "搜尋",
		me: "我的名片",
		print: "列印",
		export: "匯出與備份",
		settings: "設定",
		login: "登入",
		setup: "初始設定",
		more: "更多",
		moreSection: "更多功能",
		primaryNavLabel: "主要導覽",
		sidebarNavLabel: "應用程式導覽",
		back: "返回",
		language: "介面語言",
		switchLanguageToEn: "切換為 English",
		switchLanguageToZh: "切換為繁體中文",
		languageToggle: "{glyph}，{action}",
		langZhTw: "繁體中文",
		langEn: "English",
		langShortZh: "中",
		langShortEn: "EN",
	},
	bilingual: {
		localLabel: "中文／原文",
		latinLabel: "英文／拉丁字母",
		localPlaceholder: "例：王大明",
		latinPlaceholder: "例：David Wang",
	},
	errors: errorsZh,
	common: {
		loading: "載入中…",
		loadMore: "載入更多",
		retry: "重試",
		cancel: "取消",
		confirm: "確認",
		close: "關閉",
		clear: "清除搜尋",
		remove: "移除",
		removeItem: "移除 {name}",
		required: "必填",
		optional: "選填",
		selectPlaceholder: "請選擇…",
		openMenu: "開啟選單",
		notifications: "系統通知",
		viewSaved: "查看儲存結果",
		textTooLong: "已輸入 {length} 個字元，最多 {max} 個字元。",
		searchTooLong: "暫停搜尋。已輸入 {length} 個字元，最多 {max} 個字元。",
		textTooLongUtf16: "已輸入 {length} 字，最多 {max} 字。「𠮷」等字在這裡算兩字。",
		searchTooLongUtf16: "暫停搜尋。已輸入 {length} 字，最多 {max} 字。「𠮷」等字在這裡算兩字。",
		searchPlaceholder: "搜尋姓名、組織、職稱或標籤…",
		emptyTitle: "尚無資料",
		errorTitle: "無法載入資料",
		databaseBusy: "另一個「我的人脈」程序正在寫入資料庫，請稍後再試。",
		errorDescription: "請檢查網路連線，或稍後再試一次。",
		boundaryTitle: "畫面發生未預期的錯誤",
		boundaryDescription: "你可以嘗試重設畫面，或重新整理瀏覽器。",
		resetView: "重設畫面",
		reloadPage: "重新整理頁面",
	},
	notFound: {
		title: "找不到這個頁面",
		description: "你開啟的網址不存在，或該功能頁面尚未啟用。",
		goHome: "返回首頁",
	},
	tagCategories: {
		industry: "產業",
		function: "職能",
		region: "地區",
		expertise: "專長",
		relationship: "關係",
		custom: "自訂",
	},
	wallet: walletZh,
	admin: adminZh,
	line: lineZh,
	auth: authZh,
	cards: cardsZh,
	capture: captureZh,
	overview: overviewZh,
	people: peopleZh,
} as const;

export type TranslationCatalog = WidenStrings<typeof zhTW>;

type DottedKeys<T> = {
	[K in keyof T & string]: T[K] extends string ? K : `${K}.${DottedKeys<T[K]>}`;
}[keyof T & string];

export type TranslationKey = DottedKeys<typeof zhTW>;
