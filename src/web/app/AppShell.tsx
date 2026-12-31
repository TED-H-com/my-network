import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, MoreHorizontal, Search } from "lucide-react";
import {
	type ReactNode,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Link, useLocation, useSearch } from "wouter";
import type { UiLanguage } from "../../shared/vocab.ts";
import { uploads } from "../data/uploads.ts";
import { languageOptions, toHtmlLang, useLanguage, useT } from "../i18n/index.tsx";
import { pageHeading, useFocusOnChange } from "../ui/focus.ts";
import {
	Badge,
	Button,
	cx,
	IconButton,
	ListRow,
	OfflineBanner,
	SectionHeader,
	SegmentedControl,
	Sheet,
	useToast,
} from "../ui/index.ts";
import { ActiveCapture } from "./ActiveCapture.ts";
import { BrandMark } from "./BrandMark.tsx";
import { type PageBackTarget, PageHeaderProvider, usePageHeaderSnapshot } from "./PageHeader.tsx";

export {
	type PageBackTarget,
	PageHeader,
	type PageHeaderConfig,
	usePageHeader,
} from "./PageHeader.tsx";

import {
	type ActiveDestination,
	DESTINATIONS,
	type Destination,
	findActiveDestination,
	getActiveMoreRoutes,
	getActivePrimaryRoutes,
	getActiveRoutes,
	isNavPathActive,
	routeTitleKey,
} from "./routes.tsx";

export interface AppShellProps {
	readonly destinations?: readonly Destination[] | undefined;
	readonly reviewCount?: number | undefined;
	readonly children: ReactNode;
}

function arrangeMobileTabs(primaryRoutes: readonly ActiveDestination[]): ActiveDestination[] {
	const capture = primaryRoutes.find((route) => route.isCenterAction === true);
	if (capture === undefined) return [...primaryRoutes];
	const others = primaryRoutes.filter((route) => route.path !== capture.path);
	const middleIndex = Math.ceil(others.length / 2);
	return [...others.slice(0, middleIndex), capture, ...others.slice(middleIndex)];
}

function BackControl({ back }: { readonly back: PageBackTarget }) {
	const t = useT();
	const [, setLocation] = useLocation();

	const handleBack = () => {
		if (typeof back === "string") {
			setLocation(back);
		} else if (typeof back === "function") {
			back();
		} else if (back && typeof window !== "undefined") {
			window.history.back();
		}
	};

	return (
		<IconButton
			icon={ArrowLeft}
			label={t("nav.back")}
			variant="ghost"
			size="sm"
			onClick={handleBack}
			className="-ml-2"
		/>
	);
}

interface ShellHeaderBarsProps {
	readonly activeRoutes: readonly ActiveDestination[];
	readonly destinations: readonly Destination[];
}

