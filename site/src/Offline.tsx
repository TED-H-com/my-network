import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import type { UiLanguage } from "../../src/shared/vocab.ts";
import { Button } from "../../src/web/ui/Button.tsx";

interface InstallEvent extends Event {
	prompt: () => Promise<unknown>;
}
type Phase = "loading" | "ready" | "unavailable";

export function Offline({ language }: { language: UiLanguage }) {
	const [phase, setPhase] = useState<Phase>("loading");
	const [prompt, setPrompt] = useState<InstallEvent>();
	const [installed, setInstalled] = useState(
		() => window.matchMedia("(display-mode: standalone)").matches,
	);
	const t = (zh: string, en: string) => (language === "zh-TW" ? zh : en);
	useEffect(() => {
		let active = true;
		function beforeInstall(event: Event) {
			event.preventDefault();
			setPrompt(event as InstallEvent);
		}
		function done() {
			setInstalled(true);
			setPrompt(undefined);
		}
		window.addEventListener("beforeinstallprompt", beforeInstall);
		window.addEventListener("appinstalled", done);
		async function start() {
			if (!import.meta.env.PROD || !("serviceWorker" in navigator)) {
				setPhase("unavailable");
				return;
			}
			const registration = await navigator.serviceWorker.register(
				`${import.meta.env.BASE_URL}sw.js`,
				{ updateViaCache: "none" },
			);
			const worker = registration.installing;
			if (worker && !registration.active) {
				worker.addEventListener("statechange", () => {
					if (active && worker.state === "redundant" && !registration.active)
						setPhase("unavailable");
				});
			}
			await navigator.serviceWorker.ready;
			if (active) setPhase("ready");
		}
		start().catch(() => {
			if (active) setPhase("unavailable");
		});
		return () => {
			active = false;
			window.removeEventListener("beforeinstallprompt", beforeInstall);
			window.removeEventListener("appinstalled", done);
		};
	}, []);
	return (
		<div className="mt-4 border-t border-hairline pt-3">
			<p role="status">
				{phase === "ready"
					? t("已備妥離線掃描。", "Offline scanning is ready.")
					: phase === "loading"
						? t(
								"正在下載離線辨識檔案，請保持連線。",
								"Downloading files for offline scanning. Stay connected.",
							)
						: t(
								"離線檔案尚未備妥，請連網使用。",
								"Offline files are unavailable. Stay connected to scan.",
							)}
			</p>
			{!installed &&
				(prompt ? (
					<Button
						variant="secondary"
						size="sm"
						className="mt-2"
						leadingIcon={Download}
						onClick={() => {
							setPrompt(undefined);
							void prompt.prompt().catch(() => {});
						}}
					>
						{t("安裝網頁版", "Install web app")}
					</Button>
				) : (
					<details>
						<summary>{t("加到主畫面", "Add to Home Screen")}</summary>
						<p>
							{t(
								"在支援的瀏覽器中，從分享或選單選擇「加入主畫面」或「安裝」。若安裝後名片夾是空的，請從原瀏覽器備份，再到新視窗還原。",
								"In a supported browser, choose Add to Home Screen or Install from Share or the browser menu. If the installed app starts empty, back up in the original browser and restore in the new window.",
							)}
						</p>
					</details>
				))}
		</div>
	);
}
