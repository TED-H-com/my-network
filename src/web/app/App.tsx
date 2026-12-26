import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Compass } from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { Redirect, Route, Router, Switch, useLocation } from "wouter";
import { ApiError } from "../data/client.ts";
import { queryKeys } from "../data/keys.ts";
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
import { usePageHeader } from "./PageHeader.tsx";
import {
	DESTINATIONS,
	findActiveDestination,
	getActiveRoutes,
	getHomeRedirectPath,
} from "./routes.tsx";
import { subscribeSwUpdate } from "./swRegistration.ts";

const DevGalleryPage = import.meta.env.DEV ? lazy(() => import("../pages/DevGallery.tsx")) : null;

/** Retries only what may pass on a second try: a dropped connection or a server error. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
	if (failureCount >= 2) return false;
	if (!(error instanceof ApiError)) return failureCount < 1;
	return error.code === "network" || error.status >= 500;
}

export function createDefaultQueryClient(): QueryClient {
	// A 401 anywhere means the session ended: refresh the sign-in state and let AuthGate decide.
	const onError = (error: unknown) => {
		if (error instanceof ApiError && error.status === 401) {
			void client.invalidateQueries({ queryKey: queryKeys.session });
		}
	};
	const client: QueryClient = new QueryClient({
		queryCache: new QueryCache({ onError }),
		mutationCache: new MutationCache({ onError }),
		defaultOptions: {
			queries: {
				staleTime: 15_000,
				retry: shouldRetry,
			},
		},
	});
	return client;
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
	const t = useT();
	const { showToast } = useToast();

	useEffect(() => {
		return subscribeSwUpdate((applyUpdate) => {
			showToast({
				id: "sw-update-available",
				variant: "info",
				durationMs: 0,
				message: t("app.updateAvailable"),
				action: {
					label: t("app.reload"),
					onClick: applyUpdate,
				},
			});
		});
	}, [showToast, t]);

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
		<ErrorBoundary>
			<Suspense fallback={<PageLoadingFallback />}>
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
	const [defaultClient] = useState(createDefaultQueryClient);
	const client = queryClient ?? defaultClient;

	return (
		<QueryClientProvider client={client}>
			<LanguageProvider>
				<ToastProvider>
					<ConfirmProvider>
						<ErrorBoundary>
							<SwUpdateToastBridge />
							<Router>
								<AuthGate>
									<RoutedViewport />
								</AuthGate>
							</Router>
						</ErrorBoundary>
					</ConfirmProvider>
				</ToastProvider>
			</LanguageProvider>
		</QueryClientProvider>
	);
}
