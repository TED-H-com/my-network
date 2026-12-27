import {
	type QueryClient,
	QueryClientProvider,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { createContext, type ReactNode, useEffect, useState } from "react";
import { useLocation, useSearch } from "wouter";
import type { SessionState } from "../../shared/api.ts";
import { SESSION_ENDED } from "../data/client.ts";
import { errorText } from "../data/errors.ts";
import { useServerEvents } from "../data/events.ts";
import { queryKeys } from "../data/keys.ts";
import { clearBrowserData } from "../data/privacy.ts";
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

export const SessionContext = createContext<SessionState | null>(null);

interface GateProps {
	readonly createOwner: () => QueryClient;
	readonly children: ReactNode;
}

/** A late response from this session must never populate the next session's cache. */
function Owner({ createOwner, children }: GateProps) {
	const [client] = useState(createOwner);
	useServerEvents(client);
	useEffect(() => {
		if (import.meta.env.MODE === "e2e") {
			Object.assign(window, {
				ownerCacheSizes: () => [
					client.getQueryCache().getAll().length,
					client.getMutationCache().getAll().length,
				],
			});
		}
		return () => client.clear();
	}, [client]);
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function AuthGate({ createOwner, children }: GateProps) {
	const auth = useQueryClient();
	const t = useT();
	const [location, navigate] = useLocation();
	const search = useSearch();
	const session = useQuery({
		queryKey: queryKeys.session,
		queryFn: () => sessionApi.get(),
		staleTime: 60_000,
	});
	const state = session.data;
	const signedIn = state?.authenticated;

	useEffect(() => {
		if (signedIn === false) {
			auth.getMutationCache().clear();
			void clearBrowserData();
		}
		if (!signedIn) return;
		const channel =
			typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(SESSION_ENDED);
		const end = () => {
			void auth.cancelQueries({ queryKey: queryKeys.session });
			auth.setQueryData<SessionState>(
				queryKeys.session,
				(current) => current && { ...current, authenticated: false, scope: null, via: null },
			);
		};
		const announce = () => {
			channel?.postMessage(null);
			end();
		};
		if (channel) channel.onmessage = end;
		window.addEventListener(SESSION_ENDED, announce);
		return () => {
			window.removeEventListener(SESSION_ENDED, announce);
			channel?.close();
		};
	}, [signedIn, auth]);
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
					description={t("auth.serverUnreachable", { message: errorText(t, session.error) })}
					onRetry={() => {
						void session.refetch();
					}}
				/>
			</div>
		);
	}
	if (state === undefined || target !== null) return <Checking />;
	if (!signedIn) return <>{children}</>;
	return (
		<SessionContext.Provider value={state}>
			<Owner createOwner={createOwner}>{children}</Owner>
		</SessionContext.Provider>
	);
}