function ShellHeaderBars({ activeRoutes, destinations }: ShellHeaderBarsProps) {
	const t = useT();
	const [location, setLocation] = useLocation();
	const headerConfig = usePageHeaderSnapshot(location);

	const matchedRoute = findActiveDestination(location, destinations);
	const fallbackTitle = t(routeTitleKey(matchedRoute, useSearch()));
	const resolvedTitle = headerConfig.title ?? fallbackTitle;

	const searchRoute = activeRoutes.find((route) => route.path === "/search");
	const settingsActive = activeRoutes.some((route) => route.path === "/settings");
	const showSearchButton = searchRoute !== undefined && !isNavPathActive("/search", location);

	useLayoutEffect(() => {
		if (typeof document === "undefined") return;
		const plainTitle = typeof resolvedTitle === "string" ? resolvedTitle : fallbackTitle;
		const appName = t("app.name");
		document.title = plainTitle === appName ? appName : `${plainTitle} — ${appName}`;
	}, [resolvedTitle, fallbackTitle, t]);

	const hasBack = headerConfig.back !== undefined && headerConfig.back !== false;

	return (
		<>
			{/* Phone top app bar (< 768px) */}
			<header
				data-app-chrome
				className="sticky top-0 z-20 border-b border-hairline bg-surface/95 backdrop-blur-sm pt-safe md:hidden"
			>
				<div className="flex min-h-14 items-center justify-between gap-2 px-page py-1.5">
					<div className="flex min-w-0 flex-1 items-center gap-2">
						{hasBack && headerConfig.back !== undefined ? (
							<BackControl back={headerConfig.back} />
						) : (
							<BrandMark className="size-7" />
						)}
						<h1
							tabIndex={-1}
							className="m-0 wrap-anywhere text-[1.3125rem] font-semibold leading-tight text-ink-primary"
						>
							{resolvedTitle}
						</h1>
					</div>

					<div className="flex shrink-0 items-center gap-1.5">
						{showSearchButton && (
							<IconButton
								icon={Search}
								label={t("nav.search")}
								variant="ghost"
								size="sm"
								onClick={() => setLocation("/search")}
							/>
						)}
						{headerConfig.actions !== undefined && (
							<div className="flex items-center gap-1.5">{headerConfig.actions}</div>
						)}
						{!settingsActive && <LanguageToggle />}
					</div>
				</div>
			</header>

			{/* Tablet & desktop sticky page header (>= 768px) */}
			<header
				data-app-chrome
				className="sticky top-0 z-10 hidden border-b border-hairline bg-surface/95 backdrop-blur-sm md:block"
			>
				<div className="mx-auto flex min-h-16 max-w-5xl items-center justify-between gap-4 px-page py-2">
					<div className="flex min-w-0 flex-1 items-center gap-2.5">
						{hasBack && headerConfig.back !== undefined && <BackControl back={headerConfig.back} />}
						<h1
							tabIndex={-1}
							className="m-0 truncate text-[1.375rem] font-semibold leading-tight text-ink-primary lg:text-2xl"
						>
							{resolvedTitle}
						</h1>
					</div>

					<div className="flex shrink-0 items-center gap-2.5">
						{showSearchButton && (
							<IconButton
								icon={Search}
								label={t("nav.search")}
								variant="secondary"
								size="sm"
								onClick={() => setLocation("/search")}
							/>
						)}
						{headerConfig.actions !== undefined && (
							<div className="flex items-center gap-2">{headerConfig.actions}</div>
						)}
					</div>
				</div>
			</header>
		</>
	);
}

function WaitingUploads({ className }: { className?: string }) {
	const t = useT();
	const { items } = useSyncExternalStore(uploads.subscribe, uploads.snapshot);
	const count = items.length;
	if (count === 0) return null;
	const label = t(
		items.some((item) => item.nextAt === null) ? "capture.unsent" : "capture.queued",
		{ count },
	);
	return (
		<Link
			href="/cards"
			aria-label={label}
			title={label}
			className={cx(
				"flex min-h-11 min-w-11 items-center justify-center rounded-full no-underline",
				className,
			)}
		>
			<Badge tone="brand">{count}</Badge>
		</Link>
	);
}

function UploadNotices() {
	const [path] = useLocation();
	const activeCapture = useContext(ActiveCapture);
	const { items, completed: count } = useSyncExternalStore(uploads.subscribe, uploads.snapshot);
	const empty = items.length === 0;
	const t = useT();
	const client = useQueryClient();
	const toast = useToast();

	// biome-ignore lint/correctness/useExhaustiveDependencies: Leaving a path, or the shell, ends the count that finished there.
	useLayoutEffect(() => () => uploads.clearFinalCount(), [path]);

	useEffect(
		() =>
			uploads.onSuccess((key) => {
				void client.invalidateQueries();
				// Keep one inline notice through the drain. Only the final count
				// enters the live region, even if the last row is discarded.
				const { items, completed } = uploads.snapshot();
				if (items.length || completed > 1) return;
				// The visible capture result already announces its own successful upload.
				toast.success(
					<span aria-hidden={activeCapture?.current === key}>{t("capture.uploaded")}</span>,
				);
			}),
		[activeCapture, client, t, toast],
	);

	useEffect(
		() =>
			uploads.onDeleted(() => {
				void client.invalidateQueries();
				toast.info(
					(translate, count) => {
						const message = translate("capture.deleted");
						return count === 1 ? message : `${message} × ${count}`;
					},
					{ id: "upload-deleted", durationMs: 0, countRepeats: true },
				);
			}),
		[client, toast],
	);
	useEffect(() => uploads.start(), []);
	const message = t("capture.uploadedCount", { count });
	return (
		<div className="text-sm font-semibold text-success-700">
			{count > 0 && !empty && <p className="mb-3">{message}</p>}
			<output aria-live="polite" className="block mb-3 empty:sr-only">
				{count > 1 && empty && message}
			</output>
		</div>
	);
}

