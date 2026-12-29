import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { projectedValues } from "../domain/merge-values.ts";
import { erasureIndex, linkErasure, maskReview, maskValues } from "./erasure.ts";
import { eraseBaseline, readBaseline, reviewHash } from "./mapping.ts";

const key = randomBytes(32);

const noteCases: [string, string, string, string, boolean][] = [
	[
		"sentence",
		"Pack the spare cables.",
		"",
		"Before leaving: pack the spare cables. Then call.",
		true,
	],
	[
		"folded phrase",
		"Bring blue paper samples tomorrow",
		"",
		"New: ＢＬＵＥ Paper　ＳＡＭＰＬＥＳ only",
		true,
	],
	["line breaks", "Send the printed meeting agenda now", "", "The\n  printed\tmeeting dates", true],
	["common word", "Book the office for Tuesday", "", "Office supplies arrived", false],
	["short fragment", "Book the meeting room today", "", "Meeting room repairs", false],
	["scattered words", "Bring blue paper samples", "", "Blue ink, paper bags and samples", false],
	[
		"keeper phrase",
		"Collect the spare keys today",
		"Keep the spare keys safe",
		"Return THE spare keys tomorrow",
		false,
	],
	[
		"shared vocabulary",
		"Blue paper samples",
		"Samples on blue paper",
		"New blue paper samples",
		true,
	],
	["one word", "Orchid", "", "One ORCHID arrived", true],
	["two words", "Orchid delivery", "", "Late orchid\n delivery today", true],
	["one of two", "Orchid delivery", "", "Orchid blooms", false],
	[
		"short paragraph",
		"Order the spare parts\n\nBlue folder",
		"",
		"File in blue folder today",
		true,
	],
	["short keeper text", "Blue folder", "Use the blue folder", "Find blue folder now", false],
	["Chinese phrase", "明天寄出藍色樣本給倉庫", "", "請先核對藍色樣本再寄出", true],
	["Chinese spacing", "記得核對倉庫清單", "", "今日倉 庫\n清單已更新", true],
	["common Chinese word", "明天，會議，準時開始", "", "取消，會議，延期", false],
	["short Chinese fragment", "今日訂會議室", "", "會議室已清空", false],
	[
		"Chinese keeper phrase",
		"請先核對倉庫清單",
		"核對倉庫清單後出貨",
		"今日核對倉庫清單完畢",
		false,
	],
	["short Chinese note", "藍盒", "", "收到藍盒請回覆", true],
	["Japanese phrase", "明日サンプルを送る", "", "新しいｻﾝﾌﾟﾙです", true],
	["non-BMP characters", "寄往𠮷野倉庫", "", "已到𠮷野倉庫了", true],
	["three code points", "寄往𠮷野倉庫", "", "抵達𠮷野倉後", false],
	["Hindi phrase", "किताबें मेज़ पर रखी हैं", "", "सभी किताबें मेज़ पर हैं", true],
	["one Hindi word", "किताबें मेज़ पर रखी हैं", "", "मुझे किताबें पसंद हैं", false],
	["katakana phrase", "サーバールームで会った", "", "昨日サーバールームにいた", true],
	["katakana fragment", "サーバールームで会った", "", "サーバルの写真", false],
];

it.each(noteCases)("note precision: %s", (_, deleted, keeper, later, hidden) => {
	const index = erasureIndex(key, undefined);
	index.addNote(deleted, keeper);
	const filter = linkErasure(key, JSON.parse(JSON.stringify({ erased: index.saved })));
	expect.assert(filter);
	expect(filter.hidden(later, true)).toBe(hidden);
});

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

const mobile = "+886911555666";

function phoneIndex() {
	const index = erasureIndex(key, undefined);
	index.add(mobile, false, "TW");
	return index;
}

it("finds an erased phone number inside a longer note", () => {
	expect(phoneIndex().hidden(`Call ${mobile} after lunch`, true)).toBe(true);
});

it("recognizes a local number in a Take destination but distinguishes extensions", () => {
	const index = phoneIndex();
	expect(index.contains([{ value: "0911 555 666", role: "Sales" }])).toBe(true);
	expect(index.contains([{ value: "0911 555 666 x12", role: "Sales" }])).toBe(false);
});

