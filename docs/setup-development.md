# 開發版快速設定 / Quick setup in development builds

**開發版的快速設定**（尚未包含在 v0.2.0）　從這份原始碼執行安裝程式後，打開終端機顯示的私人設定連結，選好通行密語就能登入。若安裝時指定了手機可連線的內網位址，還可直接掃描 QR Code。已有受信任的 HTTPS 反向代理時，可用 `scripts/install.sh --setup-origin https://cards.example.net` 指定自己的網址。此選項只改變這次顯示的連結，不會開放連線。預設的 `127.0.0.1` 只能在安裝的電腦上開啟。

設定連結和 QR Code 含有一次性設定碼，請勿轉傳或截圖分享。重新整理頁面後請重開連結，或手動輸入設定碼。伺服器重新啟動後請使用最新的碼。

| mynetwork 子指令 | 行為 |
|---|---|
| `setup-link <origin>`（開發版） | 從標準輸入讀取目前的設定碼，在本機產生私人連結。非本機回環位址會附上 QR Code。 |

**Quick setup in the development build** (not included in v0.2.0). When installing from this source tree, open the private link printed in your terminal and choose a passphrase. If you bind to a LAN address reachable from your phone, you can scan the QR code instead. With a trusted HTTPS reverse proxy already in place, use your own address in `scripts/install.sh --setup-origin https://cards.example.net`. This changes only the displayed address for this run. The default `127.0.0.1` link works only on the host computer.

The link and QR code contain the one-time setup code. Keep both private. After refreshing, reopen the link or enter the code manually. Use the latest code after a server restart.

| mynetwork subcommand | Behaviour |
|---|---|
| `setup-link <origin>` (development build) | Read the current code from standard input and generate a private link locally. Non-loopback addresses also get a QR code. |
