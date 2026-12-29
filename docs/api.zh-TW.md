# HTTP API 參考手冊

[English](api.md)

將下列路徑接在伺服器的基本網址（預設為 `http://127.0.0.1:8787`）後面，並將 `:id` 等參數換成實際值。
使用 API 權杖時，請帶上 `Authorization: Bearer <token>` 標頭。若同時帶有登入 cookie，伺服器會以權杖為準。
透過瀏覽器工作階段變更資料、登出或送出需要登入的 POST 請求時，請求必須來自同一來源。

資料記錄的 ID 請使用 API 回傳的小寫 UUIDv7。查詢時，其他格式一律視為找不到該筆資料。
可指定新 ID 的欄位、儲存的選項、匯入決定和以 ID 分頁的游標若格式錯誤，會回傳 400。
瀏覽器工作階段 ID 則由 64 個小寫十六進位字元組成。

下載備份、匯出資料（含單筆 vCard 與行事曆訂閱）、列印檔案、名片影像與其他儲存檔案，以及查詢名片詳情、
可能相符的聯絡人、總覽、儲存空間與事件時，若 GET 或 HEAD 請求的 `Sec-Fetch-Site` 為 `cross-site` 或
`same-site`，伺服器會回傳 403 `cross_site`。標頭為 `same-origin`、`none` 或未附此標頭時可通過這項檢查。

- **public** 不必事先登入。持有行事曆訂閱網址中的私密檔名即可讀取提醒，請妥善保管網址。
- **owner** 僅限擁有者已登入的瀏覽器工作階段，兩種 API 權杖都無法使用。
- **read** 可使用唯讀權杖、可寫入權杖或擁有者的工作階段。
- **write** 可使用可寫入權杖或擁有者的工作階段。

應用程式會以 JSON 回傳錯誤，例如
`{"error":{"code":"unauthorized","message":"Sign in to continue","details":{"reason":"login_required"}}}`。
`details` 欄位不一定會出現。403 的原因可能是 `read_only_token`、`session_required` 或 `cross_site`。

- 400 `bad_request`、401 `unauthorized`、403 `forbidden`、404 `not_found`、409 `conflict` 或 `not_configured`
- 413 `payload_too_large`、415 `unsupported_media`、429 `rate_limited` 或 `quota_exceeded`
- 500 `internal`、502 `upstream_failed`、503 `busy`、504 `upstream_timeout`

Google 聯絡人操作可能回傳 503 `busy`，此時若 `details.reason` 為 `google_busy`，請等傳送完成後再試。若已用完重試次數，Google 狀態會包含 `last.reason` 和 `last.message`。
Google 衝突問題的 `mine` 和 `google` 只列出有差異的項目和子欄位。`mine` 顯示預計寫入的內容。

