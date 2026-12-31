import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { navigate } from "wouter/use-browser-location";
import { person } from "../../../test/helpers/person-detail.ts";
import { emptyRelationship } from "../../shared/confirm.ts";
import { emptyDraft } from "../../shared/extraction.ts";
import { newId } from "../../shared/ids.ts";
import { personDetailSchema } from "../../shared/model.ts";
import { queryKeys } from "../data/keys.ts";
import { createPlaceWriter, type Place, readPlace, savePlace, setResume } from "../data/place.ts";
import { enterScreen, initialLaunch, type Position, track, updateList } from "./ResumePlace.tsx";

vi.mock("wouter/use-browser-location", () => ({ navigate: vi.fn() }));

const contact = person({ name: { local: "測試彗星", latin: "Test Comet" } });
const detail = `/people/${contact.id}`;
const example: Place = { v: 1, savedAt: 1800000000000, path: "/cards", anchor: newId() };
const address = (path = "/") => new URL(path, "https://example.test/");
function open() {
	const launch = initialLaunch();
	const client = new QueryClient();
	const position: Position = {};
	const controller = new AbortController();
	const enter = (path = "/", search = "") =>
		enterScreen(launch, path, search, position, client, controller.signal);
	return { enter, position, client, controller };
}

beforeEach(() => {
	vi.useFakeTimers({ now: example.savedAt, toFake: ["Date", "setTimeout", "clearTimeout"] });
	const values = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	vi.stubGlobal("location", address());
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(contact)),
	);
	setResume(true);
	savePlace(example);
});
afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("replaces only the first plain launch and gives the anchor only to that destination", async () => {
	const { enter, position } = open();
	expect(await enter()).toBe(false);
	expect(navigate).toHaveBeenCalledWith("/cards", { replace: true });
	expect(fetch).not.toHaveBeenCalled();
	expect(position.target).toEqual(example);
	expect(await enter("/cards")).toBe(true);
	expect(position.target).toEqual(example);
	expect(await enter()).toBe(true);
	expect(position.target).toBeUndefined();
	expect(navigate).toHaveBeenCalledTimes(1);
});

it("does not resume after a redirect, explicit entry, a route change or opt-out", async () => {
	for (const path of ["/login", "/?explicit", "/#hash"]) {
		vi.stubGlobal("location", address(path));
		const { enter } = open();
		vi.stubGlobal("location", address());
		expect(await enter()).toBe(true);
	}
	expect(await open().enter("/people")).toBe(true);
	expect(await open().enter("/", "?q=test")).toBe(true);
	savePlace({ ...example, path: "/", anchor: undefined });
	expect(await open().enter()).toBe(true);
	setResume(false);
	const { enter } = open();
	expect(await enter()).toBe(false);
	setResume(true);
	savePlace(example);
	expect(await enter()).toBe(true);
	expect(navigate).not.toHaveBeenCalled();
});

it("checks the record once and primes the normal cache before replacement", async () => {
	savePlace({ ...example, path: `${detail}?sort=recent`, anchor: undefined });
	const { client, enter } = open();
	expect(await enter()).toBe(false);
	expect(fetch).toHaveBeenCalledExactlyOnceWith(
		`/api${detail}`,
		expect.objectContaining({ signal: expect.any(AbortSignal) }),
	);
	// The cache holds the parsed record, as the page's own query would.
	expect(client.getQueryData(queryKeys.person(contact.id))).toEqual(
		personDetailSchema.parse(contact),
	);
	expect(navigate).toHaveBeenCalledWith(`${detail}?sort=recent`, { replace: true });
});

it.each([201, 404, 500])(
	"rejects a record GET returning %s without saving the dashboard",
	async (status) => {
		savePlace({ ...example, path: detail, anchor: undefined });
		vi.stubGlobal("fetch", async () => Response.json(contact, { status }));
		expect(await open().enter()).toBe(false);
		expect(navigate).not.toHaveBeenCalled();
		expect(readPlace()).toBeNull();
	},
);

it("does not replace invalid data with a new home record", async () => {
	localStorage.setItem("my-network.last-place", JSON.stringify({ ...example, v: 2 }));
	expect(await open().enter()).toBe(false);
	expect(readPlace()).toBeNull();
	expect(await open().enter()).toBe(true);
});

it.each(["leave", "disable", "hash"])("ignores a late reply after %s", async (action) => {
	savePlace({ ...example, path: detail, anchor: undefined });
	const { controller, enter, client } = open();
	const pending = enter();
	if (action === "leave") controller.abort();
	if (action === "disable") setResume(false);
	if (action === "hash") location.hash = "#section";
	expect(await pending).toBe(false);
	expect(navigate).not.toHaveBeenCalled();
	if (action === "leave") {
		expect(client.getQueryData(queryKeys.person(contact.id))).toBeUndefined();
		expect(readPlace()?.path).toBe(detail);
	}
});

