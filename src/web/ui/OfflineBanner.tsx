import { WifiOff } from "lucide-react";
import { useSyncExternalStore } from "react";
import { useT } from "../i18n/index.tsx";
import { cx, useLiveRegionReady } from "./helpers.tsx";

function subscribeOnlineStatus(callback: () => void): () => void {
	if (typeof window === "undefined") return () => {};
	window.addEventListener("online", callback);
	window.addEventListener("offline", callback);
	return () => {
		window.removeEventListener("online", callback);
		window.removeEventListener("offline", callback);
	};
}

function getOnlineSnapshot(): boolean {
	return typeof navigator === "undefined" ? true : navigator.onLine;
}

function getServerSnapshot(): boolean {
	return true;
}

export interface OfflineBannerProps {
	readonly className?: string | undefined;
}

export function OfflineBanner({ className }: OfflineBannerProps) {
	const t = useT();
	const isOnline = useSyncExternalStore(
		subscribeOnlineStatus,
		getOnlineSnapshot,
		getServerSnapshot,
	);

	const offline = useLiveRegionReady() && !isOnline;

	return (
		<output
			data-print-hide
			aria-live="polite"
			className={offline ? cx("block w-full", className) : "absolute size-0"}
		>
			{offline && (
				<span className="flex items-center justify-center gap-2 border-b border-warning-200 bg-warning-50 px-4 py-2 text-[0.8125rem] font-medium text-warning-700">
					<WifiOff aria-hidden="true" className="size-4 shrink-0" />
					<span>{t("app.offlineBanner")}</span>
				</span>
			)}
		</output>
	);
}
