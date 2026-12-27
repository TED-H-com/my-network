import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { serverEventSchema } from "../../shared/api.ts";
import { keysToRefresh, LISTENED_EVENT_TYPES, parseServerEvent, refreshFor } from "./events.ts";

describe("server events", () => {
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

	it("refreshes Google status and person details after Review decisions and person changes", () => {
		const client = new QueryClient();
		for (const event of [{ type: "review" }, { type: "person", personId: "p1" }] as const) {
			const google = ["settings", "google"];
			const person = ["person", "p1"];
			client.setQueryData(google, 1);
			client.setQueryData(person, 1);
			client.setQueryData(["settings"], 1);
			refreshFor(client, event);
			expect(client.getQueryState(google)?.isInvalidated).toBe(true);
			expect(client.getQueryState(person)?.isInvalidated).toBe(true);
			expect(client.getQueryState(["settings"])?.isInvalidated).toBe(false);
		}
	});

	it("updates scan progress without refetching the review list for each batch", () => {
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
		expect(keys.map(stale)).toEqual([true, true, false, true, true]);

		for (const key of keys) client.setQueryData(key, 1);
		refreshFor(client, { type: "system" });
		expect(stale(["settings"])).toBe(true);
		expect(stale(["tags"])).toBe(true);
		expect(keysToRefresh({ type: "job" })).toEqual([]);
	});
});