function LanguageSelector() {
	const t = useT();
	const { language, setLanguage } = useLanguage();
	return (
		<SegmentedControl<UiLanguage>
			fullWidth
			ariaLabel={t("nav.language")}
			value={language}
			onChange={setLanguage}
			options={languageOptions(t)}
		/>
	);
}

function LanguageToggle() {
	const t = useT();
	const { language, setLanguage } = useLanguage();
	const next = language === "zh-TW" ? "en" : "zh-TW";
	const glyph = t(next === "en" ? "nav.langShortEn" : "nav.langShortZh");
	const action = t(next === "en" ? "nav.switchLanguageToEn" : "nav.switchLanguageToZh");
	return (
		<button
			type="button"
			aria-label={t("nav.languageToggle", { glyph, action })}
			title={action}
			onClick={() => setLanguage(next)}
			className={cx(
				"inline-flex size-11 shrink-0 items-center justify-center rounded-[var(--radius-control)]",
				"border border-control-border bg-surface text-xs font-semibold text-ink-secondary",
				"hover:bg-surface-subtle hover:text-ink-primary transition-colors cursor-pointer",
			)}
		>
			<span lang={toHtmlLang(next)}>{glyph}</span>
		</button>
	);
}

function SidebarLanguage() {
	return (
		<div className="shrink-0 border-t border-hairline p-2.5 pb-[max(0.625rem,var(--safe-bottom))] lg:p-4 lg:pb-[max(1rem,var(--safe-bottom))]">
			<div className="hidden lg:block">
				<LanguageSelector />
			</div>
			<div className="flex justify-center lg:hidden">
				<LanguageToggle />
			</div>
		</div>
	);
}

function SidebarCapture({ route }: { route: ActiveDestination }) {
	const t = useT();
	const [, setLocation] = useLocation();
	return (
		<div className="flex flex-col items-center px-3 pt-4 lg:flex-row lg:px-4">
			<div className="hidden lg:block lg:flex-1">
				<Button
					variant="primary"
					fullWidth
					leadingIcon={route.icon}
					onClick={() => setLocation(route.path)}
				>
					{t(route.titleKey)}
				</Button>
			</div>
			<div className="flex justify-center lg:hidden">
				<IconButton
					icon={route.icon}
					label={t(route.titleKey)}
					variant="primary"
					onClick={() => setLocation(route.path)}
				/>
			</div>
			<WaitingUploads />
		</div>
	);
}

interface NavLinkProps {
	route: ActiveDestination;
	location: string;
}

