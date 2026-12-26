import { WifiOff } from "lucide-react";
import { useSyncExternalStore } from "react";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";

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

	if (isOnline) return null;

	return (
		<output
			data-print-hide
			aria-live="polite"
			className={cx(
				"flex w-full items-center justify-center gap-2 border-b border-warning-200 bg-warning-50",
				"px-4 py-2 text-[13px] font-medium text-warning-700",
				className,
			)}
		>
			<WifiOff aria-hidden="true" className="size-4 shrink-0" />
			<span>{t("app.offlineBanner")}</span>
		</output>
	);
}