function surface(pane = false) {
	const list = {
		style: { minHeight: "", removeProperty: vi.fn() },
		getBoundingClientRect: () => ({ top: 70, height: 780 }),
	};
	const rows = [newId(), example.anchor, newId()].map((placeId, index) => ({
		dataset: { placeId },
		closest: () => list,
		top: [40, 70, 90][index] ?? 0,
		getBoundingClientRect() {
			return { top: this.top };
		},
	}));
	const scroller = {
		getBoundingClientRect: () => ({ top: 80, bottom: 700 }),
		scrollBy: vi.fn(),
		scrollTo: vi.fn(),
	};
	const screen = Object.assign(new EventTarget(), { scrollBy: vi.fn(), scrollTo: vi.fn() });
	const doc = Object.assign(new EventTarget(), {
		visibilityState: "visible",
		querySelectorAll: (selector: string) =>
			selector.startsWith("header") ? [{ getBoundingClientRect: () => ({ bottom: 70 }) }] : rows,
		querySelector: (selector: string) => {
			if (selector.includes("nav[")) return { getBoundingClientRect: () => ({ top: 760 }) };
			if (selector.includes("place-pane")) return scroller;
			return rows.find((row) => selector.includes(row.dataset.placeId ?? ""));
		},
	});
	vi.stubGlobal("document", doc);
	vi.stubGlobal("window", screen);
	vi.stubGlobal("innerHeight", 840);
	vi.stubGlobal("getComputedStyle", () => ({ overflowY: pane ? "auto" : "visible" }));
	vi.stubGlobal(
		"ResizeObserver",
		class {
			disconnect() {}
		},
	);
	vi.stubGlobal("location", address(example.path));
	return { rows, scroller, screen, doc, list };
}

it("tracks only changed visible rows and flushes on hidden and pagehide", () => {
	const { rows, doc, screen } = surface();
	const writer = createPlaceWriter();
	const write = vi.spyOn(localStorage, "setItem");
	const position: Position = {};
	const stop = track(example, position, writer);
	expect(readPlace()).toEqual(example);
	doc.dispatchEvent(new Event("scroll"));
	doc.dispatchEvent(new Event("visibilitychange"));
	vi.advanceTimersByTime(1000);
	expect(write).toHaveBeenCalledTimes(1);
	doc.visibilityState = "hidden";
	doc.dispatchEvent(new Event("visibilitychange"));
	expect(readPlace()?.savedAt).toBe(example.savedAt + 1000);
	vi.advanceTimersByTime(1000);
	const last = rows.at(-1);
	rows.shift();
	rows.shift();
	doc.dispatchEvent(new Event("scroll"));
	expect(readPlace()?.anchor).toBe(last?.dataset.placeId);
	if (last) last.top = 760;
	doc.visibilityState = "hidden";
	doc.dispatchEvent(new Event("visibilitychange"));
	expect(readPlace()?.anchor).toBeUndefined();
	if (last) last.top = 730;
	screen.dispatchEvent(new Event("pagehide"));
	expect(readPlace()?.anchor).toBe(last?.dataset.placeId);
	rows.pop();
	vi.advanceTimersByTime(1000);
	updateList(position, ready, 1);
	expect(readPlace()?.anchor).toBeUndefined();
	if (last) rows.push(last);
	vi.advanceTimersByTime(1000);
	updateList(position, ready, 1);
	stop();
	rows.pop();
	screen.dispatchEvent(new Event("pagehide"));
	expect(readPlace()?.anchor).toBe(last?.dataset.placeId);
});

const ready = { isError: false, isPending: false, isFetching: false, hasNextPage: true };
it("uses the desktop directory pane and aligns an existing anchor only once", () => {
	const { rows, screen, scroller, list } = surface(true);
	const position: Position = { target: example };
	const stop = track(example, position, createPlaceWriter());
	expect(readPlace()).toEqual(example);
	const fetchNextPage = vi.fn();
	const row = rows[1];
	if (row) row.top = 540.5;
	updateList(position, { ...ready, fetchNextPage }, 1);
	updateList(position, { ...ready, fetchNextPage }, 1);
	expect(scroller.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 460);
	expect(list.style.minHeight).toBe("1231px");
	expect(fetchNextPage).not.toHaveBeenCalled();
	expect(screen.scrollBy).not.toHaveBeenCalled();
	expect(position.target).toBeUndefined();
	stop();
	expect(list.style.removeProperty).toHaveBeenCalledWith("min-height");
});

