import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { projectedValues } from "../domain/merge-values.ts";
import { erasureIndex, linkErasure, maskReview } from "./erasure.ts";
import { eraseBaseline, readBaseline, reviewHash } from "./mapping.ts";

const key = randomBytes(32);

it("finds fullwidth and differently cased copies inside longer text after reload", () => {
	const index = erasureIndex(key, undefined);
	index.add("Coastal Research");
	const json = JSON.stringify({ erased: index.saved });
	expect(json).not.toMatch(/coastal|research/i);
	const filter = linkErasure(key, JSON.parse(json));
	expect.assert(filter);
	expect.soft(filter.hidden("Visit Ｃｏａｓｔａｌ　Ｒｅｓｅａｒｃｈ tomorrow")).toBe(true);
	expect.soft(filter.hidden("Visit COASTAL RESEARCH tomorrow")).toBe(true);
	expect.soft(filter.hidden("Visit Coastal Residency tomorrow")).toBe(false);
});

it("exempts the keeper’s exact re-entry without forgetting other copies", () => {
	const value = "+886911555666";
	const index = erasureIndex(key, undefined);
	index.add(value);
	const saved = { erased: index.saved };
	const filter = linkErasure(key, saved, { phoneNumbers: [{ type: "Mobile", value }] });
	expect.assert(filter);
	expect(filter.hidden(value)).toBe(false);
	expect(filter.hidden(`Office: ${value}`)).toBe(true);
	expect(linkErasure(key, saved)?.hidden(value)).toBe(true);
});

it("indexes erased content without indexing the phone type or biography content type", () => {
	const phone = { type: "Mobile", value: "+886911555666" };
	const note = { contentType: "TEXT_PLAIN", value: "Orchid appointment" };
	const source = projectedValues(
		undefined,
		{
			roles: [],
			cardIds: [],
			titles: [],
			contactIds: new Set(["phone"]),
			detailIds: ["phone"],
			copiedQuestions: new Map(),
			ids: new Set(["phone"]),
			fields: {},
			roleFields: new Map(),
			note: note.value,
			sequence: undefined,
		},
		"merge",
	);
	const json = JSON.stringify({
		phoneNumbers: { mine: [phone], google: [phone], contactIds: ["phone"], updateTime: null },
		biographies: { mine: [note], google: [note], updateTime: null },
	});
	const filter = linkErasure(key, readBaseline(eraseBaseline(key, json, source)));
	expect.assert(filter);
	expect(filter.hidden(phone.value)).toBe(true);
	expect(filter.hidden(note.value)).toBe(true);
	expect.soft(filter.hidden(phone.type)).toBe(false);
	expect(filter.hidden(note.contentType)).toBe(false);
});

it("masks a hidden Take destination without changing the original proposal", () => {
	const filter = erasureIndex(key, undefined);
	const value = "+886911555666";
	filter.add(value);
	filter.add("Coastal Research");
	const destinations = [
		{ value, role: "North" },
		{ value: "+886933777888", role: "Coastal Research" },
	];
	const take = {
		before: {},
		after: { phones: { entries: [], added: destinations.map(({ value }) => ({ value })) } },
		manual: [],
		destinations,
		updateTime: null,
	};
	const hash = reviewHash(take);
	const display = maskReview(filter, {
		resourceName: "people/42",
		etag: "v2",
		hash,
		deferred: false,
		mine: {},
		google: take.after,
		take,
	});
	expect(display.take.destinations).toEqual([
		{ value: "…", role: "North" },
		{ value: "+886933777888", role: null },
	]);
	expect(JSON.stringify(display)).not.toContain(value);
	expect(reviewHash(take)).toBe(hash);
});

it("keeps the keeper’s own words out of the saved note index", () => {
	const index = erasureIndex(key, undefined);
	index.addNote("Office hours\n\nOrchid appointment", "Office hours");
	const json = JSON.stringify({ erased: index.saved });
	expect(json).not.toMatch(/orchid|appointment/i);
	const filter = linkErasure(key, JSON.parse(json));
	expect.assert(filter);
	expect(filter.hidden("Office hours", true)).toBe(false);
	expect(filter.hidden("Office closed tomorrow", true)).toBe(false);
	expect(filter.hidden("Orchid delivery", true)).toBe(true);
	expect(filter.hidden("Orchid delivery")).toBe(false);
});
