import {
	QueriesObserver,
	type QueryClient,
	QueryClientProvider,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	Activity,
	createContext,
	type ReactNode,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Router } from "wouter";
import { navigate, useHistoryState } from "wouter/use-browser-location";
import type { SessionState } from "../../shared/api.ts";
import {
	acceptSessionEnd,
	advanceSession,
	SESSION_ENDED,
	SESSION_EXPIRED,
	sessionGeneration,
} from "../data/client.ts";
import { errorText } from "../data/errors.ts";
import { useServerEvents } from "../data/events.ts";
import { queryKeys } from "../data/keys.ts";
import { clearBrowserData, clearCachedData } from "../data/privacy.ts";
import { gateRedirect, liffNotice, safeNext, sessionApi } from "../data/session.ts";
import { type TranslateFn, useT } from "../i18n/index.tsx";
import { LiffLinkDialog } from "../pages/LiffLinkDialog.tsx";
import { pageHeading, useFocusOnChange } from "../ui/focus.ts";
import { ErrorState, Spinner } from "../ui/index.ts";
import { useGuardedLocation, useGuardedNavigate } from "./NavigationGuard.tsx";
import { initialLaunch, ResumePlace } from "./ResumePlace.tsx";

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

interface Screen {
	readonly path: string;
	readonly search: string;
	readonly resumedEntry?: unknown;
}

function ServerEvents({ client }: { client: QueryClient }) {
	useServerEvents(client);
	return null;
}

/** A late response from this session must never populate the next session's cache. */
function Owner({
	createOwner,
	children,
	screen,
	visible,
}: GateProps & { screen: Screen; visible: boolean }) {
	const [client] = useState(createOwner);
	// A request that finishes after sign-out must not navigate away from the clean login URL.
	const active = useRef(false);
	useLayoutEffect(() => {
		active.current = visible;
		return () => {
			active.current = false;
		};
	}, [visible]);
	const guardedNavigate = useGuardedNavigate();
	const go: typeof navigate = (to, options) => {
		if (active.current) guardedNavigate(to, options);
	};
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
	// Activity disconnects query observers. Without a passive subscription, a long sign-in
	// can evict the data under a form and remount it with an empty draft on return.
	useLayoutEffect(() => {
		if (visible) return;
		const queries = client
			.getQueryCache()
			.getAll()
			.filter((query) => query.getObserversCount() > 0)
			.map(({ queryKey }) => ({ queryKey, enabled: false }));
		return new QueriesObserver(client, queries).subscribe(() => {});
	}, [client, visible]);
	// Activity hides portals too and disconnects effects (focus traps, uploads, subscriptions).
	// The client lives outside it so hiding the screen never runs the cache cleanup.
	return (
		<Activity mode={visible ? "visible" : "hidden"}>
			<ServerEvents client={client} />
			<QueryClientProvider client={client}>
				<Router hook={() => [screen.path, go]} searchHook={() => screen.search}>
					{children}
				</Router>
			</QueryClientProvider>
		</Activity>
	);
}

function useSessionQuery(auth: QueryClient) {
	return useQuery({
		queryKey: queryKeys.session,
		queryFn: async () => {
			const generation = sessionGeneration();
			const checked = await sessionApi.get();
			const current = auth.getQueryData<SessionState>(queryKeys.session);
			// A stream reconnect or focus check can overlap a successful sign-in.
			if (current && generation !== sessionGeneration()) return current;
			if (current && checked.authenticated !== current.authenticated) advanceSession();
			return checked;
		},
		staleTime: 60_000,
	});
}

function useSignedOutCleanup(
	auth: QueryClient,
	signedIn: boolean | undefined,
	setup: boolean | undefined,
) {
	const wasSignedIn = useRef(false);
	useEffect(() => {
		if (signedIn === false) {
			auth.getMutationCache().clear();
			if (wasSignedIn.current || setup) void clearBrowserData();
			else void clearCachedData();
		}
		wasSignedIn.current = signedIn === true;
	}, [signedIn, auth, setup]);
}