function SidebarLink({ route, location, reviewCount }: NavLinkProps & { reviewCount: number }) {
	const t = useT();
	const Icon = route.icon;
	const active = isNavPathActive(route.path, location);
	const label = t(route.titleKey);
	const badgeValue = route.supportsBadge === true && reviewCount > 0 ? reviewCount : undefined;

	return (
		<Link
			href={route.path}
			aria-label={
				badgeValue === undefined
					? label
					: t(badgeValue === 1 ? "nav.reviewOne" : "nav.reviewCount", { label, count: badgeValue })
			}
			title={label}
			aria-current={active ? "page" : undefined}
			className={cx(
				"group relative flex min-h-11 items-center justify-center rounded-[var(--radius-control)] px-2.5 py-2",
				"text-sm font-medium no-underline transition-colors lg:justify-start lg:gap-3 lg:px-3.5",
				active
					? "bg-surface-tint font-semibold text-brand-700"
					: "text-ink-secondary hover:bg-surface-subtle hover:text-ink-primary",
			)}
		>
			<Icon
				aria-hidden="true"
				className={cx(
					"size-5 shrink-0",
					active ? "text-brand-700" : "text-ink-secondary group-hover:text-ink-primary",
				)}
			/>
			<span className="hidden min-w-0 flex-1 wrap-anywhere lg:inline">{label}</span>
			{badgeValue !== undefined && (
				<>
					<Badge tone="brand" className="hidden lg:inline-flex">
						{badgeValue}
					</Badge>
					<span
						aria-hidden="true"
						className="absolute right-2 top-2 size-2 rounded-full bg-brand-500 lg:hidden"
					/>
				</>
			)}
		</Link>
	);
}

interface NavigationProps {
	primaryRoutes: readonly ActiveDestination[];
	moreRoutes: readonly ActiveDestination[];
	reviewCount: number;
	location: string;
}

function Sidebar({
	primaryRoutes,
	moreRoutes,
	captureRoute,
	reviewCount,
	location,
}: NavigationProps & { captureRoute: ActiveDestination | undefined }) {
	const t = useT();
	const { language } = useLanguage();
	const sidebarPrimaryRoutes = primaryRoutes.filter((route) => !route.isCenterAction);
	const renderSidebarLink = (route: ActiveDestination) => (
		<SidebarLink key={route.path} route={route} location={location} reviewCount={reviewCount} />
	);
	return (
		<aside
			data-app-chrome
			aria-label={t("nav.sidebarNavLabel")}
			className={cx(
				"fixed inset-y-0 left-0 z-20 hidden flex-col border-r border-hairline bg-surface pl-safe",
				"md:flex md:w-[var(--spacing-sidebar-rail)] lg:w-[var(--spacing-sidebar)]",
			)}
		>
			{/* Product mark */}
			<div className="flex h-16 shrink-0 items-center justify-center border-b border-hairline px-3 lg:justify-start lg:px-5">
				<Link
					href="/"
					aria-label={t("app.fullName")}
					className="flex min-h-11 min-w-11 items-center gap-3 rounded-[var(--radius-control)] no-underline"
				>
					<BrandMark className="size-9" />
					<div className="hidden min-w-0 flex-col leading-tight lg:flex">
						<span className="truncate text-base font-semibold text-ink-primary">
							{t("app.name")}
						</span>
						<span className="truncate text-xs text-ink-tertiary">
							{language === "zh-TW" ? t("app.englishName") : "我的人脈"}
						</span>
					</div>
				</Link>
			</div>
			{captureRoute !== undefined && <SidebarCapture route={captureRoute} />}
			<nav
				aria-label={t("nav.sidebarNavLabel")}
				className="flex-1 overflow-y-auto px-2.5 py-4 lg:px-3.5"
			>
				<div className="flex flex-col gap-1">
					{(captureRoute !== undefined ? sidebarPrimaryRoutes : primaryRoutes).map(
						renderSidebarLink,
					)}
				</div>

				{moreRoutes.length > 0 && (
					<div className="mt-5 border-t border-hairline pt-4">
						<div className="hidden px-2 pb-1 lg:block">
							<SectionHeader title={t("nav.moreSection")} className="py-0" />
						</div>
						<div className="flex flex-col gap-1">{moreRoutes.map(renderSidebarLink)}</div>
					</div>
				)}
			</nav>
			<SidebarLanguage />
		</aside>
	);
}

