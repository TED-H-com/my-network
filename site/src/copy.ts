import type { UiLanguage } from "../../src/shared/vocab.ts";
import type { Screen } from "./data/screens.ts";

type Label = Record<UiLanguage, string>;
export type Translate = (label: Label) => string;
const pair = (zh: string, en: string): Label => ({ "zh-TW": zh, en });
export const repo = "https://github.com/TED-H-com/my-network";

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
		"自己架設的私人名片管理系統。用一張臉串起同一個人的名片與身分，每個身分都能製作中英文並列的數位名片。",
		"Host your own private business card manager. Link each person’s cards and roles by face and make a bilingual digital card for every role.",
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
	roundTrip: pair(
		"將「我的人脈」的 CSV 或自用 vCard 4.0 匯回為新聯絡人，可保留雙語姓名、讀音、暱稱、所有身分、職稱順序、聯絡方式的歸屬與沿革、標籤分類、備註與提醒。CSV 不含照片。來源名片與所有照片請用含圖片的 ZIP 備份。",
		"Reimport My Network CSV or owner vCard 4.0 as new people to keep bilingual names, readings, nicknames, roles, title order, contact details and their history, tag categories, notes and follow-ups. Both formats keep each detail with its person or role. CSV omits photos. Use a ZIP backup with pictures for source cards and all photos.",
	),
	api: pair(
		"REST API 支援唯讀與寫入權杖。可在設定中建立權杖，供 MCP 透過 HTTP 連線，也可以在本機用 stdio。",
		"Create a read or write token in Settings for the REST API or MCP over HTTP. MCP also runs locally over stdio.",
	),
	apiReference: pair("HTTP API 參考手冊與各路徑權限", "HTTP API reference and route permissions"),
	apiFile: pair("api.zh-TW.md", "api.md"),
	read: pair("唯讀", "Read"),
	write: pair("寫入", "Write"),
	copy: pair("複製", "Copy"),
	copied: pair("已複製", "Copied"),
	failed: pair("請選取文字並手動複製", "Select the text to copy it manually"),
	performance: pair("實測效能", "Measured performance"),
	environment: pair(
		"Intel Xeon Gold 6132（56 個邏輯核心）· 499 GiB · Linux x64 · Node 24.22.1 · 本機 Postgres 17",
		"Intel Xeon Gold 6132 (56 logical CPUs) · 499 GiB · Linux x64 · Node 24.22.1 · local Postgres 17",
	),
	measurement: pair("量測項目", "Measurement"),
	median: pair("中位數 / p95", "Median / p95"),
	benchNote: pair(
		"API 在同一行程內量測，不含網路。新增名片時由 AI 模擬服務立即回覆。實際服務還要加上辨識時間，遠端 Supabase 也要加上網路往返時間。",
		"API times are measured in-process without network latency. The AI mock answers immediately. A real provider adds reading time. Remote Supabase adds network round trips.",
	),
	notes: [
		pair(
			"使用合成資料，先暖機 2 次，再計時 10 次（匯入與備份為 3 次）。",
			"Synthetic data, 2 warm-ups and 10 timed runs (3 for imports and backups).",
		),
		pair(
			"原始測試使用 c7f6ccb 版。加入批次寫入後重測匯入，預覽時通訊錄為空，套用時在全新安裝中新增所有聯絡人，不含照片。",
			"The original run used c7f6ccb. We retested imports after adding batch writes. Previews used an empty address book. Each import created new contacts without photos on a fresh installation.",
		),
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
	limits: pair("目前的限制", "Current limits"),
	limitations: [
		pair(
			"從 Google 聯絡人接收只涵蓋已連結的聯絡人。如需加入未連結的 Google 聯絡人，請使用「預覽匯入」。姓名、組織、職稱、部門、地址和備註的變更請手動編輯。",
			"Receiving from Google Contacts covers linked people only. Use Preview import for unlinked Google contacts. Changes to names, organizations, titles, departments, addresses and notes are edited by hand.",
		),
		pair(
			"每個檔案最多 20,000 位聯絡人。新增時每批最多 400 位，合併與照片逐筆處理。斷線時會完成當前批次，已儲存的資料會保留。重試前請重新預覽。",
			"Import up to 20,000 contacts per file. New contacts are saved in batches of up to 400. Merges and photos are handled individually. If the connection drops, the current batch finishes and earlier saves remain. Preview again before retrying.",
		),
		pair(
			"使用 SQLite 時，命令列匯入期間若從網頁儲存資料，可能會看到資料庫忙碌的提示。請稍後再試。",
			"With SQLite, saving in the web app during a command-line import may show a database busy message. Try again shortly.",
		),
		pair(
			"尚未量測真實 AI 服務的名片辨識準確度，也未量測一般手機隨手拍照片的人臉辨識準確度。",
			"We haven’t measured card reading accuracy with real AI providers or face matching accuracy on casual phone snapshots.",
		),
	],
	licences: pair("第三方授權", "Third-party licenses"),
};

