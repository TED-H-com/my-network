import type { UiLanguage } from "../../src/shared/vocab.ts";
import type { Screen } from "./data/screens.ts";

type Label = Record<UiLanguage, string>;
export type Translate = (label: Label) => string;
const pair = (zh: string, en: string): Label => ({ "zh-TW": zh, en });

export const copy = {
	title: pair(
		"我的人脈 My Network｜私人名片管理系統",
		"My Network | Self-hosted business card manager",
	),
	description: pair(
		"架在自己機器上的私人名片管理系統。用一張臉串起多個身分與名片，中英文並列保存。",
		"A private business card manager you host yourself. Link cards and roles with a face and keep both scripts together.",
	),
	name: pair("我的人脈", "My Network"),
	product: pair("我的人脈 · My Network", "My Network · 我的人脈"),
	other: pair("English", "繁體中文"),
	menu: pair("選單", "Menu"),
	nav: {
		why: pair("設計理念", "Why"),
		designer: pair("試做名片", "Try a card"),
		screens: pair("畫面", "Screens"),
		privacy: pair("隱私", "Privacy"),
		exports: pair("匯出", "Exports"),
		performance: pair("效能", "Performance"),
		install: pair("安裝", "Install"),
	},
	lead: pair("一個人，", "One person."),
	roles: pair("多重身分。", "Many roles."),
	intro: pair(
		"自己架設的私人名片管理系統，用一張臉串起同一個人的名片與身分，中英文並列保存，每個身分都能輸出附 QR code 的數位名片。",
		"Host your own private business card manager, link each person’s cards by face, and make a bilingual digital card for every role.",
	),
	release: pair("v0.1.0 版本", "v0.1.0 release"),
	why: pair("為什麼要做我的人脈？", "Why My Network?"),
	core: pair("一張臉，串起所有名片", "A face connects the cards"),
	concept: pair(
		"同一個人可以在公司、協會與政府各有身分。選定身分就能製作數位名片，也能列印收到的名片，或把聯絡人匯出到手機。",
		"The same person can hold roles in a company, an association and a government body. Pick a role for a digital card, print the cards you received or export the contact to your phone.",
	),
	diagram: [
		pair("人臉", "Face"),
		pair("聯絡人", "Person"),
		pair("公司", "Company"),
		pair("協會", "Association"),
		pair("政府", "Government"),
		pair("名片", "Card"),
		pair("輸出", "Output"),
	],
	designer: pair("試做一張數位名片", "Try the digital card"),
	try: pair(
		"選擇虛構人物與身分，修改欄位就能看到結果。重新整理後會還原範例。",
		"Choose a fictional person and role, then edit the fields to see the result. Reload to restore the examples.",
	),
	localOnly: pair(
		"名片排版與 vCard 都由產品本身的程式在瀏覽器中產生，資料不會送出。",
		"The product’s own card renderer and vCard writer run in your browser. Nothing you enter is sent anywhere.",
	),
	person: pair("聯絡人", "Person"),
	role: pair("身分", "Role"),
	template: pair("版型", "Template"),
	script: pair("文字", "Script"),
	language: pair("名片語言", "Card language"),
	size: pair("尺寸", "Card size"),
	accent: pair("主色", "Accent color"),
	custom: pair("自訂顏色", "Custom color"),
	classic: pair("經典", "Classic"),
	modern: pair("現代", "Modern"),
	minimal: pair("極簡", "Minimal"),
	both: pair("雙語", "Both"),
	local: pair("原文", "Local"),
	latin: pair("拉丁字母", "Latin"),
	nameField: pair("姓名", "Name"),
	org: pair("組織", "Organization"),
	titleField: pair("職稱", "Title"),
	department: pair("部門", "Department"),
	mobile: pair("手機", "Mobile"),
	email: pair("電子郵件", "Email"),
	address: pair("地址", "Address"),
	preview: pair("數位名片預覽", "Digital card preview"),
	download: pair("下載", "Download"),
	overflow: pair("以下內容無法完整印出", "These lines do not fit on the card"),
	full: pair(
		"完整 QR code，包含此身分的公開 vCard。",
		"Full QR code with the public vCard for this role.",
	),
	reduced: pair("QR code 已精簡，省略的資料為", "Reduced QR code. Fields omitted to fit"),
	none: pair(
		"資料太長，無法放入 QR code。可下載完整 vCard。",
		"No QR code. The text is too long to fit. Download the full vCard instead.",
	),
	omissions: {
		social: pair("社群帳號", "social accounts"),
		fax: pair("傳真", "fax"),
		website: pair("網站", "website"),
		address: pair("地址", "address"),
		department: pair("部門", "department"),
		"second-script": pair("另一種文字", "second script"),
		"other-contacts": pair("其他聯絡方式", "other contacts"),
	} satisfies Record<string, Label>,
	payload: pair("QR code 內的 vCard", "vCard in the QR code"),
	fallback: pair("完整 vCard", "Full vCard"),
	gallery: pair("實際操作畫面", "Inside the app"),
	fiction: pair(
		"以下截圖來自實際產品，人物和組織為虛構，肖像為合成影像。",
		"Real app screenshots with fictional people and organizations and composite portraits.",
	),
	privacy: pair("資料與隱私", "Data and privacy"),
	exports: pair("匯出與 API", "Exports and API"),
	api: pair(
		"REST API 支援唯讀與寫入權杖。可在設定中建立權杖，供 MCP 透過 HTTP 連線，也可以在本機用 stdio。",
		"Create a read or write token in Settings for the REST API or MCP over HTTP. MCP also runs locally over stdio.",
	),
	read: pair("唯讀", "Read"),
	write: pair("寫入", "Write"),
	copy: pair("複製", "Copy"),
	copied: pair("已複製", "Copied"),
	failed: pair("請選取文字並手動複製", "Select the text to copy it manually"),
	performance: pair("實測效能", "Measured performance"),
	cpu: pair("個邏輯核心", "logical CPUs"),
	measurement: pair("量測項目", "Measurement"),
	median: pair("中位數 / p95", "Median / p95"),
	benchNote: pair(
		"API 在同一行程內量測，不含網路。新增名片使用立即回覆的 AI 模擬服務，只計算產品本身的處理時間。實際服務會另外花時間辨識，遠端 Supabase 也會在每個 Postgres 數字上加上網路往返時間。",
		"API times are in-process without network. The pipeline measures the product’s own work with an immediate AI mock. A real provider adds its reading time. A remote Supabase database adds network round trips to every Postgres number.",
	),
	notes: [
		"原始時間以毫秒計。W/R 代表暖機與計時次數，p95 取最近排名，位元組數取最後一次計時輸出。",
		"API 計時包含行程內的 Hono 處理與回應讀取，不含網路。",
		"名片處理使用立即回覆的本機 AI 模擬服務，不含外部服務延遲。",
		"行程常駐記憶體（MiB）從暖機前量到計時結束，最後一個引擎保持開啟供推論。",
	],
	install: pair("三步驟開始使用", "Quick start"),
	needs: pair(
		"需要 Docker 與 Compose v2.24 以上。",
		"Requires Docker with Compose v2.24 or newer.",
	),
	steps: [
		pair("下載專案", "Clone the repository"),
		pair("執行安裝程式", "Run the installer"),
		pair("設定通行密語", "Choose a passphrase"),
	],
	commands: [
		pair(
			"git clone https://github.com/TED-H-com/my-network.git && cd my-network",
			"git clone https://github.com/TED-H-com/my-network.git && cd my-network",
		),
		pair(
			"scripts/install.sh            # 建置映像檔，資料放在 ~/my-network-data，只在 127.0.0.1:8787 提供服務",
			"scripts/install.sh            # builds the image, keeps data in ~/my-network-data, listens on 127.0.0.1:8787",
		),
		pair(
			"# 打開 http://127.0.0.1:8787，輸入安裝程式印出的一次性設定碼，設定通行密語",
			"# open http://127.0.0.1:8787, enter the one-time setup code the installer printed, choose a passphrase",
		),
	],
	limits: pair("v0.1.0 的限制", "Limits in v0.1.0"),
	limitations: [
		pair(
			"尚未和 Google 聯絡人即時同步，請用 vCard 或 Google CSV。Google People API 預計在 v0.2 加入。",
			"Use vCard or Google CSV for Google Contacts. Live sync is unavailable. The Google People API is planned for v0.2.",
		),
		pair(
			"搜尋還不會把同一個名字的繁體與簡體視為相同。",
			"Search treats Traditional and Simplified forms of the same name separately.",
		),
		pair(
			"更換人臉模型只會重新掃描尚未指定給聯絡人的人臉。",
			"Changing face models rescans unassigned faces only.",
		),
		pair(
			"匯入時每位聯絡人各用一個交易。遠端 Supabase 的每次查詢都要加上網路往返時間，大量通訊錄請先在本機匯入，再用備份與還原搬移。",
			"Import saves each contact in its own transaction. Every query to a remote Supabase database adds a network round trip. Import large address books locally, then move them with Backup and Restore.",
		),
		pair(
			"尚未量測真實 AI 服務的辨識準確度與手機隨手拍照片的人臉準確度。",
			"Accuracy with real AI providers and faces in casual phone snapshots remains unmeasured.",
		),
	],
	licences: pair("第三方授權", "Third-party licenses"),
};

