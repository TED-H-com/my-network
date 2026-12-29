import { describe, expect, it } from "vitest";
import { gateRedirect, safeNext } from "./session.ts";

const signedIn = { authenticated: true, setupRequired: false };
const signedOut = { authenticated: false, setupRequired: false };
const fresh = { authenticated: false, setupRequired: true };

describe("gateRedirect", () => {
	it("lets a signed-in owner through, and away from the sign-in screens", () => {
		expect(gateRedirect(signedIn, "/people/p1", "")).toBeNull();
		expect(gateRedirect(signedIn, "/login", "")).toBe("/");
		expect(gateRedirect(signedIn, "/setup", "")).toBe("/");
		expect(gateRedirect(signedIn, "/login", "?next=%2Fpeople%3Fq%3D%E7%8E%8B")).toBe("/people");
	});

	it("sends a new installation to setup, whatever the address", () => {
		expect(gateRedirect(fresh, "/", "")).toBe("/setup");
		expect(gateRedirect(fresh, "/login", "")).toBe("/setup");
		expect(gateRedirect(fresh, "/cards/c1", "?x=1")).toBe("/setup");
		expect(gateRedirect(fresh, "/setup", "")).toBeNull();
	});

	it("sends a signed-out browser to sign in and remembers where it was going", () => {
		expect(gateRedirect(signedOut, "/", "")).toBe("/login");
		expect(gateRedirect(signedOut, "/setup", "")).toBe("/login");
		expect(gateRedirect(signedOut, "/login", "?next=%2Fcards")).toBeNull();
		expect(gateRedirect(signedOut, "/people", "?q=王")).toBe(
			`/login?next=${encodeURIComponent("/people")}`,
		);
	});
});

describe("safeNext", () => {
	it("drops searches, keyword filters, AI questions and unknown parameters in both directions", () => {
		const address = "/people?q=王&any=orchid%7Cflower&ask=who&text=private#private";
		expect(safeNext(address)).toBe("/people");
		const incoming = `?next=${encodeURIComponent(address)}`;
		expect(gateRedirect(signedOut, "/login", incoming)).toBe("/login?next=%2Fpeople");
		expect(gateRedirect(signedIn, "/login", incoming)).toBe("/people");
		expect(gateRedirect(signedOut, "/search", "?q=OrchidSupplier")).toBe("/login?next=%2Fsearch");
	});

	it("allows only known navigation values and well-formed ids", () => {
		const id = "01942f42-1b50-7000-8000-000000000000";
		for (const path of [
			"/cards?status=draft",
			`/cards/${id}?status=active`,
			"/settings?section=ai&panel=usage",
			"/people/new?self=1",
			"/people?sort=recent&self=only",
			`/review?kind=google&id=${id}`,
			`/people/${id}?mergedRole=${id}&mergeId=${id}&mergeOrg=${id}`,
		])
			expect(safeNext(path)).toBe(path);
		expect(safeNext("/settings?section=private&panel=secret&authorization=email")).toBe(
			"/settings",
		);
		expect(safeNext("/people?sort=name&sort=secret&self=private&id=secret&kind=secret")).toBe(
			"/people?sort=name",
		);
		expect(safeNext("/people?status=draft")).toBe("/people");
		expect(safeNext("/cards?status=private")).toBe("/cards");
		expect(safeNext("/export?ids=private&organizationId=private&tagIds=private")).toBe("/export");
	});

	it("follows only addresses inside the app", () => {
		expect(safeNext("/people/p1")).toBe("/people/p1");
		expect(safeNext(null)).toBeNull();
		expect(safeNext("https://evil.example/")).toBeNull();
		expect(safeNext("//evil.example/")).toBeNull();
		expect(safeNext("/\\evil.example/")).toBeNull();
		expect(safeNext("/x/..//evil.example")).toBeNull();
		expect(safeNext("people")).toBeNull();
		expect(safeNext("/login?next=/x")).toBeNull();
		expect(safeNext("/setup")).toBeNull();
	});
});

it("keeps only recognized LINE notices on the ordinary signed-out login page", () => {
	for (const code of ["pending", "refused", "mismatch", "unavailable"]) {
		const search = `?notice=line_${code}`;
		expect(gateRedirect(signedOut, "/login", search)).toBeNull();
		expect(gateRedirect(signedOut, "/login", `${search}&code=private`)).toBe(`/login${search}`);
		expect(gateRedirect(signedIn, "/login", search)).toBe("/");
	}
	expect(gateRedirect(signedOut, "/login", "?notice=private")).toBe("/login");
	// Anywhere else the parameter is not a notice, and signing in returns to that screen.
	expect(gateRedirect(signedOut, "/people", "?notice=line_refused")).toBe("/login?next=%2Fpeople");
});

it("carries only fixed LINE destinations through passphrase sign-in with a notice", () => {
	for (const path of ["/capture", "/people", "/cards"]) {
		const login = `?notice=line_pending&next=${encodeURIComponent(path)}`;
		expect(gateRedirect(signedOut, "/login", login)).toBeNull();
		expect(gateRedirect(signedOut, "/login", `${login}&code=once`)).toBe(`/login${login}`);
		expect(gateRedirect(signedIn, "/login", login)).toBe(path);
	}
	for (const path of ["/settings", "/capture?code=once", "//example.org"]) {
		const login = `?notice=line_refused&next=${encodeURIComponent(path)}`;
		expect(gateRedirect(signedOut, "/login", login)).toBe("/login?notice=line_refused");
		expect(gateRedirect(signedIn, "/login", login)).toBe("/");
	}
});
