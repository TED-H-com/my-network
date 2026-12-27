import { useLayoutEffect, useMemo, useRef } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { useT } from "../i18n/index.tsx";
import { useToast } from "../ui/Toast.tsx";

export type FinishSave = (href: string, onScreen: () => void, onLate?: () => void) => void;

export function useCurrentScreen() {
	const [path] = useLocation();
	const search = useSearch();
	// A new mount at the same URL is a different editor. A route change can also
	// reuse a mounted component. Activity disconnects layout effects while hidden.
	const screen = useMemo(() => ({ path, search }), [path, search]);
	const active = useRef<typeof screen | null>(null);
	useLayoutEffect(() => {
		active.current = screen;
		return () => {
			active.current = null;
		};
	}, [screen]);

	return () => active.current === screen;
}

/** Only the submitting screen can close or navigate. Cache writes still run after it leaves. */
export function useSaveCompletion(): FinishSave {
	const current = useCurrentScreen();
	const toast = useToast();
	const t = useT();
	return (href, onScreen, onLate) => {
		if (current()) {
			onScreen();
			return;
		}
		onLate?.();
		toast.success(
			<>
				{t("people.saved")}{" "}
				<Link className="font-medium text-brand-700 underline" href={href}>
					{t("common.viewSaved")}
				</Link>
			</>,
			{ durationMs: 12000 },
		);
	};
}
