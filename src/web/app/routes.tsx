import {
	Building2,
	Camera,
	ClipboardCheck,
	Contact,
	CreditCard,
	Download,
	LayoutGrid,
	LogIn,
	type LucideIcon,
	Printer,
	Search,
	Settings,
	SlidersHorizontal,
	Tags,
	User,
	Users,
} from "lucide-react";
import { type ComponentType, lazy } from "react";
import Capture from "../features/cards/Capture.tsx";
import type { TranslationKey } from "../i18n/index.tsx";
import { ModuleLoadError } from "../ui/ErrorBoundary.tsx";

export type NavPlacement = "primary" | "more" | "hidden";
export type RouteChrome = "shell" | "none";

export interface RoutePageProps {
	readonly params?: Readonly<Record<string, string | undefined>> | undefined;
}

type PageComponent = ComponentType<RoutePageProps>;

function lazyPage(load: () => Promise<{ default: PageComponent }>): PageComponent {
	return lazy(async () => {
		try {
			return await load();
		} catch (cause) {
			throw new ModuleLoadError(cause instanceof Error ? cause.message : String(cause), { cause });
		}
	});
}

export interface Destination {
	readonly path: string;
	readonly titleKey: TranslationKey;
	readonly icon: LucideIcon;
	readonly nav: NavPlacement;
	readonly chrome?: RouteChrome | undefined;
	readonly isCenterAction?: boolean | undefined;
	readonly supportsBadge?: boolean | undefined;
	readonly component?: PageComponent | undefined;
}

export interface ActiveDestination extends Destination {
	readonly component: PageComponent;
}

const PeoplePage: PageComponent = lazyPage(() => import("../features/people/People.tsx"));
const EditorPage: PageComponent = lazyPage(() => import("../features/people/Editor.tsx"));
const MyCardsPage: PageComponent = lazyPage(() => import("../features/people/MyCards.tsx"));
const CardWallPage: PageComponent = lazyPage(() =>
	import("../pages/CardWall.tsx").then((mod) => ({ default: mod.CardWall })),
);
const LoginPage: PageComponent = lazyPage(() =>
	import("../pages/Login.tsx").then((mod) => ({ default: mod.Login })),
);
const SetupPage: PageComponent = lazyPage(() =>
	import("../pages/Setup.tsx").then((mod) => ({ default: mod.Setup })),
);

/**
 * Complete product route registry. Add `component: lazyPage(() => import("../pages/..."))` to an
 * entry to activate its route and navigation affordances across phone, tablet and desktop shells.
 */
export const DESTINATIONS: readonly Destination[] = [
	{
		path: "/",
		titleKey: "nav.dashboard",
		icon: LayoutGrid,
		nav: "primary",
		component: lazyPage(() => import("../features/overview/Dashboard.tsx")),
	},
	{
		path: "/people",
		titleKey: "nav.people",
		icon: Users,
		nav: "primary",
		component: PeoplePage,
	},
	{
		path: "/people/new",
		titleKey: "people.create",
		icon: User,
		nav: "hidden",
		component: EditorPage,
	},
	{
		path: "/people/:id/edit",
		titleKey: "people.edit",
		icon: User,
		nav: "hidden",
		component: EditorPage,
	},
	{
		path: "/people/:id",
		titleKey: "nav.personDetail",
		icon: User,
		nav: "hidden",
		component: PeoplePage,
	},
	{
		path: "/capture",
		// The entire capture workflow must be available before the first offline visit.
		component: Capture,
		titleKey: "nav.capture",
		icon: Camera,
		nav: "primary",
		isCenterAction: true,
	},
	{
		path: "/cards",
		titleKey: "nav.cards",
		icon: CreditCard,
		nav: "primary",
		component: CardWallPage,
	},
	{
		path: "/cards/compare/:id",
		component: lazyPage(() => import("../features/cards/Comparison.tsx")),
		titleKey: "cards.compare.title",
		icon: CreditCard,
		nav: "hidden",
	},
	{
		path: "/cards/:id",
		component: lazyPage(() => import("../features/cards/CardDetail.tsx")),
		titleKey: "nav.cardDetail",
		icon: CreditCard,
		nav: "hidden",
	},
	{
		path: "/organizations",
		titleKey: "nav.organizations",
		icon: Building2,
		nav: "more",
		component: lazyPage(() => import("../features/overview/Organizations.tsx")),
	},
	{
		path: "/organizations/:id",
		titleKey: "nav.organizationDetail",
		icon: Building2,
		nav: "hidden",
		component: lazyPage(() => import("../features/overview/Organization.tsx")),
	},
	{
		path: "/tags",
		titleKey: "nav.tags",
		icon: Tags,
		nav: "more",
		component: lazyPage(() => import("../features/overview/Tags.tsx")),
	},
	{
		path: "/review",
		titleKey: "nav.review",
		icon: ClipboardCheck,
		nav: "more",
		supportsBadge: true,
		component: lazyPage(() => import("../features/overview/Review.tsx")),
	},
	{
		path: "/search",
		titleKey: "nav.search",
		icon: Search,
		nav: "more",
		component: lazyPage(() => import("../features/overview/Search.tsx")),
	},
	{
		path: "/me",
		titleKey: "nav.me",
		icon: Contact,
		nav: "more",
		component: MyCardsPage,
	},
	{
		path: "/print",
		component: lazyPage(() => import("../features/admin/Print.tsx")),
		titleKey: "nav.print",
		icon: Printer,
		nav: "more",
	},
	{
		path: "/export",
		component: lazyPage(() => import("../features/admin/Export.tsx")),
		titleKey: "nav.export",
		icon: Download,
		nav: "more",
	},
	{
		path: "/settings",
		component: lazyPage(() => import("../features/admin/Settings.tsx")),
		titleKey: "nav.settings",
		icon: Settings,
		nav: "more",
	},
	{
		path: "/login",
		titleKey: "nav.login",
		icon: LogIn,
		nav: "hidden",
		chrome: "none",
		component: LoginPage,
	},
	{
		path: "/setup",
		titleKey: "nav.setup",
		icon: SlidersHorizontal,
		nav: "hidden",
		chrome: "none",
		component: SetupPage,
	},
];