function MobileTab({ route, location }: NavLinkProps) {
	const t = useT();
	const Icon = route.icon;
	const active = isNavPathActive(route.path, location);
	const label = t(route.titleKey);

	if (route.isCenterAction) {
		return (
			<div className="relative">
				<Link
					href={route.path}
					aria-current={active ? "page" : undefined}
					className="flex min-h-11 min-w-16 flex-col items-center gap-1 no-underline"
				>
					<span
						className={cx(
							"-mt-5 inline-flex size-12 items-center justify-center rounded-full",
							"border-2 border-surface bg-brand-700 text-on-accent transition-colors",
							"hover:bg-brand-900 active:bg-brand-900",
						)}
					>
						<Icon aria-hidden="true" className="size-5" />
					</span>
					<span
						className={cx(
							"text-[0.6875rem] font-medium leading-none",
							active ? "text-brand-700" : "text-ink-secondary",
						)}
					>
						{label}
					</span>
				</Link>
				<WaitingUploads className="absolute -right-5 -top-11" />
			</div>
		);
	}

	return (
		<Link
			href={route.path}
			aria-current={active ? "page" : undefined}
			className={cx(
				"flex min-h-11 min-w-14 flex-1 flex-col items-center justify-center gap-1 rounded-[var(--radius-control)] py-1 no-underline transition-colors",
				active ? "text-brand-700" : "text-ink-secondary hover:text-ink-primary",
			)}
		>
			<Icon aria-hidden="true" className="size-5" />
			<span className="max-w-full px-1 text-center text-[0.6875rem] font-medium leading-none wrap-anywhere">
				{label}
			</span>
		</Link>
	);
}

interface MoreMenuProps {
	moreRoutes: readonly ActiveDestination[];
	reviewCount: number;
	moreOpen: boolean;
	setMoreOpen: (open: boolean) => void;
}

function MoreButton({
	moreRoutes,
	reviewCount,
	moreOpen,
	setMoreOpen,
	location,
}: MoreMenuProps & { location: string }) {
	const t = useT();
	const isInMoreDestination = moreRoutes.some((route) => isNavPathActive(route.path, location));
	return (
		<button
			type="button"
			aria-expanded={moreOpen}
			onClick={() => setMoreOpen(true)}
			className={cx(
				"relative flex min-h-11 min-w-14 flex-1 flex-col items-center justify-center gap-1 rounded-[var(--radius-control)] py-1 transition-colors cursor-pointer",
				moreOpen || isInMoreDestination
					? "text-brand-700"
					: "text-ink-secondary hover:text-ink-primary",
			)}
		>
			<MoreHorizontal aria-hidden="true" className="size-5" />
			<span className="text-[0.6875rem] font-medium leading-none">{t("nav.more")}</span>
			{reviewCount > 0 && moreRoutes.some((route) => route.supportsBadge === true) && (
				<span className="absolute right-3 top-1.5 size-2 rounded-full bg-brand-500">
					<span className="sr-only">{t("nav.reviewPending")}</span>
				</span>
			)}
		</button>
	);
}

function MoreSheet({ moreRoutes, reviewCount, moreOpen, setMoreOpen }: MoreMenuProps) {
	const t = useT();
	return (
		<Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title={t("nav.moreSection")}>
			<div className="flex flex-col gap-1">
				{moreRoutes.map((route) => {
					const Icon = route.icon;
					const badgeValue =
						route.supportsBadge === true && reviewCount > 0 ? reviewCount : undefined;
					return (
						<ListRow
							key={route.path}
							href={route.path}
							onClick={() => setMoreOpen(false)}
							leading={
								<span className="inline-flex size-9 items-center justify-center rounded-lg bg-surface-subtle text-brand-700">
									<Icon aria-hidden="true" className="size-[18px]" />
								</span>
							}
							title={t(route.titleKey)}
							trailing={
								badgeValue !== undefined ? <Badge tone="brand">{badgeValue}</Badge> : undefined
							}
						/>
					);
				})}
			</div>

			<div className="mt-6 border-t border-hairline pt-4">
				<SectionHeader title={t("nav.language")} />
				<LanguageSelector />
			</div>
		</Sheet>
	);
}

