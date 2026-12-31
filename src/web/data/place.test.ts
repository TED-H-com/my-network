import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newId } from "../../shared/ids.ts";
import {
	buildPlace,
	createPlaceWriter,
	forgetPlace,
	needNextPage,
	ordinaryLaunch,
	readPlace,
	resumeEnabled,
	savePlace,
	setResume,
} from "./place.ts";
import { clearBrowserData, clearCachedData } from "./privacy.ts";

const id = newId();
const tag = newId();
const key = "my-network.last-place";
const pref = "my-network.resume";
const now = 1800000000000;
const saved = { v: 1, savedAt: now, path: "/cards", anchor: id } as const;

beforeEach(() => {
	vi.useFakeTimers({ now });
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => store.set(key, value),
		removeItem: (key: string) => store.delete(key),
	});
	setResume(true);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it.each([
	["/", "", "/"],
	["/cards", "status=draft&personId=words", "/cards?status=draft"],
	["/cards", "q=words&status=draft", "/cards?status=draft"],
	["/cards", "q=words", "/cards"],
	["/people", "sort=recent", "/people?sort=recent"],
	["/organizations", "sort=name&kind=guild&q=words", "/organizations?kind=guild&sort=name"],
	["/tags", `id=${id}`, "/tags"],
	["/review", "kind=google&id=words", "/review?kind=google"],
	[`/people/${id}`, "sort=followup&q=words", `/people/${id}?sort=followup`],
	[`/cards/${id}`, "status=active", `/cards/${id}?status=active`],
	[`/cards/${id}`, "status=archived&q=words", `/cards/${id}?status=archived`],
	[`/organizations/${id}`, "sort=name", `/organizations/${id}`],
] as const)("round trips %s with an anchor only on a list", (path, search, expected) => {
	const list = path !== "/" && !path.includes(id);
	const record = buildPlace(path, search, tag);
	expect(record).toStrictEqual({
		v: 1,
		savedAt: now,
		path: expected,
		...(list ? { anchor: tag } : {}),
	});
	if (record) savePlace(record);
	expect(readPlace()).toEqual(record);
});

it.each([
	"/people/new",
	`/people/${id}/edit`,
	"/people/name",
	"/cards/name",
	"/organizations/name",
	"/capture",
	"/search",
	"/login",
	"/setup",
	"/settings",
	"/export",
	"/print",
	"/me",
	"/line",
	"/line/cards",
	"/__gallery",
	`/tags/${id}`,
	`/review/${id}`,
	`/other/${id}`,
	"//example.test",
	"/cards/00000000-0000-4000-8000-000000000000",
])("refuses %s and keeps the last place", (path) => {
	savePlace(saved);
	const next = buildPlace(path);
	expect(next).toBeUndefined();
	if (next) savePlace(next);
	expect(readPlace()).toEqual(saved);
});

it("keeps only parsed People choices and valid IDs, never text, dates or pagination", () => {
	const query = `tagIds=${tag},secret&organizationId=${id}&orgKinds=company,guild&status=archived&self=include&followup=due&face=with&sort=recent`;
	const unsafe = "&q=name&any=words&ask=private&note=text&receivedFrom=2025-01-01&cursor=7&limit=1";
	expect(buildPlace("/people", query + unsafe)?.path).toBe(
		`/people?tagIds=${tag}&organizationId=${id}&orgKinds=company%2Cguild&status=archived&self=include&followup=due&face=with&sort=recent`,
	);
	expect(buildPlace("/people", "organizationId=private&tagIds=private", "private")).toStrictEqual({
		v: 1,
		savedAt: now,
		path: "/people",
	});
	const fifty = Array.from({ length: 50 }, () => newId()).join(",");
	expect(buildPlace("/people", `tagIds=${fifty}`)?.path).toContain(encodeURIComponent(fifty));
	expect(buildPlace("/people", `tagIds=${fifty},${id}`)?.path).toBe("/people");
});

it.each(["/", "/cards", "/people", "/organizations", "/review", "/tags"])(
	"drops invalid choices on %s",
	(path) => {
		expect(
			buildPlace(path, "q=name&ask=question&sort=name2&kind=private&status=private&tagIds=name")
				?.path,
		).toBe(path);
	},
);