export const why = [
	[
		pair("一個人只能填一個職稱？", "Only one job title per contact?"),
		pair(
			"每個身分各自保存組織、部門、現任與過去的職稱、聯絡方式與來源名片。",
			"Each role keeps its organization, department, current and past titles, contact details and source cards.",
		),
	],
	[
		pair("中文和英文只能選一種？", "Chinese or English?"),
		pair(
			"姓名、組織、部門、職稱與地址都能並列原文與拉丁字母。AI 依照印刷內容抄寫，不翻譯或音譯。",
			"Names, organizations, departments, titles and addresses have room for both scripts. AI is told to copy what’s printed without translation or romanization.",
		),
	],
	[
		pair("OCR 看不清楚就猜？", "What if OCR guesses?"),
		pair(
			"看不清楚的欄位標示待確認，完全無法辨識時留空。名片上的 QR code 在本機解碼。",
			"Uncertain fields are flagged for review. Unreadable values stay blank. The server decodes QR codes locally.",
		),
	],
	[
		pair("重複聯絡人被自動合併？", "Automatic merges?"),
		pair(
			"可能重複的聯絡人先由你確認。修改有紀錄，合併也能復原。",
			"You review possible duplicates before merging. Changes are logged and you can undo a merge.",
		),
	],
	[
		pair("名片散落在不同 App？", "Cards scattered across apps?"),
		pair(
			"一張臉把同一個人的身分與名片串起來，之後也可以用新照片找人。",
			"Link a person’s roles and cards with a face. Find them again with a new photo.",
		),
	],
	[
		pair("名片只能收進來？", "How do cards come back out?"),
		pair(
			"用 A4 或 Letter 等比例列印、為自己或他人製作附 vCard QR code 的數位名片，或匯出給手機和 Google 聯絡人。",
			"Print true-size scans on A4 or Letter, make digital cards with vCard QR codes for yourself or others, or export to phones and Google Contacts.",
		),
	],
] as const;