function isActiveDestination(entry: Destination): entry is ActiveDestination {
	return entry.component !== undefined;
}

export function getActiveRoutes(
	destinations: readonly Destination[] = DESTINATIONS,
): ActiveDestination[] {
	return destinations.filter(isActiveDestination);
}

export function getActivePrimaryRoutes(
	destinations: readonly Destination[] = DESTINATIONS,
): ActiveDestination[] {
	return getActiveRoutes(destinations).filter((entry) => entry.nav === "primary");
}

export function getActiveMoreRoutes(
	destinations: readonly Destination[] = DESTINATIONS,
): ActiveDestination[] {
	return getActiveRoutes(destinations).filter((entry) => entry.nav === "more");
}

/**
 * Returns the first active primary route when `/` has no page component yet, or `null` once `/`
 * is activated with its own component.
 */
export function getHomeRedirectPath(
	destinations: readonly Destination[] = DESTINATIONS,
): string | null {
	const active = getActiveRoutes(destinations);
	if (active.some((entry) => entry.path === "/")) return null;
	const firstPrimary = active.find((entry) => entry.nav === "primary");
	return firstPrimary?.path ?? null;
}

function splitSegments(path: string): string[] {
	const clean = path.split("?")[0] ?? "/";
	return clean.split("/").filter((segment) => segment !== "");
}

export function matchPathPattern(pattern: string, pathname: string): boolean {
	const patternSegments = splitSegments(pattern);
	const pathSegments = splitSegments(pathname);
	if (patternSegments.length !== pathSegments.length) return false;
	for (let i = 0; i < patternSegments.length; i += 1) {
		const expected = patternSegments[i];
		const actual = pathSegments[i];
		if (expected === undefined || actual === undefined) return false;
		if (expected.startsWith(":")) continue;
		if (expected !== actual) return false;
	}
	return true;
}

export function isNavPathActive(navPath: string, pathname: string): boolean {
	if (navPath === "/") return splitSegments(pathname).length === 0;
	if (matchPathPattern(navPath, pathname)) return true;
	const cleanPath = (pathname.split("?")[0] ?? "/").replace(/\/+$/, "");
	return cleanPath.startsWith(`${navPath}/`);
}

export function findActiveDestination(
	pathname: string,
	destinations: readonly Destination[] = DESTINATIONS,
): ActiveDestination | undefined {
	return getActiveRoutes(destinations).find((entry) => matchPathPattern(entry.path, pathname));
}

/** The shell needs the destination's name before its lazy page mounts. */
export function routeTitleKey(
	route: ActiveDestination | undefined,
	search: string,
): TranslationKey {
	if (route?.path === "/people/new" && new URLSearchParams(search).get("self") === "1")
		return "people.createMe";
	return route?.titleKey ?? "notFound.title";
}