it("accepts exactly 24 hours and removes the record one millisecond later", () => {
	savePlace(saved);
	vi.advanceTimersByTime(86400000);
	expect(readPlace()).toEqual(saved);
	vi.advanceTimersByTime(1);
	expect(readPlace()).toBeUndefined();
	expect(localStorage.getItem(key)).toBeNull();
});

it.each([
	"{",
	"null",
	...[
		{ v: 2 },
		{ savedAt: now + 1 },
		{ savedAt: "yesterday" },
		{ savedAt: now - 0.5 },
		{ anchor: "words" },
		{ path: "/" },
		{ path: `/cards/${id}` },
		{ path: "/cards?status=words" },
		{ path: "/people?q=words" },
		{ path: "/me" },
		{ path: "//example.test" },
		{ name: "words" },
	].map((item) => JSON.stringify({ ...saved, ...item })),
])("removes invalid stored data %s", (raw) => {
	localStorage.setItem(key, raw);
	expect(readPlace()).toBeUndefined();
	expect(localStorage.getItem(key)).toBeNull();
});

it("defaults off, ignores stale writes and removes the place on opt-out", () => {
	expect(localStorage.getItem(pref)).toBe('{"enabled":true}');
	savePlace(saved);
	expect(setResume(false)).toBe(false);
	expect(localStorage.getItem(key)).toBeNull();
	savePlace(saved);
	expect(localStorage.getItem(key)).toBeNull();
	localStorage.setItem(key, JSON.stringify(saved));
	for (const raw of [null, "{", '{"enabled":"true"}', '{"enabled":false}']) {
		if (raw) localStorage.setItem(pref, raw);
		expect(resumeEnabled()).toBe(false);
		expect(readPlace()).toBeUndefined();
	}
});

it("keeps the place until sign-in but clears it on session end without changing the switch", async () => {
	savePlace(saved);
	await clearCachedData();
	expect(readPlace()).toEqual(saved);
	await clearBrowserData();
	expect(localStorage.getItem(key)).toBeNull();
	expect(resumeEnabled()).toBe(true);
});

it("never throws with blocked storage or a failed write", async () => {
	localStorage.setItem = () => {
		throw new Error("quota");
	};
	savePlace(saved);
	vi.stubGlobal("localStorage", undefined);
	expect(resumeEnabled()).toBeNull();
	expect(setResume(true)).toBeNull();
	expect(setResume(false)).toBeNull();
	expect(readPlace()).toBeUndefined();
	savePlace(saved);
	forgetPlace();
	await clearBrowserData();
});

it("only launches on the exact start URL without a redirect", () => {
	const home = new URL("https://example.test/");
	expect(ordinaryLaunch(home, 0)).toBe(true);
	expect(ordinaryLaunch(home, 1)).toBe(false);
	for (const other of ["?q=text", "#main-content", "?", "#", "/login", "/line", `/cards/${id}`])
		expect(ordinaryLaunch(new URL(other, home), 0)).toBe(false);
});

it("allows page ten but never page eleven or past the end", () => {
	expect(needNextPage(9, true)).toBe(true);
	expect(needNextPage(10, true)).toBe(false);
	expect(needNextPage(1, false)).toBe(false);
});

it("coalesces changes for one second, flushes on hide and cancels when the owner leaves", () => {
	const writer = createPlaceWriter();
	expect(readPlace()).toBeNull();
	writer.queue(saved);
	const next = { ...saved, path: "/people" };
	writer.queue({ ...saved, path: "/tags" });
	vi.advanceTimersByTime(999);
	writer.queue(next);
	expect(readPlace()).toEqual(saved);
	vi.advanceTimersByTime(1);
	expect(readPlace()).toEqual(next);
	writer.queue(saved);
	writer.flush();
	expect(readPlace()).toEqual(saved);
	writer.queue(next);
	writer.cancel();
	writer.flush();
	vi.advanceTimersByTime(1000);
	expect(readPlace()).toEqual(saved);
	// A new change at exactly one second must be visible without another timer tick.
	writer.queue(next);
	expect(readPlace()).toEqual(next);
});
