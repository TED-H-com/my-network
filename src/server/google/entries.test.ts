import { expect, it } from "vitest";
import { entryChanges } from "./entries.ts";

const address = (street: string, type = "Home") => ({
	streetAddress: street,
	formattedValue: street,
	type,
});
const old = address("大街");
const next = address("Main St");
const work = address("大街", "Work");
const office = address("Main St", "Office");
const contactIds = ["address"];

// Exercise a projection whose street text itself changes. The current CSV
// exporter also has a two-row form, covered by the bilingual sync test.
it.each([
	{ scenario: "unreviewed", agreed: old, google: [work], conflict: true },
	{ scenario: "removed", agreed: old, google: [], conflict: true },
	{ scenario: "kept", agreed: work, google: [work], conflict: false },
])(
	"remembers the $scenario address across a change of rendered identity",
	({ agreed, google, conflict }) => {
		const before = { mine: [old], google: [agreed], contactIds };
		const switched = entryChanges("addresses", [next], google, "TW", before, [old], contactIds);
		expect(switched.write).toBeUndefined();
		expect(switched.carried).toEqual({ 0: agreed });
		const after = { ...before, mine: [next], carried: switched.carried };
		const edit = entryChanges("addresses", [office], google, "TW", after, undefined, contactIds);
		expect(edit.write?.outgoing).toEqual([office]);
		expect(edit.write?.conflict).toBe(conflict);
	},
);
it("rewrites the language of an agreed address without losing its city", () => {
	const google = [{ ...old, city: "Taipei" }];
	const before = { mine: [old], google, contactIds };
	const switched = entryChanges("addresses", [next], google, "TW", before, [old], contactIds);
	expect(switched.write?.outgoing).toEqual([{ ...next, city: "Taipei" }]);
	expect(switched.write?.conflict).toBe(false);
});

it("keeps a title-only role with an empty organization name identifiable", () => {
	const role = { name: "", title: "Director", department: "" };
	const before = { mine: [role], google: [role], carried: { 0: role } };
	const found = { title: "VP", location: "Taipei" };
	const next = { ...role, title: "Chair" };
	const edit = entryChanges("organizations", [next], [found], "TW", before);
	expect(edit.write?.outgoing).toEqual([{ ...next, location: "Taipei" }]);
	expect(edit.write?.conflict).toBe(true);
});

it("matches a street-only address without disturbing a city-only row", () => {
	const city = { city: "Taichung" };
	const street = { streetAddress: old.streetAddress, city: "Taipei" };
	const result = entryChanges("addresses", [work], [city, street], "TW");
	expect(result.write?.outgoing).toEqual([city, { ...work, city: "Taipei" }]);
	expect(result.write?.pairs).toEqual([{ found: street, next: { ...work, city: "Taipei" } }]);
});

it("matches short phone codes verbatim and leaves a missing value alone", () => {
	const other = { type: "Work", value: "123" };
	const empty = { type: "Home" };
	const code = { type: "Office", value: "456" };
	const result = entryChanges(
		"phoneNumbers",
		[code],
		[other, empty, { ...code, type: "Work" }],
		"TW",
	);
	expect(result.write?.outgoing).toEqual([other, empty, code]);
});

it("accepts a new role already added in Google after keeping the past job", () => {
	const past = { name: "North", title: "Director", department: "" };
	const role = { ...past, name: "East" };
	const before = { mine: [role], google: [past], carried: { 0: past }, keptPastJob: true };
	const promoted = { ...role, title: "Chair" };
	expect(entryChanges("organizations", [promoted], [past, promoted], "TW", before)).toEqual({});
});

it("sends a type edit made during a language switch even when the street matches", () => {
	const before = { mine: [old], google: [old], contactIds };
	const result = entryChanges("addresses", [work], [old], "TW", before, [work], contactIds);
	expect(result.write).toMatchObject({ outgoing: [work], conflict: false });
});

it("keeps a replacement address separate when its local ID changes during translation", () => {
	const previous = { ...old, city: "Taipei" };
	const before = { mine: [old], google: [previous], contactIds };
	const result = entryChanges(
		"addresses",
		[next],
		[previous],
		"TW",
		before,
		[old],
		["replacement"],
	);
	expect(result.write).toEqual({
		outgoing: [next],
		conflict: false,
		pairs: [
			{ found: previous, next: undefined },
			{ found: undefined, next },
		],
	});
});

it("respects a kept Google deletion through translation and a subsequent local removal", () => {
	const before = { mine: [old], google: [], contactIds };
	const switched = entryChanges("addresses", [next], [], "TW", before, [old], contactIds);
	expect(switched.write).toBeUndefined();
	expect(switched.carried).toEqual({});
	const removal = entryChanges("addresses", [], [], "TW", { ...before, mine: [next] });
	expect(removal.write).toBeUndefined();
});

it("restores a locally edited address after a kept Google deletion unless already restored", () => {
	const before = { mine: [old], google: [] };
	expect(entryChanges("addresses", [work], [], "TW", before).write).toMatchObject({
		outgoing: [work],
		conflict: false,
	});
	expect(entryChanges("addresses", [work], [work], "TW", before).write).toBeUndefined();
});

it("accepts matching type edits and matching additions without a write", () => {
	const before = { mine: [old], google: [old] };
	const current = [{ ...work, city: "Taipei" }, next];
	expect(entryChanges("addresses", [work, next], current, "TW", before).write).toBeUndefined();
});

it("asks before relabeling a Google-only address added here with a different type", () => {
	const found = { ...old, city: "Taipei" };
	const proposed = { ...work, city: "Taipei" };
	const result = entryChanges("addresses", [work], [found], "TW", { mine: [], google: [] });
	expect(result.write).toEqual({
		outgoing: [proposed],
		conflict: true,
		pairs: [{ found, next: proposed }],
	});
});
