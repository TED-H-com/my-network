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
		expect(keys.map(stale)).toEqual([true, true, false, false, true]);

		for (const key of keys) client.setQueryData(key, 1);
		refreshFor(client, { type: "system" });
		expect(stale(["settings"])).toBe(true);
		expect(stale(["tags"])).toBe(false);
		expect(keysToRefresh({ type: "job" })).toEqual([]);
	});
});