export const captions = {
	dashboard: [
		pair("總覽", "Dashboard"),
		pair("查看今天到期與逾期的聯絡提醒。", "See follow-ups due today and overdue."),
	],
	cards: [
		pair("名片牆", "Card wall"),
		pair(
			"拍攝或上傳正反面，自動裁切後仍保留原圖。",
			"Capture both sides and keep the originals alongside automatic crops.",
		),
	],
	draft: [
		pair("名片草稿", "Draft"),
		pair(
			"核對名片草稿，沒把握的欄位會標示待確認。",
			"Check a draft against the card. Uncertain fields are marked for review.",
		),
	],
	person: [
		pair("聯絡人詳情", "Three roles"),
		pair(
			"同一個人有三個身分，分別保存聯絡方式與歷任職稱。",
			"One person with three roles, each with its own contacts and title history.",
		),
	],
	"digital-card": [
		pair("數位名片", "Digital card"),
		pair(
			"選擇版型與文字，為一個身分製作附 vCard QR code 的名片。",
			"Choose a template and script for a role’s digital card with a vCard QR code.",
		),
	],
	people: [
		pair("聯絡人", "Contacts"),
		pair(
			"桌機上並排查看聯絡人清單與選取的聯絡人。",
			"Browse the list and selected contact side by side on desktop.",
		),
	],
	review: [
		pair("待確認", "Review"),
		pair(
			"確認不確定的欄位、可能重複的人、人臉比對與 AI 標籤建議。",
			"Review uncertain fields, potential duplicates, face matches and suggested tags.",
		),
	],
	search: [
		pair("搜尋", "Search"),
		pair(
			"用中英文關鍵字、篩選條件或一張人臉照片找人。",
			"Search with keywords in either script, filters or a face photo.",
		),
	],
	print: [
		pair("列印", "Print"),
		pair("在 A4 或 Letter 紙上等比例列印名片。", "Print cards at true size on A4 or Letter."),
	],
	settings: [
		pair("設定", "Settings"),
		pair(
			"選擇 AI 名片辨識服務，或自己輸入資料。",
			"Choose an AI card reader or enter details yourself.",
		),
	],
} as const satisfies Record<Screen, readonly [Label, Label]>;

