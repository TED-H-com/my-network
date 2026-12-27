import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverEventSchema } from "../../shared/api.ts";
import {
	keysToRefresh,
	LISTENED_EVENT_TYPES,
	parseServerEvent,
	refreshFor,
	streamOpenHandler,
} from "./events.ts";
import { queryKeys } from "./keys.ts";

function watch(client: QueryClient, queryKey: readonly string[]) {
	const read = vi.fn(async () => "fresh");
	new QueryObserver(client, {
		queryKey,
		queryFn: read,
		initialData: "cached",
		staleTime: Infinity,
	}).subscribe(() => {});
	return read;
}

function holdRead(client: QueryClient, queryKey: readonly string[]) {
	let finish!: (value: string) => void;
	let fail!: (error: Error) => void;
	const held = new Promise<string>((resolve, reject) => {
		finish = resolve;
		fail = reject;
	});
	const read = vi.fn(async () => "fresh").mockReturnValueOnce(held);
	const observer = new QueryObserver(client, { queryKey, queryFn: read, retry: false });
	const stop = observer.subscribe(() => {});
	return { read, finish, fail, stop };
}

describe("server events", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("parses the stream's data lines and ignores anything else", () => {
		expect(parseServerEvent('{"type":"card","cardId":"c1"}')).toEqual({
			type: "card",
			cardId: "c1",
		});
		expect(parseServerEvent('{"type":"review"}')).toEqual({ type: "review" });
		expect(parseServerEvent("not json")).toBeNull();
		expect(parseServerEvent('{"type":"card"}')).toBeNull();
		expect(parseServerEvent('{"type":"unknown"}')).toBeNull();
	});

	it("listens to every event type a screen cares about", () => {
		const all = serverEventSchema.options.map((option) => option.shape.type.value);
		expect([...LISTENED_EVENT_TYPES, "job"].sort()).toEqual([...all].sort());
	});

	it("refreshes every view embedding organization names and tags, including nested members", () => {
		const views = [
			"people",
			"person",
			"self",
			"dashboard",
			"review",
			"cards",
			"card",
			"organization",
		];
		const organization = { type: "organization", organizationId: "o1" } as const;
		const tags = { type: "tags" } as const;
		for (const event of [organization, tags]) {
			expect(parseServerEvent(JSON.stringify(event))).toEqual(event);
			expect(LISTENED_EVENT_TYPES).toContain(event.type);
			expect(keysToRefresh(event)).toEqual(expect.arrayContaining(views));
		}
		expect(keysToRefresh(organization)).toContain("organizations");
		expect(keysToRefresh(tags)).toContain("tags");
		for (const event of [
			{ type: "person", personId: "p1" },
			{ type: "card", cardId: "c1" },
			{ type: "review" },
			{ type: "system" },
		] as const) {
			expect(keysToRefresh(event)).toEqual(
				expect.arrayContaining([...views, "tags", "organizations"]),
			);
		}
	});

	it("refreshes Google status and person details after Review decisions and person changes", async () => {
		const client = new QueryClient();
		for (const event of [{ type: "review" }, { type: "person", personId: "p1" }] as const) {
			const google = queryKeys.googleStatus;
			const person = ["person", "p1"];
			client.setQueryData(google, 1);
			client.setQueryData(person, 1);
			client.setQueryData(["settings"], 1);
			refreshFor(client, event);
			await vi.advanceTimersByTimeAsync(200);
			expect(client.getQueryState(google)?.isInvalidated).toBe(true);
			expect(client.getQueryState(person)?.isInvalidated).toBe(true);
			expect(client.getQueryState(["settings"])?.isInvalidated).toBe(false);
		}
	});

	it("updates scan progress without refetching the review list for each batch", async () => {
		const client = new QueryClient();
		const scan = {
			id: "scan",
			state: "running",
			finishedAt: null,
			scanned: 100,
			total: 200,
			opened: 3,
		} as const;
		client.setQueryData(["review"], 1);
		refreshFor(client, { type: "duplicateScan", ...scan });
		expect(client.getQueryData(["duplicateScan"])).toEqual(scan);
		const stopped = { ...scan, state: "cancelled", finishedAt: "2026-01-01T23:30:00.000Z" };
		refreshFor(client, serverEventSchema.parse({ type: "duplicateScan", ...stopped }));
		expect(client.getQueryData(["duplicateScan"])).toEqual(stopped);
		expect(client.getQueryState(["review"])?.isInvalidated).toBe(false);
		refreshFor(client, { type: "review" });
		await vi.advanceTimersByTimeAsync(200);
		expect(client.getQueryState(["review"])?.isInvalidated).toBe(true);
	});

	it("refreshes what an event touches, and only that", async () => {
		const client = new QueryClient();
		const stale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated === true;
		const keys = [
			["cards", { status: "draft" }],
			["card", "c1"],
			["settings"],
			["tags"],
			["person", "p1"],
		];
		for (const key of keys) client.setQueryData(key, 1);

		refreshFor(client, { type: "card", cardId: "c1" });
		await vi.advanceTimersByTimeAsync(200);
		expect(keys.map(stale)).toEqual([true, true, false, true, true]);

		for (const key of keys) client.setQueryData(key, 1);
		refreshFor(client, { type: "system" });
		await vi.advanceTimersByTimeAsync(200);
		expect(stale(["settings"])).toBe(true);
		expect(stale(["tags"])).toBe(true);
		expect(keysToRefresh({ type: "job" })).toEqual([]);
	});

	it.each(["succeeds", "fails"])(
		"follows a pending first read exactly once when it %s",
		async (outcome) => {
			const client = new QueryClient();
			const key = [...queryKeys.dashboard, "ai-usage"];
			const first = holdRead(client, key);
			const dashboard = watch(client, queryKeys.dashboard);
			for (let i = 0; i < 3; i++) {
				refreshFor(client, { type: "system" });
				await vi.advanceTimersByTimeAsync(200);
			}
			expect(dashboard).toHaveBeenCalledTimes(3);
			expect(first.read).toHaveBeenCalledTimes(1);
			if (outcome === "fails") first.fail(new Error("read failed"));
			else first.finish("old limits");
			await vi.advanceTimersByTimeAsync(500);
			expect(first.read).toHaveBeenCalledTimes(2);
			expect(client.getQueryData(key)).toBe("fresh");
			expect(dashboard).toHaveBeenCalledTimes(3);
		},
	);

	it("shares a pending read's follow-up with the next queued window", async () => {
		const client = new QueryClient();
		const first = holdRead(client, queryKeys.tags);
		refreshFor(client, { type: "tags" });
		await vi.advanceTimersByTimeAsync(200);
		refreshFor(client, { type: "person", personId: "p1" });
		first.finish("old");
		await vi.advanceTimersByTimeAsync(500);
		expect(first.read).toHaveBeenCalledTimes(2);
		expect(client.getQueryData(queryKeys.tags)).toBe("fresh");
	});

	it("does not restart a cancelled first read", async () => {
		const client = new QueryClient();
		const first = holdRead(client, queryKeys.tags);
		refreshFor(client, { type: "tags" });
		await vi.advanceTimersByTimeAsync(200);
		await client.cancelQueries();
		first.finish("old");
		await vi.advanceTimersByTimeAsync(200);
		expect(first.read).toHaveBeenCalledTimes(1);
		expect(client.getQueryData(queryKeys.tags)).toBeUndefined();
	});

	it("leaves a first read invalidated if its last observer leaves before settlement", async () => {
		const client = new QueryClient();
		const first = holdRead(client, queryKeys.tags);
		refreshFor(client, { type: "tags" });
		await vi.advanceTimersByTimeAsync(200);
		first.stop();
		first.finish("old");
		await vi.advanceTimersByTimeAsync(200);
		expect(first.read).toHaveBeenCalledTimes(1);
		expect(client.getQueryState(queryKeys.tags)?.isInvalidated).toBe(true);
	});

	it("keeps cancel-and-refetch when a pending read already has cached data", async () => {
		const client = new QueryClient();
		client.setQueryData(queryKeys.tags, "cached");
		const background = holdRead(client, queryKeys.tags);
		refreshFor(client, { type: "tags" });
		await vi.advanceTimersByTimeAsync(200);
		expect(background.read).toHaveBeenCalledTimes(2);
		background.finish("old");
		await vi.advanceTimersByTimeAsync(200);
		expect(client.getQueryData(queryKeys.tags)).toBe("fresh");
		expect(background.read).toHaveBeenCalledTimes(2);
	});

	it("coalesces overlapping roots each window and reads the last change of a sustained burst", async () => {
		const client = new QueryClient();
		const tags = watch(client, queryKeys.tags);
		const google = watch(client, queryKeys.googleStatus);
		const organizations = watch(client, queryKeys.organizations);
		refreshFor(client, { type: "tags" });
		await vi.advanceTimersByTimeAsync(150);
		for (let i = 0; i < 30; i++) refreshFor(client, { type: "person", personId: String(i) });
		refreshFor(client, { type: "review" });
		expect(tags).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(50);
		for (const read of [tags, google, organizations]) expect(read).toHaveBeenCalledTimes(1);
		tags.mockResolvedValueOnce("last change");
		refreshFor(client, { type: "tags" });
		await vi.advanceTimersByTimeAsync(150);
		refreshFor(client, { type: "tags" });
		await vi.advanceTimersByTimeAsync(500);
		expect(tags).toHaveBeenCalledTimes(2);
		expect(client.getQueryData(queryKeys.tags)).toBe("last change");
		expect(google).toHaveBeenCalledTimes(1);
		expect(organizations).toHaveBeenCalledTimes(1);
	});

	it("refreshes only Google status for progress and shares a system refresh", async () => {
		const client = new QueryClient();
		const google = watch(client, queryKeys.googleStatus);
		const general = watch(client, [...queryKeys.settings, "general"]);
		const dashboard = watch(client, queryKeys.dashboard);
		const progress = { type: "google", processed: 1, total: 10 } as const;
		for (let i = 1; i <= 10; i++) refreshFor(client, { ...progress, processed: i });
		await vi.advanceTimersByTimeAsync(200);
		expect(google).toHaveBeenCalledTimes(1);
		expect(general).not.toHaveBeenCalled();
		expect(dashboard).not.toHaveBeenCalled();
		refreshFor(client, progress);
		refreshFor(client, { type: "system" });
		await vi.advanceTimersByTimeAsync(200);
		expect(google).toHaveBeenCalledTimes(2);
		expect(general).toHaveBeenCalledTimes(1);
	});

	it("refreshes on reconnect and replacement streams but skips each owner's first open", async () => {
		const client = new QueryClient();
		const tags = watch(client, queryKeys.tags);
		const open = streamOpenHandler(client);
		open();
		expect(tags).not.toHaveBeenCalled();
		open();
		expect(tags).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(0);
		refreshFor(client, { type: "tags" });
		streamOpenHandler(client)();
		expect(tags).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(500);
		expect(tags).toHaveBeenCalledTimes(2);
		const other = new QueryClient();
		const otherTags = watch(other, queryKeys.tags);
		streamOpenHandler(other)();
		expect(otherTags).not.toHaveBeenCalled();
	});
});
