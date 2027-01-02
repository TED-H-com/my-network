# 用 AI 整理名片

[English](README.en.md) · [回到我的人脈](../README.md)

| 想做什麼 | 下載一個 Skill | 需要什麼 |
|---|---|---|
| 把紙本名片轉成 vCard 或 Google 聯絡人 CSV | [下載 card-to-vcf.zip](https://github.com/TED-H-com/my-network/releases/download/v0.3.0/card-to-vcf.zip) | 能讀取圖片與執行 Python 3 的 AI 助理。也可以直接貼名片文字。免裝 My Network。 |
| 查詢已存名片與提醒、匯出指定聯絡人的電話表 | [下載 my-network.zip](https://github.com/TED-H-com/my-network/releases/download/v0.3.0/my-network.zip) | 已有 My Network 資料庫，並在 AI 助理中連接它的 MCP。匯出檔案另需 Python 3。 |

**先確認資料會去哪裡。** 這兩個 Skill 都不會把名片送給專案作者。使用雲端 AI 時，服務商可能收到你提供的照片、文字、工具回傳的聯絡人資料與產出的檔案，並依其設定保留紀錄。即使用本機 MCP 也一樣。若資料必須留在裝置上，請使用在本機執行的模型和工具，並關閉雲端同步與外部服務。

## 安裝一次

解壓縮所選的 ZIP，把裡面整個同名資料夾放進 AI 助理的技能目錄。請保留 scripts、agents 和 references 等子目錄。若使用原始碼，請依下方指令先打包，兩份 ZIP 都會附上相同的匯出工具。

| 使用的助理 | 安裝後的檔案位置（以名片匯出為例） | 在新對話叫用 |
|---|---|---|
| [Codex](https://developers.openai.com/codex/skills/) | `~/.agents/skills/card-to-vcf/SKILL.md` | `$card-to-vcf` 或 `$my-network` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `~/.claude/skills/card-to-vcf/SKILL.md` | `/card-to-vcf` 或 `/my-network` |

`~` 是你的家目錄。如果在清單找不到 Skill，請先檢查是否多包了一層資料夾，再重開助理。

## 把名片存進手機或轉成 Google 聯絡人 CSV

附上同一張名片的正反面，或貼上文字，輸入「請把這張名片轉成 .vcf，中英文都保留，提醒我哪些欄位看不清楚」。一次也能處理多人。

AI 助理負責讀圖。[隨附的程式](card-to-vcf/scripts/write_contacts.py)只使用 Python 標準函式庫，不連網，直接寫出 vCard 3.0 或 Google 聯絡人 CSV。請先核對電話和電子郵件，再用手機開啟 .vcf 並選擇匯入。檔案是未加密的純文字。匯入後的同步由你的通訊錄設定決定。

也可以說「請把這幾張名片整理成 Google 聯絡人 CSV」。匯出本身不會連上 Google。可直接匯入 Google 聯絡人，匯入時資料才會傳給 Google。若用試算表開啟，請將電話欄設為文字，保留開頭的 0 和 +。疑似公式的儲存格會加上單引號。

## 查詢我的人脈

只用 card-to-vcf 就能跳過這一節。若已連上 My Network MCP，請試問「找出今天和之前到期的聯絡提醒」，或「把研討會標籤下的聯絡人整理成電話表 CSV，只要姓名、類型和號碼」。也能將指定的聯絡人匯出成 Google 聯絡人 CSV。這些查詢與匯出只需要唯讀權限。

**桌面版**請保持 App 開啟。在「設定 → API 權杖」建立唯讀權杖，再將畫面上的「MCP 用戶端設定」填入同一台電腦上助理的私人 HTTP MCP 設定。依助理要求使用網址和授權欄位。設定中含有只顯示一次的權杖，請勿貼進對話。若 App 重開後連線失敗，請核對目前使用的連接埠。

### 自行架設的版本

若你使用預設的本機 SQLite 安裝，可讓助理直接啟動 My Network 的 stdio 工具，不必輸入網址或權杖。以下範例適用於 macOS、Linux 或 WSL 的終端機。從原本安裝的 My Network 專案目錄執行，依助理和安裝方式**只選一行**。Node 的例子假設已建置完成，請先將資料路徑換成你既有的資料夾，路徑錯誤可能建立空白資料庫。Docker 的例子需要服務已啟動。

```sh
# Codex + Docker
codex mcp add my-network -- docker compose -f "$PWD/compose.yaml" exec -T my-network mynetwork mcp --scope read
# Codex + Node
codex mcp add my-network -- node "$PWD/dist/cli/main.js" mcp --scope read --data-dir "$HOME/my-network-data"

# Claude Code + Docker
claude mcp add --transport stdio my-network -- docker compose -f "$PWD/compose.yaml" exec -T my-network mynetwork mcp --scope read
# Claude Code + Node
claude mcp add --transport stdio my-network -- node "$PWD/dist/cli/main.js" mcp --scope read --data-dir "$HOME/my-network-data"
```

Claude Code 上述連線預設限於設定時的專案。其他安裝方式請參考[連線選項](my-network/references/connect.md)、[Codex MCP](https://developers.openai.com/codex/mcp/) 或 [Claude Code MCP](https://code.claude.com/docs/en/mcp)。

預設唯讀連線可以找名片、查詢聯絡人及提醒。只有希望助理新增聯絡人或修改提醒時，才將該連線的 `--scope read` 改為 `--scope write`。這會開放其他寫入工具。一般查詢不必再呼叫另一個 AI。`ask_contacts` 會將問題和標籤名稱送至 My Network 設定的 AI，可能另外計費。

## 從原始碼測試與打包

在專案根目錄使用已安裝專案相依套件的 Node 22.18 以上版本與 Python 3。測試使用暫存資料庫和虛構人物。ZIP 只包含執行 Skill 所需的檔案和授權條款。

```sh
python3 -m unittest discover -s skills/tests
python3 skills/package.py --out dist/skills
```
