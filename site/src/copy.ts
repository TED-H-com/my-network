import { version } from "../../package.json";
import type { UiLanguage } from "../../src/shared/vocab.ts";
import type { Screen } from "./data/screens.ts";

type Label = Record<UiLanguage, string>;
export type Translate = (label: Label) => string;
const pair = (zh: string, en: string): Label => ({ "zh-TW": zh, en });
export const repo = "https://github.com/TED-H-com/my-network";
export const releaseTag = `v${version}`;
const clone = `git clone --branch main ${repo}.git && cd my-network`;

export const copy = {
	title: pair(
		"我的人脈 My Network｜私人名片管理系統",
		"My Network | Private business card manager",
	),
	description: pair(
		"免註冊，直接在裝置上掃描名片，並列保存中英文與多重身分。支援瀏覽器、桌面版與自架。",
		"Scan cards on your device without an account. Keep multiple roles and both scripts together in the browser, on desktop or on your own server.",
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
		install: pair("自架", "Server"),
	},
	open: pair("立即使用", "Open web app"),
	downloads: pair("下載與 Skills", "Downloads & Skills"),
	lead: pair("一個人，", "One person."),
	roles: pair("多重身分。", "Many roles."),
	intro: pair(
		"打開瀏覽器就能掃描名片，為每個身分製作中英文數位名片。免註冊，照片和聯絡人留在你的裝置。",
		"Scan cards in your browser and create a bilingual digital card for each role. No account required. Photos and contacts stay on your device.",
	),
	release: pair(`最新發布版本 ${releaseTag}`, `Latest release ${releaseTag}`),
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
		"選擇虛構人物與身分，修改欄位即可預覽名片。重新整理會還原範例。你可以下載 SVG 和公開版 vCard。即使文字印得下，vCard 仍會跟著 QR code 精簡。若連最精簡的版本都放不下，下載的是完整公開版 vCard。PNG 和列印頁需安裝後才能輸出。",
		"Choose a fictional person and role, then edit the fields to preview the card. Reload to reset. Download SVG and a public vCard. The vCard matches the QR code, including any reductions, even when the printed lines fit. If no code fits, you get the full public vCard. Install the app for PNG and print sheets.",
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
	both: pair("兩者並列", "Both"),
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
		social: pair("社群帳號與「其他」聯絡方式", "social accounts and Other entries"),
		fax: pair("傳真", "fax"),
		website: pair("網站", "website"),
		address: pair("地址", "address"),
		department: pair("部門", "department"),
		"second-script": pair("另一種文字", "second script"),
		"other-contacts": pair(
			"其餘聯絡方式、聯絡方式標籤、姓名讀音與過去的職稱",
			"extra contact details, contact labels, name reading and former titles",
		),
	} satisfies Record<string, Label>,
	payload: pair("QR code 內的 vCard", "vCard in the QR code"),
	fallback: pair("完整 vCard", "Full vCard"),
	gallery: pair("實際操作畫面", "Inside the app"),
	fiction: pair(
		"以下截圖來自實際產品，人物和組織為虛構，肖像為合成影像。",
		"Real app screenshots with fictional people and organizations and composite portraits.",
	),
	galleryGuides: [
		[
			pair("拍攝、編輯、組織、標籤與待確認", "Capture, editing, organizations, tags and Review"),
			pair("README.md#功能", "README.en.md#features"),
		],
		[
			pair("欄位上限與還原", "Field limits and restore"),
			pair("README.md#資料放在哪裡", "README.en.md#where-your-data-lives"),
		],
		[
			pair("匯出與匯入", "Export and import"),
			pair("README.md#匯出與互通", "README.en.md#exports-and-interoperability"),
		],
		[
			pair("語言與地區", "Language & region"),
			pair("README.md#三步驟開始使用", "README.en.md#quickstart"),
		],
		[
			pair("初始設定與登入", "Initial setup and sign-in"),
			pair("README.md#安全性", "README.en.md#security"),
		],
	] as const,
	privacy: pair("桌面版與自架版的資料與隱私", "Desktop and server privacy"),
	exports: pair("匯出與 API", "Exports and API"),
	roundTrip: pair(
		"將「我的人脈」的 CSV 或自用 vCard 4.0（每人一張）匯回為新聯絡人，可保留雙語姓名、讀音、暱稱、所有身分、職稱順序、聯絡方式的歸屬與沿革、標籤分類、備註與提醒。CSV 不含照片。搬移整套系統時，請用含圖片的 ZIP 備份保留來源名片與所有照片。",
		"Reimport My Network CSV or one owner vCard 4.0 per person as new contacts to keep bilingual names, readings, nicknames, roles, title order, contact details and their history, tag categories, notes and follow-ups. Both formats keep each detail with its person or role. CSV omits photos. To move the installation with source cards and all photos, use a ZIP backup with pictures.",
	),
	optionalInputs: pair(
		"在「匯出與備份」可匯入名片快手的 ZIP 或 JSON 備份檔。若匯入途中斷線，重新查看同一份預覽即可確認進度，並只重試尚未儲存的項目。預覽 CSV、vCard、Google 或名片快手資料時，可只看需要你決定的項目，依序核對候選人和相符原因。命令列匯入 CSV 或 vCard 時，--roles 會列出各身分。預設會略過檔案中每組重複資料的所有項目，包括第一筆。也可到「設定 → LINE」連結帳號，傳送照片建立草稿。LINE 預設關閉，目前只用本機模擬器測試過。",
		"Go to Export & backup to import a 名片快手 backup (ZIP or JSON). If the connection drops, reopen the same preview to check progress and retry only unsaved rows. In CSV, vCard, Google or 名片快手 previews, show only rows needing a decision and compare ranked matches and their reasons. For CSV or vCard imports, the CLI shows roles with --roles and by default skips every row in a duplicate group in the file, including the first. Link your account under Settings → LINE to send photos as drafts. LINE is off by default and has been tested only with a local emulator.",
	),
	inputsReference: pair("匯入步驟與 LINE 設定", "Import steps and LINE setup"),
	inputsPath: pair(
		"README.md#選用的輸入來源名片快手備份與-line",
		"README.en.md#optional-inputs-名片快手-backups-and-line",
	),
	api: pair(
		"在「設定」建立唯讀或寫入權杖，供 REST API 或 HTTP 版 MCP 使用。MCP 也支援本機 stdio。下方是本機範例，請填入用戶端能連線的網址。「設定」使用 my-network 與瀏覽器目前的來源網址。token create 使用 mynetwork 與公開網址，未設定時使用本機回送位址與伺服器連接埠。",
		"Create a read or write token in Settings for the REST API or MCP over HTTP. MCP also supports local stdio. In the local example below, use a URL your client can reach. Settings uses my-network and the browser’s origin. The CLI’s token create uses mynetwork and the public URL or the configured server port on loopback.",
	),
	apiReference: pair("HTTP API 參考手冊與各路徑權限", "HTTP API reference and route permissions"),
	apiFile: pair("api.zh-TW.md", "api.md"),
	mcpReference: pair("MCP 工具輸入、上限與分頁", "MCP tool inputs, limits and paging"),
	mcpPath: pair("README.md#api-與-mcp", "README.en.md#api-and-mcp"),
	read: pair("唯讀", "Read"),
	write: pair("寫入", "Write"),
	copy: pair("複製", "Copy"),
	copied: pair("已複製", "Copied"),
	failed: pair("請選取文字並手動複製", "Select the text to copy it manually"),
	performance: pair("實測效能", "Measured performance"),
	environment: pair(
		"Intel Xeon Gold 6132（56 個邏輯核心）· 499.3 GiB · Linux x64 · Node 24.22.1 · 本機 Postgres",
		"Intel Xeon Gold 6132 (56 logical CPUs) · 499.3 GiB · Linux x64 · Node 24.22.1 · local Postgres",
	),
	measurement: pair("量測項目", "Measurement"),
	median: pair("中位數 / p95", "Median / p95"),
	benchNote: pair(
		"API 在同一行程內量測，不含網路。新增名片時由 AI 模擬服務立即回覆。實際服務還要加上辨識時間，遠端 Supabase 也要加上網路往返時間。",
		"API times are measured in-process without network latency. The AI mock answers immediately. A real provider adds reading time. Remote Supabase adds network round trips.",
	),
	notes: [
		pair(
			"候選版本 64137af。表格採用合成聯絡人與名片，人臉效能另用一張公有領域肖像。每項暖機 2 次，再計時 10 次（匯入與備份為 3 次）。人臉比對準確度沿用先前結果。",
			"Release candidate 64137af. The tables use synthetic contacts and cards and one public-domain portrait. Each test had two warm-ups and ten timed runs (three for imports and backups). The user guide covers accuracy on two separate public-domain photo sets.",
		),
		pair(
			"匯入預覽使用空白通訊錄。每次套用都從全新安裝開始，所有聯絡人都選擇新增，且不含照片。數位名片與 PDF 使用 SQLite。",
			"Import previews used an empty address book. Each apply added all contacts as new, without photos, on a fresh installation. Digital card and PDF timings use SQLite.",
		),
		pair(
			"另外量測了還原 v0.1.0 備份範例（93 張圖片）的時間。各暖機 1 次後測 3 次，中位數為 SQLite 187 毫秒、Postgres 1041 毫秒。",
			"Restoring the v0.1.0 backup fixture with 93 images took 187 ms on SQLite and 1041 ms on Postgres. These are medians of three runs after one warm-up.",
		),
		pair(
			"另以 5,000 位合成聯絡人和 10,000 筆名片資料測試。暖機 1 次後測 5 次，以下為 API 回應時間中位數（SQLite / Postgres）。總覽 23.44 / 85.82 ms，聯絡人清單首頁 15.65 / 57.33 ms，讀取一張名片的公開背景資料（50 個版本） 2.39 / 9.13 ms。共用主機的負載會影響結果。",
			"With 5,000 synthetic contacts and 10,000 card records, median API times (SQLite / Postgres) were 23.44 / 85.82 ms for the overview, 15.65 / 57.33 ms for the first page of contacts and 2.39 / 9.13 ms for 50 versions of one card’s research history. Each test had one warm-up and five timed requests. Shared host load can affect results.",
		),
		pair(
			"同一組資料中，安排 2,000 張草稿辨識耗時 73.78 / 712.28 ms，10,000 張耗時 338.06 / 2840.81 ms（中位數，SQLite / Postgres）。只計算排入佇列的時間，未執行背景工作，也未呼叫 AI 服務。",
			"On that dataset, median times to queue 2,000 and 10,000 drafts for reading were 73.78 / 712.28 ms and 338.06 / 2840.81 ms, respectively (SQLite / Postgres). No background jobs ran and no AI provider was called.",
		),
		pair(
			"另啟動 5 個新行程，使用工作執行緒處理 3000×2250 JPEG。第一張的事件迴圈最大延遲中位數為 39.0 毫秒，接下來 10 張為 40.1 毫秒，這 10 張的總耗時中位數為 6.45 秒。",
			"Across five fresh processes with OpenCV in a worker, median peak event-loop delay was 39.0 ms for the first 3000×2250 JPEG and 40.1 ms for the next ten. Those ten took a median of 6.45 s in total.",
		),
	],
	install: pair("自行架設伺服器", "Self-host a server"),
	existingData: pair(
		"已有資料嗎？新版第一次啟動時會更新資料庫。請先備份資料和主金鑰。",
		"Already have data? The new version migrates the database on startup. Back up your data and master key first.",
	),
	upgrade: pair("升級前的準備", "Before upgrading"),
	upgradePath: pair("README.md#升級前的準備", "README.en.md#before-upgrading"),
	needs: pair(
		"需要 Git、Docker 與 Compose v2.24 以上。以下步驟會從 main 分支建置最新版，包含快速設定。v0.3.0 支援私人設定連結與本機文字辨識。",
		"Requires Git, Docker and Compose v2.24 or newer. These steps build the latest source from main, including quick setup. The v0.3.0 release includes private setup links and on-device text recognition.",
	),
	steps: [
		pair("下載專案", "Clone the repository"),
		pair("執行安裝程式", "Run the installer"),
		pair("設定通行密語", "Choose a passphrase"),
	],
	commands: [
		pair(clone, clone),
		pair(
			"scripts/install.sh            # 建置映像檔，資料放在 ~/my-network-data，只在 127.0.0.1:8787 提供服務",
			"scripts/install.sh            # builds the image, keeps data in ~/my-network-data, listens on 127.0.0.1:8787",
		),
		pair(
			"# 打開終端機顯示的私人設定連結，設定通行密語",
			"# open the private setup link printed in the terminal and choose a passphrase",
		),
	],
	setupTips: [
		pair(
			"打開私人連結後，只需輸入一次至少 10 個字元的通行密語。若連結無法開啟，請在安裝的電腦上打開預設網址 http://127.0.0.1:8787，手動輸入設定碼和通行密語。",
			"Choose a passphrase of at least 10 characters. You only need to type it once. If the link fails, open the default address http://127.0.0.1:8787 on the host computer and enter the setup code manually along with your passphrase.",
		),
		pair(
			"預設網址僅限本機使用，不會顯示 QR code。若已有手機可連線的 HTTPS 反向代理，第二步可改用 scripts/install.sh --setup-origin https://cards.example.net，換成自己的網址，再用手機掃描終端機的 QR code。此選項只改變顯示的網址，不會開放連線。",
			"The default address works only on the host, so no QR code appears. If your phone can reach an existing HTTPS reverse proxy, use scripts/install.sh --setup-origin https://cards.example.net in step 2 with your own address. On your phone, scan the QR code in the terminal. This option changes only the displayed address. It does not change network access.",
		),
		pair(
			"連結和 QR code 都含有一次性設定碼，請勿轉傳或分享截圖。重新整理頁面後，請重開連結或手動輸入設定碼。伺服器重新啟動後，請用最新的設定碼。",
			"The link and QR code contain the one-time setup code. Keep both private, including screenshots. If you refresh the page, reopen the link or type the code. Use the latest code after a server restart.",
		),
	],
	installer: pair(
		"用 --yes 略過建置確認。--data 路徑不能含冒號或控制字元，--bind 接受 IPv4 或 IPv6 位址，--port 指定主機連接埠（1–65535）。已有 .env 時，只有這三項能在單次執行時覆寫設定。--time-zone 只適用於初次安裝。之後請在 .env 修改 MYNETWORK_TIME_ZONE，再重新建立容器。",
		"Use --yes to skip the build prompt. The --data path cannot contain colons or control characters. Use --bind for IPv4 or IPv6 and --port for host ports 1–65535. Only these three settings can override an existing .env for one run. Use --time-zone on first install only. Later, edit MYNETWORK_TIME_ZONE in .env and recreate the container.",
	),
	cli: pair("命令列指令與選項", "Command-line guide"),
	cliPath: pair("README.md#命令列", "README.en.md#command-line"),
	limits: pair("目前的限制", "Current limits"),
	limitations: [
		pair(
			"完整接收會讀取帳戶內的 Google 聯絡人，包含未連結者。標籤只限制傳送範圍。如需加入未連結的 Google 聯絡人，請到「設定 → Google 聯絡人」選「預覽匯入」。姓名、組織、職稱、部門、地址和備註的變更請手動編輯。",
			"A full sync reads the account’s Google contacts, including unlinked contacts. Tag selection limits sends only. In Settings → Google Contacts, choose Preview import for unlinked Google contacts. Changes to names, organizations, titles, departments, addresses and notes are edited by hand.",
		),
		pair(
			"每個 CSV 或 vCard 檔案最多 20,000 位聯絡人。新增時每批最多 400 位，合併與照片逐筆處理。斷線時會完成當前批次，已儲存的資料會保留。重試前請重新預覽。",
			"Import up to 20,000 contacts per CSV or vCard file. New contacts are saved in batches of up to 400. Merges and photos are handled individually. If the connection drops, the current batch finishes and earlier saves remain. Preview again before retrying.",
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
			"姓名、組織、部門、職稱與地址都能並列原文與拉丁字母。姓和名可分開填寫。搜尋與重複聯絡人比對都能辨認繁簡寫法，原文保持不變。",
			"Keep both scripts for names, organizations, departments, titles and addresses. Enter family and given names separately if you know them. Search and duplicate checks match Traditional and Simplified Chinese without changing the original text.",
		),
	],
	[
		pair("OCR 看不清楚就猜？", "What if OCR guesses?"),
		pair(
			"系統會請 AI 照原文抄錄兩種文字，不翻譯或音譯，並標示沒把握的欄位。伺服器會整理文字格式，與本機解碼的 QR code 核對，可補上缺漏或替換辨識結果並標示差異。",
			"The AI is asked to copy both scripts without translation or romanization and flag uncertain fields. The server normalizes the text and checks it against locally decoded QR data. It can fill gaps or replace a reading and flag the discrepancy.",
		),
	],
	[
		pair("重複聯絡人被自動合併？", "Automatic merges?"),
		pair(
			"在「待確認」啟動背景掃描，比對所有使用中的聯絡人。掃描會略過你已判定為不同人的配對。是否合併由你決定，符合條件的合併可以復原。復原合併後，問題可能再次出現。",
			"Start a background scan of active contacts in Review. The scan skips pairs you marked as different people. You decide which contacts to merge and can undo eligible merges. Undoing a merge can bring the question back.",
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
		pair(
			"查看逾期、今天到期與未來 14 天的提醒、近期聯絡人和草稿。",
			"See overdue reminders, those due today or in the next 14 days, recent contacts and drafts.",
		),
	],
	cards: [
		pair("名片牆", "Card wall"),
		pair(
			"搜尋名片與草稿，依狀態篩選，再逐張查看。命令列也可用 mynetwork cards。",
			"Search cards and drafts, filter by status and step through the results. The CLI also offers mynetwork cards.",
		),
	],
	draft: [
		pair("名片草稿", "Draft"),
		pair(
			"核對標示待確認的欄位。若稍後才收到辨識結果，可選擇要填入的空白欄位。",
			"Check uncertain fields against the card. If a reading arrives late, choose which blank fields to fill.",
		),
	],
	person: [
		pair("三個身分", "Three roles"),
		pair(
			"同一個人有三個身分，分別保存聯絡方式與歷任職稱。也可從名片連結介紹人。",
			"One person with three roles, each with its own contacts and title history. You can also link an introducer from a card.",
		),
	],
	"digital-card": [
		pair("數位名片", "Digital card"),
		pair(
			"從已確認的名片選擇身分，複製或分享公開版 vCard，也可單獨下載 QR code。",
			"Choose a role from a confirmed card. Copy or share the public vCard or download the QR code alone.",
		),
	],
	people: [
		pair("聯絡人", "Contacts"),
		pair(
			"先看最近新增的聯絡人。依姓名排序時，可用「跳到」前往各組。",
			"See recently added contacts first. Sort by name to jump between groups.",
		),
	],
	review: [
		pair("待確認", "Review"),
		pair(
			"依類型篩選問題，包括不確定的欄位、可能重複的聯絡人或身分、職稱沿革、人臉比對、AI 標籤建議與 Google 變更。",
			"Filter questions by kind, including uncertain fields, duplicate contacts or roles, title history, face matches, AI tag suggestions and Google changes.",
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
			"選擇 AI 名片辨識服務，或自己輸入資料。各瀏覽器可分別調整深淺色與文字大小。",
			"Choose an AI card reader or enter details yourself. Adjust theme and text size per browser.",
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
		pair("手動檢查版本", "Manual version check"),
		pair(
			"「設定 → 關於」會顯示伺服器版本。只有透過「關於」、命令列或擁有者的 API 請求主動檢查新版本時，才會向 api.github.com 查詢。GitHub 會看到伺服器的 IP 位址，請求不含聯絡人、帳號、設定或目前版本。",
			"Settings → About shows the server version. The app checks api.github.com for the latest release only on request through About, the CLI or the owner-only API endpoint. GitHub sees the server’s IP address. The request includes no contacts, account, settings or installed version.",
		),
	],
	[
		pair("資料夾與備份", "Data folder and backups"),
		pair(
			"安裝程式預設使用 ~/my-network-data，容器內為 /data，其他情況為 ./data。ZIP 檔本身未加密，請妥善保管。請另存用來加密 AI 金鑰、Google 憑證與 LINE 頻道密鑰的 master.key。ZIP 備份不含此金鑰、通行密語、登入工作階段、Google 匯入預覽或私人日曆連結。備份含 API 權杖雜湊值，還原舊備份後請撤銷不用的權杖。還原前請等背景工作完成。若本機已無先前的辨識紀錄，還原後等待辨識的名片可能再次送出並產生費用。",
			"The installer uses ~/my-network-data, the container uses /data and the default otherwise is ./data. Keep the ZIP private. The archive itself is unencrypted. Save master.key separately to decrypt AI keys, Google credentials and the LINE channel secret. The ZIP excludes this key, the passphrase, sessions, Google import previews and private calendar link. It includes API token hashes. Revoke unused tokens after restoring an older backup. Wait for background work to finish before restoring. If local job history has expired, a pending card reading may run again and incur another charge.",
		),
	],
	[
		pair("每月備份", "Monthly backups"),
		pair(
			"預設關閉。在「設定 → 儲存空間」選擇是否包含照片，並確認保留規則。伺服器依安裝時區保留最近三個通過檢查的月份，以及最新一份含照片且沒有缺漏的備份，合計最多四份。若有照片缺漏，畫面會顯示缺少的張數。損壞的檔案另行保留，當月備份損壞時會重新備份。手動取代當月已驗證的備份前會先詢問。可下載或刪除備份。",
			"Off by default. In Settings → Storage, choose whether to include photos and accept the retention rule. The server uses the installation time zone and keeps the latest three verified months and the newest complete copy with photos, up to four backups in all. You can see how many photos are missing from an incomplete copy. It sets damaged files aside and remakes a damaged current month’s copy. Back up now asks before replacing a verified copy. Download or delete backups here.",
		),
	],
	[
		pair("照片", "Photos"),
		pair(
			"名片每面保存轉正後的原圖、透視校正後的裁切圖與縮圖。找不到輪廓時，裁切圖為整張照片。可以重設輪廓、復原上次調整，或預覽加強對比與銳利度的影像而不存檔。名片與人臉照片都會移除 GPS 等中繼資料。相同圖片只存一份。",
			"Each side keeps an upright original, a perspective-corrected crop and a thumbnail. The crop is the whole photo if no outline is found. Reset the outline or undo its last change. Enhanced view adjusts contrast and sharpness without saving a new image. Card and face photos lose metadata including GPS. Identical pictures are stored once.",
		),
	],
	[
		pair("永久刪除", "Permanent deletion"),
		pair(
			"永久刪除聯絡人時，可一併刪除名片與照片。若選擇保留，名片會回到草稿，照片會解除與聯絡人的連結。即使已取消合併，合併紀錄、「待確認」與 Google 同步紀錄中這位聯絡人的資料也會清除。其他聯絡人的資料與回答會保留，但可能含有已刪除者資料的 Google 問題與回答會整筆移除。受影響的聯絡人若還有 Google 變更、衝突或找不到聯絡人的問題，也會關閉。",
			"When you delete a contact permanently, you can delete their cards and photos too. Otherwise, cards return to drafts and photos lose their contact link. Even after an undo, their details are cleared from merge history, Review and Google sync records. Other contacts keep their details and answers except for Google questions and answers that may include the deleted person’s details. Open questions about changes, conflicts or missing Google contacts also close for affected people.",
		),
	],
	[
		pair("本機人臉比對", "Local face matching"),
		pair(
			"YuNet 與 SFace 在你的伺服器上比對人臉。Docker 映像檔內含模型，其他安裝方式預設從 GitHub 下載缺少或損壞的模型。更換模型後會重新掃描照片與名片肖像。新舊人臉框高度重疊時會重新計算特徵，保留確認與排除紀錄。新模型找不到先前已確認的人臉時，這些人臉仍連結原聯絡人，但不再參與比對。",
			"YuNet and SFace match faces on your server. Docker includes the models. Other installations fetch missing or damaged models from GitHub by default. A model change rescans photos and printed portraits. When the new and old face boxes overlap closely, the server updates face embeddings and keeps assignments and rejections. Previously confirmed faces that the new model cannot locate stay linked but are excluded from matching.",
		),
	],
	[
		pair("LINE 照片與登入", "LINE photos and sign-in"),
		pair(
			"開啟接收後，請用已連結的 LINE 帳號將照片直接傳給自己的官方帳號。系統只會將這些一對一訊息中的照片存成名片草稿，並依平常的 AI 設定辨識。個人圖文選單可在瀏覽器或 LINE 內開啟。LINE 入口網址可含子路徑，主程式仍需使用同一網站的根目錄。啟用 LINE 登入後，只有尚未登入時開啟的 LIFF 入口頁會向 LINE 載入程式。連結完成前，在相同頻道和 LIFF 應用程式以同一帳號再次登入，會取代舊請求，重新計算 10 分鐘。之後只有登入時連結的 LINE 帳號能透過 LIFF 自動登入。主網站仍使用通行密語或 Supabase Auth。",
			"When photo reception is on, only photos sent directly from your linked account to your LINE Official Account become drafts. Your usual AI reading settings apply. A personal rich menu can open the app in a browser or inside LINE. LINE entry URLs can use a path prefix. The app still needs the root of the same site. With LINE sign-in enabled, only the LIFF entry page loads LINE’s script, and only when you are signed out. Signing in again with the same account, channel and LIFF app replaces any pending link request and restarts its ten minutes. Only the account linked for sign-in can sign you in automatically through LIFF. The main site still uses a passphrase or Supabase Auth.",
		),
	],
	[
		pair("與 Google 聯絡人同步", "Sync with Google Contacts"),
		pair(
			"可傳送所有使用中的聯絡人，或只傳送符合任一所選標籤的人。內容包含備註與標籤，不含照片或名片掃描檔。使用中的聯絡人若已連結且未停止傳送，接收時會比對同步欄位。Google 端的變更若與本機資料仍有差異，就會列入「待確認」。Google 中原有的聯絡人可先預覽再匯入，可能重複的項目預設略過。沒有可匯入的聯絡人時會顯示檢查時間，若匯入中斷則顯示已儲存的人數。每天自動同步預設關閉，開啟後會先接收再傳送。雙方修改有衝突時，請到「待確認」選擇「傳送我的版本」、「保留 Google 的版本」或「稍後決定」。傳送時會記錄寫入的變更，以及雙方已改成相同內容的項目。傳送時會保留只在 Google 修改的內容，並請你到「待確認」查看。同步期間無法復原聯絡人或身分合併，也無法永久刪除聯絡人。永久刪除後，若其他聯絡人在 Google 的副本可能含有已刪除者的資料，系統會自動停止傳送，並顯示人數。可到「設定 → Google 聯絡人」查看原因。此時選擇「恢復傳送」，下次傳送會新增一筆 Google 聯絡人。舊資料會保留到你自行在 Google 刪除為止。",
			"Send all active contacts or those with any selected tag. Google receives notes and labels. Photos and scans stay out of the transfer. For active linked contacts still syncing, Review shows changes to synced Google fields that still differ from local values. Preview existing Google contacts before importing them. Possible duplicates start as Skip. An empty preview shows the check time. A stopped import shows how many contacts were saved. Daily sync is off by default. When enabled, it receives before sending. If edits conflict, open Review and choose Send mine, Keep Google’s or Decide later. A send records changes it writes and edits that already match. Sending preserves independent Google edits and asks you to check them in Review. During sync you cannot undo contact or role merges or permanently delete contacts. Permanent deletion automatically stops sending other contacts whose Google copies may hold the deleted person’s details. The notice shows how many. Check Settings → Google Contacts for the reason. In this case, Send again creates a new Google contact on the next send. The old copy stays until you delete it in Google Contacts.",
		),
	],
	[
		pair("選用的 AI 名片辨識", "Optional AI reading"),
		pair(
			"每次辨識會將名片正面與背面（若有）一起送給 AI 服務（JPEG，最長邊不超過 2048 px），另附 QR code 解碼後的資訊與辨識指示。有裁切圖時用裁切圖，否則用整張照片。影像可能包含印在名片上的人像與背景。請求不附上另外拍攝的人像照、人臉紀錄、其他聯絡人紀錄或備註欄位。服務中斷或限流時，系統可能自動重試。重試、重新辨識與評測都可能另行計費。使用部分 Claude 模型時，程式會要求 Anthropic 在模型拒答時改用備援模型。若由備援模型回答，請查閱 Anthropic 的費率。",
			"Each reading request includes the front and, if available, the back (JPEG, longest edge up to 2048 px), decoded QR information and instructions. The crop or, if unavailable, the whole photo can include printed faces and background. Separate portraits, face records, other contacts and the notes field stay out of this request. The app may retry automatically after an outage or rate limit. Retries, rereads and evaluation may cost extra. For some Claude models, the app asks Anthropic to use a fallback model if the first model refuses. If a fallback model answers, check Anthropic’s rates.",
		),
	],
	[
		pair("QR code 與重新辨識", "QR codes and new readings"),
		pair(
			"純文字 QR code 超過約 500 字時，仍會顯示全文，但本機填寫草稿與 AI 辨識都會整段略過解碼文字。照片仍會送出，vCard 與網址不受此限。可選 1–6 張名片比對新舊辨識結果，每張計一次，結果保留 24 小時。只會套用你選擇的差異。",
			"For plain-text QR codes with more than about 500 characters, the full text stays visible. Local draft filling and AI readings omit that decoded text. Photos still go to the provider. This limit excludes vCards and URLs. Compare new readings for 1–6 cards at one reading each. Results last 24 hours. Choose which differences to apply.",
		),
	],
	[
		pair("自備草稿與公開背景資料", "Supplied drafts and public research"),
		pair(
			"上傳照片時若附上完整草稿，首次 AI 辨識須由擁有者提出。之後修改照片可能會再次觸發辨識。即使未經辨識，確認後仍可要求標籤建議或查詢公開背景。查詢預設關閉，須另外同意。Claude 或 OpenAI 會收到聯絡人姓名及第一個身分的組織與現任職稱。最多 12 筆結果，每筆須有 1–5 個可核對的 HTTPS 來源。超過上限則整份不採用。只將你採用的結果和連結加入備註，移除後可自行複製回去。",
			"With a supplied draft, only the owner can request the first AI image reading. Later picture changes can trigger another reading. After confirmation you can request tags or public research even without a reading. Research is off by default and requires separate consent. Claude or OpenAI receives the name and the first role’s organization and current titles. Up to 12 findings are allowed with 1–5 matching HTTPS sources each. Exceeding a limit rejects the whole answer. Only accepted findings and links go into notes. You can copy them again after removal.",
		),
	],
	[
		pair("追蹤信與署名", "Follow-up letters and signatures"),
		pair(
			"選擇見面場合才會在信中提及。「我的人脈」不寄信也不儲存信件。按下「複製內容」或「用郵件 App 開啟」時，即使操作失敗，伺服器仍可能存下署名。最近五筆署名可由唯讀權杖讀取。無法讀取舊紀錄時會暫停儲存，請在編輯信件時確認「清除署名紀錄」。追蹤信的 AI 用字建議預設關閉，每次確認後只送出目前的主旨、內容與信件語言，包含寫在文字裡的個人資料。",
			"Letters mention a meeting only if you select one. My Network never sends or saves the letter. Copy message or Open in mail app can save a signature even if the action fails. Read tokens can see the five latest signatures. Unreadable history blocks new saves until you confirm Clear saved signatures in the editor. AI wording is off by default. Each confirmed request sends only the current subject, message and language, including any personal details in the text.",
		),
	],
	[
		pair("一句話搜尋與標籤建議", "Search and suggested tags"),
		pair(
			"只有在你要求時，一句話搜尋與已儲存聯絡人的標籤建議才會呼叫 AI。一句話搜尋會送出問題、最多 200 個標籤名稱、回覆語言、今天的日期，以及本週與上週、本月與上月、今年與去年的日期範圍，不會附上聯絡人紀錄。你可以自訂標籤名稱，分類可選產業、職能、地區、專長、關係或自訂。AI 只建議前四類，會送出這幾類中你已在用和這個人已有的標籤，以及這個人的組織、部門、職稱、地址與其他印刷文字。建議標籤時不附上姓名、電話、電子郵件與備註欄位，也會略過標示為「尚未用 AI 辨識」的名片上的其他印刷文字。問題、標籤與其他文字仍可能含有個人資料。",
			"Plain-language search and tag suggestions for saved contacts call AI only when you request them. Search sends your question, up to 200 tag names, the reply language, today’s date and date ranges for the current and previous week, month and year. It does not attach contact records. Name your tags and choose industry, function, region, expertise, relationship or custom. AI suggests only the first four categories. It receives those tags from your collection and the person’s record, plus organizations, departments, titles, addresses and other printed text. Suggestions omit name, phone, email and notes fields, and skip other printed text from cards marked Not read by AI. Questions, tags and other text can still contain personal information.",
		),
	],
	[
		pair("AI 用量與額度", "AI usage and limits"),
		pair(
			"每月呼叫次數與 Token 總數預設不限，可在「設定」調整。進行中與失敗的呼叫都會計次。任一項達上限就暫停新的計次呼叫。實際費用由服務商決定。若額度不足而略過辨識，你仍可編輯已儲存的名片草稿。額度恢復後，按「重新辨識」或到「名片」按「辨識等待中的名片」。Token 依服務商回報累計，進行中的呼叫可能讓總數超過上限。",
			"Set monthly call and token limits in Settings. Both start unlimited. Pending and failed calls count. At either limit, the app blocks new calls that count toward quota. Your provider determines charges. If the app skips a reading because you reached a limit, you can still edit the saved draft. Once quota returns, choose Read again or go to Cards and select Read waiting cards. Providers report token counts, so calls in progress can take you over the token limit.",
		),
	],
	[
		pair("測試範圍", "What was tested"),
		pair(
			"AI 介接與 Google 聯絡人同步功能只用本機模擬服務測試。人臉比對使用兩組公有領域照片，分別為 33 張歷史肖像，以及美國聯邦政府提供的 46 張彩色官方肖像與活動照片。結果只適用於這些已標註的照片。無障礙以 WCAG 2.2 AA 為目標，用 Playwright 在 Chromium 的手機與桌機畫面、中英文介面檢查，尚未用實際的螢幕閱讀器、Firefox 或 Safari 測試。",
			"We tested AI adapters and Google Contacts sync only with local simulators. We measured face matching on 33 historical portraits and 46 color photos from US federal sources. Both sets are public domain. The color set includes official portraits and event photos. Results apply only to these labelled photos. Accessibility checks aim at WCAG 2.2 AA and run in Playwright on a Chromium phone and desktop in both languages. Real screen readers, Firefox and Safari have not been tested.",
		),
	],
] as const;

export const formats = [
	[
		pair("vCard 3.0", "vCard 3.0"),
		pair(
			"姓名、組織與職稱欄位有兩種文字時會並列顯示。已儲存的地址整段放在街道欄。自用版每人一張時，其他身分的摘要會寫在備註。",
			"The name, organization and title fields show both scripts when available. The street field holds the full stored address. An owner card for a person summarizes additional roles in the note.",
		),
		pair("手機與通訊錄，含 Google 聯絡人", "Phones and address books, including Google Contacts"),
	],
	[
		pair("vCard 4.0", "vCard 4.0"),
		pair(
			"自用版每人一張，匯回時請保留「我的人脈」專用欄位。內嵌照片會匯入為一張人像照。公開版會略過個人聯絡方式、備註、標籤、已停用的聯絡方式與紀錄 ID。公開版每人一張時只列現任身分。若指定過去的身分，名片仍可能列出組織與職稱，並標示為過去的身分。",
			"Export one owner card per person. Keep the My Network properties intact. An embedded photo imports as one portrait. Public cards omit personal contact details, notes, tags, retired contact details and record IDs. A public card for a person includes only current roles. If you select a former role, the card can show its organization and title and mark the role as past.",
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
			"保留中英文姓名、組織、職稱與原樣地址。未拆分的姓名會整筆放入 First Name，Last Name 留白。",
			"Both scripts for name, organization and title, and verbatim addresses. Unsplit names go in First Name with Last Name blank.",
		),
		pair("匯入 Google 聯絡人", "Google Contacts import"),
	],
	[
		pair("JSON", "JSON"),
		pair(
			"選取的聯絡人紀錄、匯出時間、檔案格式與版本、應用程式版本。",
			"Selected contact records, export time, format and version, and app version.",
		),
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
			"還原到空白的 SQLite 或 Supabase 安裝。用命令列還原 SQLite 前，請先停止伺服器。",
			"Restore into an empty SQLite or Supabase installation. Stop the server before a SQLite CLI restore.",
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
		"search_cards",
		"read",
		pair(
			"搜尋名片與尚未連結聯絡人的草稿，分頁查看結果",
			"Search cards, including unlinked drafts, with paging",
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
		pair(
			"查看統計、提醒、近期聯絡人與各類待確認件數",
			"Get totals, reminders, recent contacts and open question counts by kind",
		),
	],
	[
		"get_google_sync_status",
		"read",
		pair(
			"查看 Google 連線、傳送對象、上次傳送與接收結果、待匯入筆數與預覽時間、Google 待確認件數與停止傳送人數",
			"Check the Google connection, selection, last send and receive, pending import count and preview time, open Google question count and number of stopped contacts",
		),
	],
	[
		"get_ai_usage",
		"read",
		pair(
			"按用途與模型查看每月 AI 用量、額度及截至指定月份的 12 個月總數",
			"View monthly AI usage by purpose and model, limits and 12 months of totals ending in the selected month",
		),
	],
	[
		"ask_contacts",
		"write",
		pair(
			"一句話轉成篩選條件（計入 AI 額度，可能產生費用）",
			"Turn a question into filters (counts toward AI quota and may incur charges)",
		),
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
			"另建聯絡人，可分填中英文姓與名。回傳可能重複者，不建立待確認問題",
			"Create a contact with optional bilingual family and given names. Return possible duplicates without opening a Review question",
		),
	],
] as const;