export const privacy = [
	[
		pair("預設私人", "Private by default"),
		pair(
			"一位擁有者以通行密語登入，不回傳使用統計。預設在本機以 SQLite 儲存於 <data>/my-network.db，圖片放在 <data>/blobs/。也可使用 Supabase 的 Postgres（mynetwork）與 Storage（my-network）。",
			"One owner signs in with a passphrase. There’s no telemetry. Local storage uses SQLite at <data>/my-network.db and pictures in <data>/blobs/. Supabase uses the mynetwork Postgres schema and my-network Storage bucket.",
		),
	],
	[
		pair("資料夾與備份", "Data folder and backups"),
		pair(
			"安裝程式預設使用 ~/my-network-data，容器內為 /data，其他情況為 ./data。請另行保管加密 AI 金鑰用的 master.key，ZIP 備份不包含它、通行密語、登入工作階段或私人日曆連結；API 權杖會以雜湊值備份，還原舊備份後請撤銷不再使用的權杖。",
			"The installer uses ~/my-network-data, the container uses /data and the default otherwise is ./data. Keep master.key with your backups to protect stored AI keys. The ZIP excludes this key, the passphrase, sessions and the private calendar link. API tokens are kept as hashes, so revoke unused ones after restoring an older backup.",
		),
	],
	[
		pair("照片", "Photos"),
		pair(
			"名片每面保存轉正、移除 GPS 等中繼資料的原圖（最長邊 4096 px）、透視校正後的裁切圖（找不到輪廓時為整張照片；兩者皆為 JPEG 品質 90）與 480 px WebP 縮圖。人臉照片也會轉正並移除中繼資料。相同圖片只存一份。",
			"Each side keeps an upright original stripped of metadata including GPS (up to 4096 px), a perspective-corrected crop (the whole photo when no outline is found; both JPEG quality 90) and a 480 px WebP thumbnail. Face photos are also rotated and stripped of metadata. Identical pictures are stored once.",
		),
	],
	[
		pair("本機人臉比對", "Local face matching"),
		pair(
			"YuNet 與 SFace 在你的伺服器上執行，人臉比對不會送出照片。Docker 內含模型，其他安裝預設從 GitHub 下載一次。測試使用少量公有領域歷史肖像，以及 46 張來自美國聯邦政府的彩色公有領域照片，尚未量測手機隨手拍照片。",
			"YuNet and SFace run on your server. Face matching sends no pictures out. Docker includes the models. Other installations download them once from GitHub by default. Tests used a small set of historical public-domain portraits and 46 colour public-domain photos from US federal sources. Casual phone snapshots remain untested.",
		),
	],
	[
		pair("選用的 AI 名片辨識", "Optional AI reading"),
		pair(
			"設定服務後，會送出裁切後的名片 JPEG（找不到名片輪廓時為整張照片，最長邊 2048 px）、QR code 文字及辨識指示，不會附上其他聯絡人、備註或人臉資料。每張名片一次計費呼叫，服務中斷或限流會自動重試。",
			"Once configured, your provider receives cropped card JPEGs (the whole photo where no card outline was found, up to 2048 px), QR text and reading instructions. Other contacts, notes and face records are excluded. Each card uses a billed call. Outages and rate limits trigger retries.",
		),
	],
	[
		pair("一句話搜尋與標籤建議", "Search and suggested tags"),
		pair(
			"這兩項只在使用時呼叫 AI。一句話搜尋會送出問題、今天的日期與本週、本月、今年的日期範圍、標籤名稱與回覆語言，不附上任何聯絡人資料。標籤建議會送出一個人的組織、部門、職稱、地址與其他印刷文字，以及你已在用和這個人已有的產業、職能、地區、專長標籤，排除姓名、電話、電子郵件與備註。",
			"These features call AI on demand. Plain-language search sends your question, today’s date with the week, month and year around it, your tag names and the reply language, and no contact records. Tag suggestions send one person’s organizations, departments, titles, addresses and other printed text, plus the industry, function, region and expertise tags you use and those the person carries, never their name, phone, email or notes.",
		),
	],
	[
		pair("Claude 拒答備援", "Claude refusal fallback"),
		pair(
			"在支援的模型上，若 Claude 拒答，Anthropic 會改用指定的備援模型重跑，這次依備援模型費率計費。",
			"On supported models, Anthropic reruns a declined request on its chosen fallback model and bills that run at the fallback rate.",
		),
	],
	[
		pair("測試範圍", "What was tested"),
		pair(
			"各 AI 介接都用本機模擬服務測試，包含錯誤、限流與格式錯誤的回應。這個版本沒有呼叫真實服務，也沒有量測真實名片的辨識準確度。",
			"Local mock servers tested each AI adapter, including errors, rate limits and malformed responses. This release made no live provider calls and reports no reading accuracy for real cards.",
		),
	],
] as const;

