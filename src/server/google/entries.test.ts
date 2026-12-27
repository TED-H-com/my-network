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