請參閱[請求與回應格式](../src/shared/api.ts)和[錯誤代碼](../src/shared/errors.ts)。
`GET /api/events` 透過伺服器傳送事件（SSE）提供通知，異動後的資料需另行查詢。
`POST /api/mcp` 的設定方式與各工具所需的權限請見 [API 與 MCP](../README.md#api-與-mcp)。

## 工作階段與裝置

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/session` | public | 查詢登入狀態、是否需要初次設定、登入方式與權限。 |
| POST | `/api/setup` | public | 使用一次性設定碼設定初始通行密語並登入。 |
| POST | `/api/login` | public | 以通行密語或 Supabase 帳號密碼登入。 |
| POST | `/api/logout` | public | 結束目前的瀏覽器工作階段並清除登入 cookie。 |
| POST | `/api/passphrase` | owner | 變更本機通行密語並登出其他裝置。 |
| GET | `/api/sessions` | owner | 列出已登入的瀏覽器，標示目前的工作階段。 |
| POST | `/api/sessions/revoke-others` | owner | 結束所有其他工作階段並回傳結束的數量。 |
| DELETE | `/api/sessions/:id` | owner | 登出指定的瀏覽器工作階段。 |
| GET | `/api/tokens` | owner | 列出權杖前綴、權限、上次使用時間與撤銷時間。 |
| POST | `/api/tokens` | owner | 建立具名權杖，僅這次會回傳完整權杖。 |
| POST | `/api/tokens/:id/revoke` | owner | 撤銷權杖並保留清單紀錄。 |
| DELETE | `/api/tokens/:id` | owner | 從清單移除已撤銷的權杖。 |

## 聯絡人

編輯聯絡人或組織時，請將載入時的 `updatedAt` 當作 `baseUpdatedAt` 送出。共用標籤或組織的變更也可能更新聯絡人的版本。
若收到 409 `conflict`，請保留草稿，重新用 GET 取得最新資料並比對後再儲存。

合併聯絡人、組織或身分時，回應會包含 `keptId`、`mergedId` 和這次合併專屬的 `mergeId`。復原時，
請將被合併的 `mergedId` 放在 unmerge 路徑中，並在 JSON 本文送出當時取得的 `mergeId`。
若對應到另一次合併，即使是同一對紀錄，伺服器也會回傳 409 `conflict`。
用被合併的聯絡人或組織 ID 查詢詳情時，回應會包含 `mergeId`。在待確認項目中合併重複聯絡人時，請讀取 `item.mergeId`。

例如，復原聯絡人合併時，請向 `/api/people/<mergedId>/unmerge` POST `{"mergeId":"<mergeId>"}`。組織也使用相同的本文。
合併與復原身分還需要聯絡人的 `baseUpdatedAt`，復原時請送出 `{"baseUpdatedAt":"<updatedAt>","mergeId":"<mergeId>"}`。
為了相容舊版，省略 `mergeId` 時會略過合併識別碼檢查。復原聯絡人或組織合併時仍可省略本文。

呼叫 `POST /api/people` 時，請傳送 `edit`、`baseUpdatedAt: null`，也可在同一層加上 `clientKey`
（去除頭尾空白後為 8–100 個字元的字串）。每位新聯絡人請使用不同的隨機識別碼。
以相同識別碼重送時，若 `edit` 經格式驗證後與首次送出的內容相同，伺服器會回傳該聯絡人的最新資料（201），不會再次套用編輯內容。
比對時會忽略物件的欄位順序，但會保留陣列的元素順序。
若內容不同或缺少原始內容的雜湊值，伺服器不會變更資料，並回傳 409 `conflict`，其中 `details.reason` 為 `client_key_reused`。
請用 `details.personId` 呼叫 `GET /api/people/:id` 取得已儲存的聯絡人。若聯絡人已合併，會回傳合併後保留的聯絡人。
識別碼和雜湊值隨紀錄保留至刪除為止，備份還原後仍有效。省略識別碼時，每次請求都會新增一位聯絡人。
詳見[請求格式](../src/shared/edit.ts)。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/people` | read | 搜尋、篩選、排序及分頁列出聯絡人。 |
| GET | `/api/people/:id` | read | 取得聯絡人資料，包含身分、聯絡方式、標籤與備註。 |
| GET | `/api/self` | read | 取得擁有者使用中的個人資料，若無則回傳 `null`。 |
| POST | `/api/people` | write | 新增聯絡人。 |
| PUT | `/api/people/:id` | write | 儲存聯絡人資料與身分的變更。 |
| POST | `/api/people/:id/contacted` | write | 記錄聯絡日期，可一併完成相符的提醒。 |
| POST | `/api/people/:id/archive` | write | 封存聯絡人。 |
| POST | `/api/people/:id/restore` | write | 還原已封存的聯絡人。 |
| DELETE | `/api/people/:id` | owner | 刪除聯絡人，預設將名片保留為草稿，`deleteCards` 為真時一併刪除。 |
| POST | `/api/people/:id/identities/:roleId/merge` | write | 將同一人的另一個身分併入 `:roleId`。 |
| POST | `/api/people/:id/identities/:roleId/unmerge` | write | 用被合併的身分 ID 復原身分合併。 |
| POST | `/api/people/:id/merge` | write | 將 `mergedId` 指定的聯絡人併入這位聯絡人。 |
| POST | `/api/people/:id/unmerge` | write | 用被合併的聯絡人 ID 復原合併。 |
| POST | `/api/people/duplicates/scan` | write | 在背景掃描可能重複的聯絡人。 |
| GET | `/api/people/duplicates/scan` | read | 查詢最近一次掃描，或用查詢參數 `id` 指定掃描作業。 |
| POST | `/api/people/duplicates/scan/:id/cancel` | write | 取消重複聯絡人掃描。 |
| POST | `/api/people/:id/tag-suggestions` | write | 請 AI 為一位聯絡人建議標籤，供擁有者確認。 |

## 名片

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/cards` | write | 以 multipart 表單上傳 `front`，可附上 `back`、`portrait` 與 `relationship`。 |
| GET | `/api/cards` | read | 依狀態或聯絡人分頁列出名片。 |
| GET | `/api/cards/:id` | read | 取得名片影像、草稿、辨識結果、條碼內容、照片與可能相符的聯絡人。 |
| PUT | `/api/cards/:id/draft` | write | 儲存名片草稿。 |
| DELETE | `/api/cards/:id/draft` | owner | 捨棄編輯，依序採用 AI 辨識結果、QR code 資料或空白草稿。 |
| PUT | `/api/cards/:id/relationship` | write | 儲存收到名片的時間與場合等資訊。 |
| PUT | `/api/cards/:id/sides/:side` | owner | 透過 multipart 表單的 `image` 欄位新增或更換正面或背面影像。 |
| DELETE | `/api/cards/:id/sides/back` | owner | 移除名片背面影像。 |
| POST | `/api/cards/:id/sides/:side/adjust` | write | 調整名片單面的裁切範圍與旋轉角度。 |
| POST | `/api/cards/:id/reprocess` | write | 排入佇列重新處理名片。只有擁有者的工作階段可設定 `replaceDraft: true` 捨棄草稿編輯內容。可寫入權杖須省略此欄位或設為 `false`。 |
| POST | `/api/cards/read-waiting` | write | 將略過辨識的名片排入佇列，也可重試辨識失敗的名片。 |
| GET | `/api/cards/:id/candidates` | read | 列出可能的名片持有人與各項比對依據。 |
| POST | `/api/cards/:id/preview` | read | 預覽確認名片後聯絡人資料的變化。 |
| POST | `/api/cards/:id/confirm` | write | 確認名片並連結到新增或現有的聯絡人。 |
| POST | `/api/cards/:id/detach` | write | 將名片改回草稿。`removeAdded` 也可能移除僅由此名片建立的聯絡人。 |
| POST | `/api/cards/:id/archive` | write | 封存名片。 |
| POST | `/api/cards/:id/restore` | write | 還原已封存的名片。 |
| DELETE | `/api/cards/:id` | owner | 永久刪除名片。 |

## 人臉與照片

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/people/:id/photos` | write | 以 multipart 表單上傳 `photo` 並取得人臉比對建議。 |
| GET | `/api/photos/:id` | read | 取得照片資訊與偵測到的人臉。 |
| DELETE | `/api/photos/:id` | owner | 刪除照片及其中的人臉。 |
| GET | `/api/cards/:id/faces` | read | 取得名片附帶的照片與名片上印的人臉。 |
| DELETE | `/api/faces/:id/unmatched` | owner | 移除重新掃描後未找到的人臉，保留原始影像。 |
| POST | `/api/faces/:id/assign` | write | 將人臉指定給聯絡人。 |
| POST | `/api/faces/:id/unassign` | write | 解除人臉與聯絡人的連結；附上 `rejectPersonId` 時，同時排除該聯絡人並回傳新的建議。 |
| POST | `/api/faces/:id/reject` | write | 排除與這張臉不符的指定聯絡人。 |
| PUT | `/api/people/:id/avatar` | write | 指定人臉作為聯絡人大頭照，或以 `null` 清除。 |
| POST | `/api/people/find-by-face` | read | 以 multipart 表單上傳 `photo` 搜尋相似人臉，不儲存照片。 |
| GET | `/api/blobs/:sha` | read | 依 SHA-256 取得檔案內容，支援 `If-None-Match` 條件式請求。 |

## 組織

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/organizations` | read | 依關鍵字或類型篩選組織並分頁列出結果。 |
| GET | `/api/organizations/:id` | read | 取得組織資料與成員。 |
| POST | `/api/organizations` | write | 新增組織。 |
| PUT | `/api/organizations/:id` | write | 更新組織名稱、類型、網站與備註。 |
| DELETE | `/api/organizations/:id` | owner | 刪除沒有成員也沒有合併紀錄的組織。 |
| POST | `/api/organizations/:id/merge` | write | 將 `mergedId` 指定的組織併入此組織。 |
| POST | `/api/organizations/:id/unmerge` | write | 用被合併的組織 ID 復原合併。 |

## 標籤

呼叫 `PUT /api/tags/:id` 時，請送出新的 `name` 和 `category`，並將先前從 `GET /api/tags` 讀到的名稱與分類放在 `base`，
例如 `{"name":"Optics","category":"industry","base":{"name":"Lens","category":"custom"}}`。
原始名稱與分類必須完全相符，否則會回傳 409 `conflict`，不寫入任何變更。
`error.details.reason` 為 `tag_changed`，`error.details.stored` 包含目前的 `id`、`name` 和 `category`。
請先與草稿比對，再用回傳的名稱與分類作為 `base` 重試。省略 `base` 會回傳 400 `bad_request`。
明確送出 `base: null` 可略過比對，與更新組織時送出 `baseUpdatedAt: null` 相同。新增標籤仍只需要 `name` 和 `category`。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/tags` | read | 列出標籤、分類與聯絡人人數。 |
| POST | `/api/tags` | write | 在指定分類新增標籤。 |
| PUT | `/api/tags/:id` | write | 變更標籤名稱或分類。 |
| DELETE | `/api/tags/:id` | owner | 刪除標籤。 |
| POST | `/api/tags/:id/merge` | owner | 將另一個標籤併入此標籤。 |
| POST | `/api/tags/bulk` | write | 一次為多位聯絡人加上或移除同一個標籤。 |
| POST | `/api/tags/suggestions` | write | 將所選聯絡人排入佇列，請 AI 建議標籤。 |
| GET | `/api/tags/suggestions` | read | 查詢待處理與失敗件數及最近的錯誤。 |
| DELETE | `/api/tags/suggestions/failed` | write | 清除失敗的標籤建議作業並回傳清除筆數。 |

## 待確認

只有擁有者的工作階段可列出或回答 `google_conflict`、`google_deleted`、`google_merged` 問題。
使用任一種權杖時，伺服器會在分頁前排除這些問題，即使指定 Google 類型或查詢已處理的問題也一樣。
權杖無法取得 Google 資源名稱或 Google 端的欄位值。待確認清單、總覽與 MCP 的統計仍包含 Google 問題。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/review` | read | 依狀態或類型列出待確認的問題與相關資料。 |
| POST | `/api/review/:id/answer` | write | 回答待確認的問題。只有擁有者可回答 Google 問題。 |

回答 `scope: "pair"` 的 `duplicate_person` 問題時，請在 `merge`、`different` 或 `dismiss` 的 `personIds` 欄位傳送 `payload.personIds` 中的兩個聯絡人 ID，順序不限。
伺服器會先查出合併後保留的聯絡人，再核對兩個 ID，從舊版備份還原的問題也一樣。若配對的聯絡人已變更，伺服器會回傳 409 `conflict`，不會變更任何資料。請重新呼叫 `GET /api/review` 查看目前的配對。
若省略 `personIds`，回答會套用到該問題目前的兩位聯絡人。

回答 `google_update` 時，請傳送問題的 `etag`、`hash` 和 `decision`（`take_google`、`keep_mine` 或 `later`）。`google_conflict` 也支援 `take_google`。

回答 `action: "google_deleted"` 時，請傳送 `decision`（`stop` 或 `recreate`）與問題卡片上的 `resourceName`。
若卡片含有 `mergedWith`，請在該物件中一併傳送其 `personId` 與 `resourceName`；否則不要傳送 `mergedWith`。
內容不一致時會回傳 409，須重新查看待確認問題。

## 搜尋

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/search/ask` | write | 用 AI 將問題轉成篩選條件並回傳相符的聯絡人。 |

## 總覽

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/dashboard` | read | 取得統計數字、聯絡提醒、近期聯絡人、名片草稿與待確認件數。 |

## 匯入

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/import/preview` | write | 以 multipart 表單的 `file` 欄位上傳 vCard 或 CSV，預覽聯絡人、可能重複的對象與 `fileSha256`。 |
| POST | `/api/import/apply` | write | 重新上傳檔案，附上 `fileSha256` 與 JSON 格式的 `decisions`，以新增、略過或合併聯絡人。 |

## 匯出

以 `ids` 匯出時，會依列出的順序匯出這些人；其他篩選條件只有 `status` 和 `self` 仍會套用。
沒有對應到可匯出聯絡人的 ID（不存在、已刪除、已合併到其他聯絡人、格式錯誤，或被 `status`、`self` 排除）
會直接略過而不回傳錯誤，因此檔案中的人數可能比列出的少。結果為空時會得到空檔案，絕不會改成匯出所有人。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/export/contacts.vcf` | read | 以查詢條件或逗號分隔的 `ids` 匯出 vCard。 |
| POST | `/api/export/contacts.vcf` | read | 以 JSON 篩選條件或 `ids` 陣列匯出 vCard。 |
| GET | `/api/export/contacts.csv` | read | 以查詢條件或逗號分隔的 `ids` 匯出「我的人脈」CSV。 |
| POST | `/api/export/contacts.csv` | read | 以 JSON 篩選條件或 `ids` 陣列匯出「我的人脈」CSV。 |
| GET | `/api/export/google.csv` | read | 以查詢條件或逗號分隔的 `ids` 匯出 Google 聯絡人 CSV。 |
| POST | `/api/export/google.csv` | read | 以 JSON 篩選條件或 `ids` 陣列匯出 Google 聯絡人 CSV。 |
| GET | `/api/export/contacts.json` | read | 以查詢條件或逗號分隔的 `ids` 匯出 JSON 聯絡人資料。 |
| POST | `/api/export/contacts.json` | read | 以 JSON 篩選條件或 `ids` 陣列匯出 JSON 聯絡人資料。 |
| GET | `/api/people/:id/contact.vcf` | read | 下載一位聯絡人的 vCard，預設為自用版本。 |
| GET | `/api/people/:id/identities/:identityId/contact.vcf` | read | 下載單一身分的 vCard，預設為公開版本。 |
| GET | `/api/settings/calendar-feed` | owner | 查詢是否已啟用行事曆訂閱，不會顯示網址。 |
| POST | `/api/settings/calendar-feed` | owner | 建立或更換行事曆訂閱並回傳私密訂閱網址。 |
| DELETE | `/api/settings/calendar-feed` | owner | 撤銷目前的行事曆訂閱網址。 |
| GET | `/api/calendar/:file` | public | 使用訂閱網址中的私密 `.ics` 檔名取得 iCalendar 格式的聯絡提醒。 |

## 列印

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/print/scan-sheet.pdf` | read | 將掃描的名片排成 A4 或 Letter 尺寸的 PDF。 |
| GET | `/api/people/:id/identities/:identityId/card.svg` | read | 將指定身分的名片製成 SVG。 |
| GET | `/api/people/:id/identities/:identityId/card.png` | read | 依指定解析度將該身分的名片製成 PNG。 |
| GET | `/api/people/:id/identities/:identityId/card-sheet.pdf` | read | 將同一身分的名片排版成可列印的 PDF。 |
| GET | `/api/self/cards` | read | 列出擁有者的身分及各身分的 SVG、PNG 與 vCard 連結。 |

## 備份與還原

檢查或還原備份時，若超過[解壓縮限制](../README.md#資料放在哪裡)，會回傳 400 `bad_request`。
原因為 `backup_expanded_size`（附 `maxBytes`）或 `backup_compression_ratio`（附 `maxRatio`）。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/backup` | owner | 下載 ZIP 備份，預設包含圖片。指定 `photos=0` 可略過圖片。 |
| POST | `/api/backup/inspect` | owner | 在空白的安裝環境驗證 ZIP，回傳備份清單、`uploadId` 與到期時間。 |
| POST | `/api/backup/restore` | owner | 以 ZIP 檔或已驗證的 `uploadId` 將備份還原到空白的安裝環境。 |

## Google 聯絡人

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/google/status` | read | 查詢連結的帳戶、傳送範圍、上次傳送與接收（`lastReceive`）的結果、衝突筆數與停止傳送人數（`stopped`）。目前帳戶待確認的匯入預覽 `importPreview` 提供筆數 `count` 及時間 `at`。擁有者另可查看 `stoppedContacts` 清單。 |
| POST | `/api/google/start` | owner | 使用新的或已儲存的用戶端憑證啟動 Google OAuth 授權。 |
| GET | `/api/google/authorize` | owner | 將目前的瀏覽器工作階段重新導向 Google 授權頁面。 |
| GET | `/api/google/callback` | owner | 完成 Google 授權並重新導向設定頁面。若正在傳送，瀏覽器重新導向時會帶入 `authorization=busy`。 |
| POST | `/api/google/start-over` | owner | 清除本機連結與待確認的新增紀錄，改用已確認的帳戶重新開始。 |
| POST | `/api/google/disconnect` | owner | 中斷 Google 帳戶連結並移除本機的更新權杖。 |
| PUT | `/api/google/options` | owner | 依標籤選取聯絡人或納入所有使用中的聯絡人，並設定是否每天傳送。`base` 須包含[原本的選項](#設定)。 |
| POST | `/api/google/import/preview` | owner | 將完整讀取未連結聯絡人的作業排入佇列，回傳作業 `id`（202）。 |
| GET | `/api/google/import/preview` | owner | 讀取目前的 `previewId` 與 `contacts`，格式同檔案匯入，包含仍在使用中且可能重複的人選與組織比對結果。 |
| POST | `/api/google/import/apply` | owner | 傳入 `{previewId, decisions}`，選項同檔案匯入，未指定的項目略過。回傳作業 `id`（202）。 |
| GET | `/api/google/import/jobs/:id` | owner | 讀取匯入作業的 `status` 及完成後的 `report`，其中 `notices` 列出資料已變更或已有連結的項次。`person_stopped` 表示合併後仍維持停止傳送。 |
| POST | `/api/google/receive` | owner | 接收已連結聯絡人的變更，交由擁有者確認。 |
| POST | `/api/google/send` | owner | 將傳送至 Google 聯絡人的作業排入佇列。 |
| POST | `/api/google/send-again` | owner | 以 `personId` 和 `resourceName` 恢復傳送。若 Google 仍有聯絡人則保留連結（`resume`），否則下次傳送時新增（`create`）。可先傳 `preview: true` 查看 `outcome`，確認時傳 `expected`，若結果改變則回傳 409。 |
| POST | `/api/google/cancel` | owner | 要求取消傳送、接收或匯入作業。 |

## 設定

請將所有欄位的新值和 `base` 放在請求最外層。`base` 須包含擁有者當時看到的原值。請從 `GET /api/settings` 取出下列欄位，
Google 聯絡人則從 `GET /api/google/status` 取得。

- `PUT /api/settings/preferences` 的 `base` 為 `preferences` 中的 `language`、`defaultRegion`。衝突原因為 `preferences_changed`。
- `PUT /api/settings/ai` 的 `base` 僅含 `ai` 中的 `provider`、`model`、`baseUrl`。衝突原因為 `ai_changed`。
- `PUT /api/settings/face` 的 `base` 為 `face` 中的 `suggestThreshold`、`strongThreshold`，套用建議值時也須提供。衝突原因為 `face_changed`。
- `PUT /api/google/options` 的 `base` 為 `options` 中的 `tagIds`（傳送給全部聯絡人時為 `null`，指定標籤時陣列不可為空）及 `daily`。衝突原因為 `google_options_changed`。

省略 `base`、欄位不完整或格式錯誤會回傳 400 `bad_request`。明確傳入 `"base": null` 可略過檢查。
若任一原值已變更，伺服器不會儲存，並回傳 409 `conflict`。
`error.details.reason` 會指出衝突原因，`error.details.stored` 包含目前儲存的值，格式與 `base` 相同。
請先核對差異，再以 `stored` 作為新的 `base` 重試，未編輯的欄位也請沿用 `stored` 中的值。

AI 的 `apiKey` 只放在請求最外層。填入新金鑰可取代原金鑰，空字串會移除金鑰，填 `null` 時只有供應商與伺服器皆相同才保留原金鑰。
`base` 和 `stored` 均不含憑證。由環境變數管理的 AI 連線仍為唯讀。

`PUT /api/settings/ai/limits` 須傳入三個新值，並將 `GET /api/settings/ai/usage` 回應中的 `limits`
物件放入 `base`。以下範例只調整提醒比例，計費呼叫仍維持暫停。

```json
{
  "monthlyCalls": 0,
  "monthlyTokens": null,
  "warningPercent": 90,
  "base": { "monthlyCalls": 0, "monthlyTokens": null, "warningPercent": 80 }
}
```

每月次數與 Token 上限可填非負整數或 `null`（不限），填 0 可暫停計費呼叫。`warningPercent` 須為 1 到 100 的整數。
若省略 `base` 或未提供完整的三個原值，會回傳 400 `bad_request`。指令碼可明確傳入 `"base": null` 略過檢查，直接覆寫三個值。

成功時會回傳儲存後的三個值。若任一原值已變更，伺服器不會寫入任何資料，並回傳 409 `conflict`。
`error.details.reason` 為 `limits_changed`，`error.details.stored` 包含目前儲存的三個值。
請先核對差異，再以 `stored` 作為新的 `base` 重試，未編輯的欄位也請沿用 `stored` 中的值。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/settings` | read | 取得偏好設定、AI 設定、可選模型與人臉辨識設定及狀態。 |
| GET | `/api/settings/storage` | read | 查詢資料庫與檔案位置、使用量、可用空間及上傳限制。 |
| PUT | `/api/settings/preferences` | owner | 設定匯出與日曆語言與電話號碼的預設地區。 |
| GET | `/api/settings/ai/usage` | read | 查詢每月各用途與模型的 AI 用量、額度及近期總數。 |
| PUT | `/api/settings/ai/limits` | owner | 設定每月 AI 呼叫次數與 token 用量上限及警示門檻。 |
| PUT | `/api/settings/ai` | owner | 儲存 AI 供應商、模型、伺服器網址與金鑰設定。 |
| POST | `/api/settings/ai/models` | owner | 向 AI 供應商查詢可用的模型 ID。 |
| POST | `/api/settings/ai/check` | owner | 測試 AI 連線並回報回應時間。 |
| PUT | `/api/settings/face` | owner | 設定人臉比對的候選與待確認門檻。 |
| GET | `/api/settings/face-models` | read | 取得模型狀態、下載進度與已確認的人臉數量。 |
| GET | `/api/settings/face-models/unmatched` | owner | 列出重新掃描後未找到的已確認人臉與裁切圖識別碼。 |
| POST | `/api/settings/face-models/install` | owner | 開始安裝人臉模型，若已在下載則沿用該作業。 |
| POST | `/api/settings/face-models/calibration` | owner | 將使用已確認人臉在本機量測比對門檻的作業排入佇列。 |
| GET | `/api/settings/face-models/calibration/:id` | read | 查詢量測進度，完成後可取得報表。 |
| DELETE | `/api/settings/face-models/calibration/:id` | owner | 取消量測作業。 |

## 事件

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/events` | read | 透過伺服器傳送事件（SSE）接收異動通知與作業進度，事件資料為 JSON。 |

## MCP

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/mcp` | read | 送出無狀態 MCP 請求。變更資料或呼叫 AI 的工具需要寫入權限。 |
| GET | `/api/mcp` | read | 回傳 405，並附上 `Allow: POST`。 |
| DELETE | `/api/mcp` | write | 通過權限檢查後回傳 405，並附上 `Allow: POST`。 |

## 健康狀態

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/health` | public | 取得伺服器狀態、應用程式版本與儲存後端。 |
