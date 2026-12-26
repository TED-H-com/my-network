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
		expect(gateRedirect(signedIn, "/login", "?next=%2Fpeople%3Fq%3D%E7%8E%8B")).toBe(
			"/people?q=王",
		);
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
			`/login?next=${encodeURIComponent("/people?q=王")}`,
		);
	});
});

describe("safeNext", () => {
	it("follows only addresses inside the app", () => {
		expect(safeNext("/people/p1")).toBe("/people/p1");
		expect(safeNext(null)).toBeNull();
		expect(safeNext("https://evil.example/")).toBeNull();
		expect(safeNext("//evil.example/")).toBeNull();
		expect(safeNext("people")).toBeNull();
		expect(safeNext("/login?next=/x")).toBeNull();
		expect(safeNext("/setup")).toBeNull();
	});
});