function retypedBiography(value: string) {
	const index = erasureIndex(key, undefined);
	index.add(value);
	const filter = linkErasure(key, { erased: index.saved }, { biographies: [{ value }] });
	expect.assert(filter);
	return filter;
}

it("shows the biography when the keeper retypes it verbatim", () => {
	const value = "SaffronSparrow";
	expect(retypedBiography(value).hidden(value, true)).toBe(false);
});

it("does not treat a retyped biography as the keeper’s nickname", () => {
	const nickname = "SaffronSparrow";
	expect(retypedBiography(nickname).hidden(nickname)).toBe(true);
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
	expect(filter.hidden("Orchid appointments", true)).toBe(false);
	expect(filter.hidden("Orchid appointment today", true)).toBe(true);
	expect.soft(filter.hidden(phone.type)).toBe(false);
	expect(filter.hidden(note.contentType)).toBe(false);
});

it("a personal note identical to a copied nickname keeps the nickname protected in notes", () => {
	const nickname = "Orchid";
	const source = projectedValues(
		undefined,
		{
			roles: [],
			cardIds: [],
			titles: [],
			contactIds: new Set(),
			detailIds: [],
			copiedQuestions: new Map(),
			ids: new Set(),
			fields: { nickname },
			roleFields: new Map(),
			note: nickname,
			sequence: undefined,
		},
		"merge",
	);
	const json = JSON.stringify({
		nicknames: { mine: [{ value: nickname }], google: [{ value: nickname }], updateTime: null },
		biographies: {
			mine: [{ contentType: "TEXT_PLAIN", value: nickname }],
			google: [{ contentType: "TEXT_PLAIN", value: nickname }],
			updateTime: null,
		},
	});
	const filter = linkErasure(key, readBaseline(eraseBaseline(key, json, source)));
	expect.assert(filter);
	// A nickname matches inside longer text wherever it appears, including
	// a note, even when the deleted contact's note was the same word.
	expect(filter.hidden("Orchids arrived", true)).toBe(true);
	expect(filter.hidden("Orchids arrived")).toBe(true);
	expect(filter.hidden("Lilies arrived", true)).toBe(false);
});