function MobileNavigation({ primaryRoutes, moreRoutes, reviewCount, location }: NavigationProps) {
	const t = useT();
	const [moreOpen, setMoreOpen] = useState(false);
	const menu = { moreRoutes, reviewCount, moreOpen, setMoreOpen };
	if (primaryRoutes.length === 0 && moreRoutes.length === 0) return null;
	return (
		<>
			<nav
				data-app-chrome
				aria-label={t("nav.primaryNavLabel")}
				className="fixed inset-x-0 bottom-0 z-20 border-t border-hairline bg-surface/95 backdrop-blur-sm pb-safe px-safe md:hidden"
			>
				<div className="mx-auto flex max-w-md items-end justify-around px-2 py-1.5">
					{primaryRoutes.map((route) => (
						<MobileTab key={route.path} route={route} location={location} />
					))}
					{moreRoutes.length > 0 && <MoreButton {...menu} location={location} />}
				</div>
			</nav>
			{moreRoutes.length > 0 && <MoreSheet {...menu} />}
		</>
	);
}

export function AppShell({
	destinations = DESTINATIONS,
	reviewCount = 0,
	children,
}: AppShellProps) {
	const t = useT();
	const [location] = useLocation();
	const activeCapture = useRef<string | undefined>(undefined);
	// A persistent control can still have focus from the previous path. Only defer to
	// focus placed by the destination itself, including autoFocus and step headings.
	const focusedPath = useRef<string | null>(null);
	useFocusOnChange(location, () => {
		if (focusedPath.current === location && document.activeElement?.closest("main")) return null;
		return pageHeading();
	});
	const activeRoutes = getActiveRoutes(destinations);
	const primaryRoutes = getActivePrimaryRoutes(destinations);
	const moreRoutes = getActiveMoreRoutes(destinations);
	const captureRoute = activeRoutes.find((route) => route.path === "/capture");
	const mobileTabs = arrangeMobileTabs(primaryRoutes);
	const showMobileTabBar = mobileTabs.length > 0 || moreRoutes.length > 0;
	return (
		<PageHeaderProvider>
			<div className="min-h-dvh bg-surface text-ink-primary">
				<a
					href="#main-content"
					data-print-hide
					className={cx(
						"sr-only left-4 top-4 focus:not-sr-only focus:fixed focus:z-50",
						"focus:rounded-[var(--radius-control)] focus:bg-brand-700 focus:px-4 focus:py-2.5",
						"focus:text-sm focus:font-medium focus:text-on-accent",
					)}
				>
					{t("app.skipToContent")}
				</a>

				{/* Left sidebar: icon rail on 768..1023px, full 248px sidebar on >= 1024px */}
				<Sidebar
					primaryRoutes={primaryRoutes}
					moreRoutes={moreRoutes}
					captureRoute={captureRoute}
					reviewCount={reviewCount}
					location={location}
				/>

				{/* Main content column */}
				<div
					data-app-shell-offset
					className="flex min-h-dvh flex-col md:pl-[var(--spacing-sidebar-rail)] lg:pl-[var(--spacing-sidebar)]"
				>
					<OfflineBanner />
					<ShellHeaderBars activeRoutes={activeRoutes} destinations={destinations} />

					<main
						id="main-content"
						data-app-main
						onFocusCapture={() => {
							focusedPath.current = location;
						}}
						className={cx(
							"mx-auto w-full max-w-5xl flex-1 px-page pt-5 md:pt-7 md:pb-12",
							showMobileTabBar ? "pb-28" : "pb-10",
						)}
					>
						<ActiveCapture value={activeCapture}>
							<UploadNotices />
							{children}
						</ActiveCapture>
					</main>
				</div>

				<MobileNavigation
					primaryRoutes={mobileTabs}
					moreRoutes={moreRoutes}
					reviewCount={reviewCount}
					location={location}
				/>
			</div>
		</PageHeaderProvider>
	);
}
