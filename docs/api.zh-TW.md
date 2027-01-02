# HTTP API 參考手冊

[English](api.md)

本手冊適用於目前的 `main` 分支。`main` 與 v0.2.0 發布版映像檔的初次設定方式不同，請參閱[安裝步驟](../README.md#三步驟開始使用)。

**從 v0.1.0 升級的用戶端注意事項**

編輯[標籤](#標籤)或更新偏好設定、AI 連線、人臉門檻等[設定](#設定)時，請在 `base` 傳入原值。省略 `base` 會收到 400。
若收到 409 衝突，請先比對目前儲存的值和草稿再重試。預覽或重設[名片草稿](#名片)時，請附上當時畫面的 `cardBase`。確認時請傳入預覽回傳的版本。

將路徑接在伺服器的基本網址（預設 `http://127.0.0.1:8787`）後面，並將 `:id` 等路徑參數換成實際值。
使用權杖時請附上 `Authorization: Bearer <token>`。需要登入的端點和 `GET /api/session` 都優先採用
`Authorization` 標頭，即使憑證無效也不會改用工作階段 Cookie。

透過工作階段變更資料或送出需要登入的 POST 時，`Sec-Fetch-Site` 須為 `same-origin` 或 `none`。
若未附此標頭，`Origin` 須指向伺服器認得的主機。使用權杖驗證時會略過這項檢查。
公開的登出端點直接讀取工作階段 Cookie，只要有這個 Cookie，即使你也附上權杖，仍會檢查請求來源。登出成功會清除工作階段 Cookie。

用 GET 或 HEAD 下載備份、匯出資料（含單筆 vCard 與行事曆訂閱）、列印檔案或儲存的檔案，或查詢名片詳情、可能相符的聯絡人、
總覽、儲存空間與事件時，若 `Sec-Fetch-Site` 為 `cross-site` 或 `same-site`，會回傳 403 `forbidden`，`error.details.reason` 為 `cross_site`。
標頭為 `same-origin`、`none` 或未附此標頭時可通過這項檢查。需要登入的端點會先驗證身分，因此你可能先收到 401。

- **public** 不必事先登入。持有行事曆訂閱網址中的私密檔名即可讀取提醒，請妥善保管網址。
- **owner** 僅限擁有者已登入的瀏覽器工作階段，兩種 API 權杖都無法使用。
- **read** 可使用唯讀權杖、可寫入權杖或擁有者的工作階段。
  使用唯讀權杖可取得修正後的「待確認」配對與筆數，不會更動已儲存的問題或 AI 用量紀錄，伺服器只會記錄該權杖的最後使用時間。
- **write** 可使用可寫入權杖或擁有者的工作階段。

**請求格式**

除非另有說明，請用 JSON。`?` 表示選填。若本文欄位皆可省略，請傳 `{}`，除非端點允許省略本文。未列出輸入欄位的端點只需依表中的路徑與權限呼叫。

- 紀錄 ID 請用小寫 UUIDv7。一般查詢的 ID 格式錯誤時回傳 404。瀏覽器工作階段 ID 為 64 個小寫十六進位字元。
- 聯絡人編輯內容、儲存的草稿、Google 標籤選項、匯入決定和以 ID 分頁的游標若有格式錯誤的 ID，會回傳 400。匯出或列印的 ID 清單含空白項目也會回傳 400。
- 通過格式驗證後，若聯絡人的 `tagIds`、`organizationId` 或名片的 `personId` 無效，會回傳空白頁面。匯出會略過格式錯誤的 ID，列印掃描名片時，ID 格式錯誤或找不到名片則回傳 404。
- 合併或復原身分時身分 ID 已失效、非空白的 `mergeId` 無效（`stale_merge`）、`base.introducerPersonId` 無效或要移除的人臉已不在未比對清單中，都會回傳 409。新填的介紹人 ID 格式錯誤則回傳 400。
- 聯絡人、組織、名片及待確認清單可帶 `limit?`（1–200，預設 50）和 `cursor?`。下一頁傳入 `nextCursor`，直到回傳 null。聯絡人與組織用 1–9 位十進位數字表示偏移量，名片與待確認清單用 UUIDv7。
- `GET /api/people` 和 `GET /api/organizations` 使用 `sort=name` 時，每筆資料都有 `group`。以偏好文字的完整姓名或名稱的第一個字分組，缺少該文字時改用另一種。先依筆畫數由少到多排列，例如 `{"kind":"strokes","count":4}`，再依字母 A 到 Z 排列，例如 `{"kind":"letter","letter":"A"}`，最後是 `{"kind":"other"}`。組內依偏好文字的排序規則排列，同序時依 ID 排列。
- 依姓名或名稱排序時，每頁的 `groups` 都按上述順序列出篩選後全部符合的組別。例如 `{"key":"s4","group":{"kind":"strokes","count":4},"count":12}` 表示四畫這組有 12 筆。組別鍵為 `s` 加筆畫數、大寫字母或 `other`。其他排序不回傳這兩個欄位。
- 傳入 `from=s4`（或其他回傳的鍵）可從該組第一筆開始。下一頁把 `nextCursor` 的偏移量傳給 `cursor`，若再次傳入 `from`，以 `cursor` 為準。鍵格式錯誤、篩選結果沒有該組或在其他排序使用 `from`，都會回傳 400 `bad_request`。

**回應**

成功時預設回傳 200。應用程式會以 JSON 回傳錯誤，例如
`{"error":{"code":"unauthorized","message":"Sign in to continue","details":{"reason":"login_required"}}}`。
`details` 不一定會出現。收到 403 `forbidden` 時，請查看 `error.details.reason`，可能是 `cross_site`（來源不符）、`read_only_token`（需要寫入權限）或 `session_required`（需要擁有者的工作階段）。

- 201 回傳新增的資源或結果。使用相同 `clientKey` 重送相同聯絡人回傳 201，重送名片上傳請求回傳 200。
- 202 表示已接受背景作業。待讀取名片及標籤建議排入佇列後回傳 200。MCP 通知也使用 202。
- 204 沒有本文。Google 授權重新導向用 302。檔案的 `ETag`（含引號）相符時回傳 304。
- 400 `bad_request`、401 `unauthorized`、403 `forbidden`、404 `not_found`、409 `conflict` 或 `not_configured`
- 413 `payload_too_large`、415 `unsupported_media`、429 `rate_limited` 或 `quota_exceeded`
- 500 `internal`、502 `upstream_failed`、503 `busy`、504 `upstream_timeout`
- 400 格式驗證錯誤的 `details.issues` 會列出 `path` 和 `message`。收到 409 時，重試前請先查看錯誤代碼及可能附上的原因。
- 已通過授權的 MCP GET 或 DELETE 會收到 405，附有 `Allow: POST`。
- 413 可能附上 `details.maxBytes`。公開的 POST 上限為 16 KiB，已啟用的 LINE Webhook 則為 128 KiB。一般請求（含 MCP）的本文上限由 `MYNETWORK_MAX_UPLOAD_MB` 設定（預設 25 MiB）。MCP 另有傳輸層限制。備份上傳和名片快手預覽各有獨立的上限。
- 415 表示不支援該媒體類型。名片影像、照片及匯入檔案請用 `multipart/form-data` 上傳。
- 429 `rate_limited` 和 503 `busy` 的 `details.retryAfterSeconds` 為數字時會附上 `Retry-After`。收到 `quota_exceeded` 時請勿依賴此標頭。
- 中止 AI 搜尋、單一聯絡人的標籤建議、追蹤信的用字建議、AI 模型清單查詢、連線測試或 MCP 請求時，可能回傳沒有本文的 499。連線已中斷時，用戶端可能收不到回應。

Google 聯絡人操作可能回傳 503 `busy`，此時若 `details.reason` 為 `google_busy`，請等目前的作業完成後再試。若傳送因忙碌而用完重試次數，Google 狀態會包含 `last.reason` 和 `last.message`。
Google 衝突問題會比對預計寫入的內容（`mine`）與 `google`。兩邊都可能列出未變更的值，方便辨認項目。回答時請直接使用問題中的 `etag` 和 `hash`。

請參閱[請求與回應格式](../src/shared/api.ts)和[錯誤代碼](../src/shared/errors.ts)。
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

**請求**

- `GET /api/session`、設定及登入都會回傳 `authenticated`、`setupRequired`、`loginMethod`、`passphraseMinLength`、`via` 和 `scope`。
- `main` 的私人設定連結與終端機設定 QR code 使用 `/setup#code=XXXX-XXXX-XXXX`。開啟頁面時，網址片段只留在瀏覽器中。網頁會從網址列移除設定碼，等你提交通行密語時，再將設定碼放入 `POST /api/setup` 的 JSON 本文。請妥善保管連結與設定碼。重新整理後，請重開連結或手動輸入設定碼。伺服器重新啟動後，舊碼即失效。
- 初次設定傳 `{code, passphrase}`（`code` 去除頭尾空白後為 1–64 個 Unicode 碼位）。登入傳 `{passphrase, email?}`。使用 Supabase 時，請填 `email`（去除頭尾空白後最多 320 個碼位），並把密碼填入 `passphrase`。
- 兩者成功時都會設定工作階段 Cookie。只有未附 `Authorization` 標頭時，伺服器才會另發經簽署的裝置 Cookie，讓這個瀏覽器有獨立的登入失敗次數上限。
- 變更通行密語傳 `{current, next}`（204）。各密碼或通行密語欄位限 1–2,000 個 Unicode 碼位，空白也計入。本機新通行密語經 NFKC 正規化後須至少 10 個字元，且以 UTF-8 編碼後不得超過 1,024 位元組。
- 請查看 `error.details.reason`。401 可能是 `invalid_setup_code` 或 `invalid_credentials`，403 可能是 `wrong_passphrase`。
- 409 `not_configured` 可能是 `setup_required` 或 `supabase_login`。重複設定會回傳 409 `conflict`，原因為 `already_set_up`。
- `POST /api/tokens` 傳 `{name, scope}`（名稱去除頭尾空白後為 1–80 個 UTF-16 碼元，權限為 `read` 或 `write`）。請保存 201 回應中的 `token`。尚未撤銷就刪除權杖會收到 409。
- 登出（204）、`revoke-others`（回傳 `ended`）、撤銷權杖（回傳權杖紀錄）、刪除工作階段或權杖（204）都不需本文。

## 聯絡人

儲存聯絡人與組織時須傳 `baseUpdatedAt`，省略會收到 400。新增時填 `null`。PUT 請傳載入時的 `updatedAt`，明確填 `null` 可略過時間戳記比對。
共用標籤或組織的變更也可能更新聯絡人的版本。版本過期時會回傳 409，`details.updatedAt` 是目前的時間戳記。請保留草稿，重新用 GET 取得最新資料並比對。

合併聯絡人、組織或身分時，回應會包含 `keptId`、`mergedId` 和這次合併專屬的 `mergeId`。復原時，
請將被合併的 `mergedId` 放在 unmerge 路徑中，並在 JSON 本文送出當時取得的 `mergeId`。
伺服器比對 `mergeId` 時，若發現是另一次合併，即使是同一對紀錄，也會回傳 409 `conflict`，原因為 `stale_merge`。復原身分合併時，若 `baseUpdatedAt` 已過期，可能先收到 409 和 `details.updatedAt`。
用被合併的聯絡人或組織 ID 查詢詳情時，若仍有合併紀錄，回應會包含 `mergeId`。在待確認項目中合併重複聯絡人時，請讀取 `item.mergeId`。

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

聯絡人詳情與編輯資料包含雙語欄位 `familyName`（姓）與 `givenName`（名）。新增時（POST）省略的欄位預設為空白。編輯時（PUT）省略任一欄位，會保留該欄位的中英文內容。若要清空，請將該欄位設為 `{"local":"","latin":""}`。僅在單一文字版本的姓與名去除首尾空白後皆非空白，且經 NFKC 正規化與合併連續空白後符合 `name` 時才用於匯出（原文為「姓名」或「姓 名」，拉丁字母為「名 姓」、「姓 名」或「姓, 名」）。姓名未拆分時（含中英文並列），Google 聯絡人 CSV 會把全名放在 `First Name`，`Last Name` 留白。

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
| DELETE | `/api/people/:id` | owner | 刪除聯絡人，預設將名片保留為草稿，`deleteCards` 為真時一併刪除。回傳 200，`googleStopped` 表示有多少位其他聯絡人因此清除 Google 同步紀錄並停止傳送。 |
| POST | `/api/people/:id/identities/:roleId/merge` | write | 將同一人的另一個身分併入 `:roleId`。 |
| POST | `/api/people/:id/identities/:roleId/unmerge` | write | 用被合併的身分 ID 復原身分合併。 |
| POST | `/api/people/:id/merge` | write | 將 `mergedId` 指定的聯絡人併入這位聯絡人。 |
| POST | `/api/people/:id/unmerge` | write | 用被合併的聯絡人 ID 復原合併。 |
| POST | `/api/people/duplicates/scan` | write | 在背景掃描可能重複的聯絡人。 |
| GET | `/api/people/duplicates/scan` | read | 查詢最近一次掃描，或用查詢參數 `id` 指定掃描作業。 |
| POST | `/api/people/duplicates/scan/:id/cancel` | write | 取消重複聯絡人掃描。 |
| POST | `/api/followup/wording` | owner | 請已設定的 AI 供應商建議追蹤信的用字。 |
| POST | `/api/people/:id/tag-suggestions` | write | 請 AI 為一位聯絡人建議標籤，供擁有者確認。 |

**請求**

- `GET /api/people` 的篩選條件皆可省略。可用 `q`（去除頭尾空白後最多 200 個 Unicode 碼位）、`organizationId`、以逗號分隔的 `tagIds`（須全部符合，最多 50 個）或 `orgKinds`（最多 8 種[類型](../src/shared/vocab.ts)）。
- `q` 以空白分隔，每個不重複的詞都要符合，依條件匯出時也一樣。
- `any` 須符合每一組關鍵字，以逗號分隔各組（最多 8 組）。組內任一詞符合即可，請用垂直線（`%7C`）分隔，每組最多 8 個詞，每詞最多 80 個字元。
- `status`（active、archived）、`self`（exclude、include、only）、`followup`（any、due、scheduled）、`face`（any、with、without）及 `sort`（name、recent、added、last_contacted、followup）都預設為第一項。`added` 依建立時間由新到舊排列，同時建立時依姓名、ID 排列。`recent` 使用最後更新時間。
- 日期格式為 `YYYY-MM-DD`。已確認名片的收件日期（`receivedFrom` 到 `receivedTo`）和最後聯絡日期（`contactedFrom` 到 `contactedTo`）都包含起訖日。`notContactedSince` 會找出沒有聯絡日期或最後聯絡日期早於指定日期的聯絡人。
- 只有擁有者的 `GET /api/people/:id` 回應可能含 `introducerCounts` 和 `googleStoppedResourceName`。擁有者另可查看已停止傳送的聯絡人的 `googleSyncCleared`，同步紀錄已清除時為 true，一般停止傳送時為 false。`GET /api/self` 的 `person` 是使用中的個人檔案，沒有時回傳 `{"person":null}`。
- POST（201）和 PUT 都傳 `{edit, baseUpdatedAt}`，只有 POST 會使用 `clientKey?`。兩者都回傳聯絡人詳情。PUT 須送出[完整編輯內容](../src/shared/edit.ts)，未列出的資料列會被移除。
- `edit` 須含 `name:{local,latin}`、`reading`、`nickname`、`note`、`isSelf`、`lastContactedDate`、`nextFollowupDate`、`nextFollowupNote`、`avatarFaceId`、`identities`（最多 100 筆）、`contacts`（100 筆）和 `tags`。
- 透過 POST 或 PUT 儲存從清單選取的標籤時，請在 `edit.tags[i].selectedId` 填入標籤的 UUID，並一併送出選取時顯示的 `name` 和 `category`。兩者都相符時，伺服器才會連結該 ID。若標籤已重新命名、變更分類、合併或刪除，會回傳 409 `conflict`，不會儲存任何變更或建立標籤。`error.details` 包含 `reason: "selected_tag_changed"`、`tagId`、送出的 `name` 和 `stored`（目前的 `id`、`name` 和 `category`，若已不存在則為 `null`）。請確認變更或移除已不存在的標籤後再送出。手動輸入名稱時省略 `selectedId`，同一分類中優先採用名稱完全相同的標籤，其次採用正規化後相符且最早建立的標籤，找不到才建立。
- 儲存聯絡人、預覽或確認名片時，若標籤名稱只有符號或標點，伺服器會在檢查數量上限前回傳 400 `bad_request`。`error.details.issues` 中的路徑會指出欄位，例如 `edit.tags.0.name` 或 `draft.tags.0.name`。
- 若加入新標籤後會超過 200 個不同的標籤，即使同時移除其他標籤，POST 和 PUT 都會回傳 409 `conflict`，原因為 `tag_limit`。GET 會回傳所有標籤。還原後標籤已超過上限的聯絡人仍可透過 PUT 保留或移除標籤。
- 每個身分須含 `id`、`organizationId`、`organization`、`organizationKind`、`department`、`isPrimary`、`isCurrent`、`startDate`、`endDate`、`note`、`titles`（最多 50 筆）、`contacts`（100 筆）和 `cardIds`（500 筆）。
- 職稱傳 `{id, title, isCurrent}`。組織名稱、部門和職稱用 `{local, latin}`。新增資料列的 ID、未填的日期或大頭照 ID 傳 `null`，未用的文字或清單傳空字串或空陣列。
- 聯絡方式傳 `{id, kind, label, value, valueLatin, extension, isPrimary, status}`（active 或 retired）。標籤傳 `{name, category, source}`（user 或 ai）。
- 至少須填姓名、暱稱、組織或一筆聯絡方式。指定第二份個人檔案時會回傳 409 及 `details.personId`。
- `contacted` 可省略本文或傳 `{date?, followup?}`。日期省略或填 `null` 代表今天。只有 `followup:{date,note}` 與原提醒相符才會清除提醒（備註最多 2,000 個字元）。
- 封存與還原不需本文，會回傳聯絡人詳情。若還原後會有兩份使用中的個人檔案，則回傳 409（`multiple_self_profiles`）。
- DELETE 可省略本文或傳 `{deleteCards?}`（預設 `false`）。成功時一律回傳 200 和 JSON，例如影響兩位聯絡人時回傳 `{"googleStopped":2}`，沒有時回傳 `{"googleStopped":0}`。不計為取消合併而保留的連結副本。刪除時會清除標籤建議和公開背景資料查詢作業中的聯絡人識別碼，取消這位聯絡人尚未完成的請求，並捨棄刪除後才收到的回覆。已送給 AI 供應商的請求無法收回。
- 合併聯絡人傳 `{mergedId}`，復原傳 `{mergeId?}` 或省略本文。收到 409 且原因為 `later_person_merge` 或 `later_role_merge` 時，請先復原較晚的合併。
- 若復原合併後任一位聯絡人會超過編輯上限，`POST /api/people/:id/unmerge` 會撤銷這次操作的所有變更並回傳 400 `bad_request`。`error.details` 包含 `reason: "person_merge_limit"`、`operation: "undo"`、`field` 和 `limit`（例如 `roleContacts` 上限為 100，`titles` 上限為 50）。請先編輯合併後的聯絡人，騰出空間後再用相同的 `mergeId` 重試。
- 其他復原衝突包括 `not_merged`、`missing_merge` 和 `merge_mismatch`。Google 刪除作業也可能阻止復原（`google_delete_in_progress` 或 `google_delete_unconfirmed`）。
- 合併與復原身分時，除上述欄位外還須傳聯絡人的 `baseUpdatedAt`，不可留白。多傳欄位回傳 400，時間戳記過期回傳 409。
- 若復原身分合併會產生第 101 個身分，伺服器會撤銷這次操作的所有變更，回傳 400 `bad_request`，`error.details` 為 `{ "reason": "person_merge_limit", "operation": "undo", "field": "identities", "limit": 100 }`。請調整其他身分，保留合併後身分的內容和順序。重試時沿用原本的 `mergeId`，並將聯絡人最新的 `updatedAt` 填入 `baseUpdatedAt`。
- 回應除 ID 外還有 `updatedAt`、`organizationsDiffer` 和 `organizationMerge`。合併後超過編輯上限時回傳 400（`person_merge_limit` 或 `role_limit`）。
- 啟動或加入重複聯絡人掃描（202）或依 ID 取消都不需本文。GET 可帶 `id?`，省略時回傳最近一次掃描結果或 `null`。
- POST `/api/followup/wording` 只接受 JSON `{language, subject, message}`。語言為 `zh-TW` 或 `en`。去除頭尾空白後，主旨限 0–200 個 UTF-16 碼元，內容限 1–4,000 個，兩者都不可含 NUL。格式錯誤回傳 400 `bad_request`。跨網站請求與 API 權杖都會遭拒（403）。
- 伺服器依序檢查開關（未開啟回傳 409 `not_configured`，`details.reason` 為 `wording_off`）、供應商（未設定回傳 409 `not_configured`，`details.feature` 為 `followup_wording`）及每月額度（用完回傳 429 `quota_exceeded`）。瀏覽器以選填的 `X-AI-Destination` 標頭指定確認過的目的地，值為 `encodeURIComponent(JSON.stringify([provider, baseUrl]))`。若不符，會在預留額度前回傳 409 `conflict`，原因為 `destination_changed`。
- 只會將去除頭尾空白的文字和信件語言送給供應商，不查詢聯絡人、不附上署名或圖片，也不使用搜尋工具。用途為 `letter`，45 秒內最多重試一次，合計一次呼叫，只儲存用量紀錄。成功時只回傳 `{subject, message}`。若回覆不是有效的 JSON、缺少或多出欄位、型別錯誤、內容空白、含 NUL 或任一欄超長，回傳 502 `upstream_failed`，原因為 `malformed`。供應商的其他錯誤會回傳 502 `upstream_failed`、429 `rate_limited` 或 504 `upstream_timeout`。
- `tag-suggestions` 不需本文，回傳 `personId`、可為 `null` 的 `reviewItemId` 和 `tags`。已封存的聯絡人會回傳 409。標籤建議需設定 AI 供應商，否則回傳 409 `not_configured`。

## 名片

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/cards` | write | 以 multipart 表單上傳 `front`，可附上完整的 `draft` 草稿與已裁切的照片。 |
| GET | `/api/cards` | read | 依關鍵字、狀態或聯絡人分頁列出名片。 |
| GET | `/api/cards/:id/neighbours` | read | 依相同的關鍵字、狀態和聯絡人條件取得上一張與下一張名片的 ID。 |
| GET | `/api/cards/:id` | read | 取得名片影像、草稿、辨識結果、條碼內容、照片與可能相符的聯絡人。 |
| PUT | `/api/cards/:id/draft` | write | 儲存名片草稿。 |
| DELETE | `/api/cards/:id/draft` | owner | 依序採用匯入欄位、AI 辨識結果、QR 碼資料或空白草稿。加上 `?to=reading` 只採用已儲存的 AI 辨識結果（若無則回傳 409 `no_reading`）。兩者都不會傳送資料給 AI 服務。 |
| PUT | `/api/cards/:id/relationship` | write | 儲存收到名片的時間與場合等資訊。 |
| PUT | `/api/cards/:id/sides/:side` | owner | 透過 multipart 表單的 `image` 欄位新增或更換正面或背面影像。 |
| DELETE | `/api/cards/:id/sides/back` | owner | 移除名片背面影像。 |
| POST | `/api/cards/:id/sides/:side/adjust` | write | 調整名片單面的裁切範圍與旋轉角度。 |
| POST | `/api/cards/:id/sides/:side/undo-adjust` | owner | 復原名片單面上一次的外框調整。 |
| GET | `/api/cards/:id/sides/:side/enhanced` | read | 取得目前裁切圖經色階正規化及輕微銳化的影像。 |
| POST | `/api/cards/:id/reprocess` | write | 要求辨識名片。首次辨識已提供欄位資料的名片，或設定 `replaceDraft: true`，都需要擁有者的工作階段。 |
| POST | `/api/cards/readings/compare` | owner | 排入 1 至 6 張已儲存的名片，重新辨識以供比對。 |
| GET | `/api/cards/readings/compare/:comparisonId` | read | 依請求順序取得暫存差異及編輯版本。 |
| POST | `/api/cards/read-waiting` | write | 將略過辨識的名片排入佇列，也可重試辨識失敗的名片。 |
| GET | `/api/cards/:id/candidates` | read | 列出可能的名片持有人與各項比對依據。 |
| POST | `/api/cards/:id/preview` | read | 預覽確認名片後聯絡人資料的變化。 |
| POST | `/api/cards/:id/research` | owner | 將已確認名片的公開背景資料查詢排入佇列（202）。 |
| GET | `/api/cards/:id/research` | read | 列出已儲存的版本，最新的在前。 |
| POST | `/api/cards/:id/research/:researchId/accept` | owner | 將選取的資料與來源網址加到聯絡人備註。 |
| POST | `/api/cards/:id/confirm` | write | 確認名片並連結到新增或現有的聯絡人。 |
| POST | `/api/cards/:id/detach` | write | 將名片改回草稿。`removeAdded` 也可能移除僅由此名片建立的聯絡人。 |
| POST | `/api/cards/:id/archive` | write | 封存名片。 |
| POST | `/api/cards/:id/restore` | write | 還原已封存的名片。 |
| DELETE | `/api/cards/:id` | owner | 永久刪除名片。 |

**請求**

- 拍攝上傳用 multipart，傳 `front`、`back?`、`portrait?`（檔案不可為空）、`relationship?`（JSON 字串）及 `clientKey?`（去除頭尾空白後 8–100 個字元）。新名片回傳 201 及摘要。
- 僅限新增名片時，若伺服器收到的 `introducerPersonId` 格式正確但找不到對應的聯絡人，仍會儲存名片並保留 `introducerText`，將 `introducerPersonId` 設為 null，並在回應中加入 `introducerCleared: true`。ID 格式錯誤仍回傳 400。編輯認識經過時，若介紹人不存在或是名片持有人本人，也會回傳 400。
- 若已知欄位資料，可用 `draft` 傳送下述完整草稿的 JSON 字串。省略時沿用原有的自動辨識流程。系統會檢查[編輯欄位上限](../README.md#資料放在哪裡)，超過上限就拒絕建立名片，不會截短內容。
- 有 `draft` 時可另傳 `corners` JSON 字串，包含 `front`、`back` 或兩者。每面提供四個 `{x,y}` 點，順序不限。以依 EXIF 轉正後的原圖左上角為原點，座標為寬、高的比例，範圍為 0 到 1。輪廓須為凸四邊形，且在正規化後的原圖上至少涵蓋 400 平方像素。
- 選填的 `frontCropped` 和 `backCropped` 檔案須搭配 `draft` 與對應面的原圖。系統會正規化檔案、移除中繼資料，並用這些照片製作縮圖、讀取 QR 碼與偵測人臉。編輯輪廓時會顯示提供的四個角，未提供則顯示整張原圖。調整輪廓、旋轉或更換該面時會從原圖重新裁切。
- JSON 格式錯誤、欄位不明或重複、草稿或座標無效、缺少必要的搭配欄位，都會回傳 400 `bad_request` 並指出欄位名稱。提供背面輪廓時須附上 `back`。
- 附上草稿時，新名片尚未連結聯絡人，狀態為 `status: "draft"`、`hasImportDraft: true`、`draftSource: "import"`、`extractionStatus: "not_requested"`。系統會在本機處理照片並保留提供的欄位資料，處理完成後為 `ready`。可對照條碼內容與草稿。修改草稿後來源改為 `owner`，重設時若省略 `to`，就會還原為匯入時提供的欄位資料。
- 擁有者登入並對這張名片呼叫 `reprocess` 前，系統不會將這張名片送給 AI 辨識，修改照片和 `read-waiting` 都不會觸發 AI 辨識。首次要求辨識時使用權杖會收到 403。首次辨識即使設定 `replaceDraft: true` 也會保留草稿。之後修改照片可能會再次觸發辨識。確認名片後，另行要求查詢公開背景或建議標籤時，即使名片未經 AI 辨識，也可能傳送已儲存的聯絡人與身分資料。
- 只靠 QR 碼填寫草稿時，若 vCard 的單一 `FN` 混用多種文字，伺服器不會猜測如何拆成原文與拉丁字母姓名。重新上傳數位名片 PNG 時也可能遇到這種情況。若沒有可分辨的個別姓名，請核對 `codes[].text`，在確認前補齊草稿中的姓名。
- 每個純文字 QR 碼（`kind: "text"`）上限為 500 個 UTF-16 碼元，整理空白前計算。超過上限時，本機填寫草稿及每次送交 AI 辨識時都會略過整段文字，包括稍後才完成的辨識和重新比對。名片照片仍照常傳送，不會增加呼叫次數。此限制不適用於 vCard 或網址。
- 名片詳情的 `codes[].text` 保留完整原文。結構化 QR 碼超過辨識上限時，本機填寫草稿及傳送解碼資料給 AI 時都會略過整個碼。若合併原本合格的 QR 碼才會超限，結果只略過該碼，仍可使用辨識結果和其他 QR 碼。
- `extraction.omittedQrCodes` 的 `codeId` 對應 `codes[].id`。辨識尚未完成、略過或失敗時，本機核對結果列在名片最外層的 `omittedQrCodes`。重拍後仍可能保留上次辨識結果，請以目前的 QR 碼識別碼比對。比對完成後則列在 `items[].omittedQrCodes`。純文字的格式為 `{codeId, reason: "text_too_long", limit: 500}`，結構化資料為 `{codeId, reason: "field_too_long", field, limit}`。
- 整理後的欄位或清單超限時，整次 AI 辨識失敗，錯誤為 `upstream_failed`，詳情為 `{reason: "too_long", field, limit}`。`field` 指出文字欄位（以 UTF-16 碼元計算）、清單（以項目數計算）或整份草稿（`draftBytes`，以緊湊格式 UTF-8 JSON 的位元組數計算）。名片詳情會顯示 `extractionStatus: "failed"`，例如 `extractionError: "upstream_failed/too_long: name > 500"`。這次呼叫計入用量一次，不會自動重試，原有草稿、照片和 QR 碼都會保留。
- 可用 `DELETE /api/cards/:id/draft?to=reading` 將草稿換成最近一次完成的 AI 辨識結果（`draftSource: "ai"`），也可用 PUT 個別修改欄位。即使另一次辨識正在等待或執行中，仍可套用已完成的結果。若沒有已儲存的辨識結果，即使有 QR 碼資料也會回傳 409 `conflict`，`error.details.reason` 為 `no_reading`，不會更動任何資料。`to` 為空值、重複出現或值不符時回傳 400 `bad_request`。
- 省略 `to` 時，DELETE 會還原為匯入時提供的欄位資料。若未提供，依序採用辨識結果、QR 碼資料或空白草稿。兩種操作都限擁有者登入後對草稿狀態的名片使用，會取消先前允許待完成的辨識取代草稿的授權，並回傳名片詳情。兩者都不會傳送資料給 AI 服務，也不會產生費用。
- 名片詳情和 `preview` 會回傳 `cardBase`，代表已儲存的名片版本（64 個小寫十六進位字元）。網頁版將畫面上名片詳情的版本原樣放入每次 `preview` 和 `confirm` 的 JSON 本文，或放入兩種重設操作的查詢參數，例如 `DELETE /api/cards/:id/draft?to=reading&cardBase=<cardBase>`。編輯或選擇身分時請保留原版本值。送出的草稿和認識經過可以與已儲存的內容不同。聯絡人的 `baseUpdatedAt` 仍會另外檢查。
- 若提供 `cardBase`，名片識別碼、已儲存的草稿、認識經過、照片版本和已儲存的 AI 辨識結果都必須相符。預覽只檢查，不寫入。確認和重設會在寫入交易內再次檢查。版本不符會回傳 409 `conflict`，`error.details.cardChanged` 為 `true`，不儲存任何變更。請重新載入並核對後再試。格式錯誤（包括 JSON null）或重複傳入查詢參數會回傳 400。
- 舊版用戶端可在每次請求省略 `cardBase`。省略時，預覽回傳當時讀到的版本，無法察覺先前的修改。即使預覽時有提供，確認或重設時若省略，仍會略過名片版本比對，可能覆蓋其他裝置的修正。
- 用相同識別碼重送時，伺服器不比對影像，直接回傳原名片摘要（200）。名片已刪除時回傳 409，原因為 `capture_deleted`。
- 清單可依 `personId?` 和 `status?` 篩選（預設 `active`，包含所有未封存名片，另可選 `draft`、`confirmed`、`archived`）。可能相符的聯絡人列在 `items`。
- `GET /api/cards` 也接受選填的 `q`，去除頭尾空白後最多 200 個 Unicode 碼位，留白表示不依關鍵字篩選。用空白分隔多個詞，每個詞都要在同一張名片中出現。可搜尋姓名、組織、部門、職稱、聯絡方式與標示、其他印刷文字、備註、場合和介紹人文字，包含尚未連結聯絡人的草稿。比對時不分大小寫、全半形和繁簡中文。`%`、`_` 和 `\` 依字面比對。電話開頭的加號請編碼為 `%2B`。
- `neighbours` 沿用清單的 `q`、`status` 與 `personId` 篩選條件，不分頁。名片依 ID 由大到小排列（最新在前），回傳 `{previous, next}`，分別是前後最近且符合條件的名片 ID，該方向沒有名片時為 `null`。目前這張名片可以不符合條件，若不存在或已永久刪除則回傳 404 `not_found`。
- PUT `draft` 傳 `{draft, base?}`。[草稿](../src/shared/extraction.ts)包含 `person:{name,reading,nickname}`、`identities`、`sharedContacts`、`tags`、`uncertain` 和 `otherText`。
- 草稿中的身分須含 `organization`、`organizationKind`、`department`、`titles`、`contacts`、`isPrimary`，以及可為 `null` 的 `identityId`、`organizationId` 和 `historyDecision`。
- PUT `relationship` 在最外層傳下列欄位和 `base?`。請填 `receivedDate`（YYYY-MM-DD 或 null）、`occasion`（最多 500 個字元）、`introducerText`（200）、`introducerPersonId`（ID 或 null）和 `note`（4,000）。
- 兩種 PUT 都可將原草稿或原關係資料放入 `base`。省略會略過比對，填 `null` 會回傳 400。內容相同就不變更，內容不同且原值過期則回傳 409。成功時都回傳名片詳情。
- `:side` 可用 `front` 或 `back`。PUT 用 multipart 傳非空的 `image`。已封存名片須先還原才能修改影像。刪除背面前，請先解除背面已確認的人臉連結，以免收到 409。
- `adjust` 傳順時針角度 `rotation`（0、90、180 或 270 度）及 `quad`（填 null 保留原輪廓）。
- 重設時，傳入原圖從 (0,0) 到 (width,height) 的四個角，旋轉角度填 0。這算一次手動調整。
- 該面最近一次影像變更若為可復原的 `adjust_picture`，名片詳情會提供 `images[].undoAdjustmentId`。`undo-adjust` 不需本文，可加上 `?change=<undoAdjustmentId>`，避免復原到較新的調整。系統會還原原有的外框（含 null）、角度及裁切方式，排入處理佇列並回傳名片詳情。紀錄為 `undo_adjust_picture`，再次調整後才能再復原。
- 沒有可復原的調整（含舊版未記錄檔案識別碼的匯入裁切圖）會回傳 404 `not_found`。變更識別碼不符，或目前外框、角度、裁切方式與紀錄結果不同，回傳 409 `conflict`，`error.details.reason` 為 `picture_changed`。修改已封存的名片也會回傳 409。
- `enhanced` 回傳 JPEG，標頭為 `Cache-Control: private, no-store`，不儲存結果。即使帶入 `crop` 查詢參數來更新畫面，仍使用目前儲存的裁切圖。沒有裁切圖回傳 404，瀏覽器從同站不同來源或跨站請求時回傳 403。
- 要變更 `quad`，請以儲存影像的像素座標傳四個 `{x,y}` 點。伺服器從左上角順時針排序，輪廓須為凸四邊形且面積至少 400 平方像素。
- 只有草稿狀態的名片可編輯或重設草稿、重新處理或確認，否則回傳 409。一般拍攝的名片呼叫 `reprocess` 時，傳 `{}` 或 `{replaceDraft: false}` 可重新辨識並保留手動編輯的內容。要取代草稿，須以擁有者的工作階段傳送 `{replaceDraft: true, base}`。成功時回傳名片詳情。已編輯的草稿在成功取代或重設前會保持 `draftSource: "owner"`。再次要求辨識而未指定取代草稿，會取消先前的取代授權。
- 確認辨識後，名片只會傳送到對話框列出的目的地。建立時已提供欄位資料的名片，每次呼叫 `POST /api/cards/:id/reprocess` 都要附上畫面中 AI 設定的 `destination: {provider, baseUrl}`。使用預設網址時填 `null`。自訂 HTTP(S) 網址最多 2,048 個字元，不可含帳密、查詢參數或片段。請勿附上金鑰或模型。缺少目的地或目的地已變更時回傳 409 `conflict`，`error.details.reason` 為 `destination_changed`。請核對更新後的設定再確認。若傳送前發現目的地已變更，名片會回到 `not_requested`，自動重新辨識時也一樣。
- **所有名片**設定 `replaceDraft: true` 時，都須以 `base` 傳送畫面上顯示的完整 `draft`。省略或版本過期時回傳 409 `conflict`，`error.details.reason` 為 `draft_changed`，不會排入辨識佇列。請重新載入名片，核對後再試。建立時已提供欄位資料的名片，首次辨識一定會保留草稿。在影像處理、排隊等候或服務辨識期間儲存修正內容或重設草稿，都會取消取代授權。新的辨識結果仍可從 `extraction` 取得。若名片已先封存，重設會回傳 409。
- 建立、儲存或確認草稿時，以緊湊格式的 UTF-8 JSON 計算，整份上限為 4 MiB（4,194,304 位元組）。草稿文字長度以 Unicode 碼位計算。姓名、組織、部門、職稱每種文字各限 500，讀音、暱稱各 200，聯絡方式的標示 100，每種文字的值各 2,000，分機 20。最多 100 個身分，每個身分可有 50 個職稱、100 筆聯絡方式。共用聯絡方式最多 100 筆，標籤最多 200 個、不可空白且各限 60，其他印刷文字（`otherText`）最多 100 筆、各限 4,000，待確認欄位（`uncertain`）最多 100 筆、路徑限 200、原因限 4,000。連結的身分與組織識別碼使用 UUIDv7 或 `null`。超過上限會回傳 400 `bad_request` 並指出欄位。仍可開啟舊草稿，縮短內容時可用原稿作為 `base`。
- 隨草稿提供的 `relationship` 若含未知欄位，回傳 400 並指出該部分與欄位名稱。改用其他影像後，已確認的人臉會保留原縮圖，只有相同模型的人臉特徵達到高度相符門檻時，才會更新為新影像中的人臉。
- POST `readings/compare` 只接受 `{cardIds}`，包含 1 至 6 個不重複的 UUIDv7 識別碼。回傳 202 `{comparisonId}`。兩條路徑都拒絕瀏覽器跨站或同站不同來源的請求（403）。只有擁有者的工作階段能開始比對。GET 和名片詳情一樣接受讀取或寫入權杖。未登入回傳 401，權限不足回傳 403。
- 排入佇列前會檢查整批。輸入格式錯誤或缺正面影像回傳 400 `bad_request`，找不到名片或正面影像檔回傳 404 `not_found`。名片已封存、檢查時正面影像已換掉或尚未同意 AI 辨識回傳 409 `conflict`（未同意時原因為 `not_requested`）。匯入的名片必須已同意傳給目前的服務和網址，否則回傳 409 `conflict`，原因為 `destination_changed`。未選服務回傳 409 `not_configured`，原因為 `no_provider`。設定不完整時，`missing` 會指出缺少的金鑰、模型或端點。目的地格式錯誤回傳 400。
- 每月剩餘額度必須足夠整批使用（429 `quota_exceeded`，`which` 為 `calls` 或 `tokens`）。收到回答後才知道實際用量，事前會檢查每張是否至少還有一個詞元的額度。每次傳送前會再檢查額度、服務和網址。每張計為一次 `card_read`，傳送的影像和已解碼資料與一般辨識相同。
- GET 回傳 200 `{createdAt,items}`，依請求順序排列。每筆含 `cardId` 和 `status`（`queued`、`running`、`done`、`failed` 或 `stale`）。失敗時附上簡短的 `reason`，例如 `auth`、`upstream_timeout`、`quota_exceeded` 或 `destination_changed`。若為 `reason: "too_long"`，`details` 會列出 `{field, limit}`，沒有可套用的差異。收到 `card` 事件後可重新取得結果。名片已刪除、改連其他人、重新確認、封存、修改影像或撤回同意時，只回傳識別碼和 `stale`。刪除名片或聯絡人時會移除辨識結果，即使保留名片也一樣。比對結果自送出起 24 小時後到期，不列入原生備份。找不到或已到期回傳 404 `not_found`。
- 完成的項目包含 `uncertain` 和逐欄列出的 `differences`。每筆差異為 `{path,saved,read}`，缺值以空字串表示。路徑沿用草稿結構，例如 `person.name.local`、`identities[0].titles[1].latin`、`sharedContacts[0].value`。聯絡方式先依種類及正規化後的值配對，再比對同種類的其餘項目。新增項目排在原有項目之後。地址的兩種文字與分機分開比對。
- 仍有效的項目會提供目前的草稿作為 PUT 草稿的 `base`，或提供 PUT 聯絡人所需的 `personId`、`baseUpdatedAt` 以及依序列出的關聯身分 `identityIds`。已確認的名片以目前的聯絡人、關聯身分、現任職稱和使用中的聯絡方式為準。請透過原有編輯路徑套用選擇。比對本身不會變更已儲存的資料或影像。
- `read-waiting` 傳 `{includeFailed}`（布林值），回傳 `queued`（200）。只處理請求開始時已準備好且符合條件的草稿。每月剩餘額度必須足夠每張至少呼叫一次並使用一個詞元，否則回傳 429 `quota_exceeded`，整批都不會排入佇列。每次呼叫 AI 服務前仍會檢查額度。回傳的數量只計算新排入佇列的名片，略過期間已編輯、確認或排入佇列的草稿。中斷後可重試，將剩餘草稿排入佇列。
- 在同一個伺服器行程中，若已有 `read-waiting` 請求正在將名片排入佇列，對同一個資料庫再次提出請求會回傳 503 `busy`，並附上 `Retry-After: 3`。請至少等三秒再重試。重試時會重新選取當時符合條件的草稿。
- `read-waiting` 或 `readings/compare` 在排入佇列前因額度不足而拒絕多張名片時，`error.details` 除了 `which`（`calls` 或 `tokens`）、`limit`、`usage` 和 `resetsAt`，還會回傳 `selectedCards`（本次名片張數）。請減少張數或調高額度。每張一個詞元只是最低需求。
- [預覽](../src/shared/confirm.ts)傳 `{draft, personId, isSelf, autoLink}`。將 `autoLink` 設為 `true` 可依組織比對身分。請檢查預計套用的 `edit`、`changes` 和 `questions`。
- `confirm` 傳預覽回傳的 `draft`、`personId` 和 `baseUpdatedAt`，另加 `isSelf`、`relationship` 和 `faceIds`（限這張名片相關照片中的人臉，最多 50 個）。
- 若加入新標籤後會超過 200 個不同的標籤，`preview` 和 `confirm` 都會回傳 409 `conflict`，`error.details` 包含 `reason: "tag_limit"`、`limit: 200` 和 `atLimit: 1`，名片仍未確認。草稿沒有加入新標籤時，即使原有標籤已超過上限，仍可預覽和確認，並保留所有標籤。
- 新增聯絡人時，`personId` 與 `baseUpdatedAt` 填 null。既有聯絡人的時間戳記不可為 null（填 null 回傳 400，過期回傳 409）。
- 確認後回傳 `cardId`、`personId`、`created`、`identityIds` 和 `reviewItemIds`。再次確認會收到 409，內含 `details.personId`。
- `detach` 傳 `{removeAdded}`（布林值），回傳 `personId` 和 `personRemoved`。只有已確認的名片可解除連結，否則回傳 409。 若解除連結會一併移除聯絡人，而 Google 聯絡人作業仍在進行，則回傳 503 `busy`，且 `details.reason` 為 `google_busy`。
- 封存、還原、重設草稿及移除背面都不需本文，回傳更新後的詳情。刪除整張名片不需本文，回傳 204。

### 公開背景資料查詢

- 背景資料查詢須另行取得同意。擁有者用 GET `/api/settings/research` 取得 `{enabled}`（預設 false），用 PUT 傳入 `{enabled, base: {enabled}}`，在 `base` 放入原值。兩者都回傳已儲存的設定。PUT 成功後會發出 `system` 事件。沿用一般的 `base` 規則，衝突原因為 `research_changed`。關閉後停止新請求，保留已儲存的版本。
- POST `research` 不需主體，回傳 `{jobId}`。名片未確認、未連結聯絡人或已有工作排隊或執行時，回傳 409 `conflict`，原因為 `research_needs_confirmed_card` 或 `research_running`。未設定 AI、未開啟查詢（`research_off`）、選用 Gemini 或相容 OpenAI 的伺服器（`research_unsupported`）會收到 409 `not_configured`。用途 `research` 適用每月呼叫次數與 token 用量上限（429 `quota_exceeded`）。這五條路徑都拒絕跨網站請求（403）。
- 送出前會再次檢查同意設定、目的地與聯絡人資料。固定指示要求 Claude 或 OpenAI 查詢有來源的公開職涯資料並提醒可能同名的情況。只傳送 `query` 內的雙語姓名 `name`、組織 `organization` 和現任職稱陣列 `titles`，各值都有 `local` 和 `latin`。組織與職稱取自依儲存順序排列的第一個連結身分，未連結身分時留空。
- GET 回傳 `{items}`，這張名片有工作排隊或執行時另含 `running: true`。各版本的布林值 `sameContact` 只有在名片已確認，且追溯合併紀錄後查詢對象與目前連結的聯絡人相同時才是 true。各版本包含 `id`、`cardId`、每張名片遞增的 `version`、`provider`、`model`、`createdAt`、`query`（送出前遭阻擋為 null）、`status`、可為 null 的 `reason`、`findings`、`accepted`（null 或已採用的索引陣列）。儲存後發出 `card` 事件。狀態為 `done`、回覆中沒有附引用的資料時為 `empty`、失敗時為 `failed` 並附錯誤代碼或原因。暫停或遭截斷為 `incomplete`，查詢資料或目的地變更為 `research_changed`。每次查詢都保留舊版。原生備份包含各版本和同意設定。刪除名片或永久刪除聯絡人時一併移除查詢結果。
- 兩家服務引用的網址都須出現在同一次回覆中已完成的網頁搜尋結果裡。伺服器逐字比對原始網址，不去除空白或改寫網址，只接受不含帳號密碼的 HTTPS 連結。Claude 提供網頁搜尋結果，OpenAI 則在已完成的搜尋呼叫中提供 `action.sources`。失敗的搜尋不能當作來源。伺服器會排除無法核對的連結和沒有合格來源的段落。若有引用的資料全都找不到合格來源，該版本的狀態為 `failed`，原因為 `incomplete`。
- 每個版本最多 12 筆資料（`facts`）。每筆的 `text` 移除引用標記和前後空白後，最多 1,000 個 UTF-16 碼元（`fact`），另附 1–5 個網址不同的來源（`sources`）。各來源的 `url` 和 `title` 各以 2,048 個碼元為限。解析時各清單合計最多 512 個項目（`entries`），回覆文字合計最多 65,536 個碼元（`text`）。超過任一上限就拒絕整份回覆。GET 回傳 `status: "failed"`、`reason: "incomplete"` 和空的 `findings`，並用 `limit` 指出超過哪一項上限（`facts`、`fact`、`sources`、`url`、`title`、`entries` 或 `text`）。用量只計一次。
- `accepted` 記錄曾加入備註的資料。之後編輯或刪除備註裡的文字都會保留這份紀錄。重複採用不會復原已刪除的文字。你可以複製該筆資料和來源網址，再自行使用。
- POST `accept` 傳入 `{findings: [0, 2]}`（1–12 個從 0 起算的索引）。只將新選取的資料連同來源網址加到備註末端，依儲存的語言加上日期和標題，合為一段。成功回傳 `{personId, accepted}`（200）。索引無效或備註會超過 20,000 字（`research_note_full`）回傳 400。找不到這張名片的指定版本回傳 404。未完成或沒有資料（`research_not_done`）、`sameContact: false`（含已解除連結或未確認的名片，`research_changed`）或選取的資料都已採用（`research_accepted`）回傳 409 `conflict`。發生錯誤時不更動備註。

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

**請求**

- 上傳與人臉搜尋都用 multipart 傳非空的 `photo`。上傳回傳 `photo` 和 `suggestions`（201），搜尋回傳含候選人的 `faces`。
- `assign` 傳 `{personId}`，`reject` 傳 `{personIds}`（1–50 個）。兩者都回傳 204。排除已確認的聯絡人會收到 409，請先解除連結。
- `unassign` 可省略本文或傳 `{}`（204）。傳 `{rejectPersonId}` 可同時排除該人選並取得 `faceId` 和 `candidates`（200）。連結對象已變更時回傳 409。
- PUT `avatar` 傳 `{faceId}`，須為已確認屬於該聯絡人的人臉。傳 `{"faceId":null}` 可恢復自動選取（204）。
- 刪除照片或重新掃描後未找到的人臉不需本文（204）。搜尋人臉及移除未找到的人臉前需先載入模型，否則回傳 409 `not_configured`。
- 取得檔案時，`:sha` 須為 64 個小寫十六進位字元。將含引號的 `ETag` 填入 `If-None-Match`，相符時回傳 304。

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

**請求**

- 清單可帶 `q?`（去除頭尾空白後最多 200 個 Unicode 碼位）、`kind?` 和 `sort?`（預設 `people`，另可選 `name`、`recent`）。
- POST（201）及 PUT 回傳詳情。請傳 `name:{local,latin}`（各最多 500 個字元，至少一個不可空白）、[`kind`](../src/shared/vocab.ts)、`website`（500）、`note`（4,000）及 `baseUpdatedAt`。
- 新增時用 `baseUpdatedAt: null`。PUT 會比對原 `updatedAt`，明確填 null 可略過比對。省略欄位回傳 400。版本過期回傳 409 及 `details.updatedAt`，名稱重複回傳 409 及 `details.organizationId`。
- 合併傳 `{mergedId}`。復原傳 `{mergeId?}` 或省略本文。收到 409 且原因為 `organization_merged_again` 時，請先復原較晚的合併。
- 復原也可能因紀錄不全（`missing_merge`、`organization_assignments_unknown`）、身分歸屬改變（`organization_role_changed`）或會失去組織名稱（`organization_name_required`）而回傳 409。
- DELETE 不需本文（204）。仍有關聯身分或合併紀錄時回傳 409。

## 標籤

呼叫 `PUT /api/tags/:id` 時，請送出新的 `name` 和 `category`，並將先前從 `GET /api/tags` 讀到的名稱與分類放在 `base`，
例如 `{"name":"Optics","category":"industry","base":{"name":"Lens","category":"custom"}}`。
`base` 缺漏或格式錯誤時會回傳 400 `bad_request`。除非填 `null`，否則 `base` 須包含字串 `name` 和有效的 `category`。
兩個值都須與儲存值完全相符，否則伺服器會回傳 409 `conflict`，不寫入任何變更。
`error.details.reason` 為 `tag_changed`，`error.details.stored` 包含目前的 `id`、`name` 和 `category`。
請先與草稿比對，再用回傳的名稱與分類作為 `base` 重試。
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

**請求**

- POST（201）及 PUT 傳 `name`（去除頭尾空白後 1–60 個字元）及 `category`（industry、function、region、expertise、relationship 或 custom）。PUT 還須傳 `base`。同分類中名稱重複時回傳 409 及 `details.tagId`。
- 合併傳 `{mergedId}`，回傳保留的標籤。刪除標籤不需本文（204）。
- `bulk` 傳 `personIds`（1–500 個）、`tag:{name,category}` 和 `action`（`add` 或 `remove`）。回應含 `tag` 和受影響的 ID 清單 `changed`。指定已被合併的聯絡人會回傳 409。
- 加入標籤時，只要有一位聯絡人的標籤會超過 200 個，整筆請求就會失敗並回傳 409 `conflict`。`error.details` 包含 `reason: "tag_limit"`、`limit`（200）和 `atLimit`（會超過上限的聯絡人人數，每人只算一次）。已經有該標籤的聯絡人不計入。達到上限後仍可移除標籤。
- POST `suggestions` 傳 `{personIds}`（1–200 個），回傳 `queued`、`alreadyQueued` 和 `skipped`（200）。未設定 AI 時回傳 409 `not_configured`。
- GET `suggestions` 回傳 `waiting` 和 `failedCount`（最近一次請求失敗的使用中聯絡人數）。`failed` 依請求時間由新到舊列出最多 50 筆這類錯誤。DELETE `suggestions/failed` 不需本文，回傳 `cleared`。

## 待確認

只有擁有者的工作階段可列出或回答 `google_update`、`google_conflict`、`google_deleted`、`google_merged` 問題。
使用任一種權杖時，伺服器會在分頁前排除這些問題，即使指定 Google 類型或查詢已處理的問題也一樣。
權杖無法取得 Google 資源名稱或 Google 端的欄位值。待確認清單、總覽與 MCP 的統計仍包含 Google 問題。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/review` | read | 依狀態或類型列出待確認的問題與相關資料。 |
| POST | `/api/review/:id/answer` | write | 回答待確認的問題。只有擁有者可回答 Google 問題。 |

**請求**

- 清單可帶 `status?`（預設 `open`，另可選 `resolved`、`dismissed`）及 `kind?`（任一[問題類型](../src/shared/vocab.ts)，或用 `google` 查詢全部五種 Google 問題）。
- 每個[回答](../src/shared/review-answer.ts)都須傳 `action`，回應含 `item` 和可為 `null` 的 `personId`。伺服器取得寫入鎖後會重新核對問題。若問題已變更或已回答而收到 409，請重新載入。
- 非 Google 問題都可用 `dismiss`。名片重複時可略過或確認名片。`duplicate_role` 可略過或呼叫身分合併端點。
- 重複聯絡人配對的 `merge` 須傳 `keepPersonId`，新合併會回傳 `keptId`、`mergedId` 和 `item.mergeId`。`different` 和 `dismiss` 都會保留兩筆獨立紀錄。
- `field_uncertain` 用 `checked`。`face_match` 用 `assign_face` 搭配 `personId`，或用 `reject_face` 排除所有候選人。
- `tag_suggestion` 用 `accept_tags` 搭配 `tags`（限建議的 `{name, category}`，最多 50 組）。`title_history` 用同名動作，另傳 `decision`（`card_is_newer`、`card_is_older` 或 `keep_all`）。
- 若 `accept_tags` 會讓標籤超過 200 個，伺服器會回傳 409 `conflict`，原因為 `tag_limit`。這次不會加入任何標籤，問題仍待確認。
- Google 問題以類型名稱作為 `action`。`google_conflict` 須傳 `etag`、`hash` 和 `decision`（`send_mine`、`keep_google`、`take_google` 或 `later`）。
- `google_merged` 須傳 `hash` 和 `decision`（`delete`、`keep` 或 `later`）。

每個待確認項目（包括回答後回傳的 `item`）最外層都有 `revision`。這是伺服器依儲存的問題產生的版本字串，客戶端無須解析。重新整理時若問題相同，版本也不變。
回答 `checked`、`assign_face`、`reject_face`、`accept_tags`、`title_history` 或略過非配對問題（`dismiss`）時，請在請求中原樣帶入畫面上該項目的 `revision`。重複聯絡人配對和 Google 問題各自沿用原有的核對方式。
若問題已不存在，或伺服器取得寫入鎖後發現版本不同，會回傳 409 `conflict`，`error.details.reason` 為 `review_changed`。請重新呼叫 `GET /api/review`，讓擁有者再次確認。

尚未回答的 `title_history` 問題，其 `revision` 也涵蓋最新的比對內容。列出問題時和取得寫入鎖後，伺服器都會將名片上對應的資料與目前的組織、部門及職稱比對。畫面也會顯示這張名片的收件日期，以及同一身分連結的其他名片中最近的收件日期。若比對內容已變更，伺服器會拒絕回答，回傳相同的 409，不寫入任何資料。重新載入一次即可看到最新的比對內容和版本。

帶入 `revision` 時，`card_is_newer` 會將 `notOnCard` 列出的職稱改為過去職稱，且只有在比對結果列出部門差異時才會採用名片上的部門。`card_is_older` 會將 `added` 列出的職稱改為過去職稱。兩邊的項目只要 `id` 是空字串，就僅供參考，回答後仍維持原狀。`keep_all` 不會變更聯絡人資料。結案的問題會保留回答時看到的比對內容。

若聯絡人、身分或該身分與這張名片的連結已移除，清單會顯示原先儲存的問題。回答時，伺服器會將問題標為已略過，不會修改聯絡人。帶入 `revision` 時會回傳 409 `review_changed`。省略 `revision` 時會回傳已略過的項目，移除名片連結的情況也一樣。

其他情況下，省略 `revision` 時沿用原有行為，只核對處理請求期間問題是否有變更。若找不到問題，會回傳 404 `not_found`。職稱問題會依儲存的比對內容套用回答。較晚送達的 `card_is_newer` 可能覆蓋後來修改的部門，也可能將改名後仍沿用原 ID 的職稱改為過去職稱。

回答 `scope: "pair"` 的 `duplicate_person` 問題時，請在 `merge`、`different` 或 `dismiss` 的 `personIds` 欄位傳送 `payload.personIds` 中的兩個聯絡人 ID，順序不限。
伺服器會先查出合併後保留的聯絡人，再核對兩個 ID，從舊版備份還原的問題也一樣。若配對的聯絡人已變更，伺服器會回傳 409 `conflict`，不會變更任何資料。請重新呼叫 `GET /api/review` 查看目前的配對。
只有配對問題可傳 `personIds`。省略時會套用到目前的配對。若省略此欄位的合併請求與另一個請求同時合併同一對聯絡人且選擇保留同一人，可能回傳已保留的聯絡人，不會另發 `mergeId`。

回答 `google_update` 時，請傳送問題的 `etag`、`hash` 和 `decision`（`take_google`、`keep_mine` 或 `later`）。
`send_mine` 和 `keep_mine` 在核對標籤後、傳送更新前，會再次確認聯絡人、連結和待確認項目。若有變更，會回傳 409 `conflict`，不會傳送這次更新。請重新載入「待確認」。

永久刪除聯絡人時，若其他連結可能含有該聯絡人的資料，系統會清除這些連結的同步紀錄並停止傳送。這也包含合併期間曾傳送、之後又復原合併的連結。若舊版連結未記錄可能包含哪些人的資料，或這份清單已標記為不完整，即使後來更新成功、Google 拒絕更新，或你接受了 Google 的變更，永久刪除任何聯絡人仍會讓這類連結停止傳送，並清除相關的「待確認」預覽。系統會關閉這些連結尚待確認的聯絡人問題。Google 中原本的聯絡人和資料維持原狀。
同步紀錄已清除時，恢復傳送會直接回傳 `new`，不會讀取 Google。確認後會移除本機連結，下次傳送時會在 Google 新增一筆聯絡人。若不再需要原本的聯絡人，可到 Google 聯絡人自行刪除。

回答 `action: "google_deleted"` 時，請傳送 `decision`（`stop` 或 `recreate`）與問題卡片上的 `resourceName`。
若卡片含有 `mergedWith`，請在該物件中一併傳送其 `personId` 與 `resourceName`；否則不要傳送 `mergedWith`。
內容不一致時會回傳 409，須重新查看待確認問題。

## 搜尋

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/search/ask` | write | 用 AI 將問題轉成篩選條件並回傳相符的聯絡人。 |

**請求**

- `ask` 傳 `question`（去除頭尾空白後 1–500 個 UTF-16 碼元）和 `limit?`（1–200，預設 50），回傳 `query`、`understood`、`fallback` 及 `people`。
- AI 未辨識出搜尋意圖也找不到能縮小範圍的條件時，`fallback` 為 true，會將完整問題當作 `q`。超過 200 個 UTF-16 碼元時，伺服器會請你縮短問題（400 `bad_request`，原因 `ask_fallback_length`）。未設定供應商時回傳 409 `not_configured`。
- AI 提供的任一關鍵字超過 60 個 UTF-16 碼元（`ask_word_length`）、同一組有超過 8 種不同寫法（`ask_alternatives`）、關鍵字超過 8 組（`ask_groups`）、篩選標籤超過 50 個（`ask_tags`），或摘要超過 300 個碼元（`ask_summary_length`），就會拒絕整份解讀（502 `upstream_failed`）。先整理空白，並略過空白或範圍過廣的關鍵字。
- 這兩類超限錯誤都會在 `details.reason` 指出原因，並在 `details.limit` 提供上限數值。此時已呼叫 AI，但未搜尋聯絡人。

## 總覽

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/dashboard` | read | 取得統計數字、聯絡提醒、近期聯絡人、名片草稿與待確認件數。 |

**請求**

- GET 不需參數。回應含 `today`、`counts`、`review`、`followups`、`recentPeople`、`drafts`、`self`、`aiConfigured` 和 `faceState`。

## 匯入

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/import/preview` | write | 以 multipart 表單的 `file` 欄位上傳 vCard 或 CSV，預覽聯絡人、可能重複的對象與 `fileSha256`。 |
| POST | `/api/import/apply` | write | 重新上傳檔案，附上 `fileSha256` 與 JSON 格式的 `decisions`，以新增、略過或合併聯絡人。 |
| POST | `/api/import/report` | write | 以 JSON 陣列傳入最多 500 筆已儲存的匯入結果。依原順序回傳陣列，將已不存在的聯絡人標為已刪除。伺服器不儲存這份陣列。 |

**請求**

- 預覽與套用都用 multipart 傳非空的 `file`，可另傳 `encoding`（`utf-8`、`big5`、`gb18030`、`shift_jis`、`euc-kr`、`utf-16le`、`utf-16be`）。聯絡人超過 20,000 位時，預覽會回傳 413。
- 未指定編碼時，伺服器先檢查位元組順序記號，再嘗試 UTF-8，失敗時改用 Big5。預覽回傳 `encoding`、`format`、`unmappedColumns`、`contacts` 和 `fileSha256`。
- 每位聯絡人的 `summary.tags` 依來源順序列出標籤名稱，`summary.roles` 中的每個身分都有雙語部門欄位 `department`，內含 `local` 和 `latin`。舊版本儲存的 Google 預覽可能沒有這兩個欄位。
- 套用時請原樣傳回 `fileSha256`，並使用相同的檔案和編碼。若與預覽不符，即使聯絡人超過 20,000 位，也會回傳 409。上傳大小仍有限制。請將最多 20,000 筆決定的陣列轉成 JSON 字串填入 `decisions`。
- 每筆決定須有不重複的正整數 `position` 和 `action`（`skip`、`new` 或 `merge`）。未指定的項次會略過。合併須加上 `personId`。
- `new` 和 `merge` 可另傳 `organizationIds?`，按預覽中的身分順序排列（最多 100 個 ID，填 `null` 表示依名稱比對）。報告含 `created`、`merged`、`skipped`、`failed` 和選填的 `notices`。
- 檔案與 Google 匯入報告的 `created` 和 `merged` 列出 `{position, personId}`。永久刪除後該筆改為 `{position, personId: null, reason: "deleted"}`，項次、順序與筆數不變。檔案匯入直接回傳報告，可用 `/api/import/report` 重新核對。若合併對象已刪除，該筆匯入失敗。

### 預覽名片快手備份

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/import/wallet/preview` | write | 回傳目前的預覽，沒有預覽或已過期時回傳 JSON `null`。 |
| POST | `/api/import/wallet/preview` | write | 以 multipart 表單的 `file` 欄位上傳一個副檔名為 .zip 或 .json 的檔案，暫存後回傳第一頁。 |
| GET | `/api/import/wallet/:token/rows` | write | 傳入 `digest`，可選填 `cursor` 和篩選條件（`only=undecided` 或 `only=unsaved` 搭配 `run`），每頁最多讀取 100 筆。 |
| GET | `/api/import/wallet/:token/rows/:position/picture` | write | 傳入 `digest` 取得已移除中繼資料、最長邊不超過 480 像素的 WebP 縮圖。 |
| POST | `/api/import/wallet/:token/apply` | write | 傳入 `digest`、匯入決定及檢視時的匯入次數，開始匯入（202，回傳狀態）。 |
| GET | `/api/import/wallet/:token/apply` | write | 傳入 `digest` 讀取進度與結果（200）。加上 `run` 和 `cursor` 可分頁讀取失敗紀錄。 |
| DELETE | `/api/import/wallet/:token/apply` | write | 傳入 `digest`，在處理完目前這筆後停止並回傳狀態（200，可重複呼叫）。 |
| DELETE | `/api/import/wallet/:token` | write | 傳入 `digest` 取消預覽並移除暫存檔（204）。 |

- 以 GET 讀取預覽會重新計算閒置期限，回傳原本的權杖、摘要與檔案資訊，並重新讀取第一頁，匯入中也可以使用。
- 預覽在本機執行，不使用 AI、不對外查詢，也不變更名片或聯絡人。每一卷可單獨預覽。ZIP 以 `data.json` 為準，忽略 vCard 和縮圖。
- 回應包含隨機產生的 `token`、檔案的 SHA-256 摘要 `digest`、`summary`、各分類的名片數 `categories`、未知欄位的出現次數 `notImported`、略過的檔案數 `ignoredCount`、最多 100 個略過的檔名 `ignored`、`rows` 和 `nextCursor`（最後一頁為 null）。每次帶有權杖的請求都要在查詢參數傳入摘要。用回傳的游標讀下一頁，圖片項次從 1 開始。含預覽資料的回應都設定 `Cache-Control: no-store`。
- 每筆包含草稿、備註、分類名稱、建立日期、圖片有無與角點比例、候選聯絡人、檔案內可能重複的項次、超限欄位的長度、`identity` 和 `content` 摘要，以及 `status`（`new`、`alreadyHere`、`deleted`）。兩個摘要都是不加金鑰的 SHA-256，在每個安裝上相同，因此還原備份後仍認得匯入過的項目。`identity` 取自建立時間與正面圖片（缺少其中之一時以欄位代替圖片），`content` 涵蓋欄位與兩張圖片。已存在的名片以 `contentMatch` 表示內容相同（`same`）、不同（`different`）或未儲存來源摘要而無法判斷（`unknown`）。`contactOnly` 只能匯入為聯絡人或略過。摘要列出未匯入的郵件草稿數及曾增強的圖片數，不套用原應用程式的增強濾鏡。
- POST 預設不填收到日期、不加標籤。查詢參數設 `useCreationDate=1` 可用安裝環境時區換算的建立日期。可重複傳入 `category` 選取分類名稱，或設 `allCategories=1` 將所有分類列為自訂標籤建議。若 `requiresNoteChoice` 為真，請指定 `longNotes=omitBackground` 省略背景資料，或以 `longNotes=skip` 略過，再次預覽。僅影響備註超限的項目，沒有預設選項，也不會截斷內容。
- 設定 `only=undecided` 時，只依檔案順序傳回 `suggested` 為 `undecided` 的資料列。設定 `only=unsaved&run=1` 時，只傳回第一次匯入失敗且未儲存的紀錄，並重新比對聯絡人。`cursor` 從 0 開始計算篩選後的筆數，`position` 仍是原始檔案的項次。下一頁請沿用相同的篩選條件並傳入 `nextCursor`。切換篩選條件時從頭讀取。`summary` 一律統計全檔，包含需要你決定的筆數 `summary.undecided`。其他 `only` 值或重複指定會回傳 400 `bad_request`（`wallet_cursor`）。
- POST 和每次讀取資料列的 GET 都會回傳最新的全檔 `summary`。伺服器在同一份唯讀快照中，為當頁及全檔沒有圖片的資料列比對使用中的聯絡人，查詢目前的姓名、主要身分與比對原因，並為全檔查詢拍攝識別碼、名片 ID 和建立紀錄。檔案內可能重複的資料可在其他頁。永久刪除後，聯絡人不再出現在後續比對結果中，保留拍攝識別碼的名片標示為 `deleted`，`cardId` 和 `contentMatch` 都是 null。暫存不保留資料庫比對結果。縮圖一律取自上傳檔案。
- 新檔案和第一頁回應準備好前，原本的權杖、摘要和檔案仍可使用。切換前失敗或取消，只會移除新檔案。已開始讀取的圖片可在切換後讀完。DELETE、閒置 60 分鐘或重新啟動會清除預覽。所有路由都需要擁有者工作階段或可寫入的權杖（唯讀權杖回傳 403）。
- multipart 請求不可超過 700 MiB 和 `MYNETWORK_MAX_RESTORE_MB` 中較小的上限（413）。ZIP 最多 20,010 個項目，檔名合計最多 8 MiB，解壓縮後含解碼的內嵌圖片合計最多 1 GiB，整體壓縮比最多 100 倍。UTF-8 JSON 最多 64 MiB、5,000 張名片和 1,000,000 個結構符號（字串外的左中括號、左大括號和逗號）。各卡片的分類字串分割後、去除空白前，非空片段合計最多 1,000,000 個。每張 JPEG、PNG 或 WebP 均不可超過 `MYNETWORK_MAX_UPLOAD_MB` 和 8,000 萬像素。
- 無法匯入的資料列會有 `canImport: false` 和 `reason`，並計入 `summary.blocked` 一次。原因為 `wallet_empty_contact`（沒有圖片，整理後也沒有姓名、組織或聯絡方式）、`wallet_corners`（裁切角點無效）、`wallet_tag_name`（選取的分類沒有可搜尋的文字，例如 `---`）或 `wallet_field_limit`（`problems` 列出欄位、原因、實際長度或項目數與上限）。若標籤名稱無效，`problems` 會逐一列出 `field`、`reason` 和分類名稱 `name`。請取消勾選該分類後重新預覽。其他資料列仍可使用。
- `warnings` 每一項都有 `reason`。`wallet_date` 表示換算後的當地日期未通過驗證，保留原始時間，兩個日期欄位都為 null，仍可匯入。`wallet_orientation` 表示使用整張原圖，`wallet_cropped_only` 表示只有裁切圖，`wallet_long_note` 列出套用選項前的完整備註長度與上限。組合出的姓名在 `draft.uncertain` 標示 `@wallet_name_order`，無法確定位置的部分會加上標示，保留在來源備註。

預覽失敗時，`error.details.reason` 會說明原因。上限使用 `limit`（上傳位元組數用 `maxBytes`），有實際總量時以 `size` 或 `count` 表示。

- 400 包含 `wallet_options`、`wallet_cursor`、`wallet_position` 或 `wallet_cancelled`。表單錯誤為 `wallet_form_boundary`、`wallet_form_missing`（無本文）、`wallet_form_disposition`、`wallet_form_headers`、`wallet_form_multiple`、`wallet_form_body` 或 `wallet_form_incomplete`（檔案欄位缺漏或不完整）。
- 400 包含其他應用程式（`wallet_app`）、版本高於 4（`wallet_version`）、UTF-8 或格式有誤（`wallet_shape`），或同一個 JSON 物件有重複欄位名稱，即使值相同也會拒絕（`wallet_duplicate_member`）。找不到指定圖片為 `wallet_reference`，圖片摘要變更為 `wallet_picture_changed`。
- 400 包含內容超限（`wallet_cards`、`wallet_json_size`、`wallet_structure`、`wallet_categories`、`wallet_picture_size`、`wallet_expanded`）或 ZIP 超限（`wallet_zip_entries`、`wallet_zip_names`、`wallet_zip_expanded`、`wallet_zip_ratio`）。
- 400 包含 ZIP 無法讀取（`wallet_zip_damaged`）、找不到資料檔或有多份（`wallet_zip_manifest`）、資料夾不一致（`wallet_zip_folder`）、不安全的路徑或連結（`wallet_zip_path`）、重複或不支援的項目（`wallet_zip_entry`）、標頭不一致（`wallet_zip_header`）、校驗碼或大小不符（`wallet_zip_checksum`）或壓縮大小合計有誤（`wallet_zip_compressed`）。
- 404 表示找不到預覽、已過期、權杖或摘要不符（`wallet_missing`），或沒有圖片（`wallet_no_picture`）。另一份檔案上傳中或清理中回傳 409（`wallet_busy`）。上傳超限回傳 413（`wallet_upload_size`）。未用多部分表單（`wallet_multipart`）、副檔名不符（`wallet_extension`）、圖片無法讀取、格式不支援或像素超限（`wallet_image`）回傳 415。同時讀取超過四張圖片回傳 429（`wallet_readers`）。

#### 匯入預覽的資料

三種請求都要帶 `?digest=…`，並使用擁有者工作階段或寫入權杖。唯讀權杖會收到 403。
以下範例將第 2 筆留在「名片」、略過第 3 筆，其他資料依當下的建議處理。

```json
{"expectedRun":0,"rest":"suggested","decisions":[{"position":2,"action":"draft"},{"position":3,"action":"skip"}]}
```

- 一般匯入請將檢視時的 `run` 填入 `expectedRun`（非負安全整數）。新預覽從 0 開始。為相容舊版用戶端，兩個次數欄位都省略時視為 0，因此同一份預覽只能這樣開始一次。之後每次匯入前，先用 GET 存取同一個 apply 網址讀取狀態，重新檢視資料，再帶入該次數。例如要刻意另建聯絡人，可傳入 `{"expectedRun":1,"rest":"skip","decisions":[{"position":2,"action":"new"}]}`。若只重試未儲存的紀錄，請依下方說明以 `retryRun` 取代 `expectedRun`。同時傳入兩個次數欄位或數值有誤時，會回傳 400 `wallet_request`。
- 若目前並未在匯入且次數不符，會回傳 409 `wallet_run`，不會匯入資料或取代結果。若未收到開始匯入的回應，請用 GET 存取同一個 apply 網址，查看進度或結果。網頁在未收到回應或次數不符時會自動查詢。若次數已變更，網頁會清除舊決定，顯示最新進度或結果。請重新檢視資料後再做決定。請勿將新次數套用到舊決定。若仍無法確認請求是否成功，再次送出時請保留原來的次數。
- `rest` 和 `decisions` 都必填。用 `rest: "skip"` 略過所有未列出的資料。每項決定都要有從 1 開始、不重複的 `position` 及 `action`。兩種資料都可選 `skip` 或明確指定 `new`（即使可能相符也另建聯絡人）。有圖片時，`new` 會先儲存草稿，再於同一筆交易中確認名片、新增聯絡人並儲存成對的姓氏和名字，將不確定的欄位列入待確認事項。`draft` 則保留名片與欄位，等你確認。匯入不會將名片連到現有聯絡人、不會更新現有名片（即使 `contentMatch` 為 `different`），也不會請 AI 辨識。
- 沒有圖片時，`new` 只新增聯絡人。只有這類資料可以用 `merge`，且必須指定 `personId`。這兩種操作都可依身分順序傳入 `organizationIds`（最多 100 個 UUIDv7 識別碼，null 表示依名稱比對）。和一般聯絡人匯入一樣，合併只加入聯絡人還沒有的備註行，重複合併不會再加一次。合併後的資料必須符合編輯上限。沒有圖片的紀錄沒有拍攝識別碼，日後只能靠一般聯絡人比對辨認。
- 預覽每筆的 `suggested` 是當下的建議。若 `duplicatePosition` 指向前面的資料，也算可能相符。匯入採用 `rest: "suggested"` 時，依檔案順序逐筆重新比對當時有效的聯絡人，包含前面剛儲存的資料。沒有相符時用 `new`。可能相符時，有圖片就用 `draft`，沒有圖片就列為 `undecided`，不寫入資料。請重新檢視，帶入檢視時的 `expectedRun`、明確指定決定，並設 `rest: "skip"`。整理後缺少姓名、組織和聯絡方式的名片只能存為草稿。無法匯入、長備註選擇略過、已存在或已刪除的資料，建議值為 null，無論指定什麼都會略過。名片備註上限 4,000 字，聯絡人備註上限 20,000 字。
- 寫入前會先檢查整份請求。400 回傳 `error.details.reason`，個別決定有誤時另附 `position`（無法取得時為 null）。原因有 `wallet_request`（JSON、rest 或決定陣列有誤）、`wallet_decisions`（超過 5,000 筆）、`wallet_decision`（格式、操作、正整數列號、UUIDv7 識別碼或組織清單有誤，或未指定合併對象）、`wallet_decision_position`（超出檔案範圍或重複）、`wallet_contact_draft`、`wallet_card_merge`、`wallet_card_organizations`、`wallet_empty_card`（缺少可辨識資料卻指定新增）。找不到預覽或權杖、摘要不符時回傳 404 `wallet_missing`。409 包含尚未選擇長備註處理方式（`wallet_note_choice`）、正在更換預覽或關閉伺服器（`wallet_busy`）、匯入中又要求開始匯入、上傳替代檔案或刪除預覽（`wallet_applying`）。
- 狀態包含 `state`（`idle`、`running`、`cancelling`、`done` 或 `cancelled`）、`total`、`processed` 及 `counts`。計數包含 `cardsWithContact`、`cardsWaiting`、`contactsCreated`、`contactsMerged`、`undecided`、`failed`，以及按原因分類的 `skipped`（`decision`、`already_here`、`deleted`、`blocked`、`long_note`）。三份清單預設各列前 200 筆，計數仍包含全部。各筆都有原始項次 `position`。`waiting` 另附 `cardId`，`undecided` 只有項次。
- 每筆 `failed` 都會列出不含私人內容的 `reason`、固定的 `message` 及最後完成的步驟 `step`。`unsaved` 表示未儲存，沒有連結。`draft` 表示確認失敗，未建立聯絡人。請用 `cardId` 開啟已儲存的名片草稿完成確認。儲存姓氏和名字失敗時也會保留草稿。舊版報告中的 `confirmed` 會附上 `cardId`，表示已建立聯絡人但未能分別儲存姓氏和名字，請對照名片備註補上。圖片內容變更時會列為 `wallet_picture_changed`。單筆失敗仍會繼續匯入後面的資料。刪除聯絡人不會改變計數。若合併對象已刪除，該筆匯入失敗。
- 狀態另含 `run`（同一份預覽尚未匯入時為 0，之後依序為 1、2……）、`unsaved`（失敗且未儲存的總筆數）、`failureOffset` 及 `nextFailureCursor`（末頁為 null）。記憶體保留所有失敗紀錄，最多為檔案上限 5,000 筆。讀取下 200 筆時，請用 GET 存取同一個 apply 網址，帶入回傳的次數和游標，例如 `&run=1&cursor=200`。只有 `failed` 清單會分頁。游標依失敗筆數計算，範圍為 0 到失敗總筆數。分頁參數缺漏、重複、格式錯誤或游標超出範圍會回傳 400 `wallet_cursor`。
- 完成或停止匯入後，請用 `only=unsaved` 和該次匯入的正整數 `run` 讀取 `rows`。檢查比對結果後再送出決定，例如 `{"retryRun":1,"rest":"skip","decisions":[{"position":203,"action":"new"}]}`。選填 `retryRun` 時，若未略過其餘紀錄或指定的項次不屬於未儲存的失敗紀錄，會回傳 400 `wallet_retry`。本文中的次數格式錯誤會回傳 400 `wallet_request`。分頁、檢視或重試時若已有更新的匯入結果，會回傳 409 `wallet_run`。匯入中檢視未儲存的紀錄或再次開始會回傳 409 `wallet_applying`。系統不會自動重試。下次開始匯入時會取代整份結果，包括未選擇重試的失敗紀錄。
- 關閉瀏覽器不會停止匯入。匯入時仍可讀取資料列和圖片，預覽也不會過期。要求停止或關閉伺服器時會先完成目前這筆。報告會保留到下次匯入或預覽結束。重新啟動後可再上傳同一份檔案繼續，已儲存的名片會顯示為 `alreadyHere`。

## 匯出

以 `ids` 匯出時，會依列出的順序匯出這些人；其他篩選條件只有 `status` 和 `self` 仍會套用。
沒有對應到可匯出聯絡人的 ID（不存在、已刪除、已合併到其他聯絡人、格式錯誤，或被 `status`、`self` 排除）
會直接略過而不回傳錯誤，因此檔案中的人數可能比列出的少。沒有符合的聯絡人時，vCard 為空檔，CSV 只含欄名，JSON 的 `people` 為空陣列。伺服器不會改成匯出所有人。

四種格式的 GET 和 POST 請求只要指定 `ids`，回應標頭 `X-Export-Left-Out` 就會提供未匯出的 ID 數量。
相同 ID 只算一次，全部符合時為 `0`。未指定 `ids` 時不含此標頭。若實際匯出人數與串流開始前計算的符合人數不同，
下載會失敗。請重新送出請求，取得最新的檔案和人數。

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

**請求**

- GET 查詢參數或 POST 的 JSON 物件可用[聯絡人](#聯絡人)篩選條件（傳 `{}` 使用預設值）。分頁不影響匯出範圍。預設為 `status=active` 和 `self=exclude`。
- 選填的 `ids` 限 1–5,000 筆，GET 用逗號分隔，POST 用陣列。重複的 ID 也計入上限。符合條件的聯絡人依 ID 首次出現的順序各匯出一次。空白項目會回傳 400。
- 批次及單一聯絡人的 vCard 可選 `version`（3.0、4.0）、`audience`（owner、public）、`layout`（person、identity）、`extension`（label、pause、android）和 `photos`（字串 `0` 或 `1`），都預設為第一項。
- 上述 vCard 和 Google CSV 還可選 `prefer`（`local` 或 `latin`，英文預設 `latin`，繁中預設 `local`）。單一身分的 vCard 只用 `version` 和 `audience`，預設為 `3.0` 和 `public`。
- 行事曆設定 GET 回傳 `enabled`。POST（201）和 DELETE（204）不需本文。請立即保存回傳的 `url`。訂閱檔名為 43 個字元的 base64url 權杖加上 `.ics`。

## 列印

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/print/scan-sheet.pdf` | read | 將掃描的名片排成 A4 或 Letter 尺寸的 PDF。 |
| GET | `/api/people/:id/identities/:identityId/card.svg` | read | 將指定身分的名片製成 SVG。 |
| GET | `/api/people/:id/identities/:identityId/card.png` | read | 依指定解析度將該身分的名片製成 PNG。 |
| GET | `/api/people/:id/identities/:identityId/qr.svg` | read | 單獨下載該身分的 QR 碼（SVG）。 |
| GET | `/api/people/:id/identities/:identityId/qr.png` | read | 單獨下載該身分的 QR 碼（PNG）。 |
| GET | `/api/people/:id/identities/:identityId/card-sheet.pdf` | read | 將同一身分的名片排版成可列印的 PDF。 |
| GET | `/api/self/cards` | read | 列出擁有者的身分及各身分的 SVG、PNG 與 vCard 連結。 |

**請求**

- 所有列印格式都可帶 `size?`（預設 `90x54`，另可選 `91x55`、`88.9x50.8`、`85x55`、`85.6x54`）。兩種 PDF 都可帶 `paper?`（預設 `A4`，另可選 `Letter`）及 `cropMarks?`（預設 `1`，另可選 `0`）。
- 掃描名片排版須傳 `cards`（以逗號分隔的 1–200 個名片 ID）。可帶 `backs?`（預設 `none`，另可選 `beside`、`duplex`）與 `copies?`（1–20，預設 1）。
- 身分名片可帶 `template?`（classic、modern、minimal）、`script?`（both、local、latin）及 `photo?`（0、1），都預設為第一項。`accent?` 使用 `#RRGGBB` 格式（預設 `#1e3a8a`，請將 `#` 編碼為 `%23`）。
- 身分名片 PDF 的 `count?` 限 1–100，省略時排滿一張紙。名片 PNG 的 `dpi?` 限 72–1,200（預設 300）。
- 身分名片的 `X-Card-Qr` 為 `full`、`none` 或 `reduced:` 後接省略的群組。名片 SVG 和 PNG 另以 `X-Card-Overflow` 回傳百分比編碼的 JSON。
- 兩種 QR 碼圖片皆沿用名片的 `size` 與 `script` 設定、公開版 vCard、精簡方式和 `X-Card-Qr`。圖片為白底黑碼，四周各留四個模組的空白，回傳 `Cache-Control: no-store`。SVG 的 `Content-Security-Policy` 與名片相同。若名片回報 `none`，兩個端點都回傳 409 `conflict`，原因為 `qr_unavailable`，並附上 `X-Card-Qr: none`。
- `qr.png` 的 `?px=` 指定邊長上限（240–2048 像素的整數，預設 1024，無效值回傳 400）。邊長會向下調整，讓每個模組占整數個像素。
- `GET /api/self/cards` 的身分清單在 `person.roles`，沒有使用中的個人檔案時回傳 `{"person":null}`。

## 備份與還原

ZIP 檔本身未加密，含 API 權杖的雜湊值與已儲存的署名，請妥善保管。
儲存的 AI 金鑰、Google 憑證與 LINE 頻道密鑰由主金鑰加密。ZIP 不含主金鑰，請另行備份。

檢查或還原備份時，若超過[解壓縮限制](../README.md#資料放在哪裡)，會回傳 400 `bad_request`。
原因為 `backup_expanded_size`（附 `maxBytes`）或 `backup_compression_ratio`（附 `maxRatio`）。

GET 會在開始下載 ZIP 前，依圖片記錄的大小和清單的最大可能大小，檢查大小與項目數量上限。
圖片不壓縮，文字只在壓縮後的累計壓縮比不超過 99 倍時才壓縮。
解壓縮後的總大小超過上限時，會回傳 400 `bad_request`，原因為 `backup_expanded_size`（附 `maxBytes`）。
項目數量、單行紀錄、單張圖片或清單超過上限時，會回傳 413 `payload_too_large`。
原因為 `backup_entry_count`（附 `limit`）、`backup_row_size`、`backup_picture_size` 或 `backup_manifest_size`（後三者附 `maxBytes`）。
預先檢查與下載都會執行上述檢查。預先檢查不會保留快照，下載時會依當時的資料重新檢查。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/backup/preflight` | owner | 依下載時的上限預先檢查，通過時回傳 204，沒有本文，也不產生 ZIP。預設包含圖片，指定 `photos=0` 可略過圖片。 |
| GET | `/api/backup` | owner | 下載 ZIP 備份，預設包含圖片。指定 `photos=0` 可略過圖片。 |
| POST | `/api/backup/inspect` | owner | 在空白的安裝環境驗證 ZIP，回傳備份清單、`uploadId` 與到期時間。 |
| POST | `/api/backup/restore` | owner | 以 ZIP 檔或已驗證的 `uploadId` 將備份還原到空白的安裝環境。 |

**請求**

- GET 可帶 `photos?`（預設 `1`，填 `0` 略過圖片）。檢查及還原時，安裝環境中不可有聯絡人、組織、名片、聯絡人照片或人臉，否則回傳 409。
- 如果有工作正在等候或執行，還原會回傳 409 `conflict`，`error.details.reason` 為 `restore_busy`，`error.details.work` 指出是哪一項工作。請等工作完成，或在可以取消時取消，再試一次。這次拒絕不會用掉檢查時取得的 ID，到期前仍可使用。還原期間，要求啟動工作、上傳名片、套用名片快手匯入或開始備份，也會收到相同的錯誤，`work` 為 `restore`。還原結束後會恢復定期檢查。
- 兩種 POST 都可傳 `application/zip` 或 multipart 的 `backup` 檔案。請求大小上限由 `MYNETWORK_MAX_RESTORE_MB` 設定（預設 4,096 MiB）。
- 檢查會回傳清單欄位、`uploadId`、`expiresAt`，也可能有 `upgradeTo`。同時執行另一項檢查會收到 409，原因為 `backup_inspection_busy`。
- 要使用最近一次檢查成功的檔案，還原時請用 `application/json` 傳 `{uploadId}`（最多 4,096 位元組）。ID 最長有效 30 分鐘，取用後即失效，即使還原失敗也一樣。
- ID 不存在、已用過或已過期時回傳 404。新檢查成功後才會取代前一次上傳的檔案。舊 ID 到期前，使用它會收到 404，原因為 `backup_replaced`。還原會回傳資料列及檔案數量，以及是否已清除憑證。

### 定期備份

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/settings/scheduled-backups` | owner | 200，取得設定、備份清單與狀態。 |
| PUT | `/api/settings/scheduled-backups` | owner | 儲存設定，200 回傳狀態。關閉時保留檔案。 |
| POST | `/api/settings/scheduled-backups/run` | owner | 立即備份，200 回傳狀態。取代已通過檢查的備份前需確認。 |
| GET | `/api/backup/scheduled/:name` | owner | 200，下載 ZIP 附件，禁止快取。 |
| DELETE | `/api/backup/scheduled/:name` | owner | 刪除 ZIP 及其校驗碼，回傳 204。 |

- 需要擁有者登入，未登入回傳 401 `unauthorized`。使用權杖或跨網站讀取會收到 403 `forbidden`。
- PUT 傳入 `{enabled, includePhotos, retentionAccepted, base}`。預設關閉、包含照片。開啟須明確同意每月一份，保留最近三個通過檢查的月份，若最新一份含照片且沒有缺漏的備份不在其中，會另行保留（合計最多四份）。未傳 `retentionAccepted: true` 就開啟會收到 400 `bad_request`（`scheduled_backup_consent`）。
- 確認同意保留規則後，伺服器會比對 `base`（表單載入時的 `{enabled, includePhotos}`）與已儲存的值。若不符，這次不會儲存，回傳 409 `conflict`，`details.reason` 為 `scheduled_backups_changed`，`details.stored` 為目前儲存的值。傳入 `base: null` 可略過比對。
- 若 `currentPeriod`（依安裝時區計算的 YYYY-MM）沒有通過檢查的備份，POST 可不帶內容或傳入 `{}`。否則先顯示月份、檔案大小及是否包含照片，確認後再傳入 `{"replace":{"period":"2026-01","sha256":"…","enabled":true,"includePhotos":false}}`。請使用畫面上該份備份完整的 64 位小寫十六進位校驗碼，以及同一次查詢取得的兩項已儲存設定。格式錯誤回傳 400 `bad_request`。未確認或確認已過期（月份、校驗碼、設定已變更或備份已刪除）回傳 409 `conflict`，`details.reason` 為 `scheduled_backup_changed`。請重新查詢狀態，必要時再請使用者確認。
- 伺服器會比對 ZIP 檔內容與 SHA-256 校驗碼。只有通過檢查的備份才計入最近三份，並略過該月的自動備份。`damaged` 陣列列出檔案損毀或不成對的月份。本月重新備份時會另行保留損毀的檔案，同一月份可能同時出現在兩份清單。損毀的檔案無法透過這些路徑下載或刪除（404）。`hasPhotos` 表示檔案實際是否有照片，與目前設定無關。
- 狀態包含 `enabled`、`includePhotos`、`currentPeriod`、`damaged`、`backups`（每筆有 `period, name, bytes, sha256, createdAt, hasPhotos, missingPhotos`），以及選填的 `nextCheckAt` 和 `lastAttempt`（`at, outcome, code?, message?, reason?, limit?, maxBytes?, missingPhotos?, removed`）。結果為 `ok` 或 `failed`，`removed` 列出已刪除的月份。還原設定不會改變檔案清單。
- 每份備份的 `missingPhotos` 是備份清單列出的缺少照片檔案數。大於零就表示備份不完整，即使 `hasPhotos` 為真也一樣。刻意不含照片時為零。通過檢查但缺少照片的備份仍可下載，排程會略過該月。找回檔案後，可按「立即備份」並確認取代。
- 若原備份沒有缺少照片，POST 會拒絕用不完整的備份取代它，保留原檔且不刪除任何備份。回傳 409 `conflict`，`details.reason` 為 `scheduled_backup_incomplete`，`details.missingPhotos` 為新備份缺少的張數。失敗的 `lastAttempt` 也會記錄相同的 `code`、`reason` 和 `missingPhotos`。
- 寫入備份時超過上限，POST 回傳 413 `payload_too_large`。錯誤的 `details` 與失敗的 `lastAttempt` 都會記錄 `reason` 和上限，`backup_entry_count` 附 `limit`，`backup_row_size`、`backup_picture_size` 或 `backup_manifest_size` 附 `maxBytes`。該次的 `code` 為 `payload_too_large`。
- 所有失敗紀錄的 `message` 都是固定的英文訊息。其他失敗的 `code` 為 `internal`，`reason` 為 `no_space`（磁碟空間不足或配額用盡）、`stopped`（伺服器關閉）或 `failed`（其他錯誤，含沒有記錄原因的舊資料）。
- 自動備份失敗後，除非原因為 `stopped`，否則會等 24 小時再自動重試。`nextCheckAt` 仍表示下一次每小時檢查的時間。「立即備份」不受等待時間限制。
- 啟動十分鐘後首次檢查，之後每小時依安裝時區檢查當月，不補做。關閉時執行會收到 409 `not_configured`（`scheduled_backup_off`）。忙碌時執行或刪除會收到 409 `conflict`（`scheduled_backup_busy`）。其他備份失敗回傳 500 `internal`（`scheduled_backup_failed`）。
- 檔名須為 `my-network-YYYY-MM.zip`。名稱不符或檔案不成對時回傳 404 `not_found`。要還原時，先下載再使用原有還原流程。

## Google 聯絡人

Google 聯絡人同步是選用功能。整合測試使用本機模擬服務，實際使用前請先用自己的 Google 帳戶確認連線、匯入和同步結果。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/google/status` | read | 查詢連結的帳戶、傳送範圍、上次傳送與接收（`lastReceive`）的結果、衝突筆數與停止傳送人數（`stopped`）。目前帳戶的匯入預覽 `importPreview` 提供筆數 `count` 及檢查時間 `at`。筆數為 0 時，沒有可開啟的預覽。擁有者另可查看 `stoppedContacts` 清單。每筆都有 `googleSyncCleared`，為 true 表示同步紀錄已清除。此時選擇「恢復傳送」，下次傳送會在 Google 新增聯絡人，原有的 Google 聯絡人維持原狀。 |
| POST | `/api/google/start` | owner | 使用新的或已儲存的用戶端憑證啟動 Google OAuth 授權。 |
| GET | `/api/google/authorize` | owner | 將目前的瀏覽器工作階段重新導向 Google 授權頁面。 |
| GET | `/api/google/callback` | owner | 完成 Google 授權並重新導向設定頁面。若正在傳送，瀏覽器重新導向時會帶入 `authorization=busy`。 |
| POST | `/api/google/start-over` | owner | 清除本機連結與待確認的新增紀錄，改用已確認的帳戶重新開始。 |
| POST | `/api/google/disconnect` | owner | 中斷 Google 帳戶連結並移除本機的更新權杖。 |
| PUT | `/api/google/options` | owner | 選擇要傳送的聯絡人並設定是否每天自動同步。`base` 須包含[原本的選項](#設定)。 |
| POST | `/api/google/import/preview` | owner | 將完整讀取未連結聯絡人的作業排入佇列，回傳作業 `id`（202）。 |
| GET | `/api/google/import/preview` | owner | 讀取目前的 `previewId` 與 `contacts`，格式同檔案匯入，包含仍在使用中且可能重複的人選與組織比對結果。若 Google 列出多個組織，匯入時會將公司聯絡方式放在個人聯絡方式中，該筆聯絡人會包含 `sharedWork: true`。 |
| POST | `/api/google/import/apply` | owner | 傳入 `{previewId, decisions}`，選項同檔案匯入，未指定的項目略過。回傳作業 `id`（202）。 |
| GET | `/api/google/import/jobs/:id` | owner | 讀取匯入作業的 `status`。若為 `done`，請先檢查 `cancelled`。預覽完成時會回傳 `count`，包括 0。匯入可能在產生 `report` 前就停止。若有報告，會列出截至停止時的結果，作業也會回傳 `saved`（新增與合併的總筆數）。報告中的 `notices` 列出資料已變更或已有連結的項次。`person_stopped` 表示合併後仍維持停止傳送。永久刪除會移除預覽候選人，已儲存的決定與報告項目改為 `personId: null, reason: "deleted"`。提交已刪除的合併對象會回傳 409 `google_import_stale`，排隊中尚未儲存的合併也會因相同原因失敗。 |
| POST | `/api/google/receive` | owner | 接收已連結聯絡人的變更，交由擁有者確認。 |
| POST | `/api/google/send` | owner | 將傳送至 Google 聯絡人的作業排入佇列。 |
| POST | `/api/google/send-again` | owner | 以 `personId` 和 `resourceName` 恢復傳送。結果為比對變更（`resume`）、同步紀錄已清除（`new`）或下次傳送時新增聯絡人（`create`）。可先傳 `preview: true` 查看 `outcome`，確認時傳 `expected`，若結果改變則回傳 409。 |
| POST | `/api/google/cancel` | owner | 要求取消傳送、接收或匯入作業。 |

**請求**

- `status` 的 `conflicts` 計入所有尚未處理的 Google 問題。[Google 請求](../src/shared/google.ts)請使用目前的帳戶資料。
- `start` 傳 `clientId`（1–1,024 個字元）及 `clientSecret`（1–4,096 個字元），兩者都會去除頭尾空白。使用已儲存的憑證時，本文直接傳 JSON `null`。已連結時須先中斷連結，否則回傳 409。
- 請在 10 分鐘內用同一工作階段開啟回傳的 `url`。`authorize` 帶 `state`，重新導向 Google（302）。`callback` 帶 `state` 和 `code`，成功時重新導向 `/settings?section=google`（302）。
- 只有 `Sec-Fetch-Mode: navigate` 會將回呼處理時的應用程式錯誤轉成 302，導回上述設定頁並加上 `authorization=busy`、`email` 或 `failed`。其他用戶端會收到原本的應用程式錯誤，例如 503 `busy`。
- `start-over` 傳 `{email, linkEmail, confirmed:true}`（`linkEmail` 可為 null），回傳 204。帳戶仍須不一致且與畫面資料相符，否則回傳 409。`disconnect` 不需本文，回傳 `revoked`。
- PUT `options` 傳 `tagIds`、布林值 `daily` 和 [`base`](#設定)。`tagIds` 填 `null` 可選取所有使用中的聯絡人，或傳 1–500 個 UUIDv7 標籤 ID，選取符合任一標籤的使用中聯絡人。比對 `base` 時忽略標籤順序及重複值。
- 標籤只限制傳送範圍。完整接收時會讀取帳戶內的 Google 聯絡人，包含未連結者。「待確認」會比對已連結且未停止同步的使用中聯絡人。要加入未連結的聯絡人，請使用 `import/preview` 和 `import/apply`。
- `daily` 預設為 `false`。設為 `true` 後，每次排程會先接收再傳送。若接收時取消或最終接收失敗，當次就不會傳送。
- POST `import/preview`、`receive` 和 `send` 不需本文。這三者和 `import/apply` 都回傳 202 及 `id`、`created`。請用 `import/jobs/:id` 輪詢匯入結果。
- 先 GET `import/preview`，再 POST `import/apply`，傳 `previewId` 和 JSON 陣列格式的 [`decisions`](#匯入)。作業會檢查項次，合併對象須為預覽中的候選人。若收到 409 且原因為 `google_import_stale`，請重新預覽。
- 如果在匯入等待重試時取消，背景作業會使用目前連結帳戶的預覽，不會再向 Google 發出請求。若已儲存部分資料，狀態為 `done` 時會回傳 `cancelled: true`、`saved` 和 `report`，其餘項次會列在 `skipped`。若作業仍在排隊且尚未儲存任何資料，取消後會保留預覽，只回傳 `status` 和 `cancelled`。
- 切換帳戶後，`status` 不會在 `lastReceive.unlinked` 和 `lastReceive.fullReadAt` 回傳原帳戶的預覽筆數與日期。
- 新增前，`send` 會將資料有變更、已封存、已合併、不再符合傳送範圍或已連結的聯絡人計入 `last.skipped`。只有剩下要新增的聯絡人才計入 `pending`。整批都略過時，不會送出新增請求。
- 新增作業中斷後，`send` 可能回傳 409。請先在 Google 聯絡人檢查是否重複，再加上 `?retry=confirmed` 確認重試。
- `send-again` 傳 `{personId, resourceName, preview?, expected?}`。先傳 `preview: true`，再省略 `preview` 並把回傳的 `outcome`（`resume`、`create` 或 `new`）填入 `expected`。
- 連結已變更或結果與 `expected` 不符時回傳 409。`cancel` 不需本文（204）。

## 設定

請將所有欄位的新值和 `base` 放在請求最外層。`base` 須包含擁有者當時看到的原值。請從 `GET /api/settings` 取出下列欄位，
Google 聯絡人則從 `GET /api/google/status` 取得。

- `PUT /api/settings/preferences` 的 `base` 為 `preferences` 中的 `language`、`defaultRegion`、`showLocalNumbers`。衝突原因為 `preferences_changed`。
- `PUT /api/settings/ai` 的 `base` 僅含 `ai` 中的 `provider`、`model`、`baseUrl`。衝突原因為 `ai_changed`。
- `PUT /api/settings/followup-wording` 的 `base` 為 `followupWording`（預設為 `{enabled: false}`），另傳新的布林值 `enabled`。衝突原因為 `wording_changed`。原生備份包含此設定。
- `PUT /api/settings/face` 的 `base` 為 `face` 中的 `suggestThreshold`、`strongThreshold`，套用建議值時也須提供。衝突原因為 `face_changed`。
- `PUT /api/google/options` 的 `base` 為 `options` 中的 `tagIds`（選取所有使用中的聯絡人時為 `null`，否則為非空的標籤 ID 陣列）及 `daily`。衝突原因為 `google_options_changed`。

省略 `base`、欄位不完整或格式錯誤會回傳 400 `bad_request`。明確傳入 `"base": null` 可略過檢查。
若任一原值已變更，伺服器不會儲存，並回傳 409 `conflict`。
`error.details.reason` 會指出衝突原因，`error.details.stored` 包含目前儲存的值，格式與 `base` 相同。
請先核對差異，再以 `stored` 作為新的 `base` 重試，未編輯的欄位也請沿用 `stored` 中的值。

AI 的 `apiKey` 只放在請求最外層。填入新金鑰可取代原金鑰，空白或空字串會移除金鑰，填 `null` 時只有供應商與伺服器皆相同才保留原金鑰。
`base` 和 `stored` 均不含憑證。由環境變數管理的 AI 連線仍為唯讀。

`PUT /api/settings/ai/limits` 須傳入三個新值，並將 `GET /api/settings/ai/usage` 回應中的 `limits`
物件放入 `base`。以下範例只調整提醒比例，新的計次呼叫仍維持暫停。

```json
{
  "monthlyCalls": 0,
  "monthlyTokens": null,
  "warningPercent": 90,
  "base": { "monthlyCalls": 0, "monthlyTokens": null, "warningPercent": 80 }
}
```

每月次數與 Token 上限可填非負整數或 `null`（不限），填 0 可暫停新的計次呼叫。進行中的呼叫仍可能完成並產生費用。`warningPercent` 須為 1 到 100 的整數。
若省略 `base` 或未提供完整的三個原值，會回傳 400 `bad_request`。指令碼可明確傳入 `"base": null` 略過檢查，直接覆寫三個值。

成功時會回傳儲存後的三個值。若任一原值已變更，伺服器不會寫入任何資料，並回傳 409 `conflict`。
`error.details.reason` 為 `limits_changed`，`error.details.stored` 包含目前儲存的三個值。
請先核對差異，再以 `stored` 作為新的 `base` 重試，未編輯的欄位也請沿用 `stored` 中的值。

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/settings` | read | 取得伺服器的 `version` 與 `timeZone`、偏好設定、LINE 與 AI 設定、可選模型與人臉辨識設定及狀態。 |
| POST | `/api/settings/release-check` | owner | 查詢 GitHub 上是否有新版本，不需本文。 |
| GET | `/api/settings/storage` | read | 查詢資料庫與檔案位置、使用量、可用空間及上傳限制。 |
| PUT | `/api/settings/followup-wording` | owner | 儲存獨立的 AI 用字建議開關，回傳 `{enabled}`。 |
| GET | `/api/settings/followup-signatures` | read | 回傳 `{ signatures: string[] }`，最多五筆不同的署名，最近使用的排在最前面。原生備份包含這份清單。沒有紀錄時回傳 `{ "signatures": [] }`。無法讀取紀錄時回傳 200 `{ "unreadable": true }`，不傳回原始內容。 |
| POST | `/api/settings/followup-signatures` | owner | 傳入 `{ "text": "…" }`。去除頭尾空白後，重複的署名會移到最前面，超過五筆時會移除最舊的一筆，並回傳更新後的清單。去除頭尾空白後若為空字串或超過 1,000 個 UTF-16 碼元，回傳 400 `bad_request`。若無法讀取署名紀錄，回傳 409 `conflict`，`details.reason` 為 `signatures_unreadable`，原有紀錄保持不變。 |
| DELETE | `/api/settings/followup-signatures` | owner | 清除所有署名紀錄，回傳 `{ "signatures": [] }`。即使無法讀取紀錄，也可清除。 |
| PUT | `/api/settings/preferences` | owner | 設定匯出與日曆語言、預設電話地區和電話號碼顯示格式。 |
| GET | `/api/settings/ai/usage` | read | 查詢每月各用途與模型的 AI 用量、額度及近期總數。 |
| GET | `/api/settings/research` | owner | 取得獨立的公開背景資料查詢同意設定。 |
| PUT | `/api/settings/research` | owner | 儲存查詢同意設定，`base` 須帶入原值。 |
| PUT | `/api/settings/ai/limits` | owner | 設定每月 AI 呼叫次數與 token 用量上限及警示門檻。 |
| PUT | `/api/settings/ai` | owner | 儲存 AI 供應商、模型、伺服器網址與金鑰設定。 |
| POST | `/api/settings/ai/models` | owner | 向 AI 供應商查詢可用的模型 ID。 |
| POST | `/api/settings/ai/check` | owner | 測試 AI 連線並回報回應時間。 |
| PUT | `/api/settings/line` | owner | 儲存 LINE 頻道設定與開關，回傳已隱藏密鑰的設定。 |
| POST | `/api/settings/line/check` | owner | 向 LINE 驗證已儲存的頻道並記錄官方帳號資料。 |
| POST | `/api/line/webhook` | public | 啟用後接收 LINE 簽署的事件。 |
| POST | `/api/settings/line/link-code` | owner | 產生一次性代碼，連結你的 LINE 帳號。 |
| DELETE | `/api/settings/line/link` | owner | 解除 Webhook 連結並取消待用代碼。 |
| GET | `/api/settings/line/webhook-status` | owner | 查詢伺服器本次啟動後的接收統計與代碼狀態。 |
| DELETE | `/api/settings/line` | owner | 在本機解除連結並關閉所有開關，回傳更新後的設定。 |
| POST | `/api/settings/line/rich-menu` | owner | 建立圖文選單，僅連結至擁有者已連結的 LINE 帳號。 |
| DELETE | `/api/settings/line/rich-menu` | owner | 從 LINE 移除本站儲存的圖文選單。 |
| POST | `/api/settings/line/rich-menu/check` | owner | 查詢已儲存的圖文選單是否存在及連結狀態。 |
| PUT | `/api/settings/face` | owner | 設定人臉比對的候選與待確認門檻。 |
| GET | `/api/settings/face-models` | read | 取得模型狀態、下載進度與已確認的人臉數量。 |
| GET | `/api/settings/face-models/unmatched` | owner | 列出重新掃描後未找到的已確認人臉與裁切圖識別碼。 |
| POST | `/api/settings/face-models/install` | owner | 開始安裝人臉模型，若已在下載則沿用該作業。 |
| POST | `/api/settings/face-models/calibration` | owner | 將使用已確認人臉在本機量測比對門檻的作業排入佇列。 |
| GET | `/api/settings/face-models/calibration/:id` | read | 查詢量測進度，完成後可取得報表。 |
| DELETE | `/api/settings/face-models/calibration/:id` | owner | 取消量測作業。 |

系統不會自動檢查新版本。每次只送出一次未登入的 `GET https://api.github.com/repos/TED-H-com/my-network/releases/latest`，
標頭為 `Accept: application/vnd.github+json`、`X-GitHub-Api-Version: 2022-11-28` 和 `User-Agent: release-check/1.0`，不含 Cookie、不跟隨重新導向，限時 10 秒，回覆上限 1 MiB。
200 回應包含 `current`、`checkedAt` 和 `result`。結果為 `newer`、`same` 或 `ahead` 時，另有 `latest`，內含 `tag`、`version`、`publishedAt` 和 `url`。
GitHub 回傳 404 時結果為 `none`。本機版本號無效時回傳 `unknown`，不送出請求。錯誤為 429 `rate_limited`、504 `upstream_timeout` 或 502 `upstream_failed`。
不儲存查詢結果。測試僅使用本機模擬服務，`MYNETWORK_TEST_RELEASES_ORIGIN` 只接受 `http://127.0.0.1:<數字>`。

**請求**

- 偏好設定須傳 `language`（`zh-TW` 或 `en`）及 `defaultRegion`（支援的兩碼國家代碼）。布林值 `showLocalNumbers` 控制是否以本地格式顯示該地區的有效國際號碼，儲存的偏好設定、請求或 `base` 省略此欄時預設為 `false`。人臉設定須符合 `0 ≤ suggestThreshold ≤ strongThreshold ≤ 1`。兩種 PUT 都須傳 `base`。
- GET `ai/usage` 只接受 `month?`（`YYYY-MM`，預設當月）。`months` 包含截至該月的 12 個月。`byPurpose` 列出 `card_read`、`search`、`tags`、`research`、`letter`、`probe`、`models` 及 `eval`。只有 `models` 不計入額度。PUT `ai/limits` 傳 `monthlyCalls`、`monthlyTokens`、`warningPercent` 及 `base`。
- PUT `ai` 須傳 `provider`（gemini、anthropic、openai、openai-compatible 或 null）、`model`（去除頭尾空白後最多 200 個字元）、`baseUrl`（HTTP 或 HTTPS 網址、空字串或 null）、`apiKey`（最多 500 個字元或 null）及 `base`。
- `base` 不可含 `apiKey`、`hasApiKey` 或 `fromEnvironment`。只變更金鑰時，比對無法察覺。判斷能否沿用金鑰時，會忽略通訊協定及主機名稱的大小寫與結尾斜線，路徑則區分大小寫。
- POST `ai/models` 傳不可為 null 的 `provider`，以及 `baseUrl` 和 `apiKey`，回傳 `provider` 和 `models`。
- POST `ai/check` 可傳上述欄位加上 `model?`，或省略本文使用已儲存的設定。回應含 `ok`、`provider`、`model` 和 `latencyMs`。
- 測試尚未儲存的設定時，`apiKey: null` 須搭配已儲存的供應商與伺服器，否則回傳 400。環境變數的設定優先，嘗試變更這類 AI 連線會回傳 409。
- POST `face-models/install` 或 `face-models/calibration` 不需本文（202）。安裝回傳模型狀態，校正回傳作業。依 `id` 輪詢或取消時會取得 `status`、`progress` 和可為 null 的 `report`。
- 模式為 `off` 時要求安裝，或模型尚未就緒時要求校正，都會回傳 409 `not_configured`。

### LINE 登入與連結

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/line` | public | 開啟 LIFF，登入後前往選單指定的頁面或首頁。 |
| GET | `/line/capture` | public | 開啟 LIFF，登入後新增名片。 |
| GET | `/line/cards` | public | 開啟 LIFF，登入後前往名片列表。 |
| GET | `/line/people` | public | 開啟 LIFF，登入後前往聯絡人列表。 |
| POST | `/line/session` | public | 驗證 LINE ID 權杖並重新導向。 |
| GET | `/api/settings/line/liff-pending` | owner | 查詢這個瀏覽器中待連結的帳號。 |
| POST | `/api/settings/line/liff-link` | owner | 確認連結待處理的 LINE 登入帳號。 |
| DELETE | `/api/settings/line/liff-link` | owner | 解除 LINE 登入連結。 |

在 `/line`，若 `liff.state` 解碼後完全符合 `/capture`、`/cards` 或 `/people`，就前往該頁面，其餘值前往首頁。網址路徑已指定頁面時以路徑為準。重試與一般登入都會保留目的地，並移除一次性參數。程式載入期間即可選擇一般登入。

開啟總開關與 LIFF 開關，填妥登入頻道 ID 與 LIFF ID，並在 LINE 設定端點網址和 `openid` 權限。否則 GET 維持一般網頁的回應，公開 POST 回傳 404。已登入的擁有者會收到 303，直接前往指定頁面。其他人會收到 200 的獨立頁面，載入 LINE 的程式，可能連線至 LINE 的使用情形統計服務。此頁不快取，離線時無法開啟。僅以本機模擬服務測試，仍須在實際 LINE 用戶端確認網域與登入行為。

- 公開 POST 只接受同源的 `application/x-www-form-urlencoded` 表單，包含 `id_token` 和選填的 `key`。格式有誤或缺少權杖回傳 400，來源不符回傳 403 `cross_site`，超過 16 KiB 回傳 413。
- 伺服器將權杖和登入頻道 ID 送至 LINE 驗證，最多等 10 秒。帳號符合時建立一般工作階段並以 303 前往 `/capture`、`/cards` 或 `/people`。未填或未知的鍵值前往 `/`。其餘情形以 303 前往 `/login?notice=代碼`，若目的地是上述三個頁面之一，會以網址編碼的 `next` 參數保留目的地。驗證遭拒為 `line_refused`，帳號不符為 `line_mismatch`，服務或暫存空間無法使用為 `line_unavailable`。這些失敗計入 LINE 登入自己的失敗次數上限，額度與一般登入相同，但分開計算：LINE 登入失敗不會占用通行密語的嘗試次數，通行密語輸入錯誤也不會擋住 LINE 登入。達到上限後同樣以 303 前往一般登入頁面（`line_unavailable`），伺服器不再向 LINE 驗證。
- 尚未連結時回傳 `line_pending`，不建立工作階段。伺服器在記憶體暫存待確認資料，最多 100 筆，每筆保留 10 分鐘。同一個 LINE 帳號在相同登入頻道和 LIFF 應用程式再次登入時，原識別碼失效，10 分鐘重新起算，不會多占一筆。隨機識別碼存於 `mn_liff_pending` Cookie（HttpOnly、SameSite=Lax、路徑 `/api/settings/line`、有效 600 秒，Secure 規則同工作階段）。再次操作會替換 Cookie。
- 在同一瀏覽器登入後，GET 查詢回傳 200 `{pending: false}` 或 `{pending: true, name?, tag}`。若已過期、任一開關關閉、任一識別碼改變或已有連結，伺服器會丟棄待確認資料。
- 確認連結時，請將查詢回傳的 UUID 填入 JSON 本文 `{"tag": …}`。若未傳本文、本文格式錯誤、缺少 UUID、UUID 格式錯誤或有多餘欄位，回傳 400 並保留待確認資料。格式正確的確認要求會用掉待確認資料。若 UUID 不符、資料遺失或過期、已連結、任一開關關閉或任一識別碼改變，回傳 409 `conflict`，原因為 `line_changed`。
- 即使離線，對話框也會立即送出連結要求，最多等 10 秒。逾時無法撤銷伺服器已接受的寫入。連結只儲存驗證過的使用者 ID。解除連結不需本文。連結與解除連結皆不傳 `base`，成功回傳 204，不變更設定版本。

### LINE 設定與命令列

LINE 預設關閉。擁有者工作階段和兩種權杖均可從 `GET /api/settings` 的 `line` 取得下列開關與識別碼、
`version`、`hasSecret`、`webhook` 和 `liff` 各自的 `linked`、`richMenuId` 和上次驗證的
`bot`（含 `basicId`、`displayName`，尚無資料時為 null）。回應不含密鑰或使用者識別碼。
`webhookUrl` 與 `liffEndpointUrl` 在 `MYNETWORK_PUBLIC_URL` 後分別加上 `/api/line/webhook` 與 `/line`。
未設定公開網址，或網址未使用 HTTPS、含帳密、查詢參數或片段時，兩者均為 null，`urlReason` 為
`public_url_unset` 或 `https_required`。請將 Webhook 網址填入 LINE 控制台，並以 `liffEndpointUrl` 作為 LIFF 應用程式的端點網址。

路由表列出來源根目錄下的路徑。若 HTTPS 網址為 `https://cards.example.test/app`，伺服器也接受
`POST /app/api/line/webhook`、`GET /app/line`、`GET /app/line/capture`、`GET /app/line/cards`、`GET /app/line/people`
與 `POST /app/line/session`。這些路徑沿用相同的開關、限制與檢查。停用時，直接送到帶前綴路徑的 Webhook 請求會收到 404。
代理可原樣轉送這六個路徑，也可全部去掉前綴再轉送，請保留請求方法、查詢參數與本文。根目錄下的原有路徑仍可使用。
`/api` 保留給應用程式使用，若前綴的第一段是 `/api`，須在代理端去掉前綴。
LIFF 重試、SDK 登入和表單送出都會沿用瀏覽器入口網址的前綴。一般登入、最後重新導向的目的頁面、靜態檔案和其他 API 路徑
仍須使用同一來源的根目錄。只轉送帶前綴的路徑會導致操作失敗。外部瀏覽器選單的三個目的網址須重新導向根目錄下的對應路徑，
並保留查詢參數。請參閱[反向代理設定](../README.md#line-proxy)。

PUT 需傳入下列完整欄位，各開關均為布林值。

```json
{"enabled":false,"channelId":"","channelSecret":null,"webhook":{"enabled":false},"liff":{"enabled":false,"loginChannelId":"","liffId":""},"base":{"version":null}}
```

- 兩個頻道 ID 均為 1–32 位數字。LIFF ID 為 1–32 位數字、連字號和八個英文字母或數字。空字串可清除 ID。密鑰去除頭尾空白後最多 1,024 個字元，null 表示保留，空字串表示清除。變更頻道會清除未替換的密鑰、兩個連結、官方帳號資料和選單 ID。變更任一 LIFF 識別碼會解除登入連結。
- 開啟總開關至少須完成一組設定。啟用 Webhook 須有頻道 ID 和密鑰（`line_credentials`），啟用 LIFF 須有登入頻道 ID 和 LIFF ID（`line_liff`）。缺少必要設定回傳 409 `not_configured`，欄位無效回傳 400 `bad_request`。
- PUT 和 DELETE 均須將 `line.version` 填入 `base.version`（初始值為 null）。明確傳入 `base: null` 可略過比對。版本過期回傳 409 `conflict`、原因 `line_changed` 和目前設定 `details.stored`。DELETE 只需傳 `{base}`，清除密鑰、連結、官方帳號資料與選單 ID。兩者成功均回傳 200。原生備份含加密密鑰。還原到其他安裝環境或無法解密時，會在本機解除連結並關閉所有開關。
- POST 測試連線不需本文。總開關關閉時，主動測試仍會連線至 LINE。伺服器傳送頻道憑證取得僅存於記憶體的權杖，再查詢官方帳號資料。成功回傳 200 `{ok, bot, webhookUrl, liffEndpointUrl}`。缺少憑證回傳 409 `not_configured`，測試期間更換憑證回傳 409 `line_changed`。連線失敗回傳 502 `upstream_failed`（原因為 `auth`、`server` 或 `malformed`）、429 `rate_limited` 或 504 `upstream_timeout`。
- 使用 `mynetwork line status` 查詢本機設定，使用 `mynetwork line check` 執行相同的連線測試。兩者都接受 `--json` 和 `--data-dir`。測試專用的 `MYNETWORK_TEST_LINE_ORIGIN` 只接受 `http://127.0.0.1:<數字>`。僅以本機模擬服務測試，尚未連線至實際 LINE 服務驗證。

#### 擁有者的 LINE 圖文選單

圖文選單為選用功能，預設關閉。只有主動操作選單時才會連線至 LINE。建立時會傳送三個網址、選單文字與 PNG 圖片，並使用已連結的通訊 API 使用者 ID 設定個人選單。不會設定官方帳號的預設選單，也不會傳送名片或聯絡人資料。這三個端點都需要擁有者工作階段，兩種 API 權杖均會收到 403。

- `line` 包含 `richMenuId`、`richMenuTarget`、`richMenuLanguage` 和 `richMenuCreatedAt`（UTC 的 ISO 時間戳記）。未設定選單時四者皆為 null。各項操作成功時回傳 200 與這四個欄位，無須傳入 `base`，也不變更 `version`。LINE 設定的 PUT 無法指定開啟方式。
- POST 接受 `{}`，可選填 `target`（預設為 `browser`，也可選 `liff`）和布林值 `replace`（預設為 false）。格式無效回傳 400 `bad_request`。瀏覽器按鈕開啟本站公開網址下的 `/capture`、`/cards`、`/people`，並加上 `?openExternalBrowser=1`。LIFF 在 `https://liff.line.me/{liffId}` 後接相同路徑，無須此參數。變更開啟方式或本站語言後請重新建立。連結新選單後才會刪除本站原先儲存的選單。POST 另回傳 `cleanupFailedId`，通常為 null。若刪除失敗，該欄位會顯示舊選單 ID，仍會保留新選單的紀錄。
- POST 查詢無須本文，另回傳 `exists` 與 `linked`，不儲存變更。未儲存選單時兩者皆為 false。DELETE 無須本文，僅在目前的個人選單與本站紀錄相符時解除連結，僅刪除下述有紀錄的選單。已不存在的選單視為已移除。
- 三項操作均須開啟 LINE、設定通訊頻道憑證並連結擁有者帳號，否則回傳 409 `not_configured`，原因為 `line_disabled`、`line_credentials` 或 `line_owner`。建立時兩種開啟方式都需要上述 HTTPS 公開網址（`public_url_unset` 或 `https_required`）。使用 LIFF 還須開啟該功能並設定兩個 ID（`line_menu_liff`）。
- 同一安裝環境的 HTTP 和命令列一次只能執行一項選單操作，包含查詢。第二個要求會收到 409 `conflict` 與 `line_menu_busy`，命令列則以非零狀態碼結束。程序異常中止後，最多保留操作權十分鐘。
- 若已有其他個人選單，須先確認（409 `line_menu_replace`）。傳入 `replace: true` 可取代連結並保留原選單。更新權杖後，連結或解除連結前會重新查詢個人選單。建立期間若 LINE 開關、頻道、加密密鑰、已連結的擁有者、儲存的選單或所用的 LIFF 開關或 ID 變更，可能中止並回傳 409 `line_changed`。瀏覽器選單不受 LIFF 編輯影響。公開網址會保留路徑前綴，即使查詢或片段為空也不接受。
- 伺服器用 `richMenuId` 記錄已安裝的選單，並在上傳前用可為 null 的 `unfinishedMenuId` 記錄新選單，取代後則改記待刪除的舊選單。建立要求通過驗證後，伺服器會先移除上次尚未處理完的選單，再建立新選單。
- 設定、選單操作結果及兩個命令列狀態指令都會顯示 `unfinishedMenuId`。若建立失敗後也無法清理選單，原始錯誤會附上 `details.unfinishedMenuId`。查詢的 `exists` 和 `linked` 只適用於已儲存的選單。**DELETE 和命令列 remove 會一併刪除兩個有紀錄的選單**，包括仍在使用的選單。不會列出或刪除其他選單。
- LINE 連線失敗的 502、429 和 504 回應與頻道測試相同。選單內容不完整時回傳 502 `malformed`。驗證、上傳、連結、解除連結與刪除接受本文為空或 JSON 物件的 200 回應。若未收到建立結果，`details.creationUncertain` 為 true。重試可能重複建立，請先到 LINE 管理平台核對 `name` 與 `createdAt`。
- 若未收到連結結果，伺服器會查詢一次個人選單，確認已連結新選單就儲存，否則會嘗試移除新選單。伺服器不會重新連結其他選單，因此建立失敗後，到下次重新建立前，你的帳號可能沒有連結任何選單（`check` 顯示 `linked: false`）。
- **變更頻道或中斷 LINE 連線前，請先移除選單。** 這些本機操作會清除紀錄，選單仍留在 LINE。原生備份還原至同一安裝環境且密鑰可解密時，會保留全部五個欄位。若還原時在本機解除連結，則會清除這些欄位，不會連線至 LINE。
- 使用 `mynetwork line rich-menu status` 向 LINE 查詢，使用 `mynetwork line rich-menu create [--target browser] [--replace]`（也可用 `--target liff`）建立，使用 `mynetwork line rich-menu remove` 移除。三者均接受 `--json` 和 `--data-dir`。僅以本機模擬服務測試。

### 透過 LINE 接收照片

開啟 `enabled` 和 `webhook.enabled` 且頻道密鑰可讀取時，以 POST 傳送 UTF-8 JSON 原文 `{destination, events}`。
用頻道密鑰對原始位元組計算 HMAC-SHA256，經 base64 編碼後放入 `x-line-signature`。
未啟用或缺少可用密鑰時，根目錄下的 Webhook（含代理已去掉前綴的請求）回應與未知的 API 路徑相同。啟用後的回應均無本文，超過 128 KiB 回傳 413，
缺少簽章或簽章錯誤回傳 401，UTF-8、JSON 或事件格式不符或超過 100 個事件回傳 400。
已有四個請求處理中（含等待回覆的請求）或無法儲存整批工作時回傳 503。工作已存入佇列或事件已略過時回傳 200，
包括驗證用的空事件清單和收件者與上次驗證的官方帳號不符的情況。

- POST link-code 需要已儲存的頻道與密鑰，否則回傳 409 `not_configured`（原因 `line_credentials`）。成功回傳 200 `{code, expiresAt}`，代碼只顯示一次。請在啟用模式下一對一傳送八碼給官方帳號，不分大小寫，前後可加空白，第四碼後可加一個連字號。伺服器只保留用金鑰算出的代碼雜湊值，限該頻道使用，十分鐘內有效。連結成功、20 則不同的訊息輸錯代碼、重新產生、解除連結或重新啟動都會使代碼失效。DELETE link 回傳 200 `{ok:true}`。兩者均不需本文，也不會變更設定版本。
- 每個待用代碼最多記錄 20 個嘗試事件的 ID，另記錄最近一次連結成功的事件 ID，均以金鑰計算雜湊值。重複事件不再扣次數或回覆。首次收到的事件即使標示 `isRedelivery` 仍會處理。代碼變更、嘗試次數與整批結果在交易提交後才生效。
- GET webhook-status 回傳 200，包含 `since`、`lastSignedAt`、依結果代碼統計的 `counts`、`lastOutcome`、`linkCodeWaiting` 與 `linkCodeExpiresAt`。時間採 ISO 格式，無資料的時間與初始的最近結果為 null。統計、文字事件紀錄與待用代碼只保留在本次執行的記憶體中。一次請求可能累計多個結果。
- 請求結果有 `busy`、`oversize`、`unsigned`、`invalid`、`unavailable`、`verified` 與 `destination`（官方帳號不符）。事件結果有 `ignored`、`linked`、`prompt`、`file_too_large`、`full`、`queued`、`duplicate` 與 `capture_deleted`。工作結果有 `created`、`duplicate`、`capture_deleted`、`disabled`（接收設定或連結已變更）與 `failed`（含最後一次執行的租約逾期）。回覆失敗記為 `reply_failed`，不會重試工作。
- 只有 `mode: active`、`source.type: user` 且 `source.userId` 與連結帳號相符的一對一訊息可以建立名片。其他人、群組、聊天室、外部圖片與非訊息事件均不回覆。圖片訊息須符合 `contentProvider.type: line`，有 `imageSet` 時須附 ID。檔案須有字串 `fileName` 和非負整數 `fileSize`。伺服器不儲存檔名，宣告大小超過上限時不下載。兩者都以實際內容判斷是否為 JPEG、PNG 或 WebP，不受 LINE 回報的媒體類型影響，並沿用一般上傳與解碼限制。每張照片各建一張草稿，不填見面資料，沿用原有的 AI 設定與預算。
- 上傳識別碼由 `line:` 加上固定標記、頻道 ID 和訊息 ID 的 SHA-256 雜湊值組成。原生備份保留識別碼，不含主金鑰。還原後重新連結同一頻道，即使主金鑰不同，重送時仍會略過已儲存的名片，已永久刪除的名片則回覆「已經處理過了」。兩者都不占用佇列，也不重新下載照片。
- 等待與執行中的照片工作合計上限為 50，超過時會嘗試回覆請稍後再試。重新啟動或還原後，本機工作仍保留，備份不含工作佇列。伺服器在下載前、寫入名片的交易中和回覆收件訊息前，都會檢查兩個開關、頻道與連結帳號。寫入前若已不符，工作就會停止，不建立名片、不交給 AI 辨識，也不回覆收件訊息。
- 固定回覆使用系統的匯出與行事曆語言（預設 `zh-TW`）。整組照片只有序號等於總張數的工作會回覆收件訊息，依當時已儲存的名片計算，重複的名片只算一次。全部儲存時回覆總張數，部分儲存時說明總張數和已儲存張數，並請你到「我的人脈」查看。一張都沒儲存或無法判定最後一張時不回覆收件訊息。僅以本機模擬服務開發及測試，尚未連線至實際 LINE 服務驗證。

## 事件

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/events` | read | 透過伺服器傳送事件（SSE）接收異動通知與作業進度，事件資料為 JSON。 |

**請求**

- GET 不需參數。可監聽 `card`、`person`、`organization`、`tags`、`review`、`google`、`duplicateScan`、`job` 和 `system`。異動後的資料需另行查詢。
- 即使沒有事件，伺服器也會每 25 秒透過心跳訊號重新驗證權限。失去權限時會關閉串流。

## MCP

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| POST | `/api/mcp` | read | 送出無狀態 MCP 請求。變更資料或呼叫 AI 的工具需要寫入權限。 |
| GET | `/api/mcp` | read | 回傳 405，並附上 `Allow: POST`。 |
| DELETE | `/api/mcp` | write | 通過權限檢查後回傳 405，並附上 `Allow: POST`。 |

**請求**

- POST 傳 JSON-RPC 2.0，附上 `Content-Type: application/json` 和 `Accept: application/json, text/event-stream`。標頭錯誤時分別回傳 415、406。請求本文須同時符合伺服器的上傳限制和傳輸層的 4 MiB 上限。每批最多 100 則訊息。
- 呼叫 `tools/call` 時傳 `id` 和 `params`，後者包含 `name` 與 `arguments`。若 `result.isError` 為 `true`，請檢查 `result.content[0].text`。應用程式錯誤會以 JSON 字串回傳。找不到工具或參數格式錯誤時，這個欄位可能是純文字。只傳通知時回傳 202，無本文。
- 通過授權的 GET 與 DELETE 回傳 405，含 JSON-RPC 錯誤 `-32000` 及 `Allow: POST`。

## 健康狀態

| 方法 | 路徑 | 權限 | 用途 |
|---|---|---|---|
| GET | `/api/health` | public | 取得伺服器狀態、應用程式版本與儲存後端。 |

**請求**

- GET 不需參數。回應含 `status`（`ok`）、`version` 和 `backend`（`local` 或 `supabase`）。