export const why = [
	[
		pair("一個人只能填一個職稱？", "Only one job title per contact?"),
		pair(
			"每個身分各有組織、部門與歷任職稱。合併同一人的兩個身分時，會保留職稱、聯絡方式與名片連結。身分未變更前可以復原。",
			"Each role has an organization, department and title history. Merge two roles for one person to combine titles, contact details and card links. Undo the merge until the roles change.",
		),
	],
	[
		pair("中文和英文只能選一種？", "Chinese or English?"),
		pair(
			"姓名、組織、部門、職稱與地址都能並列原文與拉丁字母。搜尋與重複聯絡人比對都能辨認繁簡寫法，原文保持不變。",
			"Keep both scripts for names, organizations, departments, titles and addresses. Search and duplicate checks match Traditional and Simplified Chinese without changing the original text.",
		),
	],
	[
		pair("OCR 看不清楚就猜？", "What if OCR guesses?"),
		pair(
			"AI 依指示照原文抄寫，不翻譯或音譯。看不清楚的欄位標示待確認，完全無法辨識時留空。伺服器在本機解碼 QR code。",
			"AI is asked to copy the text without translation or romanization. Uncertain fields are flagged for review. Unreadable values stay blank. The server decodes QR codes locally.",
		),
	],
	[
		pair("重複聯絡人被自動合併？", "Automatic merges?"),
		pair(
			"在「待確認」啟動背景掃描，比對所有使用中的聯絡人。系統會略過已回答的配對。是否合併由你決定，合併後也可以復原。",
			"Start a background scan of active contacts in Review. It skips pairs you’ve already answered. You decide which contacts to merge and can undo a merge.",
		),
	],
	[
		pair("名片散落在不同 App？", "Cards scattered across apps?"),
		pair(
			"一張臉串起同一個人的身分與名片，之後可用新照片找人。在「設定」用已確認的人臉量測不同門檻下的漏判與誤判，再決定是否套用建議值。",
			"Link roles and cards by face and find someone again with a new photo. In Settings, measure misses and false matches on faces you’ve confirmed. You decide whether to apply suggested thresholds.",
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
		pair("總覽", "Overview"),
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
		pair("三個身分", "Three roles"),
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
			"Review uncertain fields, potential duplicates, face matches and AI tag suggestions.",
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
			"只有一位擁有者，不回傳使用統計。預設在本機以 SQLite 儲存於 <data>/my-network.db，圖片放在 <data>/blobs/。也可改用自己的 Supabase 專案，將資料存入 Postgres，圖片放在 Storage。",
			"One owner, no telemetry. By default, SQLite stores records in <data>/my-network.db and pictures go in <data>/blobs/. You can use your own Supabase project with Postgres for records and Storage for pictures.",
		),
	],
	[
		pair("登入與裝置", "Sign-in and devices"),
		pair(
			"預設以通行密語登入。初次設定或登入成功後，伺服器會簽發裝置 cookie，讓已辨識的瀏覽器各有登入失敗次數上限。單靠這個 cookie 無法登入。官方 Docker 映像檔預設信任本機回送位址與容器的預設閘道，讓主機上的反向代理能轉送用戶端 IP。",
			"Sign in with a passphrase by default. Setup and sign-in issue a signed device cookie. It gives each recognized browser its own failed sign-in limit and grants no access by itself. The official Docker image trusts loopback and the container’s default gateways so a host proxy can forward client IPs.",
		),
	],
	[
		pair("資料夾與備份", "Data folder and backups"),
		pair(
			"安裝程式預設使用 ~/my-network-data，容器內為 /data，其他情況為 ./data。請妥善保管加密 AI 金鑰與 Google 憑證的 master.key。ZIP 備份不含此金鑰、通行密語、登入工作階段、Google 匯入預覽或私人日曆連結。備份含 API 權杖雜湊值，還原舊備份後請撤銷不用的權杖。",
			"The installer uses ~/my-network-data, the container uses /data and the default otherwise is ./data. Keep master.key for encrypted AI and Google credentials. The ZIP excludes this key, the passphrase, sessions, Google import previews and private calendar link. It includes API token hashes. Revoke unused tokens after restoring an older backup.",
		),
	],
	[
		pair("照片", "Photos"),
		pair(
			"名片每面保存轉正後的原圖、透視校正後的裁切圖與縮圖。找不到輪廓時，裁切圖為整張照片。名片與人臉照片都會移除 GPS 等中繼資料。相同圖片只存一份。",
			"Each side keeps an upright original, a perspective-corrected crop and a thumbnail. The crop is the whole photo if no outline is found. Card and face photos lose metadata including GPS. Identical pictures are stored once.",
		),
	],
	[
		pair("永久刪除", "Permanent deletion"),
		pair(
			"永久刪除聯絡人時，可一併刪除名片與照片，或讓名片回到草稿。即使已取消合併，合併紀錄、「待確認」與 Google 同步紀錄中這位聯絡人的資料也會清除。其他聯絡人的資料與回答會保留。",
			"When you delete a contact permanently, their cards and photos can go too or return to drafts. Even after an undo, their details are cleared from merge history, Review and Google sync records. Other contacts keep their details and answers.",
		),
	],
	[
		pair("本機人臉比對", "Local face matching"),
		pair(
			"YuNet 與 SFace 在你的伺服器上比對，不會送出照片。Docker 內含模型，其他安裝預設從 GitHub 下載一次。更換模型後會重新掃描照片與名片肖像。新舊人臉框高度重疊時會重新計算特徵，保留確認與排除紀錄。未找到的已確認人臉仍連結原聯絡人，但不參與比對。",
			"YuNet and SFace match faces on your server without sending photos out. Docker includes the models. Other installations download them once from GitHub by default. A model change rescans photos and printed portraits. When the new and old face boxes overlap closely, the server updates face embeddings and keeps assignments and rejections. Unmatched faces stay linked but are excluded from matching.",
		),
	],
	[
		pair("與 Google 聯絡人同步", "Sync with Google Contacts"),
		pair(
			"可傳送所有使用中的聯絡人，或只傳送符合任一所選標籤的人。內容包含備註與標籤，不含照片或名片掃描檔。已連結的聯絡人在 Google 中的變更會先列入「待確認」。Google 中原有的聯絡人可先預覽再匯入，可能重複的項目預設略過。每天自動同步預設關閉，開啟後會先接收再傳送。雙方修改有衝突時，在「待確認」選擇傳送自己的版本、保留 Google 的版本或稍後決定。傳送只記錄自己寫入的內容，尚未確認的 Google 變更會留到下次接收時詢問。同步進行中無法取消合併或永久刪除聯絡人。",
			"Send all active contacts or only those with any selected tag. Google receives notes and labels. Photos and scans stay out of the transfer. Changes made in Google to linked contacts wait in Review. You can preview existing Google contacts before importing them; possible duplicates start as Skip. Daily sync is off by default; when on, it receives before it sends. If edits conflict, Review lets you send your version, keep Google’s or decide later. A send records only what it wrote; Google changes you haven’t reviewed wait for the next receive. You can’t undo a merge or permanently delete a contact while sync runs.",
		),
	],
	[
		pair("選用的 AI 名片辨識", "Optional AI reading"),
		pair(
			"設定服務後，會送出裁切後的名片 JPEG（找不到名片輪廓時為整張照片，最長邊 2048 px）、QR code 文字及辨識指示，不會附上其他聯絡人、備註或人臉資料。每次辨識都會計費，服務中斷或限流時可能自動重試。支援拒答備援的 Claude 模型若改用備援模型重跑，該次依備援模型費率計費。",
			"Once configured, your provider receives cropped card JPEGs (the whole photo where no card outline was found, up to 2048 px), QR text and reading instructions. Other contacts, notes and face records are excluded. Each reading uses a billed call. Outages and rate limits can trigger retries. On supported Claude models, Anthropic reruns refusals at the fallback model’s rate.",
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
		pair("AI 用量與額度", "AI usage and limits"),
		pair(
			"每月計費次數與 Token 總數預設不限，可在「設定」調整。任一項達上限就暫停新的計費呼叫，名片草稿仍可編輯。Token 依服務商回報累計，進行中的呼叫可能讓總數超過上限。",
			"Set monthly call and token limits in Settings. Both start unlimited. Reaching either limit stops new billed calls. Drafts stay editable. Providers report token counts, so calls in progress can take you over the token limit.",
		),
	],
	[
		pair("測試範圍", "What was tested"),
		pair(
			"AI 介接與 Google 聯絡人同步功能只用本機模擬服務測試。人臉比對使用兩組公有領域照片，分別為 33 張歷史肖像，以及美國聯邦政府提供的 46 張彩色官方肖像與活動照片。無障礙以 WCAG 2.2 AA 為目標，用 Playwright 在 Chromium 的手機與桌機畫面、中英文介面檢查，尚未用實際的螢幕閱讀器、Firefox 或 Safari 測試。",
			"We tested AI adapters and Google Contacts sync only with local simulators. We measured face matching on 33 historical portraits and 46 color photos from US federal sources. Both sets are public domain. The color set includes official portraits and event photos. Accessibility checks aim at WCAG 2.2 AA and run in Playwright on a Chromium phone and desktop in both languages. Real screen readers, Firefox and Safari have not been tested.",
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
		pair(
			"自用版每人一張，匯回時請保留「我的人脈」專用欄位。內嵌照片會匯入為一張人像照。",
			"Export one owner vCard per person. Keep the My Network properties intact. An embedded photo imports as one portrait.",
		),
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
		pair(
			"圖片可選擇是否備份。還原舊版備份前會先顯示升級資訊，確認後再逐版升級資料的暫存副本。",
			"Pictures are optional. For older backups, review the upgrade before confirming. Restore upgrades a temporary copy of the records.",
		),
		pair(
			"還原到空白的 SQLite 或 Supabase 安裝",
			"Restore into an empty SQLite or Supabase installation",
		),
	],
] as const;

export const tools = [
	[
		"search_contacts",
		"read",
		pair(
			"中英文關鍵字、標籤、組織與分頁",
			"Search in either script by keyword, tag or organization with paging",
		),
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
		"get_google_sync_status",
		"read",
		pair(
			"查看 Google 連線、傳送對象、上次傳送與接收結果、待匯入筆數與衝突筆數",
			"Check the Google connection, selection, last send and receive, pending import count and conflict counts",
		),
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
	["merge_roles", "write", pair("合併同一人的兩個身分", "Merge two roles of one contact")],
	["undo_merge_roles", "write", pair("復原身分合併", "Undo a role merge")],
	[
		"create_contact",
		"write",
		pair(
			"建立獨立聯絡人，可能重複者留待確認",
			"Create a separate contact and flag possible duplicates for review",
		),
	],
] as const;
