# My Network 我的人脈

[![CI](https://github.com/TED-H-com/my-network/actions/workflows/ci.yml/badge.svg)](https://github.com/TED-H-com/my-network/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TED-H-com/my-network)](https://github.com/TED-H-com/my-network/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**架在自己機器上的私人名片管理系統。** 一個人可以有許多身分與名片；姓名、組織、職稱、地址都同時保存中文與英文；
用一張臉把這個人的所有名片串在一起；名片不只收進來，也能再輸出：等比例的名片掃描列印頁、每個身分重新排版的中英文
數位名片（附 vCard QR code），以及手機和 Google 聯絡人匯入時不會把中文地址弄亂的檔案。

[English](README.en.md) · [專案網站](https://ted-h-com.github.io/my-network/) ·
[v0.1.0 版本](https://github.com/TED-H-com/my-network/releases/tag/v0.1.0)

<p>
<img src="docs/screenshots/person-390-zh-TW.webp" width="200" alt="一位在三個組織各有一個身分的聯絡人">
<img src="docs/screenshots/digital-card-390-zh-TW.webp" width="200" alt="其中一個身分的數位名片與 vCard QR code">
<img src="docs/screenshots/cards-390-zh-TW.webp" width="200" alt="自動裁切後的名片牆">
</p>

<img src="docs/screenshots/people-1440-zh-TW.webp" width="820" alt="聯絡人列表與右側選取的聯絡人">

截圖中的人物與組織全是虛構的，由 `npm run showcase` 透過產品自己的 API 建立；人臉照片是合成影像（見[開發](#開發)）。

## 為什麼要做這個

名片掃描 App 拍完正反面、跑完 OCR，只留給你一個備註欄和一個分類。通訊錄一個人只能放一間公司、一個職稱，其餘全塞
進備註；把名片打進 Google 聯絡人，中文地址還會被改成奇怪的英文地址。市面上的工具，不是中文辨識很差，就是不能存多個
職稱，最麻煩的是沒辦法同時存中文和英文。

My Network 反過來設計：

| 問題 | My Network 的做法 |
|---|---|
| 一個聯絡人只有一間公司、一個職稱 | 一個人可以有許多**身分**（最多 100 個）。每個身分有自己的組織、部門、現任與過去的職稱、自己的電話、電子郵件、地址，以及來源名片。 |
| 只能存中文或英文 | 姓名、組織、部門、職稱、地址都有**原文**與**拉丁字母**兩個欄位。AI 被要求照名片上印的內容抄寫，不翻譯、不自行音譯。 |
| OCR 亂猜 | AI 沒把握的內容照它讀到的保留並標示**待確認**；完全讀不出來的留空，也一樣標示。名片上沒印的資訊一律不補。名片上的 QR code 在本機解碼，當作確定的資料。 |
| 重複資料被自動合併 | 比對一律**先問你**：新名片看起來像已有的人，會變成「待確認」裡的一個問題。任何覆蓋或刪除都會留下變更紀錄，合併也可以復原。 |
| 名片散在各個 App | 拍下這個人的**臉**，就能把他所有的名片和身分連到同一個人，之後用新照片也能找回他。 |
| 名片只進不出 | 名片可以再輸出：A4／Letter 的**等比例名片掃描頁**（用名片照片）、每個身分一張**數位名片**（SVG、PNG、列印頁）附 vCard QR code，自己的名片也一樣，還有給手機與 Google 聯絡人用的匯出檔。 |

## 架構

```mermaid
flowchart LR
    Photo[名片照片<br/>正面 + 背面] -->|裁切、轉正、透視校正| Card[名片]
    Card -->|AI 辨識<br/>你選的服務| Draft[草稿<br/>待確認標記]
    QR[名片上的 QR code] -->|本機解碼| Draft
    Draft -->|你確認| Person[聯絡人]
    Face[人臉照片] -->|本機人臉模型| Person
    Person --> Role1[身分：組織、<br/>職稱、聯絡方式]
    Person --> Role2[身分 ...]
    Role1 --> Out1[數位名片<br/>SVG / PNG / 列印頁<br/>+ vCard QR]
    Card --> Out2[A4 等比例<br/>名片掃描頁]
    Person --> Out3[vCard 3.0 / 4.0、CSV、<br/>Google CSV、JSON、ICS]
```

同一套 TypeScript 程式碼：Hono HTTP 伺服器加上 React 網頁 App（可安裝為 PWA）、命令列工具與 MCP 伺服器，底下是同
一個資料層，可以跑在 **SQLite + 本機檔案**（預設）或 **Supabase**（Postgres + Storage）。

```
src/shared/   伺服器與網頁共用的資料格式（zod）
src/server/   設定、資料庫（Kysely）、檔案儲存、影像、人臉、AI 介接、領域邏輯、HTTP、MCP
src/web/      React 網頁 App，繁體中文優先，英文其次
src/cli/      mynetwork 指令
tools/        本機 AI 模擬伺服器、效能測試、展示截圖工具
site/         專案網站（GitHub Pages）與在瀏覽器裡執行的名片設計器
test/         測試素材、整合測試輔助、Playwright 端到端測試
```

## 三步驟開始使用

需要 Docker 與 Compose v2.24 以上。以下步驟採用預設的通行密語登入方式。

```sh
git clone https://github.com/TED-H-com/my-network.git && cd my-network
scripts/install.sh            # 建置映像檔，資料放在 ~/my-network-data，只在 127.0.0.1:8787 提供服務
# 打開 http://127.0.0.1:8787，輸入安裝程式印出的一次性設定碼，設定通行密語
```

`scripts/install.sh --help` 會列出選項（`--data`、`--bind`、`--port`、`--time-zone`、`--yes`）。不用安裝程式的話：
`cp .env.example .env`，建立 UID 1000 可寫入的資料夾，執行 `docker compose up -d --build`。
使用通行密語登入時，可用 `docker compose logs my-network` 查看設定碼。

不用 Docker（Node 22.18 以上）：

```sh
npm ci && npm run build
node dist/cli/main.js serve --data-dir ~/my-network-data    # 需要設定通行密語時會印出設定碼
```

數位名片的 PNG 與 PDF 用系統字型排版，請先安裝 Noto Sans CJK（Debian / Ubuntu 為 `fonts-noto-cjk`），中文與日文才不會變成方框；
`node dist/cli/main.js doctor` 會檢查。

伺服器只在 `127.0.0.1` 上提供服務。想用手機連線，請放在你能掌控的網路上並加上 HTTPS，例如在主機上執行
`tailscale serve --bg 8787`，再把 `MYNETWORK_PUBLIC_URL` 設成該 HTTPS 網址，供行事曆連結與 Google OAuth 回呼使用。
數位名片的 QR code 直接包含該身分的 vCard 資料。

官方 Docker 映像檔預設信任本機回送位址，以及啟動時偵測到的容器 IPv4 和 IPv6 預設閘道。
主機上的反向代理透過 `X-Forwarded-For` 轉送用戶端 IP 位址後，伺服器就能依 IP 位址分別計算未辨識瀏覽器的登入失敗次數。
未使用官方映像檔時，預設只信任本機回送位址。若舊版 `.env` 內有 `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`，
請刪除該行並重新建立容器，即可啟用自動偵測。執行 `docker compose exec my-network mynetwork doctor` 可查看實際信任的位址清單與來源。
若容器使用 `network_mode: host`，預設閘道會是你的路由器，請改設 `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`；
同一台主機上的代理伺服器會經由本機回送位址連線。

**AI 名片辨識是選用功能。** 在「設定 → AI 名片辨識」選擇服務與模型。Gemini、Claude 和 OpenAI 需要 API 金鑰。
相容 OpenAI 的伺服器需要填寫 API 基底網址和模型 ID，金鑰則依伺服器要求填寫。
如要用環境變數設定，請填寫 `MYNETWORK_AI_PROVIDER`、`MYNETWORK_AI_MODEL` 和所需的金鑰或網址。
設定 `MYNETWORK_AI_PROVIDER` 後，AI 連線只採用環境變數的設定，畫面上的連線設定也會改為唯讀。
沒有 AI 時，名片一樣可以儲存、裁切、搜尋和讀取 QR code，內容由你自己輸入。

## 功能

- **拍攝。** 拍照或上傳正面與背面。系統自動找出名片並裁切、轉正、透視校正，也可以手動調整四個角；原始照片與裁切後
  的影像都會保留。連線登入並載入應用程式後，即使第一次開啟「新增名片」時已離線，也能拍攝。
  照片和認識經過會保存在這個瀏覽器中，直到伺服器確認收到為止。
- **辨識。** 每張名片一次 AI 呼叫，可用 Gemini、Claude、OpenAI 或任何相容 OpenAI 的伺服器。繁體中文、簡體中文、英文、
  日文照原樣抄寫，不翻譯。QR code（vCard、MECARD、網址、LINE、WeChat）在伺服器端解碼。
  vCard QR code 沒有提供完整顯示名稱時，草稿裡的中文、日文和韓文姓名會把姓氏放在前面。同一支電話的不同分機會分別保留。
  沒把握的內容標示待確認。
- **聯絡人與身分。** 每個人可以有許多身分（最多 100 個，每個身分最多 50 個現任與過去的職稱）；組織分八類（公司、協會、公會、基金會、學術、政府、非營利、
  其他）；聯絡方式可以掛在某個身分下或掛在個人；標籤分五類，也可以自訂。
  編輯期間，若共用標籤或組織的變更影響這位聯絡人，編輯器會保留你的輸入並提示衝突。
  在「標籤」頁面編輯時，若有人在別處變更名稱或分類，畫面會保留草稿並顯示已儲存的版本。
  你可以載入該版本或用草稿覆寫。若標籤已刪除或合併，也可以將草稿另存為新標籤。
  儲存時欄位會暫時鎖定，失敗時會保留已輸入的內容。新增聯絡人時若沒收到儲存結果，在同一個編輯畫面直接再按一次儲存即可開啟已存的聯絡人。
  若先修改內容再按儲存，編輯畫面會保留修改的內容，並提供連結讓你開啟已存的聯絡人。兩種情況都不會重複新增。
- **人際紀錄。** 收到名片日期、認識場合、介紹人（文字或連到另一位聯絡人）、個人備註、最後聯絡日期、下次聯絡提醒與
  備註；總覽列出今天到期與逾期的提醒，也有私人行事曆訂閱網址（ICS），手機行事曆可以直接訂閱。
- **待確認。** 不確定的欄位、可能重複的聯絡人、人臉比對、AI 標籤建議，每一項都是等你回答的問題。即使同一對紀錄再次合併，復原按鈕也只會復原當時顯示的那次合併。
  在「待確認」選擇「掃描所有聯絡人，找出可能重複的人」，或執行 `mynetwork scan-duplicates`，即可在背景比對使用中的聯絡人。掃描會略過已回答的配對，即使取消，已新增的問題仍會留在「待確認」。
  掃描結果會顯示掃描結束的時間。
  伺服器會依序執行重複聯絡人掃描和人臉辨識門檻量測，期間仍可處理新名片。
  取消聯絡人合併時，合併後新增的職稱、聯絡方式與名片連結，包含後來補上的職稱翻譯與分機號碼，都會留在保留的聯絡人名下。另一位聯絡人會取回原本的資料。名片若已改歸他人，或連結已變更、移除後又重新建立，會維持現況。系統會提示哪些資料未移回。若後來合併身分時用到這些資料，請先復原系統指出的那次身分合併。
  在聯絡人頁面可手動合併同一人的兩個身分，保留職稱、聯絡方式與名片連結。資料未變更前可以復原，組織需另行合併。
  組織若經過多次合併，請從最後一次開始依序復原。若當時移轉的身分已刪除或改隸其他組織，即使後來又轉回來，也無法復原。
  若復原會讓保留的組織失去所有名稱，或舊版合併紀錄不足以確認移轉的身分歸屬，也無法復原。
  合併或復原時，系統會更新所有成員的搜尋資料。已儲存的名片草稿會連到合併後的組織。
- **搜尋。** 關鍵字同時搜尋中英文、電話、電子郵件與備註；可依標籤、組織類型、日期、提醒、人臉篩選；也可以用一句話
  發問，由 AI 轉成同樣的篩選條件；還能用一張人臉照片找人。搜尋和檢查重複聯絡人時，繁簡中文可互相比對，原文保持不變。
  升級後若搜尋鍵的產生方式有變，或每次還原備份後，系統都會自動重建搜尋鍵。
- **輸出。** 每個身分的數位名片有三種版型（經典、現代、極簡），可選中文、英文或中英並列，輸出 SVG、PNG（300 或
  600 dpi）或附裁切線的列印頁。QR code 放不下完整的 vCard 時，會先移除社群帳號、「其他」聯絡方式與傳真，再移除網站和地址，
  接著移除部門，姓名、組織和職稱也各只保留一種文字。最精簡的版本保留姓名、組織（若有）、現任職稱、
  第一支電話或手機號碼和第一個電子郵件地址。若仍放不下，就不附 QR code。列印時會用完整資料排版，超出空間的文字
  可能會截短或省略整行。「我的名片」裡自己的身分也一樣。
  A4 或 Letter 的等比例名片掃描頁用裁切後的名片照片（沒有裁切圖時用原圖），尺寸可選
  90×54、91×55、88.9×50.8、85×55、85.6×54 mm。
- **匯出與備份。** 見[匯出與互通](#匯出與互通)。備份是 ZIP 檔，可以還原到任一種後端的空白安裝。
- **API 與 MCP。** 提供唯讀或可寫入權杖的 REST API，以及 MCP 伺服器（HTTP 與 stdio），讓多個 AI 助理共用同一份通訊錄。
- **預設私人。** 只有一位擁有者，預設以通行密語登入，不回傳任何使用統計。除了你設定的 AI 呼叫、選擇傳送到 Google 聯絡人的資料、
  在 Docker 之外第一次下載人臉模型，以及選用 Supabase 後端時存進你自己 Supabase 專案的資料與圖片，沒有任何資料離開
  這台機器。

## 資料放在哪裡

| 後端 | 資料 | 圖片 |
|---|---|---|
| `local`（預設） | `<data>/my-network.db`（SQLite，WAL 模式） | `<data>/blobs/`（以 SHA-256 命名的檔案） |
| `supabase` | Postgres schema `mynetwork` | Storage bucket `my-network` |

用安裝程式時 `<data>` 是 `~/my-network-data`，在容器內是 `/data`，其他情況是 `./data`。這個資料夾還有 `master.key`
（用來加密儲存的 AI 金鑰與 Google 憑證，請和備份一起保管），在 Docker 之外還有放兩個人臉模型檔的 `models/`。

**照片。** 每一面名片保存三張圖：**原圖**，套用 EXIF 方向轉正、移除所有中繼資料（包含手機寫入的 GPS 位置）、最長邊
不超過 4096 px、JPEG 品質 90；**裁切圖**，透視校正後只剩名片本身（找不到輪廓時是整張照片，直到你自己設定四個角）、JPEG 品質 90；以及最長邊不超過 480 px 的 WebP **縮圖**。
人像照片會保存轉正並統一格式的原圖與縮圖。系統會為每張偵測到的人臉另存一張裁切圖。內容相同的圖片只存一份。

定期清理和備份時，系統會刪除已過寬限期且沒有任何資料使用的圖片。重新上傳相同圖片會讓寬限期重新起算。
系統會在刪除前逐張確認，其他寫入作業可能要等儲存服務刪完該張圖片才能繼續。還原備份時，系統會在提交資料庫
交易前再次確認備份中的圖片都已存妥。

伺服器開始監聽後，會立即在背景啟動一個工作執行緒，預先載入 OpenCV。這個執行緒依序找出名片輪廓、校正透視，
讓主執行緒的事件迴圈能繼續處理 HTTP 請求。圖片的解碼與編碼則由 Sharp 非同步處理。

伺服器會在啟動時及運作期間定期檢查有沒有遺失的工作。補排工作前會再次確認每張名片的狀態，
避免重複處理剛完成的照片或再次辨識名片。如果工作已結束，名片卻還在等待，伺服器會將該步驟標為失敗，
讓你可以手動重試。

**上傳佇列。** 點選未上傳的張數即可查看佇列。連線恢復後，無論停在哪個畫面都會自動繼續上傳。
每張名片都會等到伺服器指定的時間才重試，重新整理頁面也一樣。若未指定時間，暫時性錯誤的重試間隔會逐次拉長。
本月額度用完時，請等額度恢復後再按「重試」。若伺服器拒絕上傳照片，可在佇列中更換該張照片後重新上傳，
其他照片和認識經過都會保留。

若伺服器已收到名片但回覆途中斷線，之後刪掉的名片不會因重試而重新出現。佇列會移除該筆資料並通知你。
伺服器和備份只保留這次拍攝的識別碼與時間，供重試時核對。

**容量。** 聯絡人與名片的數量沒有內建上限。一個人最多 100 個身分，一個身分最多 50 個職稱、500 張名片，一次名片
辨識最多保留 20 個身分。一般上傳每次預設上限為 25 MiB（`MYNETWORK_MAX_UPLOAD_MB`，1–200）。
網頁版檢查或還原備份時另有上傳上限（`MYNETWORK_MAX_RESTORE_MB`，預設 4096 MiB）。最新的匯入時間見
[效能](#效能)，完整測試結果見[原始基準測試報告](site/src/data/bench.json)。

**備份。** 在「匯出與備份」畫面操作，或執行 `mynetwork backup [--no-photos]`。ZIP 檔包含聯絡人、名片、設定等紀錄，
以及這些紀錄用到的圖片，也可選擇不含圖片。備份不含登入工作階段、登入用的機密資料（含通行密語雜湊值）、
尚未完成的 Google 授權狀態、工作佇列、私人行事曆連結和主金鑰。備份包含 API 權杖的雜湊值，
還原較舊的備份後，請到「設定 → API 權杖」撤銷不再使用的權杖。
`mynetwork restore` 會先檢查備份檔，再還原到空白的安裝，
SQLite 與 Supabase 之間搬移也是用這個方法。
網頁版一次只能檢查一份備份，只保留最後一次通過檢查的檔案，最長保留 30 分鐘。

網頁版與命令列都會在解壓縮前檢查 ZIP 內所有檔案的大小總和。解壓縮後的總大小不得超過還原上傳上限的
4 倍（預設 16 GiB），也不得超過壓縮後總大小的 100 倍。

還原舊版備份時，「匯出與備份」畫面和命令列都會在確認前顯示資料庫版本的變化。還原時會先在暫存資料庫中逐版升級，
再寫入正式資料庫。若備份來自較新的版本，請先更新「我的人脈」。無法辨識資料庫版本的備份也會拒絕還原。

還原 `test/fixtures/backups/v0.1.0.zip` 時，SQLite 耗時 **201 毫秒**，本機 Postgres 17 耗時 **717 毫秒**。
兩種後端各暖機 1 次，再呼叫 `restoreInstallationBackup` 3 次取中位數。每次都使用空白安裝，圖片存放在本機，
計時包含 ZIP 驗證、資料庫升級、寫入全部 93 張圖片和清除暫存資料（Intel Xeon Gold 6132、Node 24.22.1）。

## 匯出與互通

| 格式 | 內容 | 用途 |
|---|---|---|
| vCard 3.0 | 一組姓名／組織／職稱並列中英文，其他身分摘要寫在備註，地址照印出的樣子整段放在街道欄 | 手機與通訊錄，包含 Google 聯絡人 |
| vCard 4.0 | 每個身分、職稱與聯絡方式完整寫出 | 完整轉移到支援 vCard 4.0 的軟體 |
| CSV | 35 欄，含個人、身分與職稱沿革、聯絡方式、標籤分類及提醒 | 試算表；可再匯回 My Network |
| Google 聯絡人 CSV | 使用 Google 自己的欄位名稱；姓名、組織、職稱並列中英文；地址原樣保留 | 匯入 Google 聯絡人 |
| JSON | 完整資料 | 程式與其他工具 |
| ICS 訂閱 | 下次聯絡日期 | 手機與電腦的行事曆 |
| ZIP 備份 | 各項紀錄，可選擇是否包含圖片。排除項目見[備份說明](#資料放在哪裡)。 | 還原，以及在後端之間搬移 |

**以新增聯絡人的方式匯回時，哪些資料會保留？**

- **vCard 4.0**（自用，每人一張）可還原雙語姓名、讀音、暱稱、所有身分與職稱順序、聯絡方式的歸屬及沿革、標籤分類、備註與聯絡提醒。請保留 My Network 專用欄位。內嵌的 PHOTO 會轉成一張標準格式的人像照。
- **My Network CSV** 可還原相同資料，不含照片。表頭最後新增 `title_order`、`contact_metadata`、`tag_categories` 三欄。也可匯入舊版 32 欄檔案。匯入時會略過空白職稱，保留其他職稱的現任或過去狀態。
- **vCard 3.0** 可還原通訊錄欄位與能辨識的身分摘要。社群帳號保留為連結或備註。共用號碼、雙語分界、聯絡方式的標示與身分歸屬有時無法判定。
- **Google 聯絡人 CSV** 可還原主要身分、通訊錄中的聯絡方式與標籤。其他身分、社群帳號與聯絡提醒留在備註，雙語地址會分成兩筆。

兩種通訊錄格式每人匯出一筆時，都會略過已停用的聯絡方式和過去身分的電話，標籤不分分類，電話格式也可能改變。若要保留紀錄 ID、時間戳記、來源名片與所有照片，請用含照片的 ZIP 備份。

地址不會被拆成城市、行政區、郵遞區號，也不會被轉成拼音：照名片印的樣子、用印的文字輸出；名片上有英文地址時，英文
版本放在旁邊。

匯入支援 vCard（2.1、3.0、4.0），以及 Google 聯絡人、Outlook 等通訊錄匯出的 CSV，編碼可為 UTF-8、UTF-16、Big5、
GB18030、Shift_JIS 或 EUC-KR。預覽會列出可能重複的人，相符的聯絡人預設略過。在「匯入」畫面也可以改成新增為另一位
聯絡人，或合併到相符的那個人；合併只會增加資料（新的身分、職稱與聯絡方式，補上空白欄位，匯入的備註放在註明日期的
標題下），不會覆蓋已存的內容。命令列只能略過，或用 `--duplicates new` 新增為另一位聯絡人，不會合併。
匯入預覽會顯示每個身分對應的組織，包含透過合併前的名稱找到的組織。匯入前可以改選其他現有組織。找不到相符組織時，預覽會標示將新增的組織。
「我的人脈」匯出的檔案會依組織類型與名稱寫法區分組織。若只填了一種文字的名稱，只要該名稱與類型能唯一對應到合併後的組織，仍可用合併前的名稱比對。
若手動選擇的組織在匯入前遭刪除，只有該筆聯絡人匯入失敗。

匯出格式所依據的手機匯入行為與出處：Android 的 vCard 解析器
（[AOSP `com.android.vcard`](https://android.googlesource.com/platform/frameworks/opt/vcard)）電話號碼只保留數字、
`*`、`#` 與開頭的 `+`，並把 `p` 轉成暫停、`w` 轉成等待；Google CSV 的欄位名稱依照
[Google 的範本](https://support.google.com/contacts/answer/15147365)。iPhone 如何處理電話號碼中的暫停符號沒有經過
驗證，所以分機寫法是一個設定，畫面上說明的是它會寫出什麼。

## 傳送到 Google 聯絡人

這項單向連結功能可自行選用，僅用本機模擬服務測試，未使用真實 Google 帳戶。

1. 將 `MYNETWORK_PUBLIC_URL` 設為登入時使用的 HTTPS 網址，重新啟動後從該網址登入。在「設定 → Google 聯絡人」
   複製重新導向 URI `<MYNETWORK_PUBLIC_URL>/api/google/callback`。
2. 在自己的 [Google Cloud 專案](https://console.cloud.google.com/) 啟用 People API，設定
   [Google Auth Platform 同意畫面](https://developers.google.com/workspace/guides/configure-oauth-consent)。
   外部應用程式仍在測試時，請在「目標對象 → 測試使用者」加入自己的 Google 帳戶。在「資料存取權」加入
   `openid`、`email` 和 `https://www.googleapis.com/auth/contacts`。前兩項用來
   [確認連結的帳戶](https://developers.google.com/identity/openid-connect/openid-connect)。
3. 在「用戶端」[建立 OAuth 用戶端](https://developers.google.com/workspace/guides/create-credentials)，類型選「網頁應用程式」。
   在「已授權的重新導向 URI」貼上完全相同的網址。回到設定，輸入用戶端 ID 和密鑰，按「連結 Google」並授權。
   需要重新連結時請使用原本的帳戶。
4. 選擇所有使用中的聯絡人，或符合任一所選標籤的人。儲存變更後按「立即傳送」。每天自動傳送預設關閉。
   按取消後會先完成目前這一批。若傳送有 30 秒無法確認對 Google 的獨佔權（例如資料庫沒有回應），
   會在下一次變更前停止，並自動重試。

外部應用程式在「測試中」取得聯絡人存取權後，Google 核發的[更新權杖會在 7 天後失效](https://developers.google.com/identity/protocols/oauth2)。
屆時每天自動傳送會停止，「設定」會提示你重新連結。發布應用程式（In production）可避免這項期限。
[未經驗證的應用程式](https://support.google.com/cloud/answer/7454865)最多可新增 100 位使用者，授權時可能出現警告，
自己的應用程式可選擇繼續。若只有自己的帳戶使用，可選[個人模式](https://console.cloud.google.com/auth/overview/personal)，免驗證也不會出現警告。

「設定」、`google status` 和 `get_google_sync_status` 會顯示已連結的帳戶。若與原本的帳戶不同，也會顯示原帳戶並暫停傳送。
請重新連結原帳戶，或在「設定」確認「使用新帳戶重新開始」。重新開始會清除本機的舊連結和未確認的新增紀錄，並關閉 Google 待確認項目。
即使重新連結原帳戶，取消合併也不會還原已清除的連結。原帳戶的 Google 聯絡人會保留。下次傳送時，會在新帳戶重新新增所有選取的聯絡人。

傳送所選聯絡人到 Google 時，採用與 Google CSV 相同的資料，略過 `File As` 欄位。
傳送內容包含雙語姓名、讀音、暱稱、組織、部門、職稱、現用電話與分機、
電子郵件、原文地址、網站、所有標籤及備註（含其他身分、社群帳號與聯絡提醒）。不傳送其他紀錄、照片、名片掃描檔或
vCard 私人中繼資料。首次傳送會新增聯絡人，即使曾手動匯入 CSV 也一樣。之後只更新在這裡修改的項目，保留在 Google 新增的資料。
切換匯出語言時，只有仍與上次傳送內容相同的項目會更新。在 Google 修改過或選擇保留的版本都會保留。

「我的人脈」會寫入名、中間名、姓、姓氏讀音、稱謂前綴與後綴、暱稱，以及主要組織的名稱、部門與職稱。
電話、電子郵件和網址寫入類型與內容，地址寫入類型、格式化地址與街道，備註以純文字寫入。
Google 的其他資料都會保留，包含其他組織，以及比對到相同聯絡方式時的額外欄位。更新姓名時，Google 會依各部分重新組合全名。

只要組織名稱相同，「我的人脈」就只傳送你在這裡修改的欄位，保留你在 Google 對其他欄位的修改。
換工作時，新組織會排在最前面，只有當 Google 中的舊組織仍與上次確認的內容相同且沒有補充資料時，才會自動移除。
若 Google 已有一筆同名的組織，「待確認」會請你決定保留哪個版本，不會再新增一筆。

「我的人脈」會在每個由它管理的 Google 標籤上加註識別記號。若 Google 已有同名標籤，就會沿用並加上記號。
在「我的人脈」將標籤改名，下次傳送時 Google 標籤也會跟著改名。刪除或合併標籤後，下次傳送時會從已連結的
聯絡人移除舊標籤，合併時還會套用保留的標籤。即使標籤底下已沒有聯絡人，Google 仍會保留該標籤。
「我的人脈」也會維護「我的聯絡人」群組成員資格，並保留星號和沒有識別記號的標籤。

「我的人脈」比對聯絡人時不會鎖住資料庫的寫入作業，您仍可儲存編輯內容。比對後，系統會分批儲存連結變更和「待確認」項目。

若 Google 因聯絡人資料已變更而拒絕整批更新，「我的人脈」會重新讀取並比對這批聯絡人的資料，對仍需更新的項目再試一次。

雙方修改有衝突時，「待確認」會列出「傳送我的版本」將變更的內容。改成相同內容就不用確認。
「保留 Google 的版本」會記住你的選擇，直到你在這裡再次修改該筆資料。「稍後決定」會保留問題，後續傳送時略過這位聯絡人。

若合併的兩筆資料各自連結到不同的 Google 聯絡人，下次傳送時「待確認」會詢問是否要刪除或保留 Google 中多出的那筆聯絡人。
未經你確認，不會刪除任何資料。請等 Google 刪除完成後，再次回答、取消合併或永久刪除相關聯絡人。
若無法確認刪除結果，請再次傳送至 Google 或回答「待確認」中的問題，讓系統重新查詢。
已停止傳送的聯絡人，合併或取消合併後仍會停止傳送，也不會詢問是否要刪除。

取消合併後，仍適用的 Google 待確認項目會恢復，包括你選擇「稍後決定」的項目。若你在合併後重新建立了接手的 Google 聯絡人，
新聯絡人仍會連結到合併時保留的那一方。下次傳送時，系統會先詢問如何處理復原後找不到的 Google 聯絡人，等你決定後才會新增。

Google 聯絡人的資源名稱變更後，連結仍會保留。若多人連結到同一筆 Google 聯絡人，「待確認」會詢問要停止傳送或另建一筆聯絡人。
若無法確定應保留誰的連結，「我的人脈」會暫停傳送這幾人的資料。請為每位不應保留此連結的人作答。下次傳送時，剩下的那位會保留連結。
若仍有使用中的人員資料連結到這筆 Google 聯絡人，「待確認」不會提供刪除該聯絡人的選項。

若在 Google 找不到已連結的聯絡人，可選「保留在這裡並停止傳送」或「下次傳送時重新建立」。
兩種選擇都會保留「我的人脈」中的資料。在這裡封存、刪除或取消選取後就停止傳送，不會刪除 Google 聯絡人。

要恢復傳送，請在「設定 → Google 聯絡人」或該聯絡人的頁面選「恢復傳送」。
若 Google 仍有這位聯絡人，下次傳送時會先比對雙方的修改，若找不到，下次傳送時會在 Google 新增一筆聯絡人。

中斷連結時即使 Google 撤銷授權失敗，也會移除本機的更新權杖。若失敗，請到 Google 帳戶移除存取權。
備份包含連結紀錄與加密憑證。還原時若主金鑰不同，會清除無法解密的憑證並提示重新連結。
還原較舊的備份會遺失備份之後建立的連結，下次傳送時會再次新增這些仍在傳送範圍內的聯絡人。
新增途中若中斷，重試前請先檢查 Google 聯絡人，以免重複新增。

## AI 名片辨識

| | |
|---|---|
| 服務 | Google Gemini、Anthropic Claude、OpenAI、任何相容 OpenAI 的伺服器（例如本機模型伺服器） |
| 預設模型 | `gemini-helium`、`claude-opus-5-5`、`gpt-6.2-sol`；設定畫面會建議其他模型，也能列出你的金鑰可用的模型 |
| 每張名片送出 | 名片圖片：裁切到名片本身，找不到名片輪廓時則是整張照片（JPEG，最長邊 2048 px）；圖上 QR code 的文字，以及辨識指示 |
| 費用 | 每張名片一次計費呼叫，用你自己的帳號。服務中斷或流量限制造成的失敗會自動重試；設定服務之前不會辨識任何名片，最終失敗的辨識只在你要求時才重跑 |
| 絕不送出 | 你的其他聯絡人、備註、人臉，以及資料庫裡的任何其他內容 |

請填入 AI 服務最終的 API 網址。AI 請求會拒絕重新導向，即使目的地在同一台伺服器上也一樣。

搜尋與標籤建議只在你要求時才會呼叫 AI 服務。一句話搜尋送出問題本身、今天的日期與本週、本月、今年的日期
範圍、你的標籤名稱，以及一句話解讀要用的語言，不送出任何聯絡人的資料。AI 標籤建議送出這個人的組織、部門、職稱、地址
與名片上的其他文字、你已在用的產業、職能、地區、專長標籤，以及這個人已有的這幾類標籤；絕不送出姓名、電話、電子郵件
或備註。

**用量與額度。** 在「設定 → AI 名片辨識」中，擁有者可設定每月計費次數與 Token 總數（輸入加輸出）的上限。
兩者預設都不限，留空可取消上限，填 0 可暫停計費呼叫。總覽預設在用量達 80% 時提醒。月份依 `MYNETWORK_TIME_ZONE` 計算。
在其他裝置變更額度時，尚未編輯的欄位會自動更新。正在編輯的欄位會保留你的輸入，若有衝突也會顯示已儲存的值。
按「套用額度」會儲存欄位中顯示的值。

名片辨識、AI 搜尋、標籤建議、金鑰測試與辨識評測都會計次，包含進行中與失敗的呼叫。列出模型會另行記錄，不占額度。
任一項達到上限後，新的計費呼叫會被擋下，回傳 `quota_exceeded`（HTTP 429）。名片會保留為可編輯的草稿，
調高上限或下個月額度重設後，可按「重新辨識」。Token 依供應商回報的數量累計，進行中的呼叫可能使總數超過上限。

資料庫暫時忙碌時，伺服器會先重試儲存 AI 的辨識結果，仍無法儲存才會重新辨識。
結果儲存後，如果比對重複聯絡人失敗，系統只會重試比對，不會再次呼叫 AI。
辨識途中按「重新辨識」，系統會排定在本次辨識完成後再辨識一次。

辨識途中若更換或調整照片、刪除或確認名片，這次辨識就會停止，但已送出的呼叫仍計入 AI 用量，Token 只計入供應商回報的數量。

用量紀錄只包含時間、供應商、模型、用途、次數、Token 數、結果與錯誤代碼，不儲存提示詞、圖片或回答。
備份包含用量紀錄與額度設定。擁有者及持有唯讀或可寫入權杖的用戶端都能以 `GET /api/settings/ai/usage?month=YYYY-MM`
查詢，省略月份即查本月。只有登入的擁有者能以 `PUT /api/settings/ai/limits` 更新 `monthlyCalls`、`monthlyTokens`
（整數或 `null`）及 `warningPercent`（1–100）。

使用 Claude 時，程式會對支援的模型開啟 Anthropic 的伺服器端拒答備援（beta `server-side-fallback-2026-07-01`）：模型
拒絕的請求會改由 Anthropic 為該情況指定的模型重跑，這次重跑以備援模型的費率計費。

**測過與沒測過的部分。** 每個介接程式都依照各服務的官方文件撰寫，並以本機模擬伺服器（`tools/mock-upstream`）做端到端
測試，模擬各家的傳輸格式，包含錯誤、流量限制和格式錯誤的回應。這個版本沒有呼叫過任何真正的 AI 服務，因此這裡不宣稱
實際名片的辨識準確度。請用 `mynetwork eval <資料夾>` 在你自己的名片上量測（照片搭配同名的 `.expected.json`；每一筆
都是一次計費呼叫）。

## 人臉

人臉偵測與辨識在你的伺服器上執行，使用 [OpenCV Zoo](https://github.com/opencv/opencv_zoo) 的兩個模型：YuNet（MIT）
與 SFace（Apache-2.0）。這個過程沒有任何圖片離開機器。Docker 映像檔內含模型。在 Docker 之外，
`MYNETWORK_FACE_MODELS=auto`（那裡的預設值）會從 GitHub 固定版本下載這兩個檔案一次（38.9 MB）並核對 SHA-256；
`manual` 使用你自行放置的檔案（`mynetwork models fetch|status`），`off` 則關閉人臉功能。

在聯絡人頁面選擇「**不是 {name}**」可取消人臉確認，之後比對這張人臉時就不會再建議這位聯絡人。

更換模型後，伺服器會重新掃描照片和名片上的肖像。若新舊人臉框高度重疊，系統會更新原有的人臉資料，保留已確認的
聯絡人和排除紀錄，包括尚未指定給聯絡人的人臉所排除的對象。「設定 → 人臉辨識」和 `mynetwork models status`
會列出已確認的人臉中，已使用目前模型、等待重新掃描和重新掃描後未找到的數量。未找到的人臉仍會連結到原本的
聯絡人，但不參與比對。您可以在設定中查看原本的裁切圖，逐一決定保留或移除人臉，原始照片和名片都會保留。

手動調整名片或由伺服器自動轉正時，伺服器會依新的裁切範圍移動已確認的人臉框，再重新掃描。若使用同一個模型，
即使人臉框偏移，系統也能透過高度相似的人臉特徵認出已確認的肖像。若肖像完全落在裁切範圍外，原本的縮圖仍會
連結到該聯絡人。

人臉掃描期間若更換或調整名片照片，伺服器會捨棄這次掃描的結果。重新處理名片時，伺服器會重新掃描有變動的
裁切圖。若裁切圖完全相同且已用目前的模型掃描過，就會略過。

以 13 個人的 33 張公有領域肖像量測（全部 528 組配對）：餘弦門檻 0.363 時，同一人的配對沒有漏掉（27 組中 0 組），不同
人的配對有 4 組誤判（501 組中）。這些肖像數量少、年代久遠，多為黑白棚拍照。

兩個門檻都可在「設定 → 人臉辨識」調整。依預設值，相似度達 0.363 就會列為候選，也可作為其他資料的比對佐證。
達 0.5 時，單憑人臉就能提出「是同一個人嗎？」的問題。偵測到的人臉寬度和高度都要達到 40 px 才會採用。

第二組是 19 個人的 46 張彩色公有領域照片，來自美國聯邦政府（官方肖像與活動照片，可考的拍攝年份為 1971 至 2021 年；
全部 1,035 組配對）。門檻 0.363 時，同一人的配對沒有漏掉（39 組中 0 組），不同人的 996 組中有 1 組誤判。門檻 0.5 時，
同一人的 39 組中有 7 組未達門檻，不同人沒有誤判。[`tools/face-eval/modern.json`](tools/face-eval/modern.json) 以網址與
SHA-256 固定每張照片，照片本身不放在倉庫裡。尚未量測一般手機隨手拍的照片。

用 [`npm run face-eval`](tools/face-eval/README.md) 就能在本機以相同方式量測任何已標註人物身分的照片集。

在「設定 → 人臉辨識」選擇「**用我的聯絡人量測**」，或執行 `mynetwork models calibrate`（加上 `--json`
可輸出 JSON）。伺服器只在本機比對使用目前模型且已確認的人臉，包含已封存的聯絡人。合併後的人臉歸入保留的
聯絡人。圖片和人臉資料都不會傳給 AI 服務商。

報表列出各門檻下的漏判（同一人的相似度低於門檻）和誤判（不同人的相似度達到門檻）組數。同一人的配對全部
納入。不同人的配對超過 100,000 組時，每張臉取其他人中最相似的一張，再用固定種子隨機抽取 10,000 組，
重複只算一次。這種抽樣會提高長相相似者的占比。量測途中可在設定中取消。

至少要有 5 人各有兩張以上已確認的人臉，且不同人的配對達 100 組，才會提供建議。在 0.30 到 0.60 之間，
主動詢問採本次量測無誤判的最低門檻，候選採漏判不超過 5% 的最高門檻，且不高於主動詢問門檻。
任一條件無法達成時就不提供建議。量測完成時，伺服器就會儲存報表。選擇「**套用建議值**」才會調整門檻。

## API 與 MCP

在 設定 → API 權杖 建立權杖，或執行 `mynetwork token create <名稱> [--scope read|write]`。權杖以雜湊值保存；唯讀權杖
不能修改任何資料。可寫入權杖可要求重新辨識名片。只有擁有者的工作階段能捨棄草稿編輯內容，或查看與回答
Google 待確認問題。兩種權杖取得的待確認件數都仍包含 Google 問題。

[HTTP API 參考手冊](docs/api.zh-TW.md)列出所有路徑及各自所需的權限。

```sh
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/api/people?q=王"
```

HTTP 版 MCP 位於 `/api/mcp`（設定畫面與 `token create` 會印出這段設定）：

```json
{
  "mcpServers": {
    "my-network": {
      "type": "http",
      "url": "http://127.0.0.1:8787/api/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

本機用 stdio 連線的用戶端：`mynetwork mcp --scope read`（Docker 內：
`docker compose exec -T my-network mynetwork mcp --scope read`）。

| 工具 | 權限 | 用途 |
|---|---|---|
| `search_contacts` | read | 中英文關鍵字、標籤、組織、分頁 |
| `get_contact` | read | 聯絡人與其現任、過去身分、聯絡方式、標籤、備註、提醒 |
| `list_organizations`、`get_organization` | read | 依關鍵字或類型列出組織及其成員 |
| `list_tags` | read | 標籤、分類與人數 |
| `get_dashboard` | read | 統計、到期與即將到期的提醒、待確認的問題 |
| `get_google_sync_status` | read | Google 連線、傳送對象、上次結果及衝突筆數 |
| `get_ai_usage` | read | 依用途與模型統計每月 AI 用量、額度及最近 12 個月的總數 |
| `ask_contacts` | write | 把一句話轉成篩選條件（計費的 AI 呼叫） |
| `log_contact` | write | 記錄你和對方聯絡過 |
| `set_followup` | write | 設定或清除下次聯絡日期與備註 |
| `append_note` | write | 在備註後面加上一段註明日期的文字 |
| `add_tags`、`remove_tags` | write | 為指定的聯絡人加上標籤（沒有的標籤會建立）或移除標籤 |
| `merge_roles`, `undo_merge_roles` | write | 合併同一人的兩個身分或復原合併 |
| `create_contact` | write | 建立一位獨立的聯絡人；絕不合併，可能重複的會變成「待確認」裡的問題 |

## 命令列

```
mynetwork serve | setup | passphrase reset | token create|list|revoke | mcp
mynetwork google status [--json]
mynetwork google send
mynetwork google send-again <person> [--json]
mynetwork export vcf|csv|google-csv|json [--query …] [--tag …] [--out file]
mynetwork import <file> [--encoding big5] [--apply] [--duplicates skip|new]
mynetwork scan-duplicates
mynetwork backup [--no-photos] | restore <file>
mynetwork ai usage [--month YYYY-MM] [--json]
mynetwork ai limits [--calls <n|clear>] [--tokens <n|clear>] [--warning <percent>] [--json]
mynetwork ai limits --clear
mynetwork eval <folder> | models status|fetch|calibrate [--json] | doctor [--check-ai]
```

`mynetwork <指令> --help` 會說明每個選項。在 Docker 內請在前面加上 `docker compose exec my-network`。
使用 SQLite 時，若在 `mynetwork import <file> --apply` 匯入期間從網頁儲存資料，系統可能會提示資料庫忙碌中，請稍後再試。

## 設定

`.env.example` 列出以下變數與預設值。

| 變數 | 預設 | 說明 |
|---|---|---|
| `MYNETWORK_BIND` | `127.0.0.1` | Compose 對外提供服務的主機位址 |
| `MYNETWORK_HOST_PORT` | `8787` | Compose 對外提供服務的主機連接埠 |
| `MYNETWORK_HOST` | `127.0.0.1`（Docker 內為 `0.0.0.0`） | 伺服器監聽位址 |
| `MYNETWORK_PORT` | `8787` | 伺服器連接埠 |
| `MYNETWORK_WEB_DIR` | 建置後為 `dist/web`，否則只提供 API（Docker 內為 `/app/dist/web`） | 網頁版程式目錄 |
| `MYNETWORK_PUBLIC_URL` | 未設定 | 行事曆連結與 Google OAuth 回呼使用的 HTTPS 網址 |
| `MYNETWORK_TIME_ZONE` | 系統時區 | 日期、提醒與每月 AI 額度採用的 IANA 時區。安裝程式使用主機時區。 |
| `MYNETWORK_MAX_UPLOAD_MB` | 25 | 一般上傳每次的上限，單位為 MiB（1–200） |
| `MYNETWORK_MAX_RESTORE_MB` | 4096 | 網頁版檢查及還原備份時的上傳上限，單位為 MiB |
| `MYNETWORK_LOG_LEVEL` | `info` | 伺服器日誌層級 |
| `MYNETWORK_DATA_PATH` | `./data`（安裝程式用 `~/my-network-data`） | 掛載到 `/data` 的主機資料夾 |
| `MYNETWORK_CONTAINER_USER` | `node`（UID 1000） | Compose 容器存取資料夾的使用者 |
| `MYNETWORK_DATA_DIR` | `./data`（Docker 內為 `/data`） | SQLite、圖片與產生的金鑰 |
| `MYNETWORK_BACKEND` | `local` | 選用 `local` 或 `supabase` |
| `MYNETWORK_MODEL_DIR` | `<data>/models`（Docker 內為 `/opt/my-network/models`） | 人臉模型目錄 |
| `MYNETWORK_FACE_MODELS` | `auto`（Docker 內為 `manual`） | 人臉模型下載方式 |
| `MYNETWORK_AI_PROVIDER` | 未設定 | 設為 `gemini`、`anthropic`、`openai` 或 `openai-compatible` 後，AI 連線只採用下列設定 |
| `MYNETWORK_AI_MODEL` | 未設定 | 模型 ID，所有服務都需要 |
| `MYNETWORK_AI_API_KEY` | 未設定 | API 金鑰，Gemini、Claude 和 OpenAI 必填 |
| `MYNETWORK_AI_BASE_URL` | 未設定 | API 基底網址，`openai-compatible` 必填 |
| `MYNETWORK_SUPABASE_URL` | 未設定 | Supabase 專案網址，使用此後端時必填 |
| `MYNETWORK_SUPABASE_SERVICE_KEY` | 未設定 | 僅供伺服器使用的服務角色金鑰，使用 Supabase 時必填 |
| `MYNETWORK_SUPABASE_DB_URL` | 未設定 | 直接連線至 Postgres 的網址，使用 Supabase 時必填 |
| `MYNETWORK_SUPABASE_SCHEMA` | `mynetwork` | Postgres 結構描述 |
| `MYNETWORK_SUPABASE_BUCKET` | `my-network` | Supabase Storage 中存放圖片的儲存桶 |
| `MYNETWORK_SUPABASE_OWNER_EMAIL` | 未設定 | 使用 Supabase 時，指定唯一可透過 Supabase Auth 登入的電子郵件地址 |
| `MYNETWORK_CONTAINER` | 未設定（Docker 內為 `1`） | 官方映像檔設為 `1`，以便自動偵測代理伺服器的閘道 |
| `MYNETWORK_TRUSTED_PROXIES` | `127.0.0.1,::1`，官方映像檔另含容器的預設閘道 | 以逗號分隔的 IP 位址或 CIDR 範圍，指定採信哪些代理伺服器的轉送標頭。設定後會取代預設清單，設為空值則不信任任何代理伺服器。 |
| `MYNETWORK_MASTER_KEY` | 未設定 | 以 base64 編碼的 32 位元組金鑰。未設定時使用 `master.key`。 |
| `MYNETWORK_TEST_GOOGLE_ORIGIN` | 未設定 | 僅供測試。Google 模擬服務的本機回送網址。 |

金鑰請放在 `.env`，這個檔案不會進入 git。儲存的 AI 金鑰與 Google 憑證會用 `MYNETWORK_MASTER_KEY` 加密
（AES-256-GCM）後保存，未設定時則使用 `master.key`。伺服器和命令列工具會先檢查主金鑰，再開啟或升級資料庫。
如果無法讀取主金鑰或長度不符，就會顯示錯誤並停止啟動。

## 安全性

- 只有一位擁有者。使用通行密語登入時，若尚未設定通行密語，伺服器會在啟動時印出一次性設定碼。通行密語以 scrypt
  （N = 2^17）雜湊。使用 Supabase 後端並指定 `MYNETWORK_SUPABASE_OWNER_EMAIL` 時，改用 Supabase Auth 登入，
  無須設定本機通行密語。登入工作階段使用 HttpOnly cookie，閒置 30 天或最長 90 天後失效。
- 每 15 分鐘內，沒有有效裝置 cookie 的瀏覽器合計最多可登入失敗 100 次，每個 IP 位址最多 5 次。已辨識的瀏覽器各有
  10 次的額度，不受上述限制影響。完成初次設定或登入成功時，伺服器會簽發有效期 365 天的裝置 cookie。登出或變更
  通行密語後仍會保留，單靠它無法登入。執行 `mynetwork passphrase reset` 會讓所有舊的裝置 cookie 失效。
- 登出時，所有分頁都會回到登入畫面，並清除尚未儲存的編輯內容、快取中的個人資料和最近的搜尋紀錄。尚未上傳的名片會保留在裝置上，待下次登入後上傳。
- 登入逾期時，請在同一個分頁重新登入，繼續編輯後再按一次「儲存」。重新載入或關閉分頁會遺失尚未儲存的編輯內容。登入網址不會包含搜尋文字或向 AI 提出的問題。
- 以工作階段 cookie 驗證的 API 請求，除了 GET、HEAD 和 OPTIONS，`Sec-Fetch-Site` 必須是 `same-origin` 或 `none`。
  唯讀的 POST 和帶有工作階段 cookie 的登出請求也會檢查。缺少這個標頭時，`Origin` 必須指向伺服器認可的主機。
  使用 API 權杖驗證的請求、初次設定和登入不做這項檢查。
- 下載檔案、列印輸出、讀取已儲存的圖片、訂閱行事曆、查看名片詳情與候選人、總覽、儲存空間統計和事件串流時，系統會拒絕 `Sec-Fetch-Site` 為
  `cross-site` 或 `same-site` 的 GET 和 HEAD 請求。直接開啟網址或未帶此標頭的請求可通過這項檢查。
- 所有回應都透過 Content Security Policy 禁止嵌入框架。PDF 只套用這項限制，讓瀏覽器能正常顯示文件。
- 變更 AI 供應商或伺服器網址時，系統會移除已儲存的金鑰，除非在同一次儲存時提供新金鑰。
- 容器以非特權使用者執行，預設只在 `127.0.0.1` 提供服務，收到 SIGTERM 會正常關閉。
- 發現安全性問題請透過本專案 GitHub 的 security advisories 私下回報。

## 效能

[原始基準測試](site/src/data/bench.json)使用 `c7f6ccb` 版。加入批次寫入後，重新量測了匯入效能。
兩次都使用合成資料，測試環境為 Intel Xeon Gold 6132（56 個邏輯核心）、499 GiB 記憶體、Linux x64、
Node 24.22.1 與本機 Postgres 17。先暖機 2 次，再計時 10 次（匯入與備份為 3 次），每格為中位數 / p95。

日常畫面，5000 位聯絡人（API 時間在同一個行程內量測，不含網路）：

| | SQLite | Postgres |
|---|---:|---:|
| 聯絡人清單（`GET /api/people`） | 13.7 / 14.0 ms | 45.3 / 57.8 ms |
| 關鍵字搜尋（`?q=林`） | 5.9 / 10.1 ms | 32.1 / 32.5 ms |
| 聯絡人頁面（`GET /api/people/:id`） | 1.3 / 1.8 ms | 8.3 / 21.0 ms |
| 總覽（`GET /api/dashboard`） | 12.4 / 16.5 ms | 32.0 / 43.7 ms |

名片、照片與人臉：

| | 中位數 / p95 |
|---|---:|
| 名片照片找邊框與透視校正，3000×2250 JPEG | 610 / 685 ms |
| 新增一張名片到草稿（上傳 → 前處理 → 辨識 → 草稿，AI 模擬立即回覆），SQLite · Postgres | 497 / 549 ms · 594 / 632 ms |
| 人臉引擎啟動 | 184 / 225 ms |
| 人臉偵測與特徵，606×800 · 4096×3072 | 88 / 97 ms · 224 / 236 ms |
| 數位名片 SVG · 300 dpi PNG · 整張列印 PDF | 4.9 / 9.7 ms · 53 / 62 ms · 275 / 326 ms |
| 10 張名片的等比例掃描頁 PDF | 205 / 230 ms |

搬移資料，5000 位聯絡人：

| | SQLite | Postgres |
|---|---:|---:|
| 匯出 vCard 3.0 | 365 / 370 ms | 1.3 / 1.4 s |
| 匯出 Google CSV | 645 / 652 ms | 2.6 / 2.6 s |
| 備份 ZIP（含 50 張名片） | 1.9 / 1.9 s | 2.6 / 2.6 s |
| 還原這個 ZIP | 1.8 / 1.8 s | 8.8 / 9.0 s |

匯入 vCard 3.0 的測試使用 `npm run bench -- --suite import --people 1000,5000`，
並將 `MYNETWORK_BENCH_PG_URL` 指向本機測試伺服器。每次預覽都使用空白通訊錄。
每次套用都從全新安裝開始，所有聯絡人都選擇新增，且不含照片。

| 匯入 vCard 3.0 | SQLite | Postgres |
|---|---:|---:|
| 1,000 位，預覽 | 0.125 / 0.126 s | 0.128 / 0.129 s |
| 1,000 位，套用 | 0.300 / 0.334 s | 0.866 / 0.946 s |
| 5,000 位，預覽 | 0.414 / 0.439 s | 0.521 / 0.524 s |
| 5,000 位，套用 | 1.323 / 1.418 s | 3.826 / 3.833 s |

使用真實 AI 供應商時，新增名片還要加上辨識時間。使用遠端 Supabase 資料庫時，各項 Postgres 測試還要加上網路往返時間。

### 處理名片時的事件迴圈延遲

執行 `node tools/bench/imaging-delay.ts` 即可重測。每次啟動新的行程，不先暖機，將一張 3000×2250 JPEG
轉正並統一格式、偵測輪廓、校正透視，再連續處理同一張照片 10 次。計時器每 10 毫秒觸發一次，分別記錄兩個階段
超出預定間隔的最大延遲。下表為每個版本各測 5 次的中位數。測試主機搭載兩顆 Intel Xeon Gold 6132 2.60 GHz
（共 56 個邏輯核心），執行 Linux x64 與 Node 24.22.1。

| 量測項目 | OpenCV 在主執行緒 | OpenCV 在工作執行緒 |
|---|---:|---:|
| 第一張的最大延遲 | 256.9 ms | 20.0 ms |
| 接下來 10 張的最大延遲 | 142.7 ms | 40.2 ms |
| 接下來 10 張的總耗時 | 6.75 s | 6.22 s |

## 開發

```sh
npm ci
npm run typecheck && npm run lint && npm test     # 嚴格 TypeScript、Biome、Vitest
npm run test:e2e                                   # Playwright，手機 390×844 與桌機 1440×900
npm run bench                                      # 上面的效能測試
npm run showcase -- --out shots                    # 每個畫面的展示截圖
```

- `MYNETWORK_TEST_PG_URL=postgres://…` 會在用完即丟的 schema 中，以 Postgres 跑完整測試；
  `MYNETWORK_TEST_ANY_ORDER=1` 會打亂未排序的查詢結果，抓出依賴順序的錯誤。
- `node tools/mock-upstream/main.ts --port 4010` 可單獨啟動本機 AI 模擬伺服器。
- `test/fixtures/faces` 的人臉素材是公有領域肖像，出處列在 `SOURCES.md`。展示截圖工具把其中三到五張混合成一張合成
  人臉，並用真正的模型確認每張合成臉都不會被認成任何一位來源人物。

每次推送到 `main` 或提出拉取請求時，CI 都會執行 Supabase 整合測試，並在 Supabase 的 Postgres 上跑完整測試。
在本機可用 Docker 執行下列指令。映像檔約占 4.5 GB 磁碟空間，API 和資料庫的連接埠只在 `127.0.0.1` 上監聽。

```sh
npm run test:supabase:up
eval "$(scripts/supabase-test.sh env)"    # 要用 Vitest 單獨跑測試時才需要
npm run test:supabase
npm run test:supabase:down
```

## 目前的限制

- Google 聯絡人僅支援單向傳送。若要把 Google 上的變更帶回「我的人脈」，請匯入檔案。
- 每個檔案最多可匯入 20,000 位聯絡人。新增聯絡人時每批最多儲存 400 位，合併與照片則逐筆處理。
  連線中斷時會完成當前批次，已儲存的資料會保留。重試前請重新預覽檔案，確認哪些聯絡人已經匯入。
- 已公布的測試使用模擬 AI 服務和公有領域肖像，未量測真實 AI 服務的名片辨識準確度或一般手機隨手拍照片的人臉辨識準確度。

## 授權

[MIT](LICENSE)。人臉模型依其各自的授權散布，授權文字在 [`third_party/opencv_zoo`](third_party/opencv_zoo)。