function listenForSessionEnd(auth: QueryClient, signOutOwner: () => void) {
	const channel =
		typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(SESSION_ENDED);
	const end = (explicit: boolean) => {
		const current = auth.getQueryData<SessionState>(queryKeys.session);
		if (current) {
			void auth.cancelQueries({ queryKey: queryKeys.session });
			auth.setQueryData<SessionState>(queryKeys.session, {
				...current,
				authenticated: false,
				scope: null,
				via: null,
			});
		}
		if (explicit) signOutOwner();
	};
	const announce = (type: typeof SESSION_ENDED | typeof SESSION_EXPIRED) => {
		const generation = advanceSession();
		channel?.postMessage({ type, generation });
		end(type === SESSION_ENDED);
	};
	const signOut = () => announce(SESSION_ENDED);
	const expire = () => {
		// A refused login is also a 401. Only announce expiry from an authenticated tab.
		if (!auth.getQueryData<SessionState>(queryKeys.session)?.authenticated) return;
		announce(SESSION_EXPIRED);
	};
	// Keep listening during recovery. A sign-out in another tab must discard hidden drafts too.
	if (channel)
		channel.onmessage = (event) => {
			const type = acceptSessionEnd(event.data);
			if (type) end(type === SESSION_ENDED);
		};
	window.addEventListener(SESSION_ENDED, signOut);
	window.addEventListener(SESSION_EXPIRED, expire);
	return () => {
		window.removeEventListener(SESSION_ENDED, signOut);
		window.removeEventListener(SESSION_EXPIRED, expire);
		channel?.close();
	};
}

function useFocusAfterSignIn(showingOwner: boolean, returningFromSignIn: RefObject<boolean>) {
	// The shell can't observe a path change across sign-in, when it is hidden or unmounted.
	useFocusOnChange(showingOwner, () => {
		if (!showingOwner || !returningFromSignIn.current) return null;
		returningFromSignIn.current = false;
		return document.activeElement === document.body ? pageHeading() : null;
	});
}

function useSessionScreen(auth: QueryClient, t: TranslateFn) {
	const { path, search, returning } = useGuardedLocation();
	const entry = useHistoryState<unknown>();
	const [screen, setScreen] = useState<Screen | null>(null);
	const session = useSessionQuery(auth);
	const state = session.data;
	const signedIn = state?.authenticated;

	useSignedOutCleanup(auth, signedIn, state?.setupRequired);
	const [signingOut, setSigningOut] = useState(false);
	useEffect(
		() =>
			listenForSessionEnd(auth, () => {
				setScreen(null);
				setSigningOut(true);
			}),
		[auth],
	);

	const target = signingOut
		? "/login"
		: state === undefined
			? null
			: gateRedirect(state, path, search);
	const visible = signedIn === true && target === null;
	const returningFromSignIn = useRef(false);
	const [offerLink, setOfferLink] = useState(false);
	useLayoutEffect(() => {
		if (!signedIn) {
			if (signedIn === false && target === null) returningFromSignIn.current = true;
			const title =
				path === "/setup"
					? t("auth.setupTitle")
					: screen
						? t("auth.signInAgain")
						: t("auth.loginTitle");
			document.title = signedIn === false ? `${title} — ${t("app.name")}` : t("app.name");
		}
		// Hide the owner immediately, but never replace an intermediate Back entry.
		if (returning) return;
		if (target !== null) {
			setSigningOut(false);
			// The server has just told this browser that a LINE identity is waiting. The dialog asks it again.
			if (liffNotice(search) === "line_pending") setOfferLink(true);
			// Route keys can include private filters. Keep those keys in memory for this
			// history entry only. Even navigating to the same path again ends recovery.
			if (signedIn && screen && target === safeNext(screen.path + screen.search)) {
				navigate(target, { replace: true, state: {} });
				setScreen({ ...screen, resumedEntry: window.history.state });
			} else {
				navigate(target, { replace: true });
			}
		} else if (visible && (!entry || entry !== screen?.resumedEntry)) {
			if (screen?.path !== path || screen.search !== search || screen.resumedEntry)
				setScreen({ path, search });
		}
	}, [target, returning, visible, signedIn, path, search, entry, screen, t]);

	useFocusAfterSignIn(visible && screen !== null, returningFromSignIn);
	return { session, state, signedIn, screen, target, visible, offerLink, setOfferLink };
}

export function AuthGate({ createOwner, children }: GateProps) {
	const [launch] = useState(initialLaunch);
	const auth = useQueryClient();
	const t = useT();
	const { session, state, signedIn, screen, target, visible, offerLink, setOfferLink } =
		useSessionScreen(auth, t);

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
	if (state === undefined) return <Checking />;
	return (
		<>
			{screen && (
				<SessionContext.Provider value={state}>
					<Owner screen={screen} visible={visible} createOwner={createOwner}>
						<ResumePlace launch={launch} path={screen.path} search={screen.search}>
							{children}
						</ResumePlace>
						{offerLink && <LiffLinkDialog onClose={() => setOfferLink(false)} />}
					</Owner>
				</SessionContext.Provider>
			)}
			{target !== null ? <Checking /> : !signedIn && children}
		</>
	);
}
