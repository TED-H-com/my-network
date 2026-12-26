import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { useLocation, useSearch } from "wouter";
import { useServerEvents } from "../data/events.ts";
import { queryKeys } from "../data/keys.ts";
import { gateRedirect, sessionApi } from "../data/session.ts";
import { useT } from "../i18n/index.tsx";
import { ErrorState, Spinner } from "../ui/index.ts";

function Checking() {
	const t = useT();
	return (
		<div className="flex min-h-dvh items-center justify-center gap-3 text-sm text-ink-secondary">
			<Spinner size="sm" />
			<span>{t("auth.checking")}</span>
		</div>
	);
}

/**
 * Lets the app through only to a signed-in owner: sends a new installation to the setup screen, a
 * signed-out browser to the sign-in screen (remembering where it was going), and a signed-in one
 * away from both. Any `401` from the API refreshes the state (see `App.tsx`), so an expired
 * session lands here too.
 */
export function AuthGate({ children }: { readonly children: ReactNode }) {
	const t = useT();
	const [location, navigate] = useLocation();
	const search = useSearch();
	const session = useQuery({
		queryKey: queryKeys.session,
		queryFn: () => sessionApi.get(),
		staleTime: 60_000,
	});
	const state = session.data;
	useServerEvents(state?.authenticated === true);
	const target =
		state === undefined ? null : gateRedirect(state, location, search === "" ? "" : `?${search}`);

	useEffect(() => {
		if (target !== null) navigate(target, { replace: true });
	}, [navigate, target]);

	if (session.isError && state === undefined) {
		return (
			<div className="mx-auto flex min-h-dvh max-w-md items-center px-5">
				<ErrorState
					title={t("auth.serverUnreachableTitle")}
					description={t("auth.serverUnreachable", { message: session.error.message })}
					onRetry={() => {
						void session.refetch();
					}}
				/>
			</div>
		);
	}
	if (state === undefined || target !== null) return <Checking />;
	return <>{children}</>;
}