it("uses the header on a phone, skips clipped rows and never anchors a detail", () => {
	const { screen, scroller } = surface();
	const position: Position = { target: example };
	updateList(position, ready, 1);
	expect(screen.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 0);
	expect(scroller.scrollBy).not.toHaveBeenCalled();
	const stop = track({ ...example, path: detail }, position, createPlaceWriter());
	expect(readPlace()).toEqual({ v: 1, path: detail, savedAt: example.savedAt });
	stop();
});

it("waits for the matching list, fetches to ten, and stops at the top on exhaustion or error", () => {
	const { screen, rows } = surface();
	rows.length = 0;
	const position: Position = { target: example };
	const fetchNextPage = vi.fn();
	const query = { ...ready, fetchNextPage };
	updateList(position, { ...query, isFetching: true }, 1);
	updateList(position, { ...query, isPending: true }, 1);
	location.search = "?status=draft";
	updateList(position, query, 1);
	location.search = "";
	expect(fetchNextPage).not.toHaveBeenCalled();
	updateList(position, query, 9);
	expect(fetchNextPage).toHaveBeenCalledTimes(1);
	expect(screen.scrollTo).not.toHaveBeenCalled();
	updateList(position, query, 10);
	updateList({ target: example }, { ...query, hasNextPage: false }, 1);
	updateList({ target: example }, { ...query, isError: true }, 1);
	expect(fetchNextPage).toHaveBeenCalledTimes(1);
	expect(screen.scrollTo).toHaveBeenCalledTimes(3);
	expect(screen.scrollTo).toHaveBeenCalledWith(0, 0);
});

it("takes the first equal card top and refuses text or rows outside the pane", () => {
	const { rows, doc } = surface(true);
	for (const row of rows) row.top = 80;
	const stop = track(example, {}, createPlaceWriter());
	expect(readPlace()?.anchor).toBe(rows[0]?.dataset.placeId);
	for (const row of rows) row.top = 700;
	doc.visibilityState = "hidden";
	doc.dispatchEvent(new Event("visibilitychange"));
	expect(readPlace()?.anchor).toBeUndefined();
	for (const row of rows) {
		row.top = 80;
		row.dataset.placeId = "private";
	}
	doc.dispatchEvent(new Event("visibilitychange"));
	expect(localStorage.getItem("my-network.last-place")).not.toContain("private");
	stop();
});

it("restores no place on a malformed 200 or a network failure", async () => {
	for (const fetch of [
		async () => Response.json({}),
		async () => {
			throw new TypeError("offline");
		},
	]) {
		savePlace({ ...example, path: detail, anchor: undefined });
		vi.stubGlobal("fetch", fetch);
		expect(await open().enter()).toBe(false);
		expect(navigate).not.toHaveBeenCalled();
		expect(readPlace()).toBeNull();
	}
});

it("checks card and organization replies against their own schemas and cache keys", async () => {
	const org = {
		id: newId(),
		name: { local: "測試雲杉", latin: "Test Spruce" },
		kind: "company",
		website: "",
		note: "",
		personCount: 0,
		updatedAt: contact.updatedAt,
		members: [],
	};
	const card = {
		id: newId(),
		name: contact.name,
		organization: org.name,
		createdAt: contact.createdAt,
		updatedAt: contact.updatedAt,
		status: "draft",
		processStatus: "ready",
		extractionStatus: "not_requested",
		images: [],
		personId: null,
		receivedDate: null,
		processError: "",
		extractionProvider: "",
		extractionModel: "",
		extractionError: "",
		draftSource: "none",
		draft: emptyDraft(),
		extraction: null,
		relationship: emptyRelationship(),
		codes: [],
		photos: [],
		printedFaces: [],
		person: null,
		introducer: null,
		candidates: [],
		cardBase: "a".repeat(64),
		imageRev: 0,
		confirmedAt: null,
	};
	for (const [path, response, key] of [
		[`/cards/${card.id}`, card, queryKeys.card(card.id)],
		[`/organizations/${org.id}`, org, queryKeys.organization(org.id)],
	] as const) {
		savePlace({ ...example, path, anchor: undefined });
		vi.stubGlobal("fetch", async () => Response.json(response));
		const { enter, client } = open();
		expect(await enter()).toBe(false);
		expect(client.getQueryData(key)).toEqual(response);
		expect(navigate).toHaveBeenCalledWith(path, { replace: true });
	}
});