it("binds note markers to both the link and the master key", () => {
	const first = erasureIndex(key, undefined);
	const second = erasureIndex(key, undefined);
	for (const index of [first, second]) index.addNote("核對倉庫清單", "");
	expect(first.saved.notes).not.toEqual(second.saved.notes);
	expect(JSON.stringify(first.saved)).not.toContain("倉庫");
	expect(erasureIndex(randomBytes(32), first.saved).hidden("倉庫清單", true)).toBe(true);
	expect(erasureIndex(key, first.saved).hidden("倉庫清單", true)).toBe(true);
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

it("keeps the keeper’s own phrases out of the saved note index", () => {
	const index = erasureIndex(key, undefined);
	index.addNote("Office hours\n\nOrchid appointment", "Office hours");
	const json = JSON.stringify({ erased: index.saved });
	expect(json).not.toMatch(/orchid|appointment/i);
	const filter = linkErasure(key, JSON.parse(json));
	expect.assert(filter);
	expect(filter.hidden("Office hours", true)).toBe(false);
	expect(filter.hidden("Office closed tomorrow", true)).toBe(false);
	expect(filter.hidden("Orchid delivery", true)).toBe(false);
	expect(filter.hidden("Orchid appointment tomorrow", true)).toBe(true);
	expect(filter.hidden("Orchid appointment tomorrow")).toBe(false);
});

it("limits distinct phrases across deletions and withholds all notes on overflow", () => {
	const index = erasureIndex(key, undefined);
	const text = Array.from({ length: 8194 }, (_, i) => `item${i}`).join(" ");
	index.addNote(text, "");
	index.addNote(text, "");
	expect(index.saved.notes).toHaveLength(8192);
	expect(index.hidden("Different note", true)).toBe(false);
	const next = erasureIndex(key, index.saved);
	next.addNote("One more phrase", "");
	expect(next.saved.notes).toBeNull();
	const restored = erasureIndex(key, JSON.parse(JSON.stringify(next.saved)));
	restored.addNote("After reload", "");
	expect(restored.hidden("Different note", true)).toBe(true);
	expect(restored.hidden("Different field")).toBe(false);
});

it("bounds the value index independently and protects values on overflow", () => {
	const index = erasureIndex(key, undefined);
	for (let i = 0; i < 4096; i++) index.add(String(i));
	index.add("123");
	expect(index.hidden("Unrelated")).toBe(false);
	const next = erasureIndex(key, index.saved);
	next.add("Another value");
	expect(next.saved.values).toBeNull();
	const restored = erasureIndex(key, next.saved);
	expect(restored.hidden("Another value")).toBe(true);
	expect(restored.hidden("A note", true)).toBe(true);
});

it("under another key a read preserves selective matching when the original key returns", () => {
	const first = erasureIndex(key, undefined);
	first.addNote("Schedule orchid delivery tomorrow", "");
	const other = erasureIndex(randomBytes(32), first.saved);
	expect(other.hidden("Unrelated")).toBe(true);
	expect(other.saved).toEqual(first.saved);
	const restored = erasureIndex(key, other.saved);
	expect(restored.hidden("orchid delivery tomorrow", true)).toBe(true);
	expect(restored.hidden("Unrelated", true)).toBe(false);
});

it("an unchecked index remains readable and gains a check on its next write", () => {
	const first = erasureIndex(key, undefined);
	first.add("Coastal Research");
	const { check, ...legacy } = first.saved;
	const next = erasureIndex(key, legacy);
	expect(next.hidden("Coastal Research")).toBe(true);
	expect(next.hidden("Unrelated")).toBe(false);
	next.add("Other department");
	expect(next.saved.check).toBeTruthy();
	expect(next.saved.check).toBe(check);
	expect(erasureIndex(randomBytes(32), next.saved).hidden("Unrelated")).toBe(true);
});

it("under another key both indexes share the link's phrase and value limits", () => {
	const first = erasureIndex(key, undefined);
	for (let i = 0; i < 4095; i++) first.add(String(i));
	first.addNote(Array.from({ length: 8193 }, (_, i) => `item${i}`).join(" "), "");
	const secondKey = randomBytes(32);
	const second = erasureIndex(secondKey, first.saved);
	second.add("Last value");
	second.addNote("Last note", "");
	expect(Object.keys(second.saved.secondary?.values ?? {})).toHaveLength(2);
	expect(second.saved.secondary?.notes).toHaveLength(1);
	const full = erasureIndex(secondKey, second.saved);
	full.add("Overflow");
	full.addNote("Overflow", "");
	expect(full.saved.secondary?.values).toBeNull();
	expect(full.saved.secondary?.notes).toBeNull();
	const again = erasureIndex(key, second.saved);
	again.add("Overflow");
	again.addNote("Overflow", "");
	expect(again.saved.values).toBeNull();
	expect(again.saved.notes).toBeNull();
	expect(again.saved.secondary).toEqual(second.saved.secondary);
	const third = erasureIndex(randomBytes(32), second.saved);
	third.add("Private");
	third.addNote("Private", "");
	expect(third.saved).toEqual(second.saved);
	expect(third.hidden("Private")).toBe(true);
});

it("under another key a deletion of only values or only phrases keeps a second set of markers", () => {
	for (const kind of ["values", "phrases"]) {
		const first = erasureIndex(key, undefined);
		first.add("Coastal Research");
		const second = erasureIndex(randomBytes(32), first.saved);
		if (kind === "values") second.add("Davie");
		else second.addNote("Schedule orchid delivery tomorrow", "");
		expect(second.saved.secondary, kind).toBeTruthy();
		// Back under the original key, nothing rules out the other key's markers.
		const restored = erasureIndex(key, JSON.parse(JSON.stringify(second.saved)));
		expect(restored.hidden("Unrelated"), kind).toBe(true);
	}
});

it("with markers from two keys the keeper’s own biography row stays visible beside a hidden one", () => {
	const first = erasureIndex(key, undefined);
	first.addNote("Schedule orchid delivery tomorrow", "");
	const second = erasureIndex(randomBytes(32), first.saved);
	second.add("Davie");
	const own = "Please schedule orchid";
	const filter = linkErasure(key, { erased: second.saved }, { biographies: [{ value: own }] });
	if (!filter) throw new Error("expected a comparison index");
	// The deleted phrase "schedule orchid delivery" continues into the second row.
	const values = { notes: { entries: [{ value: own }, { value: "delivery tomorrow afternoon" }] } };
	maskValues(filter, values);
	expect(values.notes.entries).toEqual([{ value: own }, { value: "…" }]);
});
