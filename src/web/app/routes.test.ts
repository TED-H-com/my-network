import { describe, expect, it } from "vitest";
import {
	DESTINATIONS,
	type Destination,
	findActiveDestination,
	getActiveMoreRoutes,
	getActivePrimaryRoutes,
	getActiveRoutes,
	getHomeRedirectPath,
	isNavPathActive,
	matchPathPattern,
} from "./routes.tsx";

const EXPECTED_DESTINATIONS = [
	{ path: "/", nav: "primary", chrome: undefined },
	{ path: "/people", nav: "primary", chrome: undefined },
	{ path: "/people/new", nav: "hidden", chrome: undefined },
	{ path: "/people/:id/edit", nav: "hidden", chrome: undefined },
	{ path: "/people/:id", nav: "hidden", chrome: undefined },
	{ path: "/capture", nav: "primary", chrome: undefined },
	{ path: "/cards", nav: "primary", chrome: undefined },
	{ path: "/cards/compare/:id", nav: "hidden", chrome: undefined },
	{ path: "/cards/:id", nav: "hidden", chrome: undefined },
	{ path: "/organizations", nav: "more", chrome: undefined },
	{ path: "/organizations/:id", nav: "hidden", chrome: undefined },
	{ path: "/tags", nav: "more", chrome: undefined },
	{ path: "/review", nav: "more", chrome: undefined },
	{ path: "/search", nav: "more", chrome: undefined },
	{ path: "/me", nav: "more", chrome: undefined },
	{ path: "/print", nav: "more", chrome: undefined },
	{ path: "/export", nav: "more", chrome: undefined },
	{ path: "/settings", nav: "more", chrome: undefined },
	{ path: "/login", nav: "hidden", chrome: "none" },
	{ path: "/setup", nav: "hidden", chrome: "none" },
] as const;

describe("DESTINATIONS route registry", () => {
	it("defines all 20 product destinations with expected nav placement and chrome flags", () => {
		expect(
			DESTINATIONS.map((entry) => ({
				path: entry.path,
				nav: entry.nav,
				chrome: entry.chrome,
			})),
		).toEqual(EXPECTED_DESTINATIONS);

		const capture = DESTINATIONS.find((entry) => entry.path === "/capture");
		expect(capture?.isCenterAction).toBe(true);

		const review = DESTINATIONS.find((entry) => entry.path === "/review");
		expect(review?.supportsBadge).toBe(true);
	});

	it("lists in the navigation only routes that have a page", () => {
		const active = new Set(getActiveRoutes().map((entry) => entry.path));
		for (const entry of [...getActivePrimaryRoutes(), ...getActiveMoreRoutes()]) {
			expect(active.has(entry.path), entry.path).toBe(true);
			expect(entry.nav).not.toBe("hidden");
		}
		const unbuilt = DESTINATIONS.filter((entry) => entry.component === undefined);
		for (const entry of unbuilt) {
			expect(getActivePrimaryRoutes().some((route) => route.path === entry.path)).toBe(false);
			expect(getActiveMoreRoutes().some((route) => route.path === entry.path)).toBe(false);
		}
	});

	it("serves the sign-in screens without the app's navigation", () => {
		for (const path of ["/login", "/setup"]) {
			const entry = getActiveRoutes().find((route) => route.path === path);
			expect(entry?.nav, path).toBe("hidden");
			expect(entry?.chrome, path).toBe("none");
		}
	});

	it("serves / with the dashboard, and redirects only a registry that has none", () => {
		expect(getHomeRedirectPath()).toBeNull();

		const withoutDashboard: readonly Destination[] = DESTINATIONS.map((entry) => {
			if (entry.path !== "/") return entry;
			const { component: _dashboard, ...rest } = entry;
			return rest;
		});
		const firstPrimary = getActivePrimaryRoutes(withoutDashboard)[0]?.path;
		expect(firstPrimary).toBeDefined();
		expect(getHomeRedirectPath(withoutDashboard)).toBe(firstPrimary);
	});

	it("matches static and parameterized paths accurately", () => {
		expect(matchPathPattern("/cards", "/cards")).toBe(true);
		expect(matchPathPattern("/cards", "/cards/123")).toBe(false);
		expect(matchPathPattern("/people/:id", "/people/abc-123")).toBe(true);
		expect(matchPathPattern("/people/:id", "/people")).toBe(false);

		expect(isNavPathActive("/cards", "/cards")).toBe(true);
		expect(isNavPathActive("/cards", "/cards/card_01")).toBe(true);
		expect(isNavPathActive("/cards", "/cards-other")).toBe(false);
		expect(isNavPathActive("/", "/")).toBe(true);
		expect(isNavPathActive("/", "/cards")).toBe(false);

		expect(findActiveDestination("/cards")?.path).toBe("/cards");
		// The fixed path is listed before the parameterised one, so it wins.
		expect(findActiveDestination("/people/new")?.path).toBe("/people/new");
		expect(findActiveDestination("/people/p_01")?.path).toBe("/people/:id");
		expect(findActiveDestination("/people/p_01/edit")?.path).toBe("/people/:id/edit");
		expect(findActiveDestination("/nowhere")).toBeUndefined();
	});
});
