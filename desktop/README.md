# My Network 桌面版 · Desktop

[下載最新版 · Download the latest release](https://github.com/TED-H-com/my-network/releases/latest)

| 平台 Platform | 檔案 Installer | 安裝 Installation |
| --- | --- | --- |
| Windows x64 | `windows-x64.exe` | 執行安裝程式，會安裝到目前使用者的帳戶。Run the per-user installer. |
| macOS Apple Silicon | `mac-arm64.dmg` | 打開映像檔，將 My Network 拖到「應用程式」。Open the disk image and drag My Network to Applications. |
| Linux x64 (glibc) | `linux-x64.AppImage` | 在檔案內容允許執行後開啟。Allow execution in file properties, then open the AppImage. |

本次 Windows 安裝程式未使用發行者憑證簽署。macOS 版只有本機簽章，沒有 Apple Developer ID 或公證。系統可能會警告或阻擋開啟。請從本專案的 GitHub Releases 下載，並核對同頁 `SHA256SUMS-desktop.txt`。如果裝置的管理政策不允許安裝，可使用[免安裝網頁版](https://ted-h-com.github.io/my-network/)。

## 第一次使用

1. 開啟 My Network，設定至少 10 個字元的通行密語。桌面版會自動帶入一次性設定碼。若在首次設定完成前關閉或重新整理畫面，請結束 App 再開啟。
2. 加入名片後可用本機文字辨識，核對欄位再儲存。中文、英文辨識檔案和人臉模型已內建，無須先填 AI 金鑰。只有你另行設定雲端辨識後，使用該功能才會把名片內容交給選定的服務。
3. 在「匯出與備份」定期匯出含照片的 ZIP，保管在安全的位置。備份檔沒有加密。從自架版搬入時，請先在桌面版的空白資料庫還原備份。

程式會自動啟動只在本機監聽的服務。關閉所有視窗會結束程式和服務，排程工作只在 App 開啟時執行。需要固定對外 HTTPS 網址的 LINE Webhook 或 Google OAuth 整合，請使用[自架版](../README.md)。在「設定 → 關於」手動檢查新版，備份後結束程式，再安裝更新。

### 名片資料位置 · Data folders

- Windows — `%APPDATA%\My Network\data`
- macOS — `~/Library/Application Support/My Network/data`
- Linux — `${XDG_CONFIG_HOME:-~/.config}/My Network/data`

名片、照片、人臉資料和 SQLite 資料庫保留在本機。通行密語只能控制登入，請用作業系統的帳戶權限與磁碟加密保護檔案。移除程式後資料可能仍然保留。搬移或清除資料前請先完整備份並結束程式。

## First launch

Only the local passphrase (10 or more characters) is needed. If setup is interrupted, quit and reopen the app. The installer includes local English and Chinese OCR and face models. Review recognized fields before saving. If you configure and invoke a cloud AI provider, it receives the card contents.

Windows builds are unsigned. The macOS package has an ad hoc signature without a Developer ID or notarization. Your OS may block these builds. Download from the project's GitHub Releases and check `SHA256SUMS-desktop.txt`. The web version is also available.

The app starts a loopback-only service and stops it on quit. Jobs run while the app is open. Use the self-hosted edition for LINE webhooks and Google OAuth, which require a configured public URL. The desktop app maintains a separate local database. Protect it with OS account controls and disk encryption. The passphrase controls sign-in. Uninstalling may leave the profile on disk.

Under Export and backup, download a ZIP with images and protect it as sensitive, unencrypted data. Restore into an empty profile to migrate from a self-hosted copy. Check for new releases manually under Settings → About, back up and quit before installing an update.

## Build and verify

Use an official Node 24 installation on the target OS and architecture. Run from the repository root.

```sh
npm ci
npm run build
node scripts/fetch-models.ts
npm ci --prefix desktop
npm run package --prefix desktop
npm test --prefix desktop
node desktop/smoke.mjs
```

On headless Linux, run the last command under `xvfb-run -a`. For development, `npm run prepare-runtime --prefix desktop` followed by `npm start --prefix desktop` launches the staged build. Re-stage after rebuilding the server or web client.

The desktop package pins build-time dependencies under `app-builder-lib` to use current versions of `tar` and `minimatch`. Recheck these overrides on electron-builder upgrades and test all three native builds before publishing.

The root package version determines both the executable metadata and the artifact name. The build copies an allowlist of inputs into `desktop/stage/`, checks the pinned face model hashes and installs locked production dependencies there. The separate Node process matches the native modules to the bundled Node version. The Electron window has no Node integration.

The [desktop workflow](../.github/workflows/desktop.yml) builds on native runners, tests the packaged runtime via `DESKTOP_RUNTIME`, then exercises setup in a real window using a temporary profile. A `release/**` branch or manual branch dispatch produces test artifacts. A matching version tag attaches all three installers and checksums to a draft release. Publication is a separate step.
