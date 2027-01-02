import { BookOpen, Download, HardDrive, ScanLine, Sparkles } from "lucide-react";
import { version } from "../../package.json";
import { releaseTag, repo } from "./copy.ts";
import type { Locale } from "./Screens.tsx";

const base = `${repo}/releases/download/${releaseTag}/`;
const builds = [
	["Windows · x64", "windows-x64.exe"],
	["macOS · Apple silicon", "mac-arm64.dmg"],
	["Linux · x64", "linux-x64.AppImage"],
] as const;

export function Downloads({ language }: Locale) {
	const t = (zh: string, en: string) => (language === "zh-TW" ? zh : en);
	return (
		<section id="download">
			<div className="wrap">
				<h2>{t("選擇使用方式", "Choose how to get started")}</h2>
				<div className="choices">
					<article id="app">
						<ScanLine aria-hidden="true" size={24} />
						<h3>{t("免安裝 Web 版", "Web app")}</h3>
						<p>
							{t(
								"手機或電腦都能掃描、搜尋、製作數位名片。中英文辨識和儲存都在這個瀏覽器完成。",
								"Scan, search and share digital cards on your phone or computer. Recognition and storage stay in this browser.",
							)}
						</p>
						<p>
							{t(
								"第一次請連網下載離線檔案。清除網站資料前請匯出備份，換裝置不會自動同步。",
								"Go online once for offline files. Back up before clearing site data. Devices do not sync automatically.",
							)}
						</p>
						<a href="#app">
							<ScanLine size={17} />
							{t("開啟名片夾", "Open contacts")}
						</a>
					</article>
					<article>
						<HardDrive aria-hidden="true" size={24} />
						<h3>
							{t("桌面版", "Desktop")} · {releaseTag}
						</h3>
						<p>
							{t(
								"完整名片庫、人臉比對和列印。內建本機服務，開啟後設定通行密語即可使用。",
								"Full library, face matching and printing. The local service starts automatically. Choose a passphrase to begin.",
							)}
						</p>
						<p>
							{t(
								"未使用發行者憑證簽章，系統可能提示或阻擋。",
								"No publisher certificate. Your OS may warn or block installation.",
							)}{" "}
							<a className="how" href={`${base}SHA256SUMS-desktop.txt`}>
								SHA-256
							</a>
						</p>
						{builds.map(([label, suffix]) => (
							<a key={suffix} href={`${base}My-Network-${version}-${suffix}`}>
								<Download size={17} />
								{label}
							</a>
						))}
					</article>
					<article>
						<Sparkles aria-hidden="true" size={24} />
						<h3>AI Skills</h3>
						<p>
							{t(
								"把名片轉成聯絡人檔，或讓 AI 助理透過 MCP 查詢你的私人名片庫。需要相容的 AI 工具。",
								"Turn a card into a contact file or let a compatible AI assistant search your private library over MCP.",
							)}
						</p>
						<p>
							{t(
								"交給助理的照片、查詢和結果可能傳到該 AI 服務。",
								"Photos, queries and results shared with your assistant may reach its AI provider.",
							)}
						</p>
						<a href={`${base}card-to-vcf.zip`}>
							<Download size={17} />
							Card to VCF
						</a>
						<a href={`${base}my-network.zip`}>
							<Download size={17} />
							My Network · MCP
						</a>
						<a href={`${repo}/blob/${releaseTag}/skills/${t("README.md", "README.en.md")}`}>
							<BookOpen size={17} />
							{t("安裝與權限說明", "Setup and permissions")}
						</a>
					</article>
				</div>
				<p className="intro">
					{t("想自行管理伺服器或跨裝置使用？", "Want your own server for multiple devices?")}{" "}
					<a className="how" href="#install">
						{t("查看 Docker 安裝步驟", "See Docker setup")}
					</a>
				</p>
			</div>
		</section>
	);
}
