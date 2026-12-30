import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Compass } from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { Redirect, Route, Router, Switch, useLocation } from "wouter";
import { ApiError } from "../data/client.ts";
import { useDashboard } from "../data/overview.ts";
import { LanguageProvider, useT } from "../i18n/index.tsx";
import {
	Button,
	ConfirmProvider,
	EmptyState,
	ErrorBoundary,
	Skeleton,
	ToastProvider,
	useToast,
} from "../ui/index.ts";
import { AppShell } from "./AppShell.tsx";
import { AuthGate } from "./AuthGate.tsx";
import { NavigationGuardProvider } from "./NavigationGuard.tsx";
import { usePageHeader } from "./PageHeader.tsx";
import {
	DESTINATIONS,
	findActiveDestination,
	getActiveRoutes,
	getHomeRedirectPath,
} from "./routes.tsx";
import { subscribeSwUpdate } from "./swRegistration.ts";

const DevGalleryPage = import.meta.env.DEV ? lazy(() => import("../pages/DevGallery.tsx")) : null;

/** Limit each wait to a minute so a long provider cooldown cannot stall an interactive query. */
function requestedDelay(error: ApiError): number | undefined {
	if (error.code !== "busy" && error.code !== "rate_limited" && error.status !== 503)
		return undefined;
	const seconds = error.details.retryAfterSeconds;
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
		? Math.min(seconds * 1000, 60_000)
		: undefined;
}

function retryDelay(failureCount: number, error: unknown): number {
	const delay = error instanceof ApiError ? requestedDelay(error) : undefined;
	// TanStack Query's default exponential backoff for failures without a server delay.
	return delay ?? Math.min(1000 * 2 ** failureCount, 30_000);
}

/** Only retry a rate limit when the server says when to try again. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
	if (failureCount >= 2) return false;
	if (!(error instanceof ApiError)) return failureCount < 1;
	if (error.code === "rate_limited") return requestedDelay(error) !== undefined;
	return error.code === "network" || error.status >= 500;
}

export function createDefaultQueryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 15_000,
				retry: shouldRetry,
				retryDelay,
			},
		},
	});
}

function PageLoadingFallback() {
	return (
		<div className="flex flex-col gap-4 py-2">
			<Skeleton variant="line" className="h-6 w-44" />
			<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
				<Skeleton variant="card" />
				<Skeleton variant="card" />
				<Skeleton variant="card" />
				<Skeleton variant="card" />
			</div>
		</div>
	);
}

function NotFoundPage() {
	const t = useT();
	const [, setLocation] = useLocation();
	usePageHeader({ title: t("notFound.title") });

	return (
		<div className="py-6">
			<EmptyState
				icon={Compass}
				titleAs="p"
				title={t("notFound.title")}
				description={t("notFound.description")}
				action={
					<Button variant="primary" onClick={() => setLocation("/")}>
						{t("notFound.goHome")}
					</Button>
				}
			/>
		</div>
	);
}

function SwUpdateToastBridge() {
	const { showToast } = useToast();
	const announced = useRef<(() => void) | null>(null);

	useEffect(() => {
		return subscribeSwUpdate((applyUpdate) => {
			// Resubscribing after a language change or sign-in replays the same worker's action.
			if (announced.current === applyUpdate) return;
			announced.current = applyUpdate;
			showToast({
				id: "sw-update-available",
				variant: "info",
				durationMs: 0,
				message: (t) => t("app.updateAvailable"),
				action: {
					label: (t) => t("app.reload"),
					onClick: applyUpdate,
				},
			});
		});
	}, [showToast]);

	return null;
}

/** The shell's review count comes from the dashboard, so only screens with the shell ask for it. */
function Shell({ children }: { readonly children: ReactNode }) {
	const dashboard = useDashboard();
	return <AppShell reviewCount={dashboard.data?.review.total}>{children}</AppShell>;
}

function RoutedViewport() {
	const [location] = useLocation();
	const activeRoutes = getActiveRoutes(DESTINATIONS);
	const homeRedirect = getHomeRedirectPath(DESTINATIONS);
	const currentDestination = findActiveDestination(location, DESTINATIONS);
	const withoutChrome = currentDestination?.chrome === "none";

	const routesSwitch = (
		<ErrorBoundary resetKey={location}>
			{/* Drop the previous screen even if Back interrupts the next route's lazy load. */}
			<Suspense key={currentDestination?.path} fallback={<PageLoadingFallback />}>
				<Switch>
					{DevGalleryPage !== null && (
						<Route path="/__gallery">
							<DevGalleryPage />
						</Route>
					)}

					{homeRedirect !== null && (
						<Route path="/">
							<Redirect to={homeRedirect} replace />
						</Route>
					)}

					{activeRoutes.map((route) => {
						const PageComponent = route.component;
						return (
							<Route key={route.path} path={route.path}>
								{(params) => <PageComponent params={params} />}
							</Route>
						);
					})}

					<Route>
						<NotFoundPage />
					</Route>
				</Switch>
			</Suspense>
		</ErrorBoundary>
	);

	if (withoutChrome) {
		return routesSwitch;
	}

	return <Shell>{routesSwitch}</Shell>;
}

export interface AppProps {
	readonly queryClient?: QueryClient | undefined;
}

export function App({ queryClient }: AppProps) {
	// Keep public login metadata separate so the entire owner's cache can be discarded.
	const [auth] = useState(createDefaultQueryClient);

	return (
		<QueryClientProvider client={auth}>
			<LanguageProvider>
				<NavigationGuardProvider>
					<Router>
						<AuthGate createOwner={() => queryClient ?? createDefaultQueryClient()}>
							<ToastProvider>
								<ConfirmProvider>
									<ErrorBoundary>
										<SwUpdateToastBridge />
										<RoutedViewport />
									</ErrorBoundary>
								</ConfirmProvider>
							</ToastProvider>
						</AuthGate>
					</Router>
				</NavigationGuardProvider>
			</LanguageProvider>
		</QueryClientProvider>
	);
}