export const formats = [
	[
		pair("vCard 3.0", "vCard 3.0"),
		pair(
			"中英文姓名、組織與職稱並列，其他身分寫在備註，地址整段保留在街道欄。",
			"Both scripts in one name, organization and title. Extra roles in notes and the address intact in the street field.",
		),
		pair("手機與通訊錄，含 Google 聯絡人", "Phones and address books, including Google Contacts"),
	],
	[
		pair("vCard 4.0", "vCard 4.0"),
		pair("每個身分、職稱與聯絡方式。", "Every role, title and contact detail."),
		pair("支援 vCard 4.0 的軟體", "Transfer to vCard 4.0 readers"),
	],
	[
		pair("CSV", "CSV"),
		pair(
			"35 欄，含個人、身分與職稱沿革、聯絡方式、標籤分類及提醒。",
			"35 columns covering people, role history, contact details, tag categories and follow-ups.",
		),
		pair("試算表與匯回我的人脈", "Spreadsheets and reimport into My Network"),
	],
	[
		pair("Google 聯絡人 CSV", "Google Contacts CSV"),
		pair(
			"Google 欄位名稱、中英文姓名、組織、職稱與原樣地址。",
			"Google headers, both scripts for name, organization and title, and verbatim addresses.",
		),
		pair("匯入 Google 聯絡人", "Google Contacts import"),
	],
	[
		pair("JSON", "JSON"),
		pair("完整資料。", "Complete records."),
		pair("程式與其他工具", "Scripts and other tools"),
	],
	[
		pair("ICS 訂閱", "ICS feed"),
		pair("下次聯絡日期。", "Follow-up dates."),
		pair("手機與電腦行事曆", "Phone and desktop calendars"),
	],
	[
		pair("ZIP 備份", "ZIP backup"),
		pair("全部資料，可選擇不含圖片。", "Records with optional pictures."),
		pair("還原與後端搬移", "Restore and migration between backends"),
	],
] as const;

export const tools = [
	[
		"search_contacts",
		"read",
		pair("中英文關鍵字、標籤、組織與分頁", "Search by keyword, tag or organization with paging"),
	],
	[
		"get_contact",
		"read",
		pair("查看身分、聯絡方式、標籤、備註與提醒", "Get roles, contacts, tags, notes and follow-ups"),
	],
	[
		"list_organizations",
		"read",
		pair("依關鍵字或類型列出組織", "List organizations by keyword or kind"),
	],
	["get_organization", "read", pair("查看組織與成員", "Get an organization and its members")],
	["list_tags", "read", pair("列出標籤、分類與人數", "List tags, categories and counts")],
	[
		"get_dashboard",
		"read",
		pair("查看統計、提醒與待確認問題", "Get counts, follow-ups and questions"),
	],
	[
		"get_ai_usage",
		"read",
		pair(
			"按用途與模型查看每月 AI 用量與額度",
			"View monthly AI usage by purpose and model, and current limits",
		),
	],
	[
		"ask_contacts",
		"write",
		pair("一句話轉成篩選條件（AI 計費）", "Turn a question into filters (billed AI call)"),
	],
	["log_contact", "write", pair("記錄聯絡日期", "Log an interaction")],
	[
		"set_followup",
		"write",
		pair("設定或清除下次聯絡日期與備註", "Set or clear a follow-up date and note"),
	],
	["append_note", "write", pair("附加註明日期的備註", "Append a dated note")],
	[
		"add_tags",
		"write",
		pair(
			"為指定的聯絡人加上標籤，沒有的標籤會建立",
			"Tag the listed people, creating missing tags",
		),
	],
	["remove_tags", "write", pair("從指定的聯絡人移除標籤", "Remove tags from the listed people")],
	[
		"create_contact",
		"write",
		pair(
			"建立獨立聯絡人，可能重複者留待確認",
			"Create a separate contact and flag possible duplicates for review",
		),
	],
] as const;
